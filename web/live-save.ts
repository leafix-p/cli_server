/**
 * 实时保存到本地文件的状态机（File System Access API）。
 *
 * 背景：File System Access 的 `createWritable({ keepExistingData: true })` 每次都会把
 * 整个目标文件复制到临时交换文件，并在 `close()` 时替换目标文件。早期实现每约 250ms
 * 就重新创建流并关闭，日志变大后写入量按平方增长，Windows 上还容易在替换文件时抛出
 * `InvalidStateError`（"state had changed since it was read from disk"），表现为“保存
 * 一段时间后中断”。
 *
 * 现在整个保存会话保持一个写入流：
 * - 实时输出按批顺序写入当前流（绝对位置），不再每批复制整个文件；
 * - 仅当未提交数据达到自适应阈值/间隔，或用户停止时才提交（close + 以 keepExistingData
 *   重开下一个流）；
 * - 提交或写入遇到任何文件系统错误时不直接中断：丢弃坏流，基于上次成功提交的文件重新
 *   打开流并重放未提交数据，连续失败达到上限才停止并提示。
 */

/** File System Access 写入流的最小接口，便于单测替换。 */
export interface LiveSaveWritable {
  write(data: string | { type: "write"; position?: number; data: string }): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

export interface LiveSaveHandle {
  readonly name: string;
  createWritable(options?: { keepExistingData?: boolean }): Promise<LiveSaveWritable>;
}

export interface LiveSaveCallbacks {
  /** 写入/提交成功；position 为已写入日志的总字节数 */
  onProgress?: (position: number, name: string) => void;
  /** 写入或提交失败，正在重建流并重放未提交数据（不会中断保存） */
  onRetrying?: (message: string, position: number, name: string) => void;
  /** 连续失败超过上限，保存已中断（目标文件保留上一次成功提交的内容） */
  onInterrupted?: (message: string) => void;
  /** 停止收尾完成；error 存在时表示最后一批数据未能提交，position 为已提交字节数 */
  onStopped?: (position: number, name: string, error?: string) => void;
}

export interface LiveSaveOptions {
  handle: LiveSaveHandle;
  callbacks?: LiveSaveCallbacks;
  /** 实时输出合批写入的延迟，默认 200ms */
  flushDelayMs?: number;
  /** 已提交字节数 -> 下一次滚动提交的未提交字节阈值 */
  commitBytes?: (committed: number) => number;
  /** 已提交字节数 -> 无新数据时强制提交的时间间隔（ms） */
  commitIntervalMs?: (committed: number) => number;
  /** 未提交数据在内存中的硬上限；恢复期间超过后停止保存，默认 64 MiB */
  maxBufferBytes?: number;
  /** 写入/提交失败后的重试退避（ms）；总尝试次数为数组长度 + 1，默认 7 次 */
  retryDelaysMs?: number[];
}

type Phase = "idle" | "history" | "live" | "stopping" | "stopped" | "interrupted";

type TimerId = ReturnType<typeof setTimeout>;

const utf8 = new TextEncoder();
const WRITE_CHUNK_CHARS = 256 * 1024;

/** 默认提交阈值：随文件增大按 1/4 线性增长，限制在 256 KiB 到 32 MiB。 */
export function defaultCommitBytes(committed: number): number {
  return Math.min(32 * 1024 * 1024, Math.max(256 * 1024, Math.floor(committed / 4)));
}

/** 默认时间兜底：约每 512 KiB/s 已提交文件的速率提交一次，最低 2 秒。 */
export function defaultCommitIntervalMs(committed: number): number {
  return Math.max(2000, Math.floor((committed / (512 * 1024)) * 1000));
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

function utf8Length(text: string): number {
  return utf8.encode(text).length;
}

async function abortQuietly(writable: LiveSaveWritable | null | undefined): Promise<void> {
  if (!writable?.abort) return;
  try {
    await writable.abort();
  } catch {
    /* 流已经关闭或出错，忽略丢弃时的异常 */
  }
}

export class LiveSaveSession {
  readonly name: string;

  private readonly handle: LiveSaveHandle;
  private readonly callbacks: LiveSaveCallbacks;
  private readonly flushDelayMs: number;
  private readonly commitBytes: (committed: number) => number;
  private readonly commitIntervalMs: (committed: number) => number;
  private readonly maxBufferBytes: number;
  private readonly retryDelaysMs: number[];
  private readonly maxRecoveryAttempts: number;

  private phase: Phase = "idle";
  private stopping = false;
  /** 当前打开的写入流；提交/恢复期间可能短暂为空 */
  private writable: LiveSaveWritable | null = null;
  /** 出错后待 abort 的旧流，在恢复或停止任务开始时释放 */
  private brokenWritable: LiveSaveWritable | null = null;
  /** 已提交到目标文件成功的字节数 */
  private committed = 0;
  /** 逻辑上已写入/待重放的字节数（committed + 未提交流内数据） */
  private position = 0;
  /** 自上次成功提交以来已写入（或待重放）的全部文本，用于失败后重放 */
  private written: string[] = [];
  /** 实时阶段尚未写入当前流的文本 */
  private pending: string[] = [];
  private pendingBytes = 0;
  /** 历史写入阶段收集的实时输出，历史完成后按 boundary 过滤 */
  private capture: { seq: number; text: string }[] = [];
  /** 启动那一刻之前的输出已经在 journal 里，用 seq 切开，避免写重或漏写 */
  private boundary: number | null = null;
  private decoder = new TextDecoder("utf-8");

  private flushTimer: TimerId | null = null;
  private commitTimer: TimerId | null = null;
  private retryTimer: TimerId | null = null;
  private commitQueued = false;
  private recovering = false;
  /** 连续失败次数；成功提交后归零 */
  private recoveryAttempt = 0;
  private lastError = "";
  private lastCommitAt = 0;
  /** 失败恢复后的提交冷却截止时间，避免立即重复提交再次失败 */
  private commitNotBefore = 0;
  private queue: Promise<void> = Promise.resolve();
  private stopPromise: Promise<void> | null = null;

  constructor(options: LiveSaveOptions) {
    this.handle = options.handle;
    this.name = options.handle.name;
    this.callbacks = options.callbacks ?? {};
    this.flushDelayMs = options.flushDelayMs ?? 200;
    this.commitBytes = options.commitBytes ?? defaultCommitBytes;
    this.commitIntervalMs = options.commitIntervalMs ?? defaultCommitIntervalMs;
    this.maxBufferBytes = options.maxBufferBytes ?? 64 * 1024 * 1024;
    this.retryDelaysMs = options.retryDelaysMs ?? [500, 1000, 2000, 4000, 8000, 15000];
    this.maxRecoveryAttempts = this.retryDelaysMs.length + 1;
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  get bytes(): number {
    return this.position;
  }

  get committedBytes(): number {
    return this.committed;
  }

  private now(): number {
    return Date.now();
  }

  /** 所有文件 I/O 按顺序串行执行，避免并发打开/关闭同一文件的多个交换流。 */
  private queueTask<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private clearTimers(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.commitTimer !== null) {
      clearTimeout(this.commitTimer);
      this.commitTimer = null;
    }
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /** 按绝对位置分块写入；避免超长字符串一次写入过大，并防止切在 UTF-16 代理对中间。返回写入字节数。 */
  private async writeText(writable: LiveSaveWritable, startPosition: number, text: string): Promise<number> {
    if (!text) return 0;
    let pos = startPosition;
    let offset = 0;
    const total = text.length;
    while (offset < total) {
      let end = Math.min(total, offset + WRITE_CHUNK_CHARS);
      if (end < total) {
        const prev = text.charCodeAt(end - 1);
        const next = text.charCodeAt(end);
        if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end += 1;
      }
      const piece = text.slice(offset, end);
      await writable.write({ type: "write", position: pos, data: piece });
      pos += utf8Length(piece);
      offset = end;
    }
    return pos - startPosition;
  }

  /** 打开首个写入流（清空/覆盖目标文件），进入历史写入阶段。 */
  async startHistory(): Promise<boolean> {
    if (this.phase !== "idle" || this.stopping) return false;
    this.phase = "history";
    try {
      return await this.queueTask(async () => {
        if (this.phase !== "history" || this.stopping) return false;
        this.writable = await this.handle.createWritable();
        this.lastCommitAt = this.now();
        if (this.stopping) return false;
        return true;
      });
    } catch (err) {
      if (!this.stopping) this.phase = "idle";
      throw err;
    }
  }

  /** 写入一段历史输出；返回 false 表示保存已被停止或中断。 */
  async writeHistory(text: string): Promise<boolean> {
    if (!text) return this.phase === "history" && !this.stopping;
    if (this.phase !== "history" || this.stopping) return false;
    return this.queueTask(async () => {
      if (this.phase !== "history" || this.stopping) return false;
      const writable = this.writable;
      if (!writable) return false;
      this.position += await this.writeText(writable, this.position, text);
      return true;
    });
  }

  /**
   * 历史写完：按 boundary 合并历史期间收到的实时输出，并立即提交一次历史让目标文件可见，
   * 随后以 keepExistingData 重开流进入实时追加。
   */
  async finishHistory(boundary: number): Promise<boolean> {
    if (this.stopping) return false;
    const ok = await this.queueTask(async () => {
      if (this.phase !== "history" || this.stopping) return false;
      this.boundary = boundary;
      this.phase = "live";
      for (const entry of this.capture) {
        if (entry.seq >= boundary) {
          this.pending.push(entry.text);
          this.pendingBytes += utf8Length(entry.text);
        }
      }
      this.capture = [];
      this.lastCommitAt = this.now();
      return true;
    });
    if (ok && !this.stopping && this.isLive()) this.armCommit(0);
    return ok;
  }

  private isLive(): boolean {
    return this.phase === "live";
  }

  /** 收到 WebSocket 的实时输出字节；历史阶段先缓存，历史完成后按 seq 过滤合并。 */
  pushBytes(seq: number, bytes: Uint8Array): void {
    if (this.stopping || this.phase === "stopped" || this.phase === "interrupted" || this.phase === "stopping") return;
    const text = this.decoder.decode(bytes, { stream: true });
    if (!text) return;
    if (this.boundary === null) {
      this.capture.push({ seq, text });
      return;
    }
    if (seq < this.boundary) return;
    this.pending.push(text);
    this.pendingBytes += utf8Length(text);
    if (this.bufferedBytes() > this.maxBufferBytes) {
      if (this.recovering) {
        this.interrupt("未提交的本地保存缓冲超过上限，已停止保存");
        return;
      }
      this.armCommit(0);
      return;
    }
    if (this.phase === "live" && !this.recovering && this.writable) this.scheduleFlush(this.flushDelayMs);
  }

  /** 等待队列中的文件操作全部完成（测试/收尾辅助）。 */
  whenIdle(): Promise<void> {
    return this.queueTask(async () => {});
  }

  /** 立即尝试写入当前缓冲（测试/收尾辅助）。 */
  flushNow(): Promise<void> {
    return this.queueTask(() => this.flushTask());
  }

  /**
   * 停止保存：等待当前写入完成，写完剩余缓冲并 close 提交到目标文件。
   * 可重复调用；最终结果通过 callbacks.onStopped 返回。
   */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.clearTimers();
    this.stopPromise = this.queueTask(() => this.finishStop());
    return this.stopPromise;
  }

  /** 启动阶段失败时释放资源，不触发 onInterrupted/onStopped（由调用方展示错误）。 */
  async abort(): Promise<void> {
    this.stopping = true;
    this.clearTimers();
    await this.queueTask(async () => {
      if (this.phase === "stopped" || this.phase === "interrupted") return;
      await abortQuietly(this.brokenWritable);
      this.brokenWritable = null;
      const writable = this.writable;
      this.writable = null;
      await abortQuietly(writable);
      this.phase = "interrupted";
      this.recovering = false;
      this.capture = [];
      this.pending = [];
      this.pendingBytes = 0;
      this.written = [];
    });
  }

  private bufferedBytes(): number {
    return Math.max(0, this.position - this.committed) + this.pendingBytes;
  }

  private mergePendingIntoWritten(): void {
    if (this.pending.length === 0) return;
    const text = this.pending.join("");
    this.pending = [];
    this.pendingBytes = 0;
    this.written.push(text);
    this.position += utf8Length(text);
  }

  private shouldCommit(): boolean {
    const uncommitted = this.position - this.committed;
    if (uncommitted <= 0) return false;
    const now = this.now();
    if (now < this.commitNotBefore) return false;
    if (uncommitted >= this.commitBytes(this.committed)) return true;
    return now - this.lastCommitAt >= this.commitIntervalMs(this.committed);
  }

  private scheduleFlush(delay: number): void {
    if (this.flushTimer !== null) return;
    if (this.stopping || this.phase !== "live" || this.recovering || !this.writable) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (this.stopping || this.phase !== "live") return;
      void this.queueTask(() => this.flushTask());
    }, Math.max(0, delay));
  }

