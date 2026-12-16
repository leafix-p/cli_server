import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

const cfg = { tokens: { operator: "op", agent: "ag", viewer: "vw" } } as any;
const OP = { authorization: "Bearer op" };
const VW = { authorization: "Bearer vw" };
const enc = new TextEncoder();

function fakeService(registry: SessionRegistry): SessionService {
  let n = 0;
  return {
    async create(input) {
      const s = registry.create({
        id: `t${++n}`,
        kind: input.kind,
        name: input.name,
        params: input.params,
        createdBy: input.createdBy,
        createdByActor: input.createdByActor,
        createdByConnectionId: input.createdByConnectionId,
        deviceKey: input.deviceKey,
      });
      s.setState("running");
      return s;
    },
    async write() {},
    async signal() {},
    async close(s: Session, actor?: string | null) {
      s.close(actor ?? null);
      registry.remove(s.id);
    },
  };
}

async function makeApp(ringBytes = 4096): Promise<{ app: FastifyInstance; registry: SessionRegistry }> {
  const registry = new SessionRegistry({ ringBytes, maxSessions: 16, ringBytesTotal: 64 * 1024 * 1024 });
  const app = buildApp({ config: cfg, registry, sessions: fakeService(registry) });
  await app.ready();
  return { app, registry };
}

async function createSession(app: FastifyInstance, headers: Record<string, string> = OP): Promise<Session> {
  const r = await app.inject({ method: "POST", url: "/api/v1/sessions", headers, payload: { kind: "shell" } });
  expect(r.statusCode).toBe(201);
  return (await getRegistrySession(app, r.json().id))!;
}

// 测试里统一通过 app 的 registry 引用获取会话：这里用闭包变量更简单
let currentRegistry: SessionRegistry | null = null;
async function getRegistrySession(_app: FastifyInstance, id: string): Promise<Session | undefined> {
  return currentRegistry?.get(id);
}

