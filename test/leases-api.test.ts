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

type WriteHook = (session: Session, bytes: Uint8Array, source: string) => Promise<void> | void;

function fakeService(registry: SessionRegistry, calls: Call[], getHook: () => WriteHook | undefined): SessionService {
  let n = 0;
  return {
    async create(input) {
      const s = registry.create({
        id: `l${++n}`,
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
      const hook = getHook();
      if (hook) await hook(session, bytes, source);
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

async function createAgent(app: FastifyInstance, body: Record<string, unknown>) {
  const r = await app.inject({ method: "POST", url: "/api/v1/agents", headers: OP, payload: body });
  expect(r.statusCode).toBe(201);
  const j = r.json();
  return { id: j.agent.id as string, token: j.token as string, headers: { authorization: `Bearer ${j.token as string}` } };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("租约 REST（/sessions/:id/lease）", () => {
  let app: FastifyInstance;
  let registry: SessionRegistry;
  let calls: Call[];
  let hook: WriteHook | undefined;

  beforeEach(async () => {
    calls = [];
    hook = undefined;
    registry = new SessionRegistry({ ringBytes: 16 * 1024, maxSessions: 32, ringBytesTotal: 64 * 1024 * 1024 });
    app = buildApp({ config: cfg, registry, sessions: fakeService(registry, calls, () => hook) });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  async function newSession(writerPolicy = "shared", headers: Record<string, string> = OP) {
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers,
      payload: { kind: "shell", writerPolicy },
    });
    expect(r.statusCode).toBe(201);
    return r.json().id as string;
  }

  const leaseGet = (sid: string, headers: Record<string, string>) =>
    app.inject({ method: "GET", url: `/api/v1/sessions/${sid}/lease`, headers });
  const leasePost = (sid: string, action: "claim" | "renew" | "release", headers: Record<string, string>, payload: unknown = {}) =>
    app.inject({ method: "POST", url: `/api/v1/sessions/${sid}/lease/${action}`, headers, payload: payload as any });

  it("GET lease：任意有效身份（含 viewer）可查；未认证 401；不存在 404；scope 外 403", async () => {
    const sid = await newSession("exclusive-lease");
    expect((await leaseGet(sid, {})).statusCode).toBe(401);
    const viewer = await leaseGet(sid, VW);
    expect(viewer.statusCode).toBe(200);
    expect(viewer.json()).toEqual({ sessionId: sid, writerPolicy: "exclusive-lease", lease: null });

    expect((await leaseGet("nope", OP)).statusCode).toBe(404);
    expect((await leaseGet("nope", OP)).json().code).toBe("SESSION_NOT_FOUND");
    expect((await leasePost("nope", "claim", OP)).statusCode).toBe(404);

    const owned = await createAgent(app, { name: "lease-owned", role: "agent", scope: "owned" });
    const outGet = await leaseGet(sid, owned.headers);
    expect(outGet.statusCode).toBe(403);
    expect(outGet.json().code).toBe("SESSION_OUT_OF_SCOPE");
    for (const action of ["claim", "renew", "release"] as const) {
      const r = await leasePost(sid, action, owned.headers);
      expect(r.statusCode, action).toBe(403);
      expect(r.json().code, action).toBe("SESSION_OUT_OF_SCOPE");
    }
    // 自建会话可见且可管理租约
    const ownSid = await newSession("exclusive-lease", owned.headers);
    expect(ownSid).toBeTruthy();
    const ownGet = await leaseGet(ownSid, owned.headers);
    expect(ownGet.statusCode).toBe(200);
    const ownClaim = await leasePost(ownSid, "claim", owned.headers);
    expect(ownClaim.statusCode).toBe(200);
    expect(ownClaim.json().lease.owner).toBe(`agent:${owned.id}`);
  });

  it("viewer 不能 claim/renew/release（403 FORBIDDEN）；租约管理本身不受 writerPolicy 限制", async () => {
    const sid = await newSession("human-only");
    for (const action of ["claim", "renew", "release"] as const) {
      const r = await leasePost(sid, action, VW, { force: false });
      expect(r.statusCode, action).toBe(403);
      expect(r.json().code, action).toBe("FORBIDDEN");
    }
    // human-only 下 agent 仍可 claim/renew/release（只是不能写/信号）
    const claim = await leasePost(sid, "claim", AG, { ttlMs: 5000 });
    expect(claim.statusCode).toBe(200);
    expect(claim.json()).toMatchObject({
      sessionId: sid,
      writerPolicy: "human-only",
      lease: { sessionId: sid, owner: "static:agent", role: "agent", ttlMs: 5000 },
    });
    expect((await leasePost(sid, "renew", AG)).statusCode).toBe(200);
    const rel = await leasePost(sid, "release", AG);
    expect(rel.statusCode).toBe(200);
    expect(rel.json()).toMatchObject({ writerPolicy: "human-only", lease: null, released: true, releasedOwner: "static:agent" });
  });

  it("claim/renew/release 语义与响应字段：同 owner 续租、显式 ttl、他人冲突、force 仅 operator", async () => {
    const sid = await newSession("exclusive-lease");
    const agConn = await createAgent(app, { name: "lease-agent", role: "agent", scope: "all" });
    const opConn = await createAgent(app, { name: "lease-op", role: "operator", scope: "all" });

    const c1 = await leasePost(sid, "claim", AG, { ttlMs: 10000 });
    expect(c1.statusCode).toBe(200);
    const lease1 = c1.json().lease;
    expect(c1.json().sessionId).toBe(sid);
    expect(c1.json().writerPolicy).toBe("exclusive-lease");
    expect(lease1).toMatchObject({ sessionId: sid, owner: "static:agent", role: "agent", ttlMs: 10000 });
    expect(lease1.expiresAt - lease1.claimedAt).toBe(10000);

    const c2 = await leasePost(sid, "claim", AG);
    expect(c2.statusCode).toBe(200);
    expect(c2.json().lease).toMatchObject({
      owner: "static:agent",
      ttlMs: 10000,
      claimedAt: lease1.claimedAt,
    });
    expect(c2.json().lease.expiresAt).toBeGreaterThanOrEqual(lease1.expiresAt);

    const c3 = await leasePost(sid, "claim", AG, { ttlMs: 20000 });
    expect(c3.statusCode).toBe(200);
    expect(c3.json().lease.ttlMs).toBe(20000);
    expect(c3.json().lease.claimedAt).toBe(lease1.claimedAt);

    // 冲突：他人 claim/renew/release（非 force）→423 LEASE_HELD detail{holder,expiresAt}
    const held = c3.json().lease;
    for (const [action, headers, payload] of [
      ["claim", agConn.headers, {}],
      ["renew", agConn.headers, {}],
      ["release", agConn.headers, {}],
    ] as const) {
      const r = await leasePost(sid, action, headers, payload);
      expect(r.statusCode, action).toBe(423);
      expect(r.json().code, action).toBe("LEASE_HELD");
      expect(r.json().detail, action).toEqual({ holder: "static:agent", expiresAt: held.expiresAt });
    }
    // force:true 只有实时 operator 角色可用：非 operator 即使租约空闲也 FORBIDDEN
    for (const headers of [AG, agConn.headers]) {
      const r = await leasePost(sid, "release", headers, { force: true });
      expect(r.statusCode).toBe(403);
      expect(r.json().code).toBe("FORBIDDEN");
    }
    const idleSid = await newSession("shared");
    for (const headers of [AG, agConn.headers]) {
      const r = await leasePost(idleSid, "release", headers, { force: true });
      expect(r.statusCode).toBe(403);
      expect(r.json().code).toBe("FORBIDDEN");
    }

    // renew：省略 ttl 沿用；显式更新；claimedAt 不变
    const r1 = await leasePost(sid, "renew", AG);
    expect(r1.statusCode).toBe(200);
    expect(r1.json().lease).toMatchObject({ owner: "static:agent", ttlMs: 20000, claimedAt: lease1.claimedAt });
    expect(r1.json().lease.expiresAt).toBeGreaterThanOrEqual(held.expiresAt);
    const r2 = await leasePost(sid, "renew", AG, { ttlMs: 5000 });
    expect(r2.statusCode).toBe(200);
    expect(r2.json().lease).toMatchObject({ ttlMs: 5000, claimedAt: lease1.claimedAt });
    expect(r2.json().lease.expiresAt - r2.json().lease.claimedAt).toBeGreaterThanOrEqual(5000);

    // 严格 body 校验：未知字段/非法 ttl/非布尔 force →400 BAD_REQUEST，且不影响当前租约
    const current = r2.json().lease;
    const badClaimBodies: unknown[] = [
      { ttlMs: 4999 },
      { ttlMs: 300001 },
      { ttlMs: 1.5 },
      { ttlMs: "5000" },
      { ttlMs: null },
      { ttlMs: true },
      { extra: 1 },
      { ttlMs: 5000, extra: true },
      [1],
    ];
    for (const body of badClaimBodies) {
      const c = await leasePost(sid, "claim", AG, body);
      expect(c.statusCode, JSON.stringify(body)).toBe(400);
      expect(c.json().code).toBe("BAD_REQUEST");
      const rn = await leasePost(sid, "renew", AG, body);
      expect(rn.statusCode, `renew ${JSON.stringify(body)}`).toBe(400);
    }
    for (const body of [{ force: "true" }, { force: 1 }, { force: null }, { extra: 1 }, { force: false, extra: 1 }, [true]]) {
      const r = await leasePost(sid, "release", OP, body);
      expect(r.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await leaseGet(sid, VW)).json().lease).toEqual(current);

    // operator 角色（含 operator AgentConnection）可 force 释放他人租约；响应 releasedOwner=原 owner
    const force = await leasePost(sid, "release", opConn.headers, { force: true });
    expect(force.statusCode).toBe(200);
    expect(force.json()).toEqual({
      sessionId: sid,
      writerPolicy: "exclusive-lease",
      lease: null,
      released: true,
      releasedOwner: "static:agent",
    });
    // 重复 release（无租约）幂等成功；operator 释放无人租约 released:false
    for (const headers of [OP, opConn.headers]) {
      const again = await leasePost(sid, "release", headers, { force: true });
      expect(again.statusCode).toBe(200);
      expect(again.json()).toMatchObject({ released: false, releasedOwner: null, lease: null });
    }
    const plain = await leasePost(sid, "release", OP);
    expect(plain.statusCode).toBe(200);
    expect(plain.json()).toMatchObject({ released: false, releasedOwner: null });

    // 释放后 renew →409 LEASE_NOT_HELD detail{sessionId}
    const rn = await leasePost(sid, "renew", AG);
    expect(rn.statusCode).toBe(409);
    expect(rn.json().code).toBe("LEASE_NOT_HELD");
    expect(rn.json().detail).toEqual({ sessionId: sid });

    // 释放后他人可抢占新 claim
    const c4 = await leasePost(sid, "claim", agConn.headers, { ttlMs: 5000 });
    expect(c4.statusCode).toBe(200);
    expect(c4.json().lease).toMatchObject({ owner: `agent:${agConn.id}`, role: "agent", ttlMs: 5000 });
    // 持有者显式 release（force 缺省 false）
    const rel = await leasePost(sid, "release", agConn.headers, { force: false });
    expect(rel.statusCode).toBe(200);
    expect(rel.json()).toMatchObject({ released: true, releasedOwner: `agent:${agConn.id}`, lease: null });
  });

  it("同会话并发写由写锁串行（原子性），他人员无租约 423 且不进入服务层", async () => {
    const sid = await newSession("exclusive-lease");
    const agConn = await createAgent(app, { name: "conc-agent", role: "agent", scope: "all" });
    expect((await leasePost(sid, "claim", AG, { ttlMs: 30000 })).statusCode).toBe(200);

    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    let seq = 0;
    hook = async (_session, _bytes, source) => {
      const id = ++seq;
      active += 1;
      maxActive = Math.max(maxActive, active);
      events.push(`start:${id}:${source}`);
      await sleep(25);
      events.push(`end:${id}:${source}`);
      active -= 1;
    };
    const w1 = app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid}/write`,
      headers: AG,
      payload: { data: "one", mode: "raw" },
    });
    const w2 = app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid}/write`,
      headers: AG,
      payload: { data: "two", mode: "raw" },
    });
    const other = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid}/write`,
      headers: agConn.headers,
      payload: { data: "intrude", mode: "raw" },
    });
    expect(other.statusCode).toBe(423);
    expect(other.json().code).toBe("LEASE_HELD");
    const [r1, r2] = await Promise.all([w1, w2]);
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(maxActive).toBe(1);
    expect(events).toHaveLength(4);
    expect(events[0]).toBe("start:1:agent");
    expect(events[1]).toBe("end:1:agent");
    expect(events[2]).toBe("start:2:agent");
    expect(events[3]).toBe("end:2:agent");
    expect(calls.filter((c) => c.source === "agent").map((c) => c.bytes)).toEqual([
      Buffer.from("one", "utf8").toString("hex"),
      Buffer.from("two", "utf8").toString("hex"),
    ]);
    expect(calls.some((c) => c.bytes === Buffer.from("intrude", "utf8").toString("hex"))).toBe(false);
  });

  it("在途写入期间 operator force 释放：在途请求继续完成，不复活租约；后续 agent 写入 423 LEASE_REQUIRED", async () => {
    const sid = await newSession("exclusive-lease");
    const claim = await leasePost(sid, "claim", AG, { ttlMs: 30000 });
    expect(claim.statusCode).toBe(200);
    let started!: () => void;
    const startedP = new Promise<void>((r) => {
      started = r;
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let first = true;
    hook = async () => {
      if (first) {
        first = false;
        started();
        await gate;
      }
    };
    const inFlight = app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid}/write`,
      headers: AG,
      payload: { data: "inflight", mode: "raw" },
    });
    await startedP;
    const forced = await leasePost(sid, "release", OP, { force: true });
    expect(forced.statusCode).toBe(200);
    expect(forced.json()).toMatchObject({ released: true, releasedOwner: "static:agent", lease: null });
    expect((await leaseGet(sid, VW)).json().lease).toBeNull();
    release();
    const res = await inFlight;
    expect(res.statusCode).toBe(200);
    expect(res.json().written).toBe("inflight".length);
    expect(calls).toEqual([
      { type: "write", sessionId: sid, source: "agent", bytes: Buffer.from("inflight", "utf8").toString("hex") },
    ]);
    const before = calls.length;
    const next = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid}/write`,
      headers: AG,
      payload: { data: "after", mode: "raw" },
    });
    expect(next.statusCode).toBe(423);
    expect(next.json().code).toBe("LEASE_REQUIRED");
    expect(next.json().detail).toEqual({ sessionId: sid, policy: "exclusive-lease" });
    expect(calls.length).toBe(before);
    expect((await leaseGet(sid, VW)).json().lease).toBeNull();
  });

  it("operator 写入不续租/不抢占 agent 租约；operator 可持有自己的租约且写入不受影响", async () => {
    const sid = await newSession("exclusive-lease");
    const c = await leasePost(sid, "claim", AG, { ttlMs: 30000 });
    const before = c.json().lease;
    const opWrite = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid}/write`,
      headers: OP,
      payload: { data: "human", mode: "raw" },
    });
    expect(opWrite.statusCode).toBe(200);
    expect(calls[calls.length - 1]).toMatchObject({ source: "human" });
    expect((await leaseGet(sid, VW)).json().lease).toEqual(before);

    const sid2 = await newSession("exclusive-lease");
    const opClaim = await leasePost(sid2, "claim", OP, { ttlMs: 5000 });
    expect(opClaim.statusCode).toBe(200);
    expect((await leasePost(sid2, "claim", AG)).statusCode).toBe(423);
    // operator 持有租约也不阻止 operator 写入；租约保持
    const opWrite2 = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid2}/write`,
      headers: OP,
      payload: { data: "again", mode: "raw" },
    });
    expect(opWrite2.statusCode).toBe(200);
    expect((await leaseGet(sid2, VW)).json().lease.owner).toBe("static:operator");
  });
});