  private armCommit(delayMs: number): void {
    if (this.stopping || this.phase !== "live" || this.recovering) return;
    if (this.commitTimer !== null) {
      clearTimeout(this.commitTimer);
      this.commitTimer = null;
    }
    if (delayMs <= 0) {
      this.queueCommitTask();
      return;
    }
    this.commitTimer = setTimeout(() => {
      this.commitTimer = null;
      this.queueCommitTask();
    }, delayMs);
  }

  private queueCommitTask(): void {
    if (this.commitQueued || this.stopping || this.phase !== "live" || this.recovering) return;
    this.commitQueued = true;
    void this.queueTask(async () => {
      this.commitQueued = false;
      if (this.stopping || this.phase !== "live" || this.recovering) return;
      await this.commitTask();
    });
  }

  private scheduleCommitTimer(): void {
    if (this.stopping || this.phase !== "live" || this.recovering) return;
    if (this.position <= this.committed && this.pending.length === 0) {
      if (this.commitTimer !== null) {
        clearTimeout(this.commitTimer);
        this.commitTimer = null;
      }
      return;
    }
    const target = Math.max(this.lastCommitAt + this.commitIntervalMs(this.committed), this.commitNotBefore);
    this.armCommit(Math.max(0, target - this.now()));
  }

  /** 把当前 pending 写入打开的流；失败时进入恢复流程。 */
  private async flushTask(): Promise<void> {
    if (this.phase !== "live" || this.stopping || this.recovering) return;
    const writable = this.writable;
    if (!writable || this.pending.length === 0) return;
    const text = this.pending.join("");
    this.pending = [];
    this.pendingBytes = 0;
    try {
      this.position += await this.writeText(writable, this.position, text);
    } catch (err) {
      // 本批放回队列头部（顺序在期间新到的数据之前），恢复时一并重放
      this.pending.unshift(text);
      this.pendingBytes += utf8Length(text);
      if (this.writable === writable) this.writable = null;
      this.beginRecovery(err, writable);
      return;
    }
    this.written.push(text);
    this.callbacks.onProgress?.(this.position, this.name);
    if (this.stopping || this.phase !== "live") return;
    if (this.shouldCommit()) {
      this.armCommit(0);
      return;
    }
    this.scheduleCommitTimer();
    if (this.pending.length > 0) this.scheduleFlush(this.flushDelayMs);
  }

