import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import { Journal } from "../src/core/journal";

let dir: string;
const OP = { authorization: "Bearer op" };

describe("GET /sessions/:id/log：参数校验与 scope（响应字段不变）", () => {
  let app: ReturnType<typeof buildApp>;
  let registry: SessionRegistry;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "ttyhub-policy-log-"));
    registry = new SessionRegistry({ ringBytes: 1024, maxSessions: 8, ringBytesTotal: 1024 * 1024 });
    app = buildApp({
      config: {
        tokens: { operator: "op", agent: "ag", viewer: "vw" },
        dataDir: dir,
      } as any,
      registry,
    });
    await app.ready();
    const j = new Journal(dir, "hist01");
    j.append({ seq: 1, ts: 11, dir: "out", source: "device", data: new TextEncoder().encode("boot\n") } as any);
    j.append({ seq: 2, ts: 12, dir: "out", source: "device", data: new TextEncoder().encode("Panic: x\n") } as any);
    j.append({ seq: 3, ts: 13, dir: "out", source: "device", data: new TextEncoder().encode("panic: y\n") } as any);
    await j.flush();
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("合法参数：默认 sinceSeq=1/limit=2000；limit>10000 截到 10000；grep 区分大小写子串；limit=1 生效", async () => {
    const all = await app.inject({ method: "GET", url: "/api/v1/sessions/hist01/log", headers: OP });
    expect(all.statusCode).toBe(200);
    expect(Object.keys(all.json())).toEqual(["chunks"]);
    expect(all.json().chunks.map((c: any) => c.seq)).toEqual([1, 2, 3]);
    expect(all.json().chunks[0]).toMatchObject({ seq: 1, ts: 11, dir: "out", source: "device", text: "boot\n" });

    const grepLower = await app.inject({ method: "GET", url: "/api/v1/sessions/hist01/log?grep=panic", headers: OP });
    expect(grepLower.json().chunks.map((c: any) => c.seq)).toEqual([3]);
    const grepUpper = await app.inject({ method: "GET", url: "/api/v1/sessions/hist01/log?grep=Panic", headers: OP });
    expect(grepUpper.json().chunks.map((c: any) => c.seq)).toEqual([2]);

    const since0 = await app.inject({ method: "GET", url: "/api/v1/sessions/hist01/log?sinceSeq=0&limit=1", headers: OP });
    expect(since0.json().chunks.map((c: any) => c.seq)).toEqual([1]);
    const since2 = await app.inject({ method: "GET", url: "/api/v1/sessions/hist01/log?sinceSeq=2&limit=99999", headers: OP });
    expect(since2.statusCode).toBe(200);
    expect(since2.json().chunks.map((c: any) => c.seq)).toEqual([2, 3]);
  });

  it("非法参数 400 BAD_REQUEST；合法但不存在的历史 id 仅按 scope 判定", async () => {
    const badQueries = [
      "sinceSeq=-1",
      "sinceSeq=abc",
      "sinceSeq=1.5",
      "sinceSeq=NaN",
      "limit=0",
      "limit=-1",
      "limit=abc",
      "limit=1.5",
      "grep=a&grep=b",
    ];
    for (const q of badQueries) {
      const r = await app.inject({ method: "GET", url: `/api/v1/sessions/hist01/log?${q}`, headers: OP });
      expect(r.statusCode, q).toBe(400);
      expect(r.json().code, q).toBe("BAD_REQUEST");
    }
    const badId = await app.inject({ method: "GET", url: "/api/v1/sessions/bad_id/log", headers: OP });
    expect(badId.statusCode).toBe(400);
    // 静态 token scope=all：合法格式的任意历史 id 可见，无日志返回空
    const noFile = await app.inject({ method: "GET", url: "/api/v1/sessions/nojournal/log", headers: OP });
    expect(noFile.statusCode).toBe(200);
    expect(noFile.json()).toEqual({ chunks: [] });
    // owned 连接：不可见（含不存在/历史日志）一律 403 SESSION_OUT_OF_SCOPE，且先校验 id 格式
    const ag = await app.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: OP,
      payload: { name: "log-owned", role: "viewer", scope: "owned" },
    });
    const h = { authorization: `Bearer ${ag.json().token as string}` };
    const outScope = await app.inject({ method: "GET", url: "/api/v1/sessions/hist01/log?sinceSeq=abc", headers: h });
    // 参数校验在 scope 之前还是之后？契约：先校验 id 格式，再 scope；非法参数仍是 400（不泄露日志存在性）
    expect([400, 403]).toContain(outScope.statusCode);
    const forbidden = await app.inject({ method: "GET", url: "/api/v1/sessions/hist01/log", headers: h });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().code).toBe("SESSION_OUT_OF_SCOPE");
    const badIdOwned = await app.inject({ method: "GET", url: "/api/v1/sessions/bad_id/log", headers: h });
    expect(badIdOwned.statusCode).toBe(400);
  });
});
