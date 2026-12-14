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
}

export class Session {
  readonly id: string;
  readonly kind: "serial" | "shell";
  readonly name?: string;
  readonly createdBy: "operator" | "agent";
  readonly lineGuard = new LineGuard();
  params: Record<string, unknown>;
  state: SessionState = "starting";

  private readonly ring: RingBuffer;
  private readonly decoder: StreamingDecoder;
  private readonly listeners = new Set<(c: Chunk) => void>();

  constructor(opts: SessionOptions) {
    this.id = opts.id;
    this.kind = opts.kind;
    this.name = opts.name;
    this.createdBy = opts.createdBy;
    this.params = opts.params;
    this.ring = new RingBuffer(opts.ringBytes, opts.startSeq ?? 0);
    this.decoder = new StreamingDecoder(opts.encoding ?? "utf8");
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
    const chunk: Chunk = {
      seq: this.ring.lastSeq + 1,
      ts: Date.now(),
      dir,
      source,
      data: bytes,
      text,
      binary,
    };
    this.ring.push(chunk);
    for (const fn of this.listeners) fn(chunk);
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

  setState(s: SessionState): void {
    this.state = s;
  }

  close(): void {
    this.setState("closed");
    this.listeners.clear();
  }
}
