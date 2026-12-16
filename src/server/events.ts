import { AppError } from "../core/errors";
import type { Identity } from "./auth";

export type EventType =
  | "session_created"
  | "session_closed"
  | "session_state"
  | "session_renamed"
  | "session_reconfigured"
  | "lease_claimed"
  | "lease_released";

export const EVENT_TYPES: readonly EventType[] = [
  "session_created",
  "session_closed",
  "session_state",
  "session_renamed",
  "session_reconfigured",
  "lease_claimed",
  "lease_released",
];

export const EVENT_BUFFER_CAPACITY = 1000;
export const EVENT_TIMEOUT_MAX_MS = 30000;
export const EVENT_LIMIT_DEFAULT = 100;
export const EVENT_LIMIT_MAX = 500;

export interface HubEvent {
  id: number;
  type: EventType;
  ts: number;
  sessionId: string;
  actor: string | null;
  data: Record<string, unknown>;
}

export interface EventBatch {
  events: HubEvent[];
  next: number;
  timedOut: boolean;
  dropped?: { from: number; to: number };
}

export interface EventWaitOptions {
  since?: number;
  kinds?: EventType[];
  sessionId?: string;
  timeoutMs?: number;
  limit?: number;
  identity: Identity;
  canSee: (sessionId: string) => boolean;
  signal?: AbortSignal;
}

interface Waiter {
  onEmit: () => void;
  onClose: () => void;
}

function abortError(): Error {
  const err = new Error("long poll aborted");
  err.name = "AbortError";
  return err;
}

/**
 * 进程内事件总线：全局单调 id（从 1 开始、不复用），容量固定的 FIFO 缓冲，
 * 支持多个相互独立的长轮询等待者。事件不持久化，重启后 id 重新从 1 开始。
 */
export class EventHub {
  private readonly capacity: number;
  private readonly now: () => number;
  private readonly buffer: HubEvent[] = [];
  private readonly waiters = new Set<Waiter>();
  private nextId = 1;
  private closed = false;

  constructor(opts: { capacity?: number; now?: () => number } = {}) {
    const cap = opts.capacity ?? EVENT_BUFFER_CAPACITY;
    this.capacity = Number.isInteger(cap) && cap >= 1 ? cap : EVENT_BUFFER_CAPACITY;
    this.now = opts.now ?? Date.now;
  }

  /** 已分配的最大事件 id（尚无事件为 0）。 */
  get lastId(): number {
    return this.nextId - 1;
  }

  /** 缓冲中最旧事件的 id；缓冲为空为 null。 */
  get oldestBufferedId(): number | null {
    return this.buffer.length > 0 ? this.buffer[0]!.id : null;
  }

  /** 当前挂起的长轮询等待者数量（诊断/测试用）。 */
  get waiterCount(): number {
    return this.waiters.size;
  }

  emit(input: {
    type: EventType;
    sessionId: string;
    actor?: string | null;
    data?: Record<string, unknown>;
  }): HubEvent {
    if (typeof input.sessionId !== "string" || input.sessionId === "") {
      throw new AppError("BAD_REQUEST", "event sessionId must be non-empty");
    }
    const data = Object.freeze({ ...(input.data ?? {}) }) as Record<string, unknown>;
    const event: HubEvent = Object.freeze({
      id: this.nextId++,
      type: input.type,
      ts: this.now(),
      sessionId: input.sessionId,
      actor: input.actor ?? null,
      data,
    });
    this.buffer.push(event);
    while (this.buffer.length > this.capacity) this.buffer.shift();
    if (!this.closed) {
      // 每个等待者同步检查；settle 时会把自己从 waiters 移除，所以先复制快照。
      for (const waiter of [...this.waiters]) waiter.onEmit();
    }
    return event;
  }

