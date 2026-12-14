import { AppError } from "./errors";

interface Lease {
  owner: string;
  expiresAt: number;
}

export class LockManager {
  private tails = new Map<string, Promise<unknown>>();
  private leases = new Map<string, Lease>();

  /** 同一 key 的写入动作串行执行；不同 key 互不影响。 */
  async withWriteLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(
      key,
      prev.then(
        () => gate,
        () => gate,
      ),
    );
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async acquireLease(key: string, owner: string, ttlMs: number): Promise<() => void> {
    const cur = this.leases.get(key);
    if (cur && cur.expiresAt > Date.now() && cur.owner !== owner) {
      throw new AppError("LEASE_HELD", `held by ${cur.owner}`, {
        holder: cur.owner,
        expiresAt: cur.expiresAt,
      });
    }
    const rec: Lease = { owner, expiresAt: Date.now() + ttlMs };
    this.leases.set(key, rec);
    return () => {
      if (this.leases.get(key) === rec) this.leases.delete(key);
    };
  }

  /** exclusive-lease 等待期间由服务端周期调用，避免长等待导致租约过期。 */
  renewLease(key: string, owner: string, ttlMs: number): void {
    const cur = this.leases.get(key);
    if (cur && cur.owner === owner) cur.expiresAt = Date.now() + ttlMs;
  }
}

export class LineGuard {
  private state: { open: boolean; lastSource: "human" | "agent"; lastTs: number } = {
    open: false,
    lastSource: "human",
    lastTs: 0,
  };

  noteHumanChar(now = Date.now()): void {
    this.state = { open: true, lastSource: "human", lastTs: now };
  }

  noteHumanEnter(): void {
    this.state = { open: false, lastSource: "human", lastTs: Date.now() };
  }

  noteAgentWrite(): void {
    this.state = { open: false, lastSource: "agent", lastTs: Date.now() };
  }

  /** 返回需要先注入的收尾字节；null 表示无需处理。 */
  beforeWrite(source: "human" | "agent", mode: "line" | "raw"): Uint8Array | null {
    if (mode === "raw") return null;
    if (!this.state.open) return null;
    if (this.state.lastSource === "agent") return null;
    return new Uint8Array([0x0d]);
  }

  isHumanTyping(windowMs = 500, now = Date.now()): boolean {
    return this.state.open && now - this.state.lastTs < windowMs;
  }
}
