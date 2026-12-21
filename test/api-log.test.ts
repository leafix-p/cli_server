import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import { Journal } from "../src/core/journal";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "ttyhub-log-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const H = { authorization: "Bearer op" };
const cfg = { tokens: { operator: "op", agent: "ag", viewer: "vw" }, dataDir: "" } as any;

describe("GET /log", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    cfg.dataDir = dir;
    const registry = new SessionRegistry({ ringBytes: 1024, maxSessions: 4, ringBytesTotal: 1024 * 1024 });
    app = buildApp({ config: cfg, registry });
    await app.ready();
  });

  it("按 sinceSeq 返回历史并支持 grep", async () => {
    const j = new Journal(dir, "abc123");
    j.append({ seq: 1, ts: 1, dir: "out", source: "device", data: new TextEncoder().encode("boot\n") } as any);
    j.append({ seq: 2, ts: 2, dir: "out", source: "device", data: new TextEncoder().encode("panic\n") } as any);
    await j.flush();

    const all = await app.inject({ method: "GET", url: "/api/v1/sessions/abc123/log?sinceSeq=1", headers: H });
    expect(all.statusCode).toBe(200);
    expect(all.json().chunks.map((c: any) => c.seq)).toEqual([1, 2]);

    const filtered = await app.inject({
      method: "GET",
      url: "/api/v1/sessions/abc123/log?sinceSeq=1&grep=panic",
      headers: H,
    });
    expect(filtered.json().chunks.map((c: any) => c.seq)).toEqual([2]);
  });

  it("非法会话 id 返回 400", async () => {
    const r = await app.inject({ method: "GET", url: "/api/v1/sessions/../evil/log", headers: H });
    expect([400, 404]).toContain(r.statusCode);
  });

  it("查询不存在的日志不会创建数据目录（viewer 也一样）", async () => {
    const ghost = "ghost123";
    for (const headers of [H, { authorization: "Bearer vw" }]) {
      const r = await app.inject({ method: "GET", url: `/api/v1/sessions/${ghost}/log?sinceSeq=1`, headers });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ chunks: [] });
    }
    expect(existsSync(path.join(dir, "sessions", ghost))).toBe(false);
  });

  it("活跃会话日志查询会先 flush 最新缓冲", async () => {
    // 通过默认 DefaultSessionService 注册一个会话，并写入 journal 缓冲后立即查询
    const reg = new SessionRegistry({ ringBytes: 1024, maxSessions: 4, ringBytesTotal: 1024 * 1024 });
    const app2 = buildApp({ config: cfg, registry: reg });
    await app2.ready();
    try {
      const created = await app2.inject({
        method: "POST",
        url: "/api/v1/sessions",
        headers: H,
        payload: { kind: "shell", shell: process.platform === "win32" ? "cmd" : "bash", name: "log-flush" },
      });
      expect(created.statusCode).toBe(201);
      const id = created.json().id as string;
      await app2.inject({
        method: "POST",
        url: `/api/v1/sessions/${id}/write`,
        headers: H,
        payload: { data: "echo LOG-FLUSH-MARKER", mode: "line", waitFor: { silence: 800 }, timeoutMs: 8000 },
      });
      const log = await app2.inject({ method: "GET", url: `/api/v1/sessions/${id}/log?sinceSeq=1&limit=10000`, headers: H });
      expect(log.statusCode).toBe(200);
      const text = (log.json().chunks as any[]).map((c) => c.text).join("");
      expect(text).toContain("LOG-FLUSH-MARKER");
      await app2.inject({ method: "DELETE", url: `/api/v1/sessions/${id}`, headers: H });
    } finally {
      await app2.close();
    }
  });
});
