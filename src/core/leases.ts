import { AppError } from "./errors";
import type { Role } from "./types";

export const LEASE_TTL_DEFAULT_MS = 30000;
export const LEASE_TTL_MIN_MS = 5000;
export const LEASE_TTL_MAX_MS = 300000;
export const LEASE_RENEW_INTERVAL_MS = 1000;

export interface LeaseRecord {
  sessionId: string;
  owner: string;
  role: Role;
  ttlMs: number;
  claimedAt: number;
  expiresAt: number;
}

export interface LeaseReleaseResult {
  released: boolean;
  /** 被释放租约的原持有者 actor（无租约为 null）。REST 响应字段名为 releasedOwner。 */
  previousOwner: string | null;
}

function validateTtl(ttlMs: number | undefined): void {
  if (ttlMs === undefined) return;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < LEASE_TTL_MIN_MS || ttlMs > LEASE_TTL_MAX_MS) {
    throw new AppError(
      "BAD_REQUEST",
      `ttlMs must be an integer between ${LEASE_TTL_MIN_MS} and ${LEASE_TTL_MAX_MS}`,
    );
  }
}

/**
 * 会话级互斥租约：按 sessionId 唯一，进程内存储，默认每个会话最多一个活跃持有者。
 * 过期惰性判定（注入时钟 now >= expiresAt），不设置定时器、不产生过期事件。
 */
export class LeaseManager {
  private readonly leases = new Map<string, LeaseRecord>();
  private readonly now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
  }

  private activeAt(sessionId: string, now: number): LeaseRecord | null {
    const cur = this.leases.get(sessionId);
    if (!cur) return null;
    if (now >= cur.expiresAt) {
      this.leases.delete(sessionId);
      return null;
    }
    return cur;
  }

  private active(sessionId: string): LeaseRecord | null {
    return this.activeAt(sessionId, this.now());
  }

  private static copy(rec: LeaseRecord): LeaseRecord {
    return { ...rec };
  }

  claim(sessionId: string, actor: string, role: Role, ttlMs?: number): LeaseRecord {
    validateTtl(ttlMs);
    const now = this.now();
    const cur = this.activeAt(sessionId, now);
    if (cur && cur.owner !== actor) {
      throw new AppError("LEASE_HELD", `lease held by ${cur.owner}`, {
        holder: cur.owner,
        expiresAt: cur.expiresAt,
      });
    }
    if (cur) {
      // 同 owner 对 active 租约再次 claim：只延长，不重置 claimedAt。
      const ttl = ttlMs ?? cur.ttlMs;
      cur.ttlMs = ttl;
      cur.role = role;
      cur.expiresAt = now + ttl;
      return LeaseManager.copy(cur);
    }
    const ttl = ttlMs ?? LEASE_TTL_DEFAULT_MS;
    const rec: LeaseRecord = {
      sessionId,
      owner: actor,
      role,
      ttlMs: ttl,
      claimedAt: now,
      expiresAt: now + ttl,
    };
    this.leases.set(sessionId, rec);
    return LeaseManager.copy(rec);
  }

  renew(sessionId: string, actor: string, ttlMs?: number): LeaseRecord {
    validateTtl(ttlMs);
    const now = this.now();
    const cur = this.activeAt(sessionId, now);
    if (!cur) {
      throw new AppError("LEASE_NOT_HELD", "no active lease", { sessionId });
    }
    if (cur.owner !== actor) {
      throw new AppError("LEASE_HELD", `lease held by ${cur.owner}`, {
        holder: cur.owner,
        expiresAt: cur.expiresAt,
      });
    }
    const ttl = ttlMs ?? cur.ttlMs;
    cur.ttlMs = ttl;
    cur.expiresAt = now + ttl;
    return LeaseManager.copy(cur);
  }

  release(sessionId: string, actor: string, opts: { force?: boolean } = {}): LeaseReleaseResult {
    const cur = this.active(sessionId);
    if (!cur) {
      return { released: false, previousOwner: null };
    }
    if (cur.owner !== actor && opts.force !== true) {
      throw new AppError("LEASE_HELD", `lease held by ${cur.owner}`, {
        holder: cur.owner,
        expiresAt: cur.expiresAt,
      });
    }
    this.leases.delete(sessionId);
    const owner = cur.owner;
    return { released: true, previousOwner: owner };
  }

  status(sessionId: string): LeaseRecord | null {
    const cur = this.active(sessionId);
    return cur ? LeaseManager.copy(cur) : null;
  }

  /** exclusive-lease 门禁用：自己有活跃租约返回副本；无/过期 LEASE_REQUIRED；他人持有 LEASE_HELD。 */
  requireHolder(sessionId: string, actor: string): LeaseRecord {
    const cur = this.active(sessionId);
    if (!cur) {
      throw new AppError("LEASE_REQUIRED", "exclusive-lease session requires an active lease", {
        sessionId,
        policy: "exclusive-lease",
      });
    }
    if (cur.owner !== actor) {
      throw new AppError("LEASE_HELD", `lease held by ${cur.owner}`, {
        holder: cur.owner,
        expiresAt: cur.expiresAt,
      });
    }
    return LeaseManager.copy(cur);
  }

  /**
   * 仅当当前 active 且 owner === actor 时延长到 now + 现有 ttlMs；
   * 绝不重新创建已过期/被释放/被抢走的租约。
   */
  extendIfOwner(sessionId: string, actor: string): LeaseRecord | null {
    const now = this.now();
    const cur = this.activeAt(sessionId, now);
    if (!cur || cur.owner !== actor) return null;
    cur.expiresAt = now + cur.ttlMs;
    return LeaseManager.copy(cur);
  }

  /**
   * 写入（含 waitFor 等待）期间每 LEASE_RENEW_INTERVAL_MS 为当前 owner 续租一次；
   * 进入时不是 owner 则不创建定时器；全程 finally 清理，不自动释放显式租约。
   */
  async withRenewal<T>(sessionId: string, actor: string, fn: () => Promise<T>): Promise<T> {
    const owned = this.status(sessionId)?.owner === actor;
    if (!owned) return fn();
    const timer = setInterval(() => {
      this.extendIfOwner(sessionId, actor);
    }, LEASE_RENEW_INTERVAL_MS);
    (timer as { unref?: () => void }).unref?.();
    try {
      return await fn();
    } finally {
      clearInterval(timer);
    }
  }

  /** 会话销毁时清理租约（无活跃租约也清掉可能的过期残留）。 */
  remove(sessionId: string): void {
    this.leases.delete(sessionId);
  }
}