  private async commitTask(): Promise<void> {
    if (this.phase !== "live" || this.stopping || this.recovering) return;
    let writable = this.writable;
    if (!writable) return;
    if (this.pending.length > 0) {
      const text = this.pending.join("");
      this.pending = [];
      this.pendingBytes = 0;
      try {
        this.position += await this.writeText(writable, this.position, text);
      } catch (err) {
        this.written.push(text);
        this.position += utf8Length(text);
        if (this.writable === writable) this.writable = null;
        this.beginRecovery(err, writable);
        return;
      }
      this.written.push(text);
    }
    if (this.position <= this.committed) return;
    writable = this.writable;
    if (!writable) return;
    this.writable = null;
    try {
      await writable.close();
    } catch (err) {
      if (this.written.length === 0) {
        // 历史输出是流式写入的，没有保存在内存里；首次提交历史失败时若重建重放会从空/旧文件
        // 开始，与 position 约定的历史偏移错位。直接中断，目标文件保留原内容，由用户重新开始保存。
        this.brokenWritable = writable;
        this.interrupt(`写入历史输出失败：${errorMessage(err)}`);
        return;
      }
      this.beginRecovery(err, writable);
      return;
    }
    this.committed = this.position;
    this.written = [];
    this.lastCommitAt = this.now();
    this.recoveryAttempt = 0;
    this.commitNotBefore = 0;
    this.callbacks.onProgress?.(this.position, this.name);
    if (this.stopping) return;
    try {
      this.writable = await this.handle.createWritable({ keepExistingData: true });
    } catch (err) {
      this.beginRecovery(err, null);
      return;
    }
    if (this.stopping) return;
    if (this.pending.length > 0) this.scheduleFlush(this.flushDelayMs);
    else this.scheduleCommitTimer();
  }

