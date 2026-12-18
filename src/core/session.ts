import { StreamingDecoder } from "./decoder";
import { LineGuard } from "./locks";
import { RingBuffer } from "./ring";
import type { Chunk, Direction, Encoding, ReadPage, SessionState, Source } from "./types";

export interface SessionOptions {
  id: string;
  kind: "serial" | "shell";
  name?: string;
  params: Record<string, unknown>;
  createdBy: "operator" | "agent";
  ringBytes: number;
  startSeq?: number;
  encoding?: Encoding;
  createdAt?: number;
  createdByActor?: string;
  createdByConnectionId?: string | null;
}

export type StateChangeListener = (
  next: SessionState,
  prev: SessionState,
  actor: string | null,
) => void;

export class Session {
  readonly id: string;
  readonly kind: "serial" | "shell";
  name?: string;
  readonly createdBy: "operator" | "agent";
  readonly createdAt: number;
  readonly createdByActor: string;
  readonly createdByConnectionId: string | null;
  /** 最近一次任意 dir chunk 的 ts；初始等于 createdAt。读取/租约操作不会更新。 */
  lastActivityAt: number;
  /** 最近一次 dir === "out" chunk 的 ts；初始 null。 */
  lastOutputAt: number | null = null;
  readonly lineGuard = new LineGuard();
  params: Record<string, unknown>;
  state: SessionState = "starting";

  private readonly ring: RingBuffer;
  private readonly decoder: StreamingDecoder;
  private readonly listeners = new Set<(c: Chunk) => void>();
  private readonly stateListeners = new Set<StateChangeListener>();

  constructor(opts: SessionOptions) {
    this.id = opts.id;
    this.kind = opts.kind;
    this.name = opts.name;
    this.createdBy = opts.createdBy;
    this.params = opts.params;
    this.ring = new RingBuffer(opts.ringBytes, opts.startSeq ?? 0);
    this.decoder = new StreamingDecoder(opts.encoding ?? "utf8");
    this.createdAt = opts.createdAt ?? Date.now();
    this.createdByActor =
      opts.createdByActor ?? (opts.createdBy === "operator" ? "static:operator" : "static:agent");
    this.createdByConnectionId = opts.createdByConnectionId ?? null;
    this.lastActivityAt = this.createdAt;
  }

  get head(): number {
    return this.ring.headSeq;
  }

  get next(): number {
    return this.ring.lastSeq + 1;
  }

  get lastSeq(): number {
    return this.ring.lastSeq;
  }

  /** 第一个被淘汰的 chunk seq（从未淘汰为 null）。 */
  get firstEvictedSeq(): number | null {
    return this.ring.firstEvictedSeq;
  }

  /** 第一个被淘汰的 out chunk seq（从未淘汰过 out 为 null）。 */
  get firstEvictedOutSeq(): number | null {
    return this.ring.firstEvictedOutSeq;
  }

  get evictedCount(): number {
    return this.ring.evictedCount;
  }

  /** 当前 ring 中仍保留的全部 chunk（升序只读快照）。 */
  retainedChunks(): Chunk[] {
    return this.ring.snapshot();
  }

  /**
   * 启动恢复时把 journal 中保留的历史 chunk 载入 ring：保留原 seq/ts/dir/source，
   * 同时让解码器接续状态，后续新输出不会因跨 chunk 多字节字符而乱码。
   */
  restoreHistory(chunks: Iterable<Chunk>): void {
    for (const chunk of chunks) {
      const data = chunk.data instanceof Uint8Array ? chunk.data : new Uint8Array(chunk.data);
      let text = chunk.text;
      if (chunk.dir === "out") {
        const decoded = this.decoder.feed(data);
        if (text === undefined) text = decoded.text;
      } else if (text === undefined) {
        text = new TextDecoder("utf-8").decode(data);
      }
      this.ring.push({ ...chunk, data, text });
      const ts = typeof chunk.ts === "number" ? chunk.ts : this.lastActivityAt;
      if (ts > this.lastActivityAt) this.lastActivityAt = ts;
      if (chunk.dir === "out" && (this.lastOutputAt === null || ts > this.lastOutputAt)) this.lastOutputAt = ts;
    }
  }

  appendOut(bytes: Uint8Array, source: Source): Chunk {
    return this.append("out", bytes, source);
  }

  appendIn(bytes: Uint8Array, source: Source): Chunk {
    return this.append("in", bytes, source);
  }

  appendSys(event: string, detail?: unknown): Chunk {
    const data = new TextEncoder().encode(JSON.stringify({ event, detail }));
    return this.append("sys", data, "system");
  }

  private append(dir: Direction, bytes: Uint8Array, source: Source): Chunk {
    let text: string | undefined;
    let binary: boolean | undefined;
    if (dir === "out") {
      // 解码在写入时完成一次：跨 chunk 的多字节字符不会断，读接口也不再重复解码
      const decoded = this.decoder.feed(bytes);
      text = decoded.text;
      binary = decoded.binary;
    } else {
      text = new TextDecoder("utf-8").decode(bytes);
      binary = false;
    }
    const ts = Date.now();
    const chunk: Chunk = {
      seq: this.ring.lastSeq + 1,
      ts,
      dir,
      source,
      data: bytes,
      text,
      binary,
    };
    this.lastActivityAt = ts;
    if (dir === "out") this.lastOutputAt = ts;
    this.ring.push(chunk);
    for (const fn of [...this.listeners]) {
      try {
        fn(chunk);
      } catch (err) {
        // 订阅者异常不能打断数据写入，也不能沿 onData 冒泡成 uncaughtException 杀死进程。
        console.error(`[session ${this.id}] subscriber error: ${(err as Error)?.stack ?? err}`);
      }
    }
    return chunk;
  }

  read0(cursor: number | string, maxBytes: number, opts: { split?: boolean } = {}): ReadPage {
    return this.ring.read(cursor, maxBytes, opts);
  }

  subscribe(fn: (c: Chunk) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** 监听真实的状态变化（新值 !== 旧值）；返回取消订阅函数。 */
  onStateChange(fn: StateChangeListener): () => void {
    this.stateListeners.add(fn);
    return () => {
      this.stateListeners.delete(fn);
    };
  }

  /**
   * 设置状态。actor 表示请求触发者（进程退出/适配器系统触发传 null/省略）；
   * 只有实际变化时才通知状态监听者。
   */
  setState(s: SessionState, actor: string | null = null): void {
    if (this.state === s) return;
    const prev = this.state;
    this.state = s;
    for (const fn of [...this.stateListeners]) fn(s, prev, actor);
  }

  close(actor: string | null = null): void {
    this.setState("closed", actor);
    this.listeners.clear();
  }
}
