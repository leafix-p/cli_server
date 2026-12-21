import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

const cfg = { tokens: { operator: "op", agent: "ag", viewer: "vw" } } as any;
const OP = { authorization: "Bearer op" };
const AG = { authorization: "Bearer ag" };
const VW = { authorization: "Bearer vw" };

interface Call {
  type: "write" | "signal";
  sessionId: string;
  source?: string;
  bytes?: string;
  kind?: string;
}

function recordingService(registry: SessionRegistry, calls: Call[]): SessionService {
  let n = 0;
  return {
    async create(input) {
      const s = registry.create({
        id: `p${++n}`,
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
    async write(session: Session, bytes: Uint8Array, source: "human" | "agent") {
      calls.push({ type: "write", sessionId: session.id, source, bytes: Buffer.from(bytes).toString("hex") });
    },
    async signal(session: Session, kind: string) {
      calls.push({ type: "signal", sessionId: session.id, kind });
    },
    async close(s: Session, actor?: string | null) {
      s.close(actor ?? null);
      registry.remove(s.id);
    },
  };
}

function cookieHeader(setCookie: string | string[] | undefined): string {
  const arr = ([] as string[]).concat(setCookie ?? []);
  return arr.map((c) => c.split(";")[0]).join("; ");
}

async function loginOp(app: FastifyInstance): Promise<Record<string, string>> {
  const login = await app.inject({ method: "POST", url: "/api/v1/login", payload: { token: "op" } });
  expect(login.statusCode).toBe(200);
  return { cookie: cookieHeader(login.headers["set-cookie"]), "x-csrf-token": login.json().csrfToken };
}

async function createAgent(app: FastifyInstance, body: Record<string, unknown>) {
  const r = await app.inject({ method: "POST", url: "/api/v1/agents", headers: OP, payload: body });
  expect(r.statusCode).toBe(201);
  const j = r.json();
  return { id: j.agent.id as string, token: j.token as string, headers: { authorization: `Bearer ${j.token as string}` } };
}

function tokenFromMcpInfo(info: any): string {
  const args: string[] = info.args;
  const idx = args.indexOf("--token");
  expect(idx).toBeGreaterThanOrEqual(0);
  return args[idx + 1]!;
}

describe("writerPolicy 完整 API 矩阵（静态角色 + AgentConnection 各角色）", () => {
  let app: FastifyInstance;
  let registry: SessionRegistry;
  let calls: Call[];
  let cookieOp: Record<string, string>;
  let opConn: { headers: Record<string, string> };
  let agConn: { id: string; headers: Record<string, string> };
  let viewConn: { headers: Record<string, string> };
  let sessionCounter = 0;

  beforeEach(async () => {
    calls = [];
    registry = new SessionRegistry({ ringBytes: 16 * 1024, maxSessions: 32, ringBytesTotal: 64 * 1024 * 1024 });
    app = buildApp({ config: cfg, registry, sessions: recordingService(registry, calls) });
    await app.ready();
    cookieOp = await loginOp(app);
    opConn = await createAgent(app, { name: "op-agent", role: "operator", scope: "all" });
    agConn = await createAgent(app, { name: "ag-agent", role: "agent", scope: "all" });
    viewConn = await createAgent(app, { name: "view-agent", role: "viewer", scope: "all" });
    sessionCounter = 0;
  });

  afterEach(async () => {
    await app.close();
  });

  async function newPolicySession(policy: string) {
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "shell", writerPolicy: policy },
    });
    expect(r.statusCode).toBe(201);
    expect(r.json().writerPolicy).toBe(policy);
    const sid = r.json().id as string;
    // 会话专属 MCP token（role=agent）用于矩阵中的 session-mcp agent 列
    const m = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${sid}/mcp`,
      headers: OP,
      payload: { role: "agent" },
    });
    expect(m.statusCode).toBe(200);
    const token = tokenFromMcpInfo(m.json());
    return { sid, sessionMcp: { authorization: `Bearer ${token}` } };
  }

  const write = (sid: string, headers: Record<string, string>, data = "x") =>
    app.inject({ method: "POST", url: `/api/v1/sessions/${sid}/write`, headers, payload: { data, mode: "raw" } });
  const signal = (sid: string, headers: Record<string, string>, kind = "int") =>
    app.inject({ method: "POST", url: `/api/v1/sessions/${sid}/signal`, headers, payload: { kind } });

  it("shared：所有非 viewer 角色可写/可 signal，无需租约；viewer（静态/连接）403 FORBIDDEN；被拒无任何服务调用", async () => {
    const { sid, sessionMcp } = await newPolicySession("shared");
    const session = registry.get(sid)!;
    const allowed: Array<{ name: string; headers: Record<string, string>; source: "human" | "agent" }> = [
      { name: "static operator", headers: OP, source: "human" },
      { name: "cookie operator", headers: cookieOp, source: "human" },
      { name: "operator connection", headers: opConn.headers, source: "human" },
      { name: "static agent", headers: AG, source: "agent" },
      { name: "agent connection", headers: agConn.headers, source: "agent" },
      { name: "session-mcp agent", headers: sessionMcp, source: "agent" },
    ];
    for (const who of allowed) {
      for (const op of ["write", "signal"] as const) {
        const before = calls.length;
        const r = op === "write" ? await write(sid, who.headers, "ls") : await signal(sid, who.headers, "int");
        expect(r.statusCode, `${who.name} ${op}`).toBe(200);
        expect(calls.length, `${who.name} ${op}`).toBe(before + 1);
        const c = calls[calls.length - 1]!;
        expect(c.sessionId).toBe(sid);
        if (op === "write") {
          expect(c.type).toBe("write");
          expect(c.source).toBe(who.source);
          expect(c.bytes).toBe(Buffer.from("ls", "utf8").toString("hex"));
          expect(c.bytes).not.toBe(Buffer.from("ls\r", "utf8").toString("hex"));
        } else {
          expect(c.type).toBe("signal");
          expect(c.kind).toBe("int");
        }
      }
    }
    for (const denied of [{ name: "viewer static", headers: VW }, { name: "viewer connection", headers: viewConn.headers }]) {
      for (const op of ["write", "signal"] as const) {
        const before = calls.length;
        const r = op === "write" ? await write(sid, denied.headers, "ls") : await signal(sid, denied.headers);
        expect(r.statusCode, `${denied.name} ${op}`).toBe(403);
        expect(r.json().code).toBe("FORBIDDEN");
        expect(calls.length).toBe(before);
      }
    }
    // 显式租约被他人持有也不阻止 shared 下 agent 写入
    const claim = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid}/lease/claim`,
      headers: agConn.headers,
      payload: {},
    });
    expect(claim.statusCode).toBe(200);
    expect((await write(sid, AG)).statusCode).toBe(200);
    expect(calls[calls.length - 1]).toMatchObject({ source: "agent", type: "write" });
    expect(session.state).toBe("running");
  });

  it("human-only：agent 类（静态/连接/会话专属）write 与 signal 一律 403 WRITER_POLICY_DENIED 且无字节/无副作用；operator 角色（静态/cookie/连接）豁免", async () => {
    const { sid, sessionMcp } = await newPolicySession("human-only");
    const session = registry.get(sid)!;
    // 设置人类半行未结束状态：被拒时不得注意/清除/写入 CR
    session.lineGuard.noteHumanChar();
    const agentIds = [
      { name: "static agent", headers: AG },
      { name: "agent connection", headers: agConn.headers },
      { name: "session-mcp agent", headers: sessionMcp },
    ];
    for (const who of agentIds) {
      for (const op of ["write", "signal"] as const) {
        const before = calls.length;
        const r = op === "write" ? await write(sid, who.headers, "rm -rf") : await signal(sid, who.headers, "break");
        expect(r.statusCode, `${who.name} ${op}`).toBe(403);
        const j = r.json();
        expect(j.code, `${who.name} ${op}`).toBe("WRITER_POLICY_DENIED");
        expect(j.detail).toEqual({ policy: "human-only", sessionId: sid });
        expect(calls.length).toBe(before);
      }
    }
    // 未写入任何字节/in chunk、lineGuard 保持原状态（人类半行仍待收尾）
    expect(calls).toEqual([]);
    expect(session.read0(0, 1024).chunks.filter((c) => c.dir === "in")).toEqual([]);
    expect(session.lineGuard.beforeWrite("agent", "line")).toEqual(new Uint8Array([0x0d]));

    // 即使 agent 自己持有租约，human-only 仍拒绝
    const claim = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid}/lease/claim`,
      headers: AG,
      payload: {},
    });
    expect(claim.statusCode).toBe(200);
    expect((await write(sid, AG)).json().code).toBe("WRITER_POLICY_DENIED");
    expect((await signal(sid, AG)).json().code).toBe("WRITER_POLICY_DENIED");
    expect(calls).toEqual([]);

    for (const who of [
      { name: "static operator", headers: OP, source: "human" as const },
      { name: "cookie operator", headers: cookieOp, source: "human" as const },
      { name: "operator connection", headers: opConn.headers, source: "human" as const },
    ]) {
      const wr = await write(sid, who.headers, "ok");
      expect(wr.statusCode, `${who.name} write`).toBe(200);
      expect(calls[calls.length - 1]).toMatchObject({ type: "write", source: who.source });
      const sg = await signal(sid, who.headers, "int");
      expect(sg.statusCode, `${who.name} signal`).toBe(200);
      expect(calls[calls.length - 1]).toMatchObject({ type: "signal", kind: "int" });
    }
    for (const denied of [{ headers: VW }, { headers: viewConn.headers }]) {
      expect((await write(sid, denied.headers)).statusCode).toBe(403);
      expect((await signal(sid, denied.headers)).statusCode).toBe(403);
    }
  });

  it("exclusive-lease：agent 类无租约 423 LEASE_REQUIRED；他人持有 423 LEASE_HELD；持有者允许；operator 角色全豁免且不续租/不改租约", async () => {
    const { sid, sessionMcp } = await newPolicySession("exclusive-lease");
    const readLease = async () => {
      const r = await app.inject({ method: "GET", url: `/api/v1/sessions/${sid}/lease`, headers: VW });
      expect(r.statusCode).toBe(200);
      return r.json().lease;
    };
    const expectDenied = async (who: { name: string; headers: Record<string, string> }, code: string, detail: Record<string, unknown>) => {
      for (const op of ["write", "signal"] as const) {
        const before = calls.length;
        const r = op === "write" ? await write(sid, who.headers, "x") : await signal(sid, who.headers, "int");
        expect(r.statusCode, `${who.name} ${op}`).toBe(423);
        expect(r.json().code, `${who.name} ${op}`).toBe(code);
        expect(r.json().detail, `${who.name} ${op}`).toEqual(detail);
        expect(calls.length).toBe(before);
      }
    };
    const agentClass = [
      { name: "static agent", headers: AG },
      { name: "agent connection", headers: agConn.headers },
      { name: "session-mcp agent", headers: sessionMcp },
    ];
    const operatorClass = [
      { name: "static operator", headers: OP, source: "human" as const },
      { name: "cookie operator", headers: cookieOp, source: "human" as const },
      { name: "operator connection", headers: opConn.headers, source: "human" as const },
    ];

    // 1) 无租约：agent 类 LEASE_REQUIRED；operator 全豁免、不需要租约；viewer 403
    for (const who of agentClass) {
      await expectDenied(who, "LEASE_REQUIRED", { sessionId: sid, policy: "exclusive-lease" });
    }
    expect(await readLease()).toBeNull();
    for (const who of operatorClass) {
      for (const op of ["write", "signal"] as const) {
        const before = calls.length;
        const r = op === "write" ? await write(sid, who.headers, "op") : await signal(sid, who.headers, "int");
        expect(r.statusCode, `${who.name} ${op}`).toBe(200);
        expect(calls.length).toBe(before + 1);
        if (op === "write") expect(calls[calls.length - 1]).toMatchObject({ source: who.source });
      }
    }
    expect(await readLease()).toBeNull();
    for (const denied of [{ headers: VW }, { headers: viewConn.headers }]) {
      expect((await write(sid, denied.headers)).statusCode).toBe(403);
      expect((await signal(sid, denied.headers)).statusCode).toBe(403);
    }

    // 2) 静态 agent 持有租约
    const claim1 = await app.inject({ method: "POST", url: `/api/v1/sessions/${sid}/lease/claim`, headers: AG, payload: {} });
    expect(claim1.statusCode).toBe(200);
    const lease1 = claim1.json().lease;
    expect(lease1.owner).toBe("static:agent");
    for (const op of ["write", "signal"] as const) {
      const before = calls.length;
      const r = op === "write" ? await write(sid, AG, "agent-ok") : await signal(sid, AG, "int");
      expect(r.statusCode).toBe(200);
      expect(calls.length).toBe(before + 1);
      if (op === "write") expect(calls[calls.length - 1]).toMatchObject({ source: "agent" });
    }
    await expectDenied({ name: "agent connection", headers: agConn.headers }, "LEASE_HELD", {
      holder: "static:agent",
      expiresAt: lease1.expiresAt,
    });
    await expectDenied({ name: "session-mcp agent", headers: sessionMcp }, "LEASE_HELD", {
      holder: "static:agent",
      expiresAt: lease1.expiresAt,
    });
    // operator 写入不释放/不抢占/不续租他人租约：expiresAt 与 owner 原样
    const beforeOpLease = await readLease();
    for (const who of operatorClass) {
      expect((await write(sid, who.headers, "interleave")).statusCode).toBe(200);
      expect((await signal(sid, who.headers)).statusCode).toBe(200);
    }
    expect(await readLease()).toEqual(beforeOpLease);
    expect(await readLease()).toMatchObject({ owner: "static:agent", expiresAt: lease1.expiresAt, claimedAt: lease1.claimedAt });

    // 3) 换 agConn 持有：静态 agent/session-mcp 被 LEASE_HELD；持有者允许
    const rel1 = await app.inject({ method: "POST", url: `/api/v1/sessions/${sid}/lease/release`, headers: AG, payload: {} });
    expect(rel1.statusCode).toBe(200);
    expect(rel1.json()).toMatchObject({ released: true, releasedOwner: "static:agent" });
    const claim2 = await app.inject({ method: "POST", url: `/api/v1/sessions/${sid}/lease/claim`, headers: agConn.headers, payload: {} });
    expect(claim2.statusCode).toBe(200);
    const lease2 = claim2.json().lease;
    expect(lease2.owner).toBe(`agent:${agConn.id}`);
    for (const op of ["write", "signal"] as const) {
      const before = calls.length;
      const r = op === "write" ? await write(sid, agConn.headers, "conn-ok") : await signal(sid, agConn.headers, "break");
      expect(r.statusCode).toBe(200);
      expect(calls.length).toBe(before + 1);
      if (op === "write") expect(calls[calls.length - 1]).toMatchObject({ source: "agent" });
    }
    await expectDenied({ name: "static agent", headers: AG }, "LEASE_HELD", {
      holder: `agent:${agConn.id}`,
      expiresAt: lease2.expiresAt,
    });
    await expectDenied({ name: "session-mcp agent", headers: sessionMcp }, "LEASE_HELD", {
      holder: `agent:${agConn.id}`,
      expiresAt: lease2.expiresAt,
    });

    // 4) operator force 释放后 agent 类回到 LEASE_REQUIRED
    const force = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid}/lease/release`,
      headers: OP,
      payload: { force: true },
    });
    expect(force.statusCode).toBe(200);
    expect(force.json()).toMatchObject({ released: true, releasedOwner: `agent:${agConn.id}` });
    await expectDenied({ name: "agent connection", headers: agConn.headers }, "LEASE_REQUIRED", {
      sessionId: sid,
      policy: "exclusive-lease",
    });
  });

  it("writerPolicy 修改立即生效：shared→human-only→exclusive-lease→shared；修改策略不清除已有租约", async () => {
    const shared = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "shell", writerPolicy: "shared" },
    });
    const sid = shared.json().id as string;
    expect((await write(sid, AG, "a")).statusCode).toBe(200);
    const toHuman = await app.inject({ method: "PATCH", url: `/api/v1/sessions/${sid}`, headers: OP, payload: { writerPolicy: "human-only" } });
    expect(toHuman.statusCode).toBe(200);
    expect(toHuman.json().writerPolicy).toBe("human-only");
    let before = calls.length;
    const denied = await write(sid, AG, "b");
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe("WRITER_POLICY_DENIED");
    expect((await signal(sid, AG)).statusCode).toBe(403);
    expect(calls.length).toBe(before);
    // agent 角色不能修改 writerPolicy（防止自行解除 human-only）；只有 operator 可以
    const deniedPatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${sid}`,
      headers: AG,
      payload: { writerPolicy: "shared" },
    });
    expect(deniedPatch.statusCode).toBe(403);
    expect(deniedPatch.json().code).toBe("FORBIDDEN");
    expect((await write(sid, AG, "c")).statusCode).toBe(403);
    const toShared = await app.inject({ method: "PATCH", url: `/api/v1/sessions/${sid}`, headers: OP, payload: { writerPolicy: "shared" } });
    expect(toShared.statusCode).toBe(200);
    expect(toShared.json().writerPolicy).toBe("shared");
    expect((await write(sid, AG, "c")).statusCode).toBe(200);
    // 转 exclusive-lease：已有显式租约保留；agent 自己 claim 后写入成功；策略改动不清除租约
    const claim = await app.inject({ method: "POST", url: `/api/v1/sessions/${sid}/lease/claim`, headers: AG, payload: {} });
    expect(claim.statusCode).toBe(200);
    const toExclusive = await app.inject({ method: "PATCH", url: `/api/v1/sessions/${sid}`, headers: OP, payload: { writerPolicy: "exclusive-lease" } });
    expect(toExclusive.statusCode).toBe(200);
    const status = await app.inject({ method: "GET", url: `/api/v1/sessions/${sid}/lease`, headers: VW });
    expect(status.json()).toMatchObject({ writerPolicy: "exclusive-lease", lease: { owner: "static:agent" } });
    expect((await write(sid, AG, "d")).statusCode).toBe(200);
    // 改为 human-only：租约仍保留，但写入被策略拒绝
    await app.inject({ method: "PATCH", url: `/api/v1/sessions/${sid}`, headers: OP, payload: { writerPolicy: "human-only" } });
    const status2 = await app.inject({ method: "GET", url: `/api/v1/sessions/${sid}/lease`, headers: VW });
    expect(status2.json().lease).not.toBeNull();
    expect((await write(sid, AG, "e")).json().code).toBe("WRITER_POLICY_DENIED");
    // 改回 exclusive-lease：旧租约仍有效，agent 可写
    await app.inject({ method: "PATCH", url: `/api/v1/sessions/${sid}`, headers: OP, payload: { writerPolicy: "exclusive-lease" } });
    expect((await write(sid, AG, "f")).statusCode).toBe(200);
  });
});
