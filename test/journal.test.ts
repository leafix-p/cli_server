import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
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