  private beginRecovery(err: unknown, broken: LiveSaveWritable | null): void {
    const message = errorMessage(err);
    this.lastError = message;
    this.recoveryAttempt += 1;
    this.clearTimers();
    this.writable = null;
    if (broken) {
      const previous = this.brokenWritable;
      this.brokenWritable = broken;
      if (previous && previous !== broken) void abortQuietly(previous);
    }
    if (this.stopping) {
      this.recovering = true;
      return;
    }
    if (this.phase !== "live") return;
    if (this.recoveryAttempt > this.maxRecoveryAttempts) {
      this.interrupt(`连续 ${this.recoveryAttempt} 次写入本地文件失败：${message}`);
      return;
    }
    this.recovering = true;
    this.callbacks.onRetrying?.(message, this.position, this.name);
    this.scheduleRecovery(this.recoveryAttempt);
  }

  private recoveryDelay(attempt: number): number {
    if (attempt <= 1) return 0;
    const index = Math.min(attempt - 2, this.retryDelaysMs.length - 1);
    return index >= 0 ? (this.retryDelaysMs[index] ?? 0) : 0;
  }

  private scheduleRecovery(attempt: number): void {
    if (this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.queueTask(() => this.recoverTask());
    }, this.recoveryDelay(attempt));
  }

  private async recoverTask(): Promise<void> {
    await abortQuietly(this.brokenWritable);
    this.brokenWritable = null;
    if (this.stopping || this.phase !== "live") return;
    // 把恢复期间积累的 pending 合并到待重放数据里，一次性追平并保持顺序
    this.mergePendingIntoWritten();
    let next: LiveSaveWritable | null = null;
    try {
      next = await this.handle.createWritable({ keepExistingData: true });
      if (this.written.length > 0) {
        const replay = this.written.join("");
        await this.writeText(next, this.committed, replay);
      }
    } catch (err) {
      await abortQuietly(next);
      this.recoveryAttempt += 1;
      this.lastError = errorMessage(err);
      if (this.stopping || this.phase !== "live") return;
      if (this.recoveryAttempt > this.maxRecoveryAttempts) {
        this.interrupt(`连续 ${this.recoveryAttempt} 次写入本地文件失败：${this.lastError}`);
        return;
      }
      this.callbacks.onRetrying?.(this.lastError, this.position, this.name);
      this.scheduleRecovery(this.recoveryAttempt);
      return;
    }
    this.writable = next;
    this.recovering = false;
    // 提交失败的恢复成功后等待一小段退避时间再重试提交，避免连续全量复制/替换
    this.commitNotBefore = this.now() + this.recoveryDelay(this.recoveryAttempt);
    if (this.stopping) return;
    this.callbacks.onProgress?.(this.position, this.name);
    if (this.pending.length > 0) this.scheduleFlush(this.flushDelayMs);
    else if (this.shouldCommit()) this.armCommit(0);
    else this.scheduleCommitTimer();
  }

  private interrupt(message: string): void {
    if (this.phase !== "live" && this.phase !== "history") return;
    this.phase = "interrupted";
    this.clearTimers();
    this.recovering = false;
    const broken = this.brokenWritable;
    this.brokenWritable = null;
    void abortQuietly(broken);
    const writable = this.writable;
    this.writable = null;
    void abortQuietly(writable);
    this.capture = [];
    this.pending = [];
    this.pendingBytes = 0;
    this.written = [];
    this.callbacks.onInterrupted?.(message);
  }

  private async finishStop(): Promise<void> {
    if (this.phase === "stopped" || this.phase === "interrupted") return;
    if (this.phase === "idle") {
      this.phase = "stopped";
      this.callbacks.onStopped?.(this.committed, this.name);
      return;
    }
    const wasHistory = this.phase === "history";
    this.phase = "stopping";
    this.clearTimers();
    await abortQuietly(this.brokenWritable);
    this.brokenWritable = null;
    let error: string | undefined;
    let current: LiveSaveWritable | null = this.writable;
    try {
      if (wasHistory) {
        if (current) {
          await current.close();
          current = null;
          this.committed = this.position;
        }
      } else {
        if (current && this.pending.length > 0) {
          const text = this.pending.join("");
          this.pending = [];
          this.pendingBytes = 0;
          try {
            this.position += await this.writeText(current, this.position, text);
            this.written.push(text);
          } catch {
            // 当前流写入失败：这批数据并入待重放数据，丢弃当前流后重建
            this.written.push(text);
            this.position += utf8Length(text);
            await abortQuietly(current);
            current = null;
            this.writable = null;
          }
        } else if (!current) {
          this.mergePendingIntoWritten();
        }
        if (!current && this.written.length > 0) {
          const next = await this.handle.createWritable({ keepExistingData: true });
          current = next;
          this.writable = next;
          const replay = this.written.join("");
          await this.writeText(next, this.committed, replay);
        }
        if (current) {
          await current.close();
          current = null;
          this.committed = this.position;
        }
      }
    } catch (err) {
      error = errorMessage(err);
      await abortQuietly(current);
      current = null;
    }
    this.writable = null;
    this.clearTimers();
    this.recovering = false;
    this.phase = error ? "interrupted" : "stopped";
    this.capture = [];
    this.pending = [];
    this.pendingBytes = 0;
    this.written = [];
    this.callbacks.onStopped?.(this.committed, this.name, error);
  }
}
