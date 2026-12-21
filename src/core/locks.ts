export class LockManager {
  private tails = new Map<string, Promise<unknown>>();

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
}
