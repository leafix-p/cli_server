import type { Chunk, Cursor, ReadPage } from "./types";

function parseCursor(c: Cursor): { seq: number; offset: number } {
  if (typeof c === "number") return { seq: c, offset: 0 };
  const [s, o] = c.split(".");
  return { seq: Number(s), offset: Number(o ?? 0) };
}

export class RingBuffer {
  private chunks: Chunk[] = [];
  private _bytes = 0;
  private _lastSeq = 0;
  private _evictedCount = 0;
  private _firstEvictedSeq: number | null = null;
  private _firstEvictedOutSeq: number | null = null;

  constructor(
    private readonly maxBytes: number,
    initialLastSeq = 0,
  ) {
    this._lastSeq = initialLastSeq;
  }

  push(chunk: Chunk): void {
    this.chunks.push(chunk);
    this._bytes += chunk.data.length;
    if (chunk.seq > this._lastSeq) this._lastSeq = chunk.seq;
    // 至少保留一个 chunk，避免容量小于单 chunk 时清空整个缓冲
    while (this._bytes > this.maxBytes && this.chunks.length > 1) {
      const evicted = this.chunks.shift()!;
      this._bytes -= evicted.data.length;
      this._evictedCount += 1;
      if (this._firstEvictedSeq === null) this._firstEvictedSeq = evicted.seq;
      if (evicted.dir === "out" && this._firstEvictedOutSeq === null) {
        this._firstEvictedOutSeq = evicted.seq;
      }
    }
  }

  get headSeq(): number {
    return this.chunks.length > 0 ? this.chunks[0]!.seq : this._lastSeq + 1;
  }

  get lastSeq(): number {
    return this._lastSeq;
  }

  get bytes(): number {
    return this._bytes;
  }

  /** 累计被淘汰的 chunk 数（只增，不随清空/重绑回退）。 */
  get evictedCount(): number {
    return this._evictedCount;
  }

  /** 第一个被淘汰的 chunk 的 seq；从未淘汰为 null。 */
  get firstEvictedSeq(): number | null {
    return this._firstEvictedSeq;
  }

  /** 第一个被淘汰的 out chunk 的 seq；只淘汰过 in/sys 时仍为 null。 */
  get firstEvictedOutSeq(): number | null {
    return this._firstEvictedOutSeq;
  }

  /** 当前仍保留在 ring 中的 chunk（按 seq 升序的只读快照）。 */
  snapshot(): Chunk[] {
    return this.chunks.slice();
  }

  read(cursor: Cursor, maxBytes: number, opts: { split?: boolean } = {}): ReadPage {
    const split = opts.split !== false;
    const { seq: cSeq, offset: cOff } = parseCursor(cursor);
    const head = this.headSeq;
    let dropped: { from: number; to: number } | null = null;
    let startSeq = cSeq + 1;
    let startOff = 0;

    if (cOff > 0) {
      const idx = this.chunks.findIndex((c) => c.seq === cSeq);
      if (idx >= 0) {
        startSeq = cSeq;
        startOff = cOff;
      } else {
        dropped = { from: cSeq + 1, to: head };
        startSeq = head;
      }
    } else if (startSeq < head) {
      dropped = { from: startSeq, to: head };
      startSeq = head;
    }

    const out: Chunk[] = [];
    let used = 0;
    let lastCursor: Cursor = cursor;
    let more = false;

    for (let i = 0; i < this.chunks.length; i++) {
      const ch = this.chunks[i]!;
      if (ch.seq < startSeq) continue;
      const off = ch.seq === startSeq ? startOff : 0;
      const remaining = ch.data.length - off;
      if (remaining <= 0) continue;

      let take = Math.min(remaining, maxBytes - used);
      if (take <= 0) {
        more = true;
        break;
      }
      if (!split && take < remaining) {
        // API 层绝不切断 chunk：首个 chunk 超限时整块返回，避免切坏多字节字符
        if (out.length === 0) {
          take = remaining;
        } else {
          more = true;
          break;
        }
      }
      const data =
        off === 0 && take === ch.data.length
          ? ch.data
          : ch.data.subarray(off, off + take);
      out.push({ ...ch, data });
      used += take;

      const consumedTo = off + take;
      if (consumedTo < ch.data.length) {
        lastCursor = `${ch.seq}.${consumedTo}`;
        more = true;
        break;
      }
      lastCursor = ch.seq;
      if (used >= maxBytes) {
        if (i < this.chunks.length - 1) more = true;
        break;
      }
    }

    if (out.length === 0 && dropped === null) lastCursor = cursor;
    return { chunks: out, cursor: lastCursor, dropped, more };
  }
}