  wait(opts: EventWaitOptions): Promise<EventBatch> {
    const lastIdAtStart = this.lastId;
    let effectiveSince: number;
    if (opts.since === undefined) {
      effectiveSince = lastIdAtStart;
    } else {
      if (!Number.isSafeInteger(opts.since) || opts.since < 0) {
        throw new AppError("BAD_REQUEST", "since must be a non-negative integer");
      }
      effectiveSince = Math.min(opts.since, lastIdAtStart);
    }

    const timeoutRaw = opts.timeoutMs ?? 0;
    if (!Number.isSafeInteger(timeoutRaw) || timeoutRaw < 0) {
      throw new AppError("BAD_REQUEST", "timeoutMs must be a non-negative integer");
    }
    const timeoutMs = Math.min(timeoutRaw, EVENT_TIMEOUT_MAX_MS);

    const limitRaw = opts.limit ?? EVENT_LIMIT_DEFAULT;
    if (!Number.isSafeInteger(limitRaw) || limitRaw < 1) {
      throw new AppError("BAD_REQUEST", "limit must be a positive integer");
    }
    const limit = Math.min(limitRaw, EVENT_LIMIT_MAX);

    const kindSet = opts.kinds && opts.kinds.length > 0 ? new Set<EventType>(opts.kinds) : null;
    const sessionFilter = opts.sessionId;
    const canSee = opts.canSee;
    const identity = opts.identity;
    void identity;

    // 步骤 1：请求开始取基线并计算缺口（只在本请求报告一次）。
    const oldest = this.oldestBufferedId;
    const gap =
      oldest !== null && effectiveSince + 1 < oldest && effectiveSince < lastIdAtStart
        ? { from: effectiveSince + 1, to: oldest }
        : null;

    const withDropped = (batch: EventBatch): EventBatch => {
      if (gap) batch.dropped = { from: gap.from, to: gap.to };
      return batch;
    };

    const collect = (): HubEvent[] => {
      const out: HubEvent[] = [];
      for (const ev of this.buffer) {
        if (ev.id <= effectiveSince) continue;
        if (kindSet && !kindSet.has(ev.type)) continue;
        if (sessionFilter !== undefined && ev.sessionId !== sessionFilter) continue;
        if (!canSee(ev.sessionId)) continue;
        out.push(ev);
      }
      return out;
    };

    const candidates = collect();
    if (candidates.length > 0) {
      // 步骤 2：按同一决策快照返回；候选超过 limit 时只取前 limit 条且 next=最后返回条目的 id。
      const scannedThrough = this.lastId;
      if (candidates.length > limit) {
        const events = candidates.slice(0, limit);
        return Promise.resolve(
          withDropped({ events, next: events[events.length - 1]!.id, timedOut: false }),
        );
      }
      return Promise.resolve(withDropped({ events: candidates, next: scannedThrough, timedOut: false }));
    }

    if (timeoutMs === 0 || this.closed) {
      // 步骤 3：不挂起，next 推进到当前 lastId（跳过被过滤/不可见事件）。
      return Promise.resolve(withDropped({ events: [], next: this.lastId, timedOut: false }));
    }

    // 步骤 4：挂起等待匹配且可见的新事件，或超时。
    return new Promise<EventBatch>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        this.waiters.delete(waiter);
        opts.signal?.removeEventListener("abort", onAbort);
      };

      const finish = (batch: EventBatch) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(withDropped(batch));
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(abortError());
      };

      const check = () => {
        if (settled) return;
        const nowCandidates = collect();
        if (nowCandidates.length === 0) return;
        const scannedThrough = this.lastId;
        if (nowCandidates.length > limit) {
          const events = nowCandidates.slice(0, limit);
          finish({ events, next: events[events.length - 1]!.id, timedOut: false });
        } else {
          finish({ events: nowCandidates, next: scannedThrough, timedOut: false });
        }
      };

      const waiter: Waiter = {
        onEmit: check,
        onClose: () => finish({ events: [], next: this.lastId, timedOut: true }),
      };

      if (opts.signal?.aborted) {
        onAbort();
        return;
      }
      this.waiters.add(waiter);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        finish({ events: [], next: this.lastId, timedOut: true });
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
    });
  }

  /** 关闭总线：唤醒并结束所有等待者（timedOut=true），之后不再唤醒新等待者。 */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of [...this.waiters]) waiter.onClose();
    this.waiters.clear();
  }
}
