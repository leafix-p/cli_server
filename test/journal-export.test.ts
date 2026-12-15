import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Journal } from "../src/core/journal";
import type { Chunk } from "../src/core/types";

const dirs: string[] = [];

function newJournal(): Journal {
  const dir = mkdtempSync(path.join(tmpdir(), "ttyhub-journal-"));
  dirs.push(dir);
  return new Journal(dir, "s1");
}

function chunk(seq: number, dir: "out" | "in" | "sys", text: string): Chunk {
  return {
    seq,
    ts: 1700000000000 + seq,
    dir,
    source: dir === "out" ? "device" : dir === "in" ? "human" : "system",
    data: Buffer.from(text, "utf8"),
  } as Chunk;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("journal 导出", () => {
  it("只吐 out 方向的内容，顺序不变", async () => {
    const journal = newJournal();
    journal.append(chunk(1, "sys", '{"event":"connected"}'));
    journal.append(chunk(2, "out", "hello "));
    journal.append(chunk(3, "in", "ls\n"));
    journal.append(chunk(4, "out", "world"));

    const parts: string[] = [];
    for await (const text of journal.outText()) parts.push(text);

    expect(parts.join("")).toBe("hello world");
  });

  it("中文和跨 chunk 的文本不丢字节", async () => {
    const journal = newJournal();
    journal.append(chunk(1, "out", "串口"));
    journal.append(chunk(2, "out", "调试"));

    const parts: string[] = [];
    for await (const text of journal.outText()) parts.push(text);

    expect(parts.join("")).toBe("串口调试");
  });

  it("没有内容时返回空", async () => {
    const journal = newJournal();
    const parts: string[] = [];
    for await (const text of journal.outText()) parts.push(text);
    expect(parts).toEqual([]);
  });
});
