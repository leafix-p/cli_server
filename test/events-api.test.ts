import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import Fastify from "fastify";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { ReconfigureRequest, SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";
import { EventHub } from "../src/server/events";
import { registerEventRoutes } from "../src/server/routes/events";
import type { Identity } from "../src/server/auth";

const cfg = { tokens: { operator: "op", agent: "ag", viewer: "vw" } } as any;
const OP = { authorization: "Bearer op" };
const AG = { authorization: "Bearer ag" };
const VW = { authorization: "Bearer vw" };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function fakeService(registry: SessionRegistry): SessionService {
  let n = 0;
  return {
    async create(input) {
      const s = registry.create({
        id: `e${++n}`,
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
    async reconnect(s: Session) {
      s.appendSys("reconnect", { by: "user" });
    },
    async reconfigure(s: Session, patch: ReconfigureRequest) {
      if (patch.name !== undefined) s.name = patch.name;
      if (patch.path !== undefined) s.params.path = patch.path;
      if (patch.baudRate !== undefined) s.params.baudRate = patch.baudRate;
      if (patch.shell !== undefined) s.params.shell = patch.shell;
      if (patch.cwd !== undefined) s.params.cwd = patch.cwd;
    },
    async close(s: Session, actor?: string | null) {
      s.close(actor ?? null);
      registry.remove(s.id);
    },
  };
}

async function getEvents(app: FastifyInstance, query: string, headers: Record<string, string> = OP) {
  return app.inject({ method: "GET", url: `/api/v1/events${query}`, headers });
}

async function since0(app: FastifyInstance, query = "", headers: Record<string, string> = OP) {
  const r = await getEvents(app, `?since=0${query ? `&${query}` : ""}`, headers);
  expect(r.statusCode).toBe(200);
  return r.json();
}

async function tailId(app: FastifyInstance, headers: Record<string, string> = OP): Promise<number> {
  const r = await getEvents(app, "", headers);
  expect(r.statusCode).toBe(200);
  expect(r.json().events).toEqual([]);
  return r.json().next;
}

async function createAgent(app: FastifyInstance, body: Record<string, unknown>) {
  const r = await app.inject({ method: "POST", url: "/api/v1/agents", headers: OP, payload: body });
  expect(r.statusCode).toBe(201);
  const j = r.json();
  return { id: j.agent.id as string, token: j.token as string, headers: { authorization: `Bearer ${j.token as string}` } };
}

describe("GET /api/v1/events 与路由事件", () => {
  let app: FastifyInstance;
  let registry: SessionRegistry;

  beforeEach(async () => {
    registry = new SessionRegistry({ ringBytes: 16 * 1024, maxSessions: 32, ringBytesTotal: 64 * 1024 * 1024 });
    app = buildApp({ config: cfg, registry, sessions: fakeService(registry) });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  async function createSession(payload: Record<string, unknown> = { kind: "shell" }, headers = OP) {
    const r = await app.inject({ method: "POST", url: "/api/v1/sessions", headers, payload });
    expect(r.statusCode).toBe(201);
    return r.json();
  }

  async function patchSession(id: string, payload: Record<string, unknown>, headers = OP) {
    return app.inject({ method: "PATCH", url: `/api/v1/sessions/${id}`, headers, payload });
  }

  it("session_created 信封/data 精确；任意有效身份（含 viewer）可读，未认证 401", async () => {
    const unauth = await getEvents(app, "?since=0", {});
    expect(unauth.statusCode).toBe(401);
    const s = await createSession({ kind: "shell", name: "build", writerPolicy: "shared" });
    const all = await since0(app);
    expect(all.events).toHaveLength(1);
    expect(all.events[0]).toMatchObject({
      id: 1,
      type: "session_created",
      sessionId: s.id,
      actor: "static:operator",
      data: { kind: "shell", name: "build", state: "running", createdBy: "operator", createdByConnectionId: null },
    });
    expect(typeof all.events[0].ts).toBe("number");
    expect(all.next).toBe(1);
    expect(all.timedOut).toBe(false);
    expect(all.dropped).toBeUndefined();
    const viewer = await since0(app, "", VW);
    expect(viewer.events.map((e: any) => e.id)).toEqual([1]);
    const agent = await since0(app, "", AG);
    expect(agent.events.map((e: any) => e.id)).toEqual([1]);
  });

  it("DELETE 清理活跃租约并依次发 lease_released(session_closed)、session_state、session_closed(deleted)", async () => {
    const s = await createSession();
    const claim = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/lease/claim`,
      headers: OP,
      payload: {},
    });
    expect(claim.statusCode).toBe(200);
    const base = await tailId(app);
    const del = await app.inject({ method: "DELETE", url: `/api/v1/sessions/${s.id}`, headers: OP });
    expect(del.statusCode).toBe(200);
    const { events } = await since0(app, `&sessionId=${s.id}`);
    const tail = events.filter((e: any) => e.id > base);
    expect(tail.map((e: any) => e.type)).toEqual(["lease_released", "session_state", "session_closed"]);
    expect(tail[0]).toMatchObject({
      actor: "static:operator",
      data: { owner: "static:operator", reason: "session_closed" },
    });
    expect(tail[1]).toMatchObject({ actor: "static:operator", data: { from: "running", to: "closed" } });
    expect(tail[2]).toMatchObject({ actor: "static:operator", data: { reason: "deleted" } });
    // 租约确实清理
    const leaseAfter = await app.inject({ method: "GET", url: `/api/v1/sessions/${s.id}/lease`, headers: OP });
    expect(leaseAfter.statusCode).toBe(404);
  });

  it("PATCH：改名发 session_renamed（仅实际变化）；重配/设置 writerPolicy 发 session_reconfigured 且 changes 按序", async () => {
    const s = await createSession({ kind: "shell", shell: "cmd" });
    const base = (await tailId(app)) + 1;
    const r1 = await patchSession(s.id, { name: "build" });
    expect(r1.statusCode).toBe(200);
    const r2 = await patchSession(s.id, { name: "build" });
    expect(r2.statusCode).toBe(200);
    let evs = (await since0(app, `&sessionId=${s.id}`)).events.filter((e: any) => e.id >= base);
    expect(evs.map((e: any) => e.type)).toEqual(["session_renamed"]);
    expect(evs[0]).toMatchObject({ actor: "static:operator", data: { oldName: null, newName: "build" } });

    const before3 = (await tailId(app)) + 1;
    const r3 = await patchSession(s.id, {
      name: "build2",
      shell: "pwsh",
      cwd: "E:\\tmp",
      writerPolicy: "exclusive-lease",
    });
    expect(r3.statusCode).toBe(200);
    expect(r3.json().name).toBe("build2");
    expect(r3.json().writerPolicy).toBe("exclusive-lease");
    evs = (await since0(app, `&sessionId=${s.id}`)).events.filter((e: any) => e.id >= before3);
    expect(evs.map((e: any) => [e.type, e.actor, e.data])).toEqual([
      ["session_renamed", "static:operator", { oldName: "build", newName: "build2" }],
      [
        "session_reconfigured",
        "static:operator",
        { changes: ["shell", "cwd", "writerPolicy"], writerPolicy: "exclusive-lease" },
      ],
    ]);

    const before4 = (await tailId(app)) + 1;
    const r4 = await patchSession(s.id, { writerPolicy: "human-only" });
    expect(r4.statusCode).toBe(200);
    expect(r4.json().writerPolicy).toBe("human-only");
    evs = (await since0(app, `&sessionId=${s.id}`)).events.filter((e: any) => e.id >= before4);
    expect(evs.map((e: any) => [e.type, e.data])).toEqual([
      ["session_reconfigured", { changes: ["writerPolicy"], writerPolicy: "human-only" }],
    ]);

    // 只改名不发 session_reconfigured；空 PATCH 无事件
    const before5 = (await tailId(app)) + 1;
    const r5 = await patchSession(s.id, { name: "only-name" });
    expect(r5.statusCode).toBe(200);
    const r6 = await patchSession(s.id, {});
    expect(r6.statusCode).toBe(200);
    evs = (await since0(app, `&sessionId=${s.id}`)).events.filter((e: any) => e.id >= before5);
    expect(evs.map((e: any) => e.type)).toEqual(["session_renamed"]);
  });

  it("PATCH serial 的 changes 只含实际生效的 path/baudRate；无关字段不计入", async () => {
    const s = await createSession({ kind: "serial", path: "COM1", baudRate: 115200 });
    const before = (await tailId(app)) + 1;
    const r = await patchSession(s.id, { path: "COM9", baudRate: 921600, shell: "ignored", cwd: "ignored" });
    expect(r.statusCode).toBe(200);
    const evs = (await since0(app, `&sessionId=${s.id}`)).events.filter((e: any) => e.id >= before);
    expect(evs.map((e: any) => e.data)).toEqual([
      { changes: ["path", "baudRate"], writerPolicy: "shared" },
    ]);
  });

  it("非法 writerPolicy / name 400 且不产生事件、不改状态；POST 非法 writerPolicy 400", async () => {
    const s = await createSession();
    const base = await tailId(app);
    for (const bad of ["bogus", "", null, 1, "SHARED"]) {
      const r = await patchSession(s.id, { writerPolicy: bad });
      expect(r.statusCode).toBe(400);
      expect(r.json().code).toBe("BAD_REQUEST");
    }
    for (const badName of ["", "   ", "x".repeat(65), "a\u0007b", "a\nb", 123]) {
      const r = await patchSession(s.id, { name: badName });
      expect(r.statusCode).toBe(400);
    }
    expect(registry.get(s.id)!.params.writerPolicy).toBeUndefined();
    expect(registry.get(s.id)!.name).toBeUndefined();
    const post = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "shell", writerPolicy: "nope" },
    });
    expect(post.statusCode).toBe(400);
    const evs = (await since0(app)).events.filter((e: any) => e.id > base);
    expect(evs).toEqual([]);
  });

  it("租约 REST 产生 lease_claimed / lease_released 事件：新 claim、同 owner 再次 claim 不重发、force/release/空释放", async () => {
    const s = await createSession();
    const base = await tailId(app);
    const claim1 = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/lease/claim`,
      headers: AG,
      payload: { ttlMs: 10000 },
    });
    expect(claim1.statusCode).toBe(200);
    const lease1 = claim1.json().lease;
    expect(lease1).toMatchObject({ sessionId: s.id, owner: "static:agent", role: "agent", ttlMs: 10000 });
    let evs = (await since0(app, `&sessionId=${s.id}`)).events.filter((e: any) => e.id > base);
    expect(evs.map((e: any) => [e.type, e.actor, e.data])).toEqual([
      [
        "lease_claimed",
        "static:agent",
        { owner: "static:agent", role: "agent", ttlMs: 10000, expiresAt: lease1.expiresAt },
      ],
    ]);
    const afterClaim = (await tailId(app)) + 1;
    // 同 owner 再次 claim 只延长不发事件；renew 不发事件
    const claim2 = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/lease/claim`,
      headers: AG,
      payload: {},
    });
    expect(claim2.statusCode).toBe(200);
    expect(claim2.json().lease.ttlMs).toBe(10000);
    const renew = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/lease/renew`,
      headers: AG,
      payload: { ttlMs: 20000 },
    });
    expect(renew.statusCode).toBe(200);
    expect(renew.json().lease.ttlMs).toBe(20000);
    evs = (await since0(app, `&sessionId=${s.id}`)).events.filter((e: any) => e.id >= afterClaim);
    expect(evs).toEqual([]);

    // 他人 claim/renew → 423 LEASE_HELD，无事件
    const heldClaim = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/lease/claim`,
      headers: OP,
      payload: {},
    });
    expect(heldClaim.statusCode).toBe(423);
    expect(heldClaim.json()).toMatchObject({
      code: "LEASE_HELD",
      detail: { holder: "static:agent", expiresAt: renew.json().lease.expiresAt },
    });

    // operator force 释放
    const force = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/lease/release`,
      headers: OP,
      payload: { force: true },
    });
    expect(force.statusCode).toBe(200);
    expect(force.json()).toMatchObject({ released: true, releasedOwner: "static:agent", lease: null });
    evs = (await since0(app, `&sessionId=${s.id}`)).events.filter((e: any) => e.id >= afterClaim);
    expect(evs.map((e: any) => [e.type, e.actor, e.data])).toEqual([
      ["lease_released", "static:operator", { owner: "static:agent", reason: "forced" }],
    ]);

    // 无租约 release 幂等无事件
    const afterForce = (await tailId(app)) + 1;
    const idle = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/lease/release`,
      headers: OP,
      payload: {},
    });
    expect(idle.statusCode).toBe(200);
    expect(idle.json()).toMatchObject({ released: false, releasedOwner: null, lease: null });
    // agent 重新 claim → 新事件；agent 自己 release → released 事件
    const claim3 = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/lease/claim`,
      headers: AG,
      payload: { ttlMs: 5000 },
    });
    expect(claim3.statusCode).toBe(200);
    const rel = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/lease/release`,
      headers: AG,
      payload: {},
    });
    expect(rel.statusCode).toBe(200);
    expect(rel.json()).toMatchObject({ released: true, releasedOwner: "static:agent", lease: null });
    evs = (await since0(app, `&sessionId=${s.id}`)).events.filter((e: any) => e.id >= afterForce);
    expect(evs.map((e: any) => [e.type, e.actor, e.data])).toEqual([
      [
        "lease_claimed",
        "static:agent",
        { owner: "static:agent", role: "agent", ttlMs: 5000, expiresAt: claim3.json().lease.expiresAt },
      ],
      ["lease_released", "static:agent", { owner: "static:agent", reason: "released" }],
    ]);
  });

  it("查询过滤：kinds 多值/去重、sessionId、limit、since 省略=仅新事件、空字符串等同省略", async () => {
    const s1 = await createSession({ kind: "shell", name: "one" });
    const s2 = await createSession({ kind: "shell", name: "two" });
    await app.inject({ method: "PATCH", url: `/api/v1/sessions/${s1.id}`, headers: OP, payload: { name: "one-b" } });
    await app.inject({ method: "POST", url: `/api/v1/sessions/${s1.id}/lease/claim`, headers: AG, payload: {} });
    await app.inject({ method: "POST", url: `/api/v1/sessions/${s1.id}/lease/release`, headers: AG, payload: {} });
    const all = await since0(app);
    expect(all.events.map((e: any) => e.type)).toEqual([
      "session_created",
      "session_created",
      "session_renamed",
      "lease_claimed",
      "lease_released",
    ]);
    const kinds = await since0(app, "kinds=lease_claimed,lease_released,lease_claimed, session_created");
    expect(kinds.events.map((e: any) => e.type)).toEqual([
      "session_created",
      "session_created",
      "lease_claimed",
      "lease_released",
    ]);
    expect(kinds.next).toBe(5);
    const bySession = await since0(app, `sessionId=${s1.id}&kinds=session_renamed,lease_claimed`);
    expect(bySession.events.map((e: any) => e.id)).toEqual([3, 4]);
    expect(bySession.next).toBe(5); // scannedThrough=lastId
    const limited = await since0(app, "limit=2");
    expect(limited.events.map((e: any) => e.id)).toEqual([1, 2]);
    expect(limited.next).toBe(2);
    const limitedNext = await getEvents(app, "?since=2&limit=2");
    expect(limitedNext.json().events.map((e: any) => e.id)).toEqual([3, 4]);
    expect(limitedNext.json().next).toBe(4);
    // 空字符串等同省略；since 省略=只关注请求之后的新事件
    const empty = await getEvents(app, "?since=&kinds=&sessionId=&timeoutMs=&limit=");
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ events: [], next: 5, timedOut: false });
    const baseline = empty.json().next;
    await app.inject({ method: "PATCH", url: `/api/v1/sessions/${s2.id}`, headers: OP, payload: { name: "two-b" } });
    const after = await getEvents(app, `?since=${baseline}`);
    expect(after.json().events.map((e: any) => [e.id, e.type, e.sessionId])).toEqual([[6, "session_renamed", s2.id]]);
    expect(after.json().next).toBe(6);
    // sessionId 不存在/无匹配只得到空结果
    const none = await since0(app, "sessionId=nope");
    expect(none).toEqual({ events: [], next: 6, timedOut: false });
    expect(s2.id).not.toBe(s1.id);
  });

  it("查询参数校验：非法 since/kinds/timeoutMs/limit →400 BAD_REQUEST", async () => {
    const badQueries = [
      "since=-1",
      "since=abc",
      "since=1.5",
      "since=NaN",
      "since=Infinity",
      "kinds=nope",
      "kinds=session_created,",
      "kinds=session_created,,session_state",
      "kinds=%20",
      "timeoutMs=-1",
      "timeoutMs=abc",
      "timeoutMs=1.5",
      "limit=0",
      "limit=-2",
      "limit=abc",
      "limit=1.5",
    ];
    for (const q of badQueries) {
      const r = await getEvents(app, `?${q}`);
      expect(r.statusCode, q).toBe(400);
      expect(r.json().code, q).toBe("BAD_REQUEST");
    }
    // 上限截断不报错
    await createSession();
    const hugeLimit = await getEvents(app, "?since=0&limit=999999");
    expect(hugeLimit.statusCode).toBe(200);
    const hugeTimeoutZero = await getEvents(app, "?since=0&timeoutMs=999999&limit=1");
    expect(hugeTimeoutZero.statusCode).toBe(200);
  });

  it("短轮询 timeoutMs=0 立即返回；长轮询挂起直到匹配且可见事件到来（非匹配不唤醒）", async () => {
    const s = await createSession();
    const base = await tailId(app);
    const t0 = Date.now();
    const immediate = await getEvents(app, `?since=${base}&timeoutMs=0`);
    expect(immediate.json()).toEqual({ events: [], next: base, timedOut: false });
    expect(Date.now() - t0).toBeLessThan(300);

    let settled = false;
    const pending = getEvents(app, `?since=${base}&kinds=session_renamed&sessionId=${s.id}&timeoutMs=1500`);
    void pending.then(() => {
      settled = true;
    });
    // 非匹配类型不唤醒
    await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${s.id}`,
      headers: OP,
      payload: { writerPolicy: "human-only" },
    });
    await sleep(25);
    expect(settled).toBe(false);
    // 其它会话的匹配类型不唤醒
    const s2 = await createSession();
    await app.inject({ method: "PATCH", url: `/api/v1/sessions/${s2.id}`, headers: OP, payload: { name: "other" } });
    await sleep(25);
    expect(settled).toBe(false);
    // 匹配且可见事件到来 → 立即返回，不等到超时
    const started = Date.now();
    await app.inject({ method: "PATCH", url: `/api/v1/sessions/${s.id}`, headers: OP, payload: { name: "wake" } });
    const res = await pending;
    expect(settled).toBe(true);
    expect(Date.now() - started).toBeLessThan(500);
    expect(res.statusCode).toBe(200);
    const j = res.json();
    expect(j.timedOut).toBe(false);
    expect(j.events).toHaveLength(1);
    expect(j.events[0]).toMatchObject({
      type: "session_renamed",
      sessionId: s.id,
      actor: "static:operator",
      data: { oldName: null, newName: "wake" },
    });
    expect(j.next).toBe(j.events[0].id);
  });

  it("长轮询超时返回 timedOut:true、events=[]、next=lastId（推进越过被过滤事件）", async () => {
    const s = await createSession();
    const base = await tailId(app);
    const pending = getEvents(app, `?since=${base}&kinds=lease_claimed&timeoutMs=80`);
    await sleep(10);
    // 过滤掉的 session_reconfigured 推进 lastId 但不唤醒
    await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${s.id}`,
      headers: OP,
      payload: { writerPolicy: "human-only" },
    });
    const t0 = Date.now();
    const res = await pending;
    expect(Date.now() - t0).toBeGreaterThanOrEqual(40);
    const j = res.json();
    expect(j.timedOut).toBe(true);
    expect(j.events).toEqual([]);
    expect(j.next).toBe(base + 1);
    // 之后新匹配事件用 next 续读
    await app.inject({ method: "POST", url: `/api/v1/sessions/${s.id}/lease/claim`, headers: AG, payload: {} });
    const next = await getEvents(app, `?since=${j.next}&kinds=lease_claimed`);
    expect(next.json().events.map((e: any) => e.type)).toEqual(["lease_claimed"]);
    expect(next.json().events[0].id).toBe(j.next + 1);
  });

  it("多个并发长轮询互相独立：不同 kinds 各自等待，同一事件可被多个等待者分别收到", async () => {
    const s = await createSession();
    const base = await tailId(app);
    const wRename = getEvents(app, `?since=${base}&kinds=session_renamed&timeoutMs=1500`);
    const wRename2 = getEvents(app, `?since=${base}&kinds=session_renamed&timeoutMs=1500`);
    const wLease = getEvents(app, `?since=${base}&kinds=lease_claimed&timeoutMs=1500`);
    let leaseSettled = false;
    void wLease.then(() => {
      leaseSettled = true;
    });
    await sleep(15);
    await app.inject({ method: "PATCH", url: `/api/v1/sessions/${s.id}`, headers: OP, payload: { name: "n1" } });
    const [a, b] = await Promise.all([wRename, wRename2]);
    expect(a.json().events.map((e: any) => e.type)).toEqual(["session_renamed"]);
    expect(b.json().events.map((e: any) => e.id)).toEqual(a.json().events.map((e: any) => e.id));
    expect(a.json().next).toBe(a.json().events[0].id);
    await sleep(20);
    expect(leaseSettled).toBe(false);
    await app.inject({ method: "POST", url: `/api/v1/sessions/${s.id}/lease/claim`, headers: AG, payload: {} });
    const l = await wLease;
    expect(l.json().timedOut).toBe(false);
    expect(l.json().events.map((e: any) => e.type)).toEqual(["lease_claimed"]);
    expect(l.json().next).toBe(l.json().events[0].id);
  });

  it("AgentConnection scope 过滤：不可见会话的事件静默跳过并推进 next；自建会话删除后仍可见其事件", async () => {
    const owned = await createAgent(app, { name: "owned-events", role: "agent", scope: "owned" });
    const opSession = await createSession({ kind: "shell", name: "op-session" });
    const ownSession = await createSession({ kind: "shell", name: "own-session" }, owned.headers);
    expect(ownSession.createdByConnectionId).toBe(owned.id);
    const base = await tailId(app);
    // operator 修改两个会话：owned 只能看到自己会话的事件
    await app.inject({ method: "PATCH", url: `/api/v1/sessions/${opSession.id}`, headers: OP, payload: { name: "op2" } });
    const ownRename = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${ownSession.id}`,
      headers: OP,
      payload: { name: "own2" },
    });
    expect(ownRename.statusCode).toBe(200);
    const latest = (await tailId(app, owned.headers)) as number;
    // tailId 的 next 已经推进到 lastId（包括不可见事件）
    expect(latest).toBeGreaterThan(base);
    const seen = await getEvents(app, `?since=${base}`, owned.headers);
    expect(seen.json().events.map((e: any) => e.sessionId)).toEqual([ownSession.id]);
    expect(seen.json().events[0]).toMatchObject({ type: "session_renamed", data: { oldName: "own-session", newName: "own2" } });
    expect(seen.json().next).toBe(latest);
    // 不可见事件之后紧接着只有不可见事件：返回空，next 仍推进到 lastId
    const mark = latest;
    await app.inject({ method: "PATCH", url: `/api/v1/sessions/${opSession.id}`, headers: OP, payload: { name: "op3" } });
    const afterHidden = await getEvents(app, `?since=${mark}`, owned.headers);
    expect(afterHidden.json().events).toEqual([]);
    expect(afterHidden.json().next).toBe(mark + 1);
    // 自建会话 DELETE：其 state/closed 事件对 owned 仍可见（ownerOf 历史）
    const del = await app.inject({ method: "DELETE", url: `/api/v1/sessions/${ownSession.id}`, headers: owned.headers });
    expect(del.statusCode).toBe(200);
    const afterDel = await getEvents(app, `?since=${mark + 1}`, owned.headers);
    expect(afterDel.json().events.map((e: any) => e.type)).toEqual(["session_state", "session_closed"]);
    expect(afterDel.json().events.every((e: any) => e.sessionId === ownSession.id)).toBe(true);
    // 另一个 owned 连接看不到这些事件
    const ownedB = await createAgent(app, { name: "owned-events-b", role: "agent", scope: "owned" });
    const fromB = await getEvents(app, `?since=${mark + 1}`, ownedB.headers);
    expect(fromB.json().events).toEqual([]);
  });

  it("缓冲容量 1000 淘汰后 API 报告 dropped，按 next 续读不重不漏", async () => {
    const s = await createSession(); // id1 session_created
    // 再产生 1001 条 session_renamed（id2..1002），淘汰最旧 id1、id2，缓冲保留 [3..1002]
    for (let i = 0; i < 1001; i++) {
      const r = await app.inject({
        method: "PATCH",
        url: `/api/v1/sessions/${s.id}`,
        headers: OP,
        payload: { name: `n${i}` },
      });
      expect(r.statusCode).toBe(200);
    }
    const first = await getEvents(app, "?since=0&limit=500");
    const j1 = first.json();
    expect(j1.dropped).toEqual({ from: 1, to: 3 });
    expect(j1.events).toHaveLength(500);
    expect(j1.events[0].id).toBe(3);
    expect(j1.events[499].id).toBe(502);
    expect(j1.next).toBe(502);
    const second = await getEvents(app, `?since=${j1.next}&limit=500`);
    const j2 = second.json();
    expect(j2.dropped).toBeUndefined();
    expect(j2.events).toHaveLength(500);
    expect(j2.events[0].id).toBe(503);
    expect(j2.events[499].id).toBe(1002);
    expect(j2.next).toBe(1002);
    const third = await getEvents(app, `?since=${j2.next}&limit=500`);
    expect(third.json()).toEqual({ events: [], next: 1002, timedOut: false });
  }, 30000);

  it("真实 HTTP 长轮询客户端断开：移除等待者，不保留占位、不挂起", async () => {
    const hub = new EventHub();
    const reg = new SessionRegistry({ ringBytes: 1024, maxSessions: 4, ringBytesTotal: 1024 * 1024 });
    const identity: Identity = {
      role: "operator",
      via: "bearer",
      actor: "static:operator",
      credentialKind: "static",
      connectionId: null,
      connectionName: null,
      client: "generic",
      scope: "all",
      sessionIds: [],
      limits: null,
    };
    const f = Fastify({ logger: false });
    f.register(
      async (api) => {
        registerEventRoutes(api, {
          auth: { requireRead: () => identity } as never,
          events: hub,
          registry: reg,
        });
      },
      { prefix: "/api/v1" },
    );
    await f.listen({ port: 0, host: "127.0.0.1" });
    const port = (f.server.address() as AddressInfo).port;
    try {
      const req = http.get(
        {
          host: "127.0.0.1",
          port,
          path: "/api/v1/events?since=0&timeoutMs=30000&limit=10",
          headers: { authorization: "Bearer test" },
        },
        () => {},
      );
      req.on("error", () => {});
      for (let i = 0; i < 100 && hub.waiterCount === 0; i++) await sleep(5);
      expect(hub.waiterCount).toBe(1);
      req.destroy();
      for (let i = 0; i < 200 && hub.waiterCount > 0; i++) await sleep(5);
      expect(hub.waiterCount).toBe(0);
      // 断开后再发事件不会抛错，也不会留下等待者
      hub.emit({ type: "session_state", sessionId: "x", data: { from: "running", to: "closed" } });
      await sleep(10);
      expect(hub.waiterCount).toBe(0);
    } finally {
      await f.close();
    }
  });
});
