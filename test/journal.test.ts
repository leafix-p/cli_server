import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Journal, SessionMetaStore } from "../src/core/journal";
import { Session } from "../src/core/session";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "ttyhub-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const chunk = (seq: number, text = "x"): any => ({
  seq,
  ts: 1000 + seq,
  dir: "out",
  source: "device",
  data: new TextEncoder().encode(text),
});

describe("Journal", () => {
  it("落盘后可按 sinceSeq 分页查询", async () => {
    const j = new Journal(dir, "s1");
    for (let i = 1; i <= 100; i++) j.append(chunk(i, `line${i}\n`));
    await j.flush();
    const rows = await j.query(41, 10);
    expect(rows.map((r) => r.seq)).toEqual([41, 42, 43, 44, 45, 46, 47, 48, 49, 50]);
  });

  it("每行都带 seq，供跨重连续接", async () => {
    const j = new Journal(dir, "s1");
    j.append(chunk(7, "hello"));
    await j.flush();
    const raw = readFileSync(j.path, "utf8").trim();
    expect(JSON.parse(raw).seq).toBe(7);
  });

  it("grep 过滤", async () => {
    const j = new Journal(dir, "s1");
    j.append(chunk(1, "boot ok\n"));
    j.append(chunk(2, "panic here\n"));
    await j.flush();
    const rows = await j.query(1, 10, "panic");
    expect(rows.length).toBe(1);
    expect(rows[0]!.seq).toBe(2);
  });

  it("高流量下 append 不阻塞，读路径仍然很快", async () => {
    const s = new Session({ id: "a", kind: "serial", params: {}, createdBy: "operator", ringBytes: 128 * 1024 });
    const j = new Journal(dir, "s1");
    const enc = new TextEncoder();
    const t0 = Date.now();
    for (let i = 0; i < 2000; i++) {
      const c = s.appendOut(enc.encode("0123456789\n"), "device");
      j.append(c);
    }
    const appendMs = Date.now() - t0;
    const t1 = Date.now();
    s.read0(0, 4096, { split: false });
    const readMs = Date.now() - t1;
    expect(readMs).toBeLessThan(50);
    await j.flush();
    const rows = await j.query(1, 5000);
    expect(rows.length).toBe(2000);
    expect(appendMs).toBeLessThan(2000);
  });

  it("flush 后文件存在且行数正确", async () => {
    const j = new Journal(dir, "s1");
    j.append(chunk(1));
    j.append(chunk(2));
    expect(existsSync(j.path)).toBe(false);
    await j.flush();
    expect(existsSync(j.path)).toBe(true);
    const lines = readFileSync(j.path, "utf8").trim().split("\n");
    expect(lines.length).toBe(2);
  });

  it("后台 flush 失败只记录错误，不产生未处理异常", async () => {
    const j = new Journal(dir, "s-fail");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 把数据目录替换成同名文件，让后续 appendFile 失败
      rmSync(dir, { recursive: true, force: true });
      writeFileSync(dir, "not a directory", "utf8");
      j.append(chunk(1));
      const deadline = Date.now() + 1500;
      while (!spy.mock.calls.some((call) => String(call[0]).includes("flush failed")) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(spy.mock.calls.some((call) => String(call[0]).includes("flush failed"))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("超过 maxBytes 轮转为 .1，query/outText/readTail 覆盖备份与当前文件", async () => {
    const probe = new Journal(dir, "probe");
    probe.append(chunk(1, "line1\n"));
    await probe.flush();
    const lineBytes = Buffer.byteLength(readFileSync(probe.path, "utf8"), "utf8");
    const j = new Journal(dir, "s-rot", { maxBytes: lineBytes * 2 + Math.ceil(lineBytes / 2) });
    for (let i = 1; i <= 4; i++) {
      j.append(chunk(i, `line${i}\n`));
      await j.flush();
    }
    expect(existsSync(`${j.path}.1`)).toBe(true);
    const rows = await j.query(1, 100);
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    const parts: string[] = [];
    for await (const text of j.outText()) parts.push(text);
    expect(parts.join("")).toBe("line1\nline2\nline3\nline4\n");
    const tail = await j.readTail(1024 * 1024);
    expect(tail.chunks.map((c) => c.seq)).toEqual([1, 2, 3, 4]);
    expect(tail.lastSeq).toBe(4);
  });

  it("flush 失败时保留缓冲，后续 flush 重试可完整落盘", async () => {
    const j = new Journal(dir, "s-retry");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const journalDir = path.dirname(j.path);
      rmSync(dir, { recursive: true, force: true });
      writeFileSync(dir, "not a directory", "utf8");
      j.append(chunk(5, "retry-line\n"));
      await expect(j.flush()).rejects.toThrow();
      // 恢复可写目录后再次 flush，之前失败批次应完整写入
      rmSync(dir, { force: true });
      mkdirSync(journalDir, { recursive: true });
      await j.flush();
      expect(existsSync(j.path)).toBe(true);
      expect(readFileSync(j.path, "utf8")).toContain(Buffer.from("retry-line\n").toString("base64"));
    } finally {
      spy.mockRestore();
    }
  });
});

describe("SessionMetaStore", () => {
  it("保存并读回 lastSeq，用于重启续接", async () => {
    const store = new SessionMetaStore(dir);
    await store.save({
      a: { id: "a", kind: "shell", params: {}, createdBy: "operator", lastSeq: 100, state: "closed" },
    });
    const loaded = await store.load();
    expect(loaded.a!.lastSeq).toBe(100);

    const s = new Session({
      id: "a",
      kind: "shell",
      params: {},
      createdBy: "operator",
      ringBytes: 1024,
      startSeq: loaded.a!.lastSeq,
    });
    expect(s.next).toBe(101);
  });
});
