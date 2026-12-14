import { describe, it, expect } from "vitest";
import { RingBuffer } from "../src/core/ring";
import type { Chunk } from "../src/core/types";

const c = (seq: number, text: string): Chunk => ({
  seq,
  ts: 1000 + seq,
  dir: "out",
  source: "device",
  data: new TextEncoder().encode(text),
});

describe("RingBuffer", () => {
  it("返回空页且 cursor 不变（已读完）", () => {
    const r = new RingBuffer(1024);
    r.push(c(1, "a"));
    const p = r.read(1, 1024);
    expect(p.chunks).toEqual([]);
    expect(p.cursor).toBe(1);
    expect(p.more).toBe(false);
  });

  it("按 cursor 返回新增 chunk 并前移 cursor", () => {
    const r = new RingBuffer(1024);
    r.push(c(1, "a"));
    r.push(c(2, "b"));
    const p = r.read(0, 1024);
    expect(p.chunks.map((x) => x.seq)).toEqual([1, 2]);
    expect(p.cursor).toBe(2);
  });

  it("超过容量淘汰最旧并报告 dropped 区间", () => {
    const r = new RingBuffer(4);
    r.push(c(1, "aa"));
    r.push(c(2, "bb"));
    r.push(c(3, "cc"));
    const p = r.read(0, 1024);
    expect(p.dropped).toEqual({ from: 1, to: 2 });
    expect(p.chunks.map((x) => x.seq)).toEqual([2, 3]);
    expect(p.cursor).toBe(3);
  });

  it("maxBytes 截断并置 more", () => {
    const r = new RingBuffer(1024);
    r.push(c(1, "aa"));
    r.push(c(2, "bb"));
    const p = r.read(0, 2);
    expect(p.chunks.map((x) => x.seq)).toEqual([1]);
    expect(p.more).toBe(true);
    expect(p.cursor).toBe(1);
  });

  it("单 chunk 超 maxBytes 时切开并保留续读游标", () => {
    const r = new RingBuffer(1024);
    r.push(c(1, "abcdef"));
    const p = r.read(0, 2);
    expect(p.chunks[0]!.data.length).toBe(2);
    expect(p.more).toBe(true);
    const p2 = r.read(p.cursor, 2);
    expect(new TextDecoder().decode(p2.chunks[0]!.data)).toBe("cd");
  });
});