describe("tailLines HTTP 路由（POST/GET /sessions/:id/read）", () => {
  let app: FastifyInstance;
  let registry: SessionRegistry;

  beforeEach(async () => {
    ({ app, registry } = await makeApp());
    currentRegistry = registry;
  });

  afterEach(async () => {
    currentRegistry = null;
    await app.close();
  });

  it("POST tailLines 进入 tail 模式：同步立即返回 TailView，忽略 cursor/until/timeout/maxBytes，支持 stripAnsi", async () => {
    const s = await createSession(app);
    s.appendOut(enc.encode("\x1b[31mred\x1b[0m\n"), "process");
    s.appendOut(enc.encode("green\nblue\nprompt>"), "process");
    const t0 = Date.now();
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/read`,
      headers: OP,
      payload: {
        tailLines: 2,
        stripAnsi: true,
        cursor: 9999,
        until: { pattern: "[" }, // 普通模式会因非法正则 400；tail 忽略
        timeout: 60000,
        maxBytes: 1,
      },
    });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(r.statusCode).toBe(200);
    const j = r.json();
    expect(j.tail).toEqual({ lines: 2, returnedLines: 2, text: "blue\nprompt>", truncated: true, evicted: false });
    expect(j.chunks.map((c: any) => c.seq)).toEqual([2]);
    expect(j.chunks[0].text).toBe("blue\nprompt>");
    expect(j.chunks[0].dir).toBe("out");
    expect(j.tail.text).toBe(j.chunks.map((c: any) => c.text).join(""));
    expect(j.cursor).toBe(s.lastSeq);
    expect(j.dropped).toBeNull();
    expect(j.more).toBe(false);
    expect(j.matched).toBeNull();
    expect(j.timedOut).toBe(false);
    expect(j.state).toBe("running");

    // stripAnsi 缺省 false：返回原始 ANSI 文本
    const raw = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/read`,
      headers: OP,
      payload: { tailLines: 4 },
    });
    expect(raw.statusCode).toBe(200);
    expect(raw.json().tail.text).toBe("\x1b[31mred\x1b[0m\ngreen\nblue\nprompt>");
    expect(raw.json().tail.truncated).toBe(false);
    expect(raw.json().tail.returnedLines).toBe(4);
  });

  it("GET tailLines & stripAnsi=true 返回同一 TailView；普通 GET/POST 读取语义不变（无 tail 字段）", async () => {
    const s = await createSession(app);
    s.appendOut(enc.encode("one\n\x1b[32mtwo\x1b[0m\nthree"), "process");
    const g = await app.inject({
      method: "GET",
      url: `/api/v1/sessions/${s.id}/read?tailLines=2&stripAnsi=true&cursor=999&timeout=99999`,
      headers: OP,
    });
    expect(g.statusCode).toBe(200);
    const j = g.json();
    expect(j.tail).toEqual({ lines: 2, returnedLines: 2, text: "two\nthree", truncated: true, evicted: false });
    expect(j.chunks.map((c: any) => c.text).join("")).toBe("two\nthree");
    expect(j.cursor).toBe(s.lastSeq);
    expect(j.timedOut).toBe(false);

    // 普通 POST（无 tailLines）仍是旧 ReadView
    const normal = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/read`,
      headers: OP,
      payload: { cursor: 0, until: { idle: true } },
    });
    expect(normal.statusCode).toBe(200);
    expect(normal.json().tail).toBeUndefined();
    expect(normal.json().chunks.map((c: any) => c.text).join("")).toBe("one\n\x1b[32mtwo\x1b[0m\nthree");
    expect(normal.json().timedOut).toBe(false);
    expect(normal.json().more).toBe(false);
  });

  it("tail 后使用返回 cursor 普通增量读取，只得到 tail 之后的新块，不重读旧块", async () => {
    const s = await createSession(app);
    s.appendOut(enc.encode("a\n"), "process");
    s.appendOut(enc.encode("b\n"), "process");
    const tail = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/read`,
      headers: OP,
      payload: { tailLines: 1 },
    });
    const j = tail.json();
    expect(j.cursor).toBe(2);
    expect(j.tail.text).toBe("b\n");
    s.appendOut(enc.encode("c\n"), "process");
    const inc = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/read`,
      headers: OP,
      payload: { cursor: j.cursor, until: { silence: 50 }, timeout: 500 },
    });
    expect(inc.statusCode).toBe(200);
    const incJ = inc.json();
    expect(incJ.tail).toBeUndefined();
    expect(incJ.chunks.map((c: any) => c.text)).toEqual(["c\n"]);
    expect(incJ.cursor).toBe(3);
    expect(incJ.timedOut).toBe(false);
  });

  it("tailLines 参数校验：POST/GET 非法值均 400 BAD_REQUEST；边界 1 与 5000 合法", async () => {
    const s = await createSession(app);
    s.appendOut(enc.encode("x\n"), "process");
    for (const bad of [0, -1, 1.5, 5001, 1e9, "2", null, true, {}, []]) {
      const r = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${s.id}/read`,
        headers: OP,
        payload: { tailLines: bad } as any,
      });
      expect(r.statusCode, JSON.stringify(bad)).toBe(400);
      expect(r.json().code, JSON.stringify(bad)).toBe("BAD_REQUEST");
    }
    for (const raw of ["0", "-1", "abc", "1.5", "5001", "", "%20"]) {
      const r = await app.inject({
        method: "GET",
        url: `/api/v1/sessions/${s.id}/read?tailLines=${raw}`,
        headers: OP,
      });
      expect(r.statusCode, raw).toBe(400);
      expect(r.json().code, raw).toBe("BAD_REQUEST");
    }
    const one = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/read`,
      headers: OP,
      payload: { tailLines: 1 },
    });
    expect(one.statusCode).toBe(200);
    expect(one.json().tail.lines).toBe(1);
    const max = await app.inject({
      method: "GET",
      url: `/api/v1/sessions/${s.id}/read?tailLines=5000`,
      headers: OP,
    });
    expect(max.statusCode).toBe(200);
    expect(max.json().tail).toEqual({ lines: 5000, returnedLines: 1, text: "x\n", truncated: false, evicted: false });
  });

  it("ring 淘汰后 API：tail.evicted=true；返回行数不足 N 时 dropped={from:firstEvictedSeq,to:head}，达标时 null", async () => {
    const small = await makeApp(8);
    const sApp = small.app;
    const sReg = small.registry;
    try {
      const r = await sApp.inject({ method: "POST", url: "/api/v1/sessions", headers: OP, payload: { kind: "shell" } });
      const s = sReg.get(r.json().id)!;
      s.appendOut(enc.encode("aaaa\n"), "process");
      s.appendOut(enc.encode("bbbb\n"), "process");
      expect(s.firstEvictedOutSeq).toBe(1);
      const short = await sApp.inject({
        method: "POST",
        url: `/api/v1/sessions/${s.id}/read`,
        headers: OP,
        payload: { tailLines: 2 },
      });
      expect(short.statusCode).toBe(200);
      const j = short.json();
      expect(j.tail).toEqual({ lines: 2, returnedLines: 1, text: "bbbb\n", truncated: false, evicted: true });
      expect(j.dropped).toEqual({ from: 1, to: 2 });
      expect(j.chunks.map((c: any) => c.seq)).toEqual([2]);
      const full = await sApp.inject({
        method: "GET",
        url: `/api/v1/sessions/${s.id}/read?tailLines=1`,
        headers: OP,
      });
      expect(full.statusCode).toBe(200);
      expect(full.json().tail).toEqual({ lines: 1, returnedLines: 1, text: "bbbb\n", truncated: false, evicted: true });
      expect(full.json().dropped).toBeNull();
    } finally {
      await sApp.close();
    }
  });

  it("scope 鉴权：AgentConnection 对 scope 外会话 tail 读取 403 SESSION_OUT_OF_SCOPE；不存在 404；自建/selected 可见 200", async () => {
    const opSession = await createSession(app);
    opSession.appendOut(enc.encode("secret\n"), "process");
    const ownedAgent = await app.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: OP,
      payload: { name: "tail-owned", role: "agent", scope: "owned" },
    });
    expect(ownedAgent.statusCode).toBe(201);
    const ownedH = { authorization: `Bearer ${ownedAgent.json().token as string}` };

    for (const req of [
      { method: "POST" as const, url: `/api/v1/sessions/${opSession.id}/read`, payload: { tailLines: 1 } },
      { method: "GET" as const, url: `/api/v1/sessions/${opSession.id}/read?tailLines=1` },
    ]) {
      const r = await app.inject({ method: req.method, url: req.url, headers: ownedH, payload: req.payload });
      expect(r.statusCode).toBe(403);
      expect(r.json().code).toBe("SESSION_OUT_OF_SCOPE");
    }
    const missing = await app.inject({
      method: "POST",
      url: "/api/v1/sessions/nope/read",
      headers: ownedH,
      payload: { tailLines: 1 },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().code).toBe("SESSION_NOT_FOUND");

    // viewer 静态 token 可 tail 任意会话
    const viewer = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${opSession.id}/read`,
      headers: VW,
      payload: { tailLines: 1 },
    });
    expect(viewer.statusCode).toBe(200);
    expect(viewer.json().tail.text).toBe("secret\n");

    // 自建会话可见
    const ownCreate = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: ownedH,
      payload: { kind: "shell" },
    });
    expect(ownCreate.statusCode).toBe(201);
    const own = registry.get(ownCreate.json().id)!;
    own.appendOut(enc.encode("mine\n"), "process");
    const ownTail = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${own.id}/read`,
      headers: ownedH,
      payload: { tailLines: 1 },
    });
    expect(ownTail.statusCode).toBe(200);
    expect(ownTail.json().tail.text).toBe("mine\n");

    // selected 显式列入 operator 会话可见
    const selected = await app.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: OP,
      payload: { name: "tail-selected", role: "viewer", scope: "selected", sessionIds: [opSession.id] },
    });
    expect(selected.statusCode).toBe(201);
    const selTail = await app.inject({
      method: "GET",
      url: `/api/v1/sessions/${opSession.id}/read?tailLines=1`,
      headers: { authorization: `Bearer ${selected.json().token as string}` },
    });
    expect(selTail.statusCode).toBe(200);
    expect(selTail.json().tail.text).toBe("secret\n");
  });

  it("tail 返回 state 为当前会话状态（failed/closed 等），且只含 out chunk 不含 in/sys", async () => {
    const s = await createSession(app);
    s.appendOut(enc.encode("out1\n"), "process");
    s.appendIn(enc.encode("in\n"), "agent");
    s.appendSys("evt", {});
    s.appendOut(enc.encode("out2\n"), "process");
    s.setState("failed");
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/read`,
      headers: OP,
      payload: { tailLines: 2 },
    });
    expect(r.statusCode).toBe(200);
    const j = r.json();
    expect(j.state).toBe("failed");
    expect(j.tail.text).toBe("out1\nout2\n");
    expect(j.chunks.map((c: any) => c.dir)).toEqual(["out", "out"]);
    expect(j.chunks.map((c: any) => c.seq)).toEqual([1, 4]);
  });
});
