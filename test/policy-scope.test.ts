import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

let dir: string;
const OP = { authorization: "Bearer op" };
const AG = { authorization: "Bearer ag" };
const VW = { authorization: "Bearer vw" };

function fakeService(registry: SessionRegistry, calls?: { type: string; sessionId: string }[]): SessionService {
  let n = 0;
  return {
    async create(input) {
      const s = registry.create({
        id: `s${++n}`,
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
    async write(session: Session) {
      calls?.push({ type: "write", sessionId: session.id });
    },
    async signal(session: Session) {
      calls?.push({ type: "signal", sessionId: session.id });
    },
    async reconnect(session: Session) {
      calls?.push({ type: "reconnect", sessionId: session.id });
      session.appendSys("reconnect", { by: "test" });
    },
    exportStream() {
      return Readable.from(["exported-log"]);
    },
    async close(s: Session, actor?: string | null) {
      calls?.push({ type: "close", sessionId: s.id });
      s.close(actor ?? null);
      registry.remove(s.id);
    },
  };
}

function baseConfig(extra: Record<string, unknown> = {}) {
  return {
    tokens: { operator: "op", agent: "ag", viewer: "vw" },
    dataDir: dir,
    limits: { maxSessions: 20, ringBytesTotal: 64 * 1024 * 1024, idleTimeoutMs: 0 },
    ...extra,
  } as any;
}

describe("会话路由：所有权元数据、scope、配额、mcp 防泄露与日志可见性", () => {
  let app: FastifyInstance;
  let registry: SessionRegistry;
  let calls: { type: string; sessionId: string }[];

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "ttyhub-scope-"));
    calls = [];
    registry = new SessionRegistry({ ringBytes: 16 * 1024, maxSessions: 20, ringBytesTotal: 64 * 1024 * 1024 });
    app = buildApp({ config: baseConfig(), registry, sessions: fakeService(registry, calls) });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function agent(body: Record<string, unknown>) {
    const r = await app.inject({ method: "POST", url: "/api/v1/agents", headers: OP, payload: body });
    expect(r.statusCode).toBe(201);
    const j = r.json();
    return { id: j.agent.id as string, token: j.token as string, headers: { authorization: `Bearer ${j.token as string}` } };
  }

  async function newSession(headers: Record<string, string>, payload: Record<string, unknown> = { kind: "shell" }) {
    return app.inject({ method: "POST", url: "/api/v1/sessions", headers, payload });
  }

  it("增强 SessionView 字段与创建归属：operator/static agent/owned connection；列表按 scope 过滤且保持插入顺序", async () => {
    const opRes = await newSession(OP, { kind: "shell", name: "op-session" });
    expect(opRes.statusCode).toBe(201);
    const opView = opRes.json();
    expect(opView).toMatchObject({
      id: "s1",
      kind: "shell",
      name: "op-session",
      state: "running",
      createdBy: "operator",
      createdByActor: "static:operator",
      createdByConnectionId: null,
      writerPolicy: "shared",
      lease: null,
    });
    expect(typeof opView.createdAt).toBe("number");
    expect(opView.lastActivityAt).toBe(opView.createdAt);
    expect(opView.lastOutputAt).toBeNull();
    expect(opView.params).toMatchObject({ kind: "shell", name: "op-session" });
    expect(opView.head).toBe(1);
    expect(opView.next).toBe(1);

    const agRes = await newSession(AG);
    expect(agRes.statusCode).toBe(201);
    expect(agRes.json()).toMatchObject({
      createdBy: "agent",
      createdByActor: "static:agent",
      createdByConnectionId: null,
      writerPolicy: "shared",
    });

    const owned = await agent({ name: "view-owned", role: "agent", scope: "owned" });
    const ownRes = await newSession(owned.headers, { kind: "shell", name: "own" });
    expect(ownRes.statusCode).toBe(201);
    expect(ownRes.json()).toMatchObject({
      createdBy: "agent",
      createdByActor: `agent:${owned.id}`,
      createdByConnectionId: owned.id,
      name: "own",
    });

    // operator 列表保持插入顺序且含增强字段
    const opList = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: OP });
    expect(opList.statusCode).toBe(200);
    expect(opList.json().sessions.map((s: any) => s.id)).toEqual(["s1", "s2", "s3"]);
    for (const s of opList.json().sessions) {
      expect(s).toHaveProperty("createdAt");
      expect(s).toHaveProperty("lastActivityAt");
      expect(s).toHaveProperty("lastOutputAt");
      expect(s).toHaveProperty("writerPolicy");
      expect(s).toHaveProperty("lease");
    }
    // owned 连接只看到自己创建的会话
    const ownedList = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: owned.headers });
    expect(ownedList.statusCode).toBe(200);
    expect(ownedList.json().sessions.map((s: any) => s.id)).toEqual(["s3"]);
    const ownedGet = await app.inject({ method: "GET", url: "/api/v1/sessions/s3", headers: owned.headers });
    expect(ownedGet.statusCode).toBe(200);
    expect(ownedGet.json()).toMatchObject(ownedGet.json());
    expect(ownedGet.json().createdByConnectionId).toBe(owned.id);
    const deniedGet = await app.inject({ method: "GET", url: "/api/v1/sessions/s1", headers: owned.headers });
    expect(deniedGet.statusCode).toBe(403);
    expect(deniedGet.json().code).toBe("SESSION_OUT_OF_SCOPE");
    const missing = await app.inject({ method: "GET", url: "/api/v1/sessions/nope", headers: owned.headers });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().code).toBe("SESSION_NOT_FOUND");

    // selected：列表=显式列表+自建，不含未列出的静态 agent 会话 s2
    const selected = await agent({ name: "view-selected", role: "viewer", scope: "selected", sessionIds: ["s1"] });
    const selList = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: selected.headers });
    expect(selList.json().sessions.map((s: any) => s.id)).toEqual(["s1"]);
    const selCreate = await newSession(selected.headers);
    expect(selCreate.statusCode).toBe(403); // viewer 不能创建

    // scope=all 的 agent 连接与静态角色看全部
    const allConn = await agent({ name: "view-all", role: "viewer", scope: "all" });
    for (const h of [allConn.headers, VW, AG]) {
      const list = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: h });
      expect(list.json().sessions.map((s: any) => s.id)).toEqual(["s1", "s2", "s3"]);
    }
  });

  it("AgentConnection 访问 /sessions/:id/mcp（GET/PATCH/PUT）一律 403 FORBIDDEN（含 operator 连接与不存在 id）；静态 operator 旧行为保留", async () => {
    const opRes = await newSession(OP, { kind: "shell", name: "mcp-op" });
    const sid = opRes.json().id as string;
    const owned = await agent({ name: "mcp-owned", role: "agent", scope: "owned" });
    const opConn = await agent({ name: "mcp-opconn", role: "operator", scope: "all" });
    const ownRes = await newSession(owned.headers);
    const ownId = ownRes.json().id as string;

    for (const h of [owned.headers, opConn.headers]) {
      for (const id of [sid, ownId, "does-not-exist"]) {
        const g = await app.inject({ method: "GET", url: `/api/v1/sessions/${id}/mcp`, headers: h });
        expect(g.statusCode, `GET ${id}`).toBe(403);
        expect(g.json().code).toBe("FORBIDDEN");
      }
      for (const method of ["PATCH", "PUT"] as const) {
        for (const id of [sid, "does-not-exist"]) {
          const r = await app.inject({ method, url: `/api/v1/sessions/${id}/mcp`, headers: h, payload: { role: "agent" } });
          expect(r.statusCode, `${method} ${id}`).toBe(403);
          expect(r.json().code).toBe("FORBIDDEN");
        }
      }
    }
    // AgentConnection 被拒后没有为会话配置专属 token
    const again = await app.inject({ method: "GET", url: `/api/v1/sessions/${sid}/mcp`, headers: OP });
    expect(again.statusCode).toBe(200);
    expect(again.json().configured).toBe(false);
    expect(again.json().args).toEqual(expect.arrayContaining(["--session", sid, "--token", "op"]));
    expect(again.json().local.available).toBe(true);
    expect(again.json().lan).toBeDefined();
    expect(again.json().session.id).toBe(sid);
    expect(again.json().session).toHaveProperty("createdAt");

    // 静态 operator 配置后，静态 agent 仍可访问 mcp 弹窗旧行为（只读自己角色）
    const cfg = await app.inject({ method: "PATCH", url: `/api/v1/sessions/${sid}/mcp`, headers: OP, payload: { role: "agent" } });
    expect(cfg.statusCode).toBe(200);
    expect(cfg.json().configured).toBe(true);
    const byAgent = await app.inject({ method: "GET", url: `/api/v1/sessions/${sid}/mcp`, headers: AG });
    expect(byAgent.statusCode).toBe(200);
    expect(byAgent.json().role).toBe("agent");
    expect(cfg.json().args).toEqual(expect.arrayContaining(["--token", byAgent.json().args[byAgent.json().args.indexOf("--token") + 1]]));
  });

  it("owned 连接对所有会话路由执行 scope：越权 403 SESSION_OUT_OF_SCOPE（含 lease/read/write/signal/export/log/reconnect），自己的会话全部可用", async () => {
    const opRes = await newSession(OP, { kind: "shell", name: "op-target" });
    const opId = opRes.json().id as string;
    const owned = await agent({ name: "scope-owned", role: "agent", scope: "owned" });
    const ownRes = await newSession(owned.headers, { kind: "shell", name: "mine" });
    const ownId = ownRes.json().id as string;

    const out = owned.headers;
    const deniedChecks: Array<[string, () => Promise<any>]> = [
      ["GET session", () => app.inject({ method: "GET", url: `/api/v1/sessions/${opId}`, headers: out })],
      ["PATCH rename", () => app.inject({ method: "PATCH", url: `/api/v1/sessions/${opId}`, headers: out, payload: { name: "hack" } })],
      ["PATCH policy", () => app.inject({ method: "PATCH", url: `/api/v1/sessions/${opId}`, headers: out, payload: { writerPolicy: "shared" } })],
      ["DELETE", () => app.inject({ method: "DELETE", url: `/api/v1/sessions/${opId}`, headers: out })],
      ["reconnect", () => app.inject({ method: "POST", url: `/api/v1/sessions/${opId}/reconnect`, headers: out, payload: {} })],
      ["POST read", () => app.inject({ method: "POST", url: `/api/v1/sessions/${opId}/read`, headers: out, payload: { tailLines: 1 } })],
      ["GET read", () => app.inject({ method: "GET", url: `/api/v1/sessions/${opId}/read?tailLines=1`, headers: out })],
      ["write", () => app.inject({ method: "POST", url: `/api/v1/sessions/${opId}/write`, headers: out, payload: { data: "x" } })],
      ["signal", () => app.inject({ method: "POST", url: `/api/v1/sessions/${opId}/signal`, headers: out, payload: { kind: "int" } })],
      ["export", () => app.inject({ method: "GET", url: `/api/v1/sessions/${opId}/export`, headers: out })],
      ["GET log", () => app.inject({ method: "GET", url: `/api/v1/sessions/${opId}/log`, headers: out })],
      ["GET lease", () => app.inject({ method: "GET", url: `/api/v1/sessions/${opId}/lease`, headers: out })],
      ["claim lease", () => app.inject({ method: "POST", url: `/api/v1/sessions/${opId}/lease/claim`, headers: out, payload: {} })],
      ["renew lease", () => app.inject({ method: "POST", url: `/api/v1/sessions/${opId}/lease/renew`, headers: out, payload: {} })],
      ["release lease", () => app.inject({ method: "POST", url: `/api/v1/sessions/${opId}/lease/release`, headers: out, payload: {} })],
    ];
    for (const [name, fn] of deniedChecks) {
      const r = await fn();
      expect(r.statusCode, name).toBe(403);
      expect(r.json().code, name).toBe("SESSION_OUT_OF_SCOPE");
    }
    // 越权操作无任何副作用
    const opStill = registry.get(opId)!;
    expect(opStill.name).toBe("op-target");
    expect(opStill.params.writerPolicy).toBeUndefined();
    expect(calls).toEqual([]);
    expect(opStill.read0(0, 1024).chunks.filter((c) => c.dir === "in")).toEqual([]);

    // 自己的会话：全部路径可用
    expect((await app.inject({ method: "GET", url: `/api/v1/sessions/${ownId}`, headers: out })).statusCode).toBe(200);
    const rename = await app.inject({ method: "PATCH", url: `/api/v1/sessions/${ownId}`, headers: out, payload: { name: "mine2" } });
    expect(rename.statusCode).toBe(200);
    expect(rename.json().name).toBe("mine2");
    expect((await app.inject({ method: "POST", url: `/api/v1/sessions/${ownId}/reconnect`, headers: out, payload: {} })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/v1/sessions/${ownId}/read`, headers: out, payload: { tailLines: 1 } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/v1/sessions/${ownId}/write`, headers: out, payload: { data: "x", mode: "raw" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/v1/sessions/${ownId}/signal`, headers: out, payload: { kind: "int" } })).statusCode).toBe(200);
    const exp = await app.inject({ method: "GET", url: `/api/v1/sessions/${ownId}/export`, headers: out });
    expect(exp.statusCode).toBe(200);
    expect(exp.body).toBe("exported-log");
    expect((await app.inject({ method: "POST", url: `/api/v1/sessions/${ownId}/lease/claim`, headers: out, payload: {} })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/api/v1/sessions/${ownId}/lease`, headers: out })).json().lease.owner).toBe(`agent:${owned.id}`);
    expect((await app.inject({ method: "POST", url: `/api/v1/sessions/${ownId}/lease/renew`, headers: out, payload: {} })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/v1/sessions/${ownId}/lease/release`, headers: out, payload: {} })).statusCode).toBe(200);
    const logOwn = await app.inject({ method: "GET", url: `/api/v1/sessions/${ownId}/log`, headers: out });
    expect(logOwn.statusCode).toBe(200);
    expect(logOwn.json()).toEqual({ chunks: [] });
    const del = await app.inject({ method: "DELETE", url: `/api/v1/sessions/${ownId}`, headers: out });
    expect(del.statusCode).toBe(200);
    expect(registry.get(ownId)).toBeUndefined();
    // 已删除的自建会话：日志仍可读（ownerOf 历史），活跃接口 404
    const logDeleted = await app.inject({ method: "GET", url: `/api/v1/sessions/${ownId}/log`, headers: out });
    expect(logDeleted.statusCode).toBe(200);
    expect(logDeleted.json()).toEqual({ chunks: [] });
    for (const [method, url] of [
      ["GET", `/api/v1/sessions/${ownId}`],
      ["GET", `/api/v1/sessions/${ownId}/lease`],
      ["GET", `/api/v1/sessions/${ownId}/log/../x`],
    ] as const) {
      const r = await app.inject({ method, url, headers: out });
      expect([400, 404]).toContain(r.statusCode);
    }
    // 不存在 id 的日志：owned 不可见一律 403（不区分历史日志存在性）
    for (const h of [out, (await agent({ name: "scope-owned-2", role: "agent", scope: "owned" })).headers]) {
      const r = await app.inject({ method: "GET", url: "/api/v1/sessions/neverexisted/log", headers: h });
      expect(r.statusCode).toBe(403);
      expect(r.json().code).toBe("SESSION_OUT_OF_SCOPE");
    }
  });

  it("selected scope：显式列表+自建可见；可见但非自建不允许 AgentConnection agent 删除；日志按列表/历史判定；operator 连接可删任意可见", async () => {
    const t1 = (await newSession(OP, { kind: "shell", name: "t1" })).json().id as string;
    const t2 = (await newSession(OP, { kind: "shell", name: "t2" })).json().id as string;
    const selected = await agent({
      name: "sel-agent",
      role: "agent",
      scope: "selected",
      sessionIds: [t1, "ghost"],
    });
    const h = selected.headers;
    const list = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: h });
    expect(list.json().sessions.map((s: any) => s.id)).toEqual([t1]);

    expect((await app.inject({ method: "GET", url: `/api/v1/sessions/${t1}`, headers: h })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/api/v1/sessions/${t2}`, headers: h })).json().code).toBe("SESSION_OUT_OF_SCOPE");
    // 可见的 t1 可写/信号/改名（shared）
    expect((await app.inject({ method: "POST", url: `/api/v1/sessions/${t1}/write`, headers: h, payload: { data: "x", mode: "raw" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/v1/sessions/${t1}/signal`, headers: h, payload: { kind: "int" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "PATCH", url: `/api/v1/sessions/${t1}`, headers: h, payload: { name: "renamed-by-agent" } })).statusCode).toBe(200);
    // 可见但非自建：AgentConnection agent 删除 →403 FORBIDDEN
    const delOther = await app.inject({ method: "DELETE", url: `/api/v1/sessions/${t1}`, headers: h });
    expect(delOther.statusCode).toBe(403);
    expect(delOther.json().code).toBe("FORBIDDEN");
    expect(registry.get(t1)).toBeDefined();

    // 自建会话自动可见，可删
    const ownRes = await newSession(h, { kind: "shell", name: "sel-own" });
    expect(ownRes.statusCode).toBe(201);
    const ownId = ownRes.json().id as string;
    expect(ownRes.json().createdByConnectionId).toBe(selected.id);
    const list2 = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: h });
    expect(list2.json().sessions.map((s: any) => s.id)).toEqual([t1, ownId]);
    const delOwn = await app.inject({ method: "DELETE", url: `/api/v1/sessions/${ownId}`, headers: h });
    expect(delOwn.statusCode).toBe(200);
    const logOwn = await app.inject({ method: "GET", url: `/api/v1/sessions/${ownId}/log`, headers: h });
    expect(logOwn.statusCode).toBe(200);

    // 日志：显式列表（含不存在的 ghost）可见 →200 {chunks:[]}；t2 不可见 →403；未知 id →403
    for (const id of [t1, "ghost", ownId]) {
      const r = await app.inject({ method: "GET", url: `/api/v1/sessions/${id}/log`, headers: h });
      expect(r.statusCode, id).toBe(200);
      expect(r.json(), id).toEqual({ chunks: [] });
    }
    const logT2 = await app.inject({ method: "GET", url: `/api/v1/sessions/${t2}/log`, headers: h });
    expect(logT2.statusCode).toBe(403);
    expect(logT2.json().code).toBe("SESSION_OUT_OF_SCOPE");
    const logUnknown = await app.inject({ method: "GET", url: "/api/v1/sessions/notlisted/log", headers: h });
    expect(logUnknown.statusCode).toBe(403);
    // 非法 id 格式对任何身份先 400
    const badLog = await app.inject({ method: "GET", url: "/api/v1/sessions/bad_id/log", headers: h });
    expect(badLog.statusCode).toBe(400);
    expect(badLog.json().code).toBe("BAD_REQUEST");

    // operator 角色 AgentConnection：可删任意可见会话；静态 operator 日志可读任意合法 id
    const opConn = await agent({ name: "del-op-conn", role: "operator", scope: "all" });
    const delByOpConn = await app.inject({ method: "DELETE", url: `/api/v1/sessions/${t2}`, headers: opConn.headers });
    expect(delByOpConn.statusCode).toBe(200);
    expect(registry.get(t2)).toBeUndefined();
    const staticLog = await app.inject({ method: "GET", url: "/api/v1/sessions/anyHistoricalId/log", headers: OP });
    expect(staticLog.statusCode).toBe(200);
    expect(staticLog.json()).toEqual({ chunks: [] });
    const allConn = await agent({ name: "log-all-conn", role: "viewer", scope: "all" });
    const allLog = await app.inject({ method: "GET", url: "/api/v1/sessions/anyHistoricalId/log", headers: allConn.headers });
    expect(allLog.statusCode).toBe(200);
  });

  it("每连接配额 maxSessions：第 N+1 个 429 AGENT_LIMIT_REACHED（含 operator 连接）；DELETE/shell 退出释放；静态 token 不受限；校验先于配额", async () => {
    const q = await agent({ name: "quota-agent", role: "agent", scope: "owned", limits: { maxSessions: 2 } });
    const a = await newSession(q.headers);
    const b = await newSession(q.headers);
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    const idA = a.json().id as string;
    const idB = b.json().id as string;
    const third = await newSession(q.headers);
    expect(third.statusCode).toBe(429);
    expect(third.json().code).toBe("AGENT_LIMIT_REACHED");
    expect(third.json().detail).toEqual({ connectionId: q.id, limit: 2, active: 2 });
    expect(registry.list().filter((s) => s.createdByConnectionId === q.id)).toHaveLength(2);

    // 参数校验先于配额：配额已满时非法 kind/writerPolicy 仍 400
    for (const payload of [{ kind: "bogus" }, { kind: "shell", writerPolicy: "bogus" }]) {
      const r = await newSession(q.headers, payload);
      expect(r.statusCode).toBe(400);
      expect(r.json().code).toBe("BAD_REQUEST");
    }

    // 静态 agent 不受每连接配额影响（全局上限 20）
    for (let i = 0; i < 3; i++) {
      const r = await newSession(AG);
      expect(r.statusCode).toBe(201);
      expect(r.json().createdByConnectionId).toBeNull();
    }
    // operator 角色的 AgentConnection 也受 maxSessions 限制
    const opQ = await agent({ name: "quota-op", role: "operator", scope: "all", limits: { maxSessions: 1 } });
    expect((await newSession(opQ.headers)).statusCode).toBe(201);
    const opQ2 = await newSession(opQ.headers);
    expect(opQ2.statusCode).toBe(429);
    expect(opQ2.json().code).toBe("AGENT_LIMIT_REACHED");
    expect(opQ2.json().detail).toMatchObject({ connectionId: opQ.id, limit: 1, active: 1 });

    // DELETE 释放名额
    expect((await app.inject({ method: "DELETE", url: `/api/v1/sessions/${idA}`, headers: q.headers })).statusCode).toBe(200);
    const replaced = await newSession(q.headers);
    expect(replaced.statusCode).toBe(201);
    const idC = replaced.json().id as string;
    expect((await newSession(q.headers)).statusCode).toBe(429);

    // shell 自然退出（state=closed）不再占名额（即使仍在 registry）
    registry.get(idB)!.setState("closed");
    const afterExit = await newSession(q.headers);
    expect(afterExit.statusCode).toBe(201); // 现为 closed idB + running idC + 新会话 = 2 live
    expect((await newSession(q.headers)).json().code).toBe("AGENT_LIMIT_REACHED");
    // failed / restored-history 也不占
    registry.get(idC)!.setState("failed");
    const afterFail = await newSession(q.headers);
    expect(afterFail.statusCode).toBe(201);
  });

  it("reuse=true：命中可见会话 200 不占新名额；命中不可见设备会话按未命中 409 SESSION_EXISTS（先于配额），不消耗名额", async () => {
    const rconn = await agent({ name: "reuse-owned", role: "agent", scope: "owned", limits: { maxSessions: 1 } });
    const serialBody = { kind: "serial", path: "COM_REUSE_OWN", baudRate: 115200 };
    const first = await newSession(rconn.headers, serialBody);
    expect(first.statusCode).toBe(201);
    const ownId = first.json().id as string;
    // 已达上限 1；reuse 命中自己可见会话仍返回 200 同 id，不 429、不新建
    const reused = await app.inject({ method: "POST", url: "/api/v1/sessions?reuse=true", headers: rconn.headers, payload: serialBody });
    expect(reused.statusCode).toBe(200);
    expect(reused.json().id).toBe(ownId);
    expect(registry.list()).toHaveLength(1);
    // 其它设备新会话超配额 →429
    const blocked = await newSession(rconn.headers, { kind: "shell" });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().code).toBe("AGENT_LIMIT_REACHED");

    // operator 占用另一台设备；rconn 不可见，reuse=true 命中不可见 →409 SESSION_EXISTS detail.existingId，且先于配额检查
    const opSerial = await newSession(OP, { kind: "serial", path: "COM_OP_HELD", baudRate: 115200 });
    expect(opSerial.statusCode).toBe(201);
    const opId = opSerial.json().id as string;
    const invisibleReuse = await app.inject({
      method: "POST",
      url: "/api/v1/sessions?reuse=true",
      headers: rconn.headers,
      payload: { kind: "serial", path: "COM_OP_HELD", baudRate: 115200 },
    });
    expect(invisibleReuse.statusCode).toBe(409);
    expect(invisibleReuse.json().code).toBe("SESSION_EXISTS");
    expect(invisibleReuse.json().detail).toEqual({ existingId: opId });
    expect(registry.list().filter((s) => s.createdByConnectionId === rconn.id)).toHaveLength(1);
    // 普通（非 reuse）重复占用同设备：配额满时仍先 429（registry 设备检查在配额之后）
    const dup = await newSession(rconn.headers, { kind: "serial", path: "COM_OP_HELD", baudRate: 115200 });
    expect(dup.statusCode).toBe(429);
    expect(dup.json().code).toBe("AGENT_LIMIT_REACHED");
    // 不存在的设备 reuse=true 未命中，正常新建并受配额限制（当前满→429）
    const missReuse = await app.inject({
      method: "POST",
      url: "/api/v1/sessions?reuse=true",
      headers: rconn.headers,
      payload: { kind: "serial", path: "COM_BRAND_NEW", baudRate: 115200 },
    });
    expect(missReuse.statusCode).toBe(429);
  });

  it("每连接 maxSessions 并发创建不会穿透：在途创建计入配额", async () => {
    const slowRegistry = new SessionRegistry({ ringBytes: 16 * 1024, maxSessions: 20, ringBytesTotal: 64 * 1024 * 1024 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let n = 0;
    const slowService: SessionService = {
      async create(input) {
        await gate;
        const s = slowRegistry.create({
          id: `q${++n}`,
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
      async close(s: Session) {
        s.close();
        slowRegistry.remove(s.id);
      },
    };
    const slowApp = buildApp({ config: baseConfig(), registry: slowRegistry, sessions: slowService });
    await slowApp.ready();
    try {
      const ar = await slowApp.inject({
        method: "POST",
        url: "/api/v1/agents",
        headers: OP,
        payload: { name: "quota-race", role: "agent", scope: "owned", limits: { maxSessions: 1 } },
      });
      expect(ar.statusCode).toBe(201);
      const headers = { authorization: `Bearer ${ar.json().token as string}` };
      const first = slowApp.inject({ method: "POST", url: "/api/v1/sessions", headers, payload: { kind: "shell" } });
      // 等第一个请求通过配额校验并停在 create 的 gate 上
      await new Promise((r) => setTimeout(r, 30));
      const second = await slowApp.inject({ method: "POST", url: "/api/v1/sessions", headers, payload: { kind: "shell" } });
      expect(second.statusCode).toBe(429);
      expect(second.json().code).toBe("AGENT_LIMIT_REACHED");
      release();
      expect((await first).statusCode).toBe(201);
      expect(slowRegistry.list()).toHaveLength(1);
    } finally {
      release();
      await slowApp.close();
    }
  });

  it("配额检查顺序：每连接配额通过后仍受全局 registry QUOTA_EXCEEDED 限制", async () => {
    const smallRegistry = new SessionRegistry({ ringBytes: 16 * 1024, maxSessions: 2, ringBytesTotal: 64 * 1024 * 1024 });
    const smallApp = buildApp({ config: baseConfig(), registry: smallRegistry, sessions: fakeService(smallRegistry) });
    await smallApp.ready();
    try {
      const ar = await smallApp.inject({
        method: "POST",
        url: "/api/v1/agents",
        headers: OP,
        payload: { name: "global-q", role: "agent", scope: "owned", limits: { maxSessions: 8 } },
      });
      expect(ar.statusCode).toBe(201);
      const connHeaders = { authorization: `Bearer ${ar.json().token as string}` };
      const mk = (headers: Record<string, string>) =>
        smallApp.inject({ method: "POST", url: "/api/v1/sessions", headers, payload: { kind: "shell" } });
      expect((await mk(connHeaders)).statusCode).toBe(201);
      expect((await mk(connHeaders)).statusCode).toBe(201);
      const third = await mk(connHeaders);
      expect(third.statusCode).toBe(429);
      expect(third.json().code).toBe("QUOTA_EXCEEDED");
      // 静态 token 同样受全局限制
      const staticThird = await mk(OP);
      expect(staticThird.statusCode).toBe(429);
      expect(staticThird.json().code).toBe("QUOTA_EXCEEDED");
    } finally {
      await smallApp.close();
    }
  });
});
