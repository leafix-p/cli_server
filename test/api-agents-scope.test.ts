import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

const cfg = {
  tokens: { operator: "op", agent: "ag", viewer: "vw" },
  port: 8848,
  limits: { maxSessions: 64, ringBytesTotal: 64 * 1024 * 1024, idleTimeoutMs: 0 },
} as any;

function fakeService(registry: SessionRegistry): SessionService {
  let n = 0;
  return {
    async create(input) {
      return registry.create({
        id: `s${++n}`,
        kind: input.kind,
        name: input.name,
        params: input.params,
        createdBy: input.createdBy,
        createdByActor: input.createdByActor,
        createdByConnectionId: input.createdByConnectionId,
        deviceKey: input.deviceKey,
      });
    },
    async write() {},
    async signal() {},
    async close(s: Session) {
      s.close();
      registry.remove(s.id);
    },
  };
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

let app: FastifyInstance;
let registry: SessionRegistry;

async function newApp(limits: Record<string, unknown> = {}): Promise<FastifyInstance> {
  const mergedLimits = { ...cfg.limits, ...limits };
  registry = new SessionRegistry({
    ringBytes: 64 * 1024,
    maxSessions: mergedLimits.maxSessions,
    ringBytesTotal: 64 * 1024 * 1024,
  });
  const instance = buildApp({
    config: { ...cfg, limits: mergedLimits },
    registry,
    sessions: fakeService(registry),
    agentsFile: null,
    auditFile: null,
  });
  await instance.ready();
  return instance;
}

beforeEach(async () => {
  app = await newApp();
});

afterEach(async () => {
  await app.close();
});

async function createAgent(body: Record<string, unknown>) {
  const res = await app.inject({ method: "POST", url: "/api/v1/agents", headers: auth("op"), payload: body });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { agent: any; token: string };
}

async function createSession(token: string, body: Record<string, unknown> = { kind: "shell" }, url = "/api/v1/sessions") {
  return app.inject({ method: "POST", url, headers: auth(token), payload: body });
}

describe("AgentConnection scope visibility matrix", () => {
  it("owned scope only sees/operates its own sessions and denies out-of-scope with SESSION_OUT_OF_SCOPE", async () => {
    const a = await createAgent({ name: "owned-a" });
    const b = await createAgent({ name: "owned-b" });
    const opSession = (await createSession("op", { kind: "shell", name: "op-owned" })).json();
    const aSessionRes = await createSession(a.token, { kind: "shell", name: "a-owned" });
    expect(aSessionRes.statusCode).toBe(201);
    const aSession = aSessionRes.json();
    const bSession = (await createSession(b.token, { kind: "shell", name: "b-owned" })).json();

    expect(aSession).toMatchObject({
      createdBy: "agent",
      createdByActor: `agent:${a.agent.id}`,
      createdByConnectionId: a.agent.id,
      writerPolicy: "shared",
      lease: null,
    });
    expect(opSession.createdByConnectionId).toBeNull();
    expect(bSession.createdByConnectionId).toBe(b.agent.id);

    // list only contains own sessions
    let list = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: auth(a.token) });
    expect(list.statusCode).toBe(200);
    expect(list.json().sessions.map((s: any) => s.id)).toEqual([aSession.id]);
    list = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: auth(b.token) });
    expect(list.json().sessions.map((s: any) => s.id)).toEqual([bSession.id]);

    const expectStatus = async (
      method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
      url: string,
      token: string,
      status: number,
      code?: string,
      payload?: unknown,
    ) => {
      const res = await app.inject({ method, url, headers: auth(token), payload: payload as any });
      expect(res.statusCode, `${method} ${url}`).toBe(status);
      if (code) expect(res.json().code, `${method} ${url}`).toBe(code);
      return res;
    };

    // Reads: visible own OK, others 403, unknown 404
    await expectStatus("GET", `/api/v1/sessions/${aSession.id}`, a.token, 200);
    await expectStatus("GET", `/api/v1/sessions/${opSession.id}`, a.token, 403, "SESSION_OUT_OF_SCOPE");
    await expectStatus("GET", `/api/v1/sessions/${bSession.id}`, a.token, 403, "SESSION_OUT_OF_SCOPE");
    await expectStatus("GET", "/api/v1/sessions/doesnotexist", a.token, 404, "SESSION_NOT_FOUND");

    // MCP credential endpoints: always 403 FORBIDDEN for any AgentConnection, regardless of visibility/existence.
    await expectStatus("GET", `/api/v1/sessions/${aSession.id}/mcp`, a.token, 403, "FORBIDDEN");
    await expectStatus("GET", `/api/v1/sessions/${opSession.id}/mcp`, a.token, 403, "FORBIDDEN");
    await expectStatus("GET", "/api/v1/sessions/doesnotexist/mcp", a.token, 403, "FORBIDDEN");
    await expectStatus("PATCH", `/api/v1/sessions/${aSession.id}/mcp`, a.token, 403, "FORBIDDEN", { role: "viewer" });
    await expectStatus("PUT", `/api/v1/sessions/${aSession.id}/mcp`, a.token, 403, "FORBIDDEN", { role: "viewer" });

    // PATCH / reconnect / read / write / signal / lease
    await expectStatus("PATCH", `/api/v1/sessions/${aSession.id}`, a.token, 200, undefined, { name: "renamed-a" });
    await expectStatus("PATCH", `/api/v1/sessions/${opSession.id}`, a.token, 403, "SESSION_OUT_OF_SCOPE", { name: "x" });
    await expectStatus("PATCH", "/api/v1/sessions/doesnotexist", a.token, 404, "SESSION_NOT_FOUND", { name: "x" });
    await expectStatus("POST", `/api/v1/sessions/${aSession.id}/reconnect`, a.token, 200);
    await expectStatus("POST", `/api/v1/sessions/${opSession.id}/reconnect`, a.token, 403, "SESSION_OUT_OF_SCOPE");
    await expectStatus("POST", `/api/v1/sessions/${aSession.id}/read`, a.token, 200, undefined, { cursor: 0, until: { idle: true } });
    await expectStatus("POST", `/api/v1/sessions/${opSession.id}/read`, a.token, 403, "SESSION_OUT_OF_SCOPE", { cursor: 0, until: { idle: true } });
    await expectStatus("GET", `/api/v1/sessions/${aSession.id}/read?cursor=0&timeout=1`, a.token, 200);
    await expectStatus("GET", `/api/v1/sessions/${opSession.id}/read?cursor=0&timeout=1`, a.token, 403, "SESSION_OUT_OF_SCOPE");
    await expectStatus("POST", `/api/v1/sessions/${aSession.id}/write`, a.token, 200, undefined, { data: "hi", mode: "raw" });
    await expectStatus("POST", `/api/v1/sessions/${opSession.id}/write`, a.token, 403, "SESSION_OUT_OF_SCOPE", { data: "hi", mode: "raw" });
    await expectStatus("POST", `/api/v1/sessions/${aSession.id}/signal`, a.token, 200, undefined, { kind: "int" });
    await expectStatus("POST", `/api/v1/sessions/${opSession.id}/signal`, a.token, 403, "SESSION_OUT_OF_SCOPE", { kind: "int" });
    await expectStatus("GET", `/api/v1/sessions/${aSession.id}/lease`, a.token, 200);
    await expectStatus("GET", `/api/v1/sessions/${opSession.id}/lease`, a.token, 403, "SESSION_OUT_OF_SCOPE");
    await expectStatus("POST", `/api/v1/sessions/${aSession.id}/lease/claim`, a.token, 200, undefined, { ttlMs: 10000 });
    await expectStatus("POST", `/api/v1/sessions/${opSession.id}/lease/claim`, a.token, 403, "SESSION_OUT_OF_SCOPE", { ttlMs: 10000 });
    await expectStatus("POST", `/api/v1/sessions/${bSession.id}/lease/release`, a.token, 403, "SESSION_OUT_OF_SCOPE", {});
    await expectStatus("POST", `/api/v1/sessions/${aSession.id}/lease/release`, a.token, 200, undefined, {});
    await expectStatus("GET", `/api/v1/sessions/${opSession.id}/export`, a.token, 403, "SESSION_OUT_OF_SCOPE");

    // Logs: visible journal returns chunks (empty for fake service); out-of-scope / unknown / other's logs denied.
    const ownLog = await expectStatus("GET", `/api/v1/sessions/${aSession.id}/log`, a.token, 200);
    expect(ownLog.json()).toEqual({ chunks: [] });
    await expectStatus("GET", `/api/v1/sessions/${opSession.id}/log`, a.token, 403, "SESSION_OUT_OF_SCOPE");
    await expectStatus("GET", "/api/v1/sessions/zzzzzz/log", a.token, 403, "SESSION_OUT_OF_SCOPE");
    await expectStatus("GET", "/api/v1/sessions/bad!/log", a.token, 400, "BAD_REQUEST");

    // DELETE: out-of-scope 403 SESSION_OUT_OF_SCOPE; own allowed for agent role; then history log stays readable.
    await expectStatus("DELETE", `/api/v1/sessions/${opSession.id}`, a.token, 403, "SESSION_OUT_OF_SCOPE");
    await expectStatus("DELETE", `/api/v1/sessions/${bSession.id}`, a.token, 403, "SESSION_OUT_OF_SCOPE");
    await expectStatus("DELETE", `/api/v1/sessions/${aSession.id}`, a.token, 200);
    await expectStatus("GET", `/api/v1/sessions/${aSession.id}`, a.token, 404, "SESSION_NOT_FOUND");
    const historyLog = await expectStatus("GET", `/api/v1/sessions/${aSession.id}/log`, a.token, 200);
    expect(historyLog.json()).toEqual({ chunks: [] });
    list = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: auth(a.token) });
    expect(list.json().sessions).toEqual([]);
    // Other agents still cannot read another connection's history log.
    await expectStatus("GET", `/api/v1/sessions/${aSession.id}/log`, b.token, 403, "SESSION_OUT_OF_SCOPE");

    // Static tokens keep full visibility.
    const opList = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: auth("op") });
    expect(opList.json().sessions.map((s: any) => s.id)).toEqual([opSession.id, bSession.id]);
    const staticAgentList = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: auth("ag") });
    expect(staticAgentList.json().sessions.map((s: any) => s.id)).toEqual([opSession.id, bSession.id]);
    const viewerList = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: auth("vw") });
    expect(viewerList.json().sessions.map((s: any) => s.id)).toEqual([opSession.id, bSession.id]);
  });

  it("selected scope sees listed sessions plus own creations, denies everything else, and reacts to PATCH immediately", async () => {
    const opSession = (await createSession("op", { kind: "shell", name: "selected-target" })).json();
    const other = await createAgent({ name: "selected-other" });
    const otherSession = (await createSession(other.token, { kind: "shell", name: "other-owned" })).json();
    const s = await createAgent({
      name: "selected-agent",
      scope: "selected",
      sessionIds: [opSession.id, "ghost1"],
    });
    // A session created by the selected connection is visible automatically without being listed.
    const ownRes = await createSession(s.token, { kind: "shell", name: "selected-own" });
    expect(ownRes.statusCode).toBe(201);
    const own = ownRes.json();
    expect(s.agent.sessionIds).toEqual([opSession.id, "ghost1"]);

    let list = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: auth(s.token) });
    expect(list.json().sessions.map((x: any) => x.id)).toEqual([opSession.id, own.id]);

    const expectStatus = async (
      method: "GET" | "POST" | "PATCH" | "DELETE",
      url: string,
      status: number,
      code?: string,
      payload?: unknown,
    ) => {
      const res = await app.inject({ method, url, headers: auth(s.token), payload: payload as any });
      expect(res.statusCode, `${method} ${url}`).toBe(status);
      if (code) expect(res.json().code, `${method} ${url}`).toBe(code);
      return res;
    };

    // visible: listed op session and own session
    await expectStatus("GET", `/api/v1/sessions/${opSession.id}`, 200);
    await expectStatus("GET", `/api/v1/sessions/${own.id}`, 200);
    await expectStatus("POST", `/api/v1/sessions/${opSession.id}/write`, 200, undefined, { data: "x", mode: "raw" });
    await expectStatus("PATCH", `/api/v1/sessions/${opSession.id}`, 200, undefined, { name: "selected-renamed" });
    await expectStatus("POST", `/api/v1/sessions/${opSession.id}/reconnect`, 200);
    await expectStatus("POST", `/api/v1/sessions/${opSession.id}/lease/claim`, 200, undefined, { ttlMs: 10000 });
    await expectStatus("POST", `/api/v1/sessions/${opSession.id}/lease/release`, 200, undefined, {});
    const listedLog = await expectStatus("GET", `/api/v1/sessions/${opSession.id}/log`, 200);
    expect(listedLog.json()).toEqual({ chunks: [] });
    // selected ghost id: visible for log query even without a session/journal
    const ghostLog = await expectStatus("GET", "/api/v1/sessions/ghost1/log", 200);
    expect(ghostLog.json()).toEqual({ chunks: [] });
    await expectStatus("GET", "/api/v1/sessions/ghost1", 404, "SESSION_NOT_FOUND");

    // invisible: other connection's session, not listed -> 403 everywhere; unknown valid id -> 404 for session endpoints
    await expectStatus("GET", `/api/v1/sessions/${otherSession.id}`, 403, "SESSION_OUT_OF_SCOPE");
    await expectStatus("GET", `/api/v1/sessions/${otherSession.id}/log`, 403, "SESSION_OUT_OF_SCOPE");
    await expectStatus("POST", `/api/v1/sessions/${otherSession.id}/write`, 403, "SESSION_OUT_OF_SCOPE", { data: "x", mode: "raw" });
    await expectStatus("POST", `/api/v1/sessions/${otherSession.id}/signal`, 403, "SESSION_OUT_OF_SCOPE", { kind: "int" });
    await expectStatus("POST", `/api/v1/sessions/${otherSession.id}/lease/claim`, 403, "SESSION_OUT_OF_SCOPE", { ttlMs: 10000 });
    await expectStatus("GET", "/api/v1/sessions/unlisted1", 404, "SESSION_NOT_FOUND");
    await expectStatus("GET", "/api/v1/sessions/unlisted1/log", 403, "SESSION_OUT_OF_SCOPE");

    // Delete rules: agent-role connection can delete only sessions it created, even when listed.
    await expectStatus("DELETE", `/api/v1/sessions/${opSession.id}`, 403, "FORBIDDEN");
    await expectStatus("DELETE", `/api/v1/sessions/${own.id}`, 200);
    await expectStatus("DELETE", `/api/v1/sessions/${own.id}`, 404, "SESSION_NOT_FOUND");
    // owned history still visible after delete
    const ownHistoryLog = await expectStatus("GET", `/api/v1/sessions/${own.id}/log`, 200);
    expect(ownHistoryLog.json()).toEqual({ chunks: [] });

    // Narrow scope to owned -> selected session disappears immediately; own history remains visible.
    const patched = await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${s.agent.id}`,
      headers: auth("op"),
      payload: { scope: "owned" },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().agent.sessionIds).toEqual([]);
    await expectStatus("GET", `/api/v1/sessions/${opSession.id}`, 403, "SESSION_OUT_OF_SCOPE");
    const ownLogOwned = await expectStatus("GET", `/api/v1/sessions/${own.id}/log`, 200);
    expect(ownLogOwned.json()).toEqual({ chunks: [] });
    list = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: auth(s.token) });
    expect(list.json().sessions).toEqual([]);

    // Widen to all -> every session visible immediately.
    await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${s.agent.id}`,
      headers: auth("op"),
      payload: { scope: "all" },
    });
    await expectStatus("GET", `/api/v1/sessions/${opSession.id}`, 200);
    await expectStatus("GET", `/api/v1/sessions/${otherSession.id}`, 200);
    list = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: auth(s.token) });
    expect(list.json().sessions.map((x: any) => x.id)).toEqual([opSession.id, otherSession.id]);
  });

  it("all scope sees everything, still respects delete ownership and writer policy roles, and operator connections are exempt from policy but not scope", async () => {
    const allAgent = await createAgent({ name: "all-agent", scope: "all", role: "agent" });
    const opConn = await createAgent({ name: "op-owned", scope: "owned", role: "operator" });
    const opSession = (await createSession("op", { kind: "shell", name: "op-base", writerPolicy: "human-only" })).json();
    const connSession = (await createSession(allAgent.token, { kind: "shell", name: "conn-made" })).json();
    const opOwn = (await createSession(opConn.token, { kind: "shell", name: "opconn-made", writerPolicy: "human-only" })).json();
    expect(opOwn).toMatchObject({ createdBy: "operator", createdByActor: `agent:${opConn.agent.id}`, createdByConnectionId: opConn.agent.id });

    // all-scope agent connection sees all three.
    let list = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: auth(allAgent.token) });
    expect(list.json().sessions.map((x: any) => x.id)).toEqual([opSession.id, connSession.id, opOwn.id]);

    // human-only denies agent-role connection even with all scope; operator-role connection is exempt on its own session.
    let res = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${opSession.id}/write`,
      headers: auth(allAgent.token),
      payload: { data: "no", mode: "raw" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("WRITER_POLICY_DENIED");
    res = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${opOwn.id}/write`,
      headers: auth(opConn.token),
      payload: { data: "yes", mode: "raw" },
    });
    expect(res.statusCode).toBe(200);

    // Operator-role connection with owned scope cannot touch OP-created session: out of scope.
    res = await app.inject({ method: "GET", url: `/api/v1/sessions/${opSession.id}`, headers: auth(opConn.token) });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("SESSION_OUT_OF_SCOPE");
    res = await app.inject({
      method: "DELETE",
      url: `/api/v1/sessions/${opSession.id}`,
      headers: auth(opConn.token),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("SESSION_OUT_OF_SCOPE");
    // Its own session is visible and operable; operator role may delete own.
    res = await app.inject({ method: "GET", url: `/api/v1/sessions/${opOwn.id}`, headers: auth(opConn.token) });
    expect(res.statusCode).toBe(200);
    // AgentConnection (even operator role) never gets MCP credential endpoints.
    res = await app.inject({ method: "GET", url: `/api/v1/sessions/${opOwn.id}/mcp`, headers: auth(opConn.token) });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("FORBIDDEN");
    res = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${opOwn.id}/mcp`,
      headers: auth(opConn.token),
      payload: { role: "viewer" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("FORBIDDEN");
    res = await app.inject({ method: "GET", url: `/api/v1/sessions/${opSession.id}/mcp`, headers: auth("op") });
    expect(res.statusCode).toBe(200);

    // Agent-role all-scope connection may read/write non-human-only sessions but delete only its own.
    res = await app.inject({ method: "GET", url: `/api/v1/sessions/${opSession.id}`, headers: auth(allAgent.token) });
    expect(res.statusCode).toBe(200);
    res = await app.inject({ method: "DELETE", url: `/api/v1/sessions/${opSession.id}`, headers: auth(allAgent.token) });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("FORBIDDEN");
    res = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${connSession.id}/write`,
      headers: auth(allAgent.token),
      payload: { data: "ok", mode: "raw" },
    });
    expect(res.statusCode).toBe(200);
    res = await app.inject({ method: "DELETE", url: `/api/v1/sessions/${connSession.id}`, headers: auth(allAgent.token) });
    expect(res.statusCode).toBe(200);

    // Demoting the operator-role connection to viewer immediately removes write power and management rights.
    await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${opConn.agent.id}`,
      headers: auth("op"),
      payload: { role: "viewer" },
    });
    res = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${opOwn.id}/write`,
      headers: auth(opConn.token),
      payload: { data: "no", mode: "raw" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("FORBIDDEN");
    res = await app.inject({ method: "GET", url: "/api/v1/agents", headers: auth(opConn.token) });
    expect(res.statusCode).toBe(403);
    // Static tokens remain full-visibility legacy identities.
    const staticList = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: auth("ag") });
    expect(staticList.json().sessions.map((x: any) => x.id)).toEqual([opSession.id, opOwn.id]);
    res = await app.inject({ method: "GET", url: `/api/v1/sessions/${opSession.id}/mcp`, headers: auth("ag") });
    expect(res.statusCode).toBe(200);
    res = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${opOwn.id}/write`,
      headers: auth("ag"),
      payload: { data: "legacy", mode: "raw" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("WRITER_POLICY_DENIED");
  });
});

describe("AgentConnection maxSessions quota", () => {
  it("enforces default 8, custom limits, returns AGENT_LIMIT_REACHED and releases on delete", async () => {
    const q = await createAgent({ name: "quota-2", limits: { maxSessions: 2 } });
    const opSession = (await createSession("op", { kind: "shell" })).json();

    const q1 = await createSession(q.token, { kind: "shell", name: "q1" });
    expect(q1.statusCode).toBe(201);
    const q2 = await createSession(q.token, { kind: "shell", name: "q2" });
    expect(q2.statusCode).toBe(201);

    // invalid params are rejected before quota checks
    const badKind = await createSession(q.token, { kind: "bogus" });
    expect(badKind.statusCode).toBe(400);
    expect(badKind.json().code).toBe("BAD_REQUEST");
    const badPolicy = await createSession(q.token, { kind: "shell", writerPolicy: "nope" });
    expect(badPolicy.statusCode).toBe(400);
    expect(badPolicy.json().code).toBe("BAD_REQUEST");

    const q3 = await createSession(q.token, { kind: "shell", name: "q3" });
    expect(q3.statusCode).toBe(429);
    expect(q3.json().code).toBe("AGENT_LIMIT_REACHED");
    expect(q3.json().detail).toEqual({ connectionId: q.agent.id, limit: 2, active: 2 });

    let view = (await app.inject({ method: "GET", url: `/api/v1/agents/${q.agent.id}`, headers: auth("op") })).json().agent;
    expect(view.activeSessions).toBe(2);
    view = (await app.inject({ method: "GET", url: "/api/v1/agents", headers: auth("op") })).json().agents.find((a: any) => a.id === q.agent.id);
    expect(view.activeSessions).toBe(2);

    // Static operator tokens are unaffected by a connection's quota and can create sessions alongside.
    const op2 = await createSession("op", { kind: "shell" });
    expect(op2.statusCode).toBe(201);

    // Delete releases a slot immediately.
    const del = await app.inject({ method: "DELETE", url: `/api/v1/sessions/${q1.json().id}`, headers: auth(q.token) });
    expect(del.statusCode).toBe(200);
    view = (await app.inject({ method: "GET", url: `/api/v1/agents/${q.agent.id}`, headers: auth("op") })).json().agent;
    expect(view.activeSessions).toBe(1);
    const q4 = await createSession(q.token, { kind: "shell", name: "q4" });
    expect(q4.statusCode).toBe(201);
    const q5 = await createSession(q.token, { kind: "shell", name: "q5" });
    expect(q5.statusCode).toBe(429);
    expect(q5.json().code).toBe("AGENT_LIMIT_REACHED");

    // Sessions in closed/failed/restored-history states do not occupy slots.
    const q2Session = registry.get(q2.json().id)!;
    q2Session.state = "closed";
    const q6 = await createSession(q.token, { kind: "shell", name: "q6" });
    expect(q6.statusCode).toBe(201);
    const q4Session = registry.get(q4.json().id)!;
    q4Session.state = "failed";
    const q7 = await createSession(q.token, { kind: "shell", name: "q7" });
    expect(q7.statusCode).toBe(201);
    const q6Session = registry.get(q6.json().id)!;
    q6Session.state = "restored-history";
    const q8 = await createSession(q.token, { kind: "shell", name: "q8" });
    expect(q8.statusCode).toBe(201);
    // q7 and q8 are live -> full again.
    const q9 = await createSession(q.token, { kind: "shell", name: "q9" });
    expect(q9.statusCode).toBe(429);
    expect(q9.json().detail).toEqual({ connectionId: q.agent.id, limit: 2, active: 2 });
    view = (await app.inject({ method: "GET", url: `/api/v1/agents/${q.agent.id}`, headers: auth("op") })).json().agent;
    expect(view.activeSessions).toBe(2);

    // A "reconnecting" session counts as live.
    registry.get(q7.json().id)!.state = "reconnecting";
    expect(
      (await app.inject({ method: "GET", url: `/api/v1/agents/${q.agent.id}`, headers: auth("op") })).json().agent.activeSessions,
    ).toBe(2);

    // Existing OP-created session still around; nothing leaked from rejected requests.
    expect(registry.get(opSession.id)).toBeDefined();
  });

  it("defaults to maxSessions=8 and enforces the default boundary", async () => {
    const d = await createAgent({ name: "default-quota" });
    expect(d.agent.limits).toEqual({ maxSessions: 8 });
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      const res = await createSession(d.token, { kind: "shell", name: `d${i}` });
      expect(res.statusCode, `session ${i}`).toBe(201);
      ids.push(res.json().id);
    }
    const ninth = await createSession(d.token, { kind: "shell", name: "d8" });
    expect(ninth.statusCode).toBe(429);
    expect(ninth.json().code).toBe("AGENT_LIMIT_REACHED");
    expect(ninth.json().detail).toEqual({ connectionId: d.agent.id, limit: 8, active: 8 });
    // Deleting one allows exactly one more.
    await app.inject({ method: "DELETE", url: `/api/v1/sessions/${ids[0]}`, headers: auth(d.token) });
    expect((await createSession(d.token, { kind: "shell" })).statusCode).toBe(201);
    expect((await createSession(d.token, { kind: "shell" })).statusCode).toBe(429);
  });

  it("handles reuse=true hits without consuming quota and hides invisible existing devices as SESSION_EXISTS", async () => {
    const one = await createAgent({ name: "reuse-one", limits: { maxSessions: 1 } });
    const serial = { kind: "serial", path: "COM7", baudRate: 115200 };
    const first = await createSession(one.token, serial);
    expect(first.statusCode).toBe(201);
    const sid = first.json().id;
    // reuse hit: 200 same session even though the quota is full; no new slot consumed.
    const hit = await createSession(one.token, serial, "/api/v1/sessions?reuse=true");
    expect(hit.statusCode).toBe(200);
    expect(hit.json().id).toBe(sid);
    expect(
      (await app.inject({ method: "GET", url: `/api/v1/agents/${one.agent.id}`, headers: auth("op") })).json().agent.activeSessions,
    ).toBe(1);
    const other = await createSession(one.token, { kind: "shell" });
    expect(other.statusCode).toBe(429);
    expect(other.json().code).toBe("AGENT_LIMIT_REACHED");

    // Invisible existing device (created by operator): reuse=true is treated as a miss -> 409 SESSION_EXISTS, no quota consumed.
    const fresh = await createAgent({ name: "reuse-invisible", limits: { maxSessions: 1 } });
    const opSerial = await createSession("op", { kind: "serial", path: "COM9", baudRate: 115200 });
    expect(opSerial.statusCode).toBe(201);
    const blocked = await createSession(fresh.token, { kind: "serial", path: "COM9", baudRate: 115200 }, "/api/v1/sessions?reuse=true");
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().code).toBe("SESSION_EXISTS");
    expect(blocked.json().detail.existingId).toBe(opSerial.json().id);
    // Quota was not consumed: first real creation still succeeds.
    const allowed = await createSession(fresh.token, { kind: "shell" });
    expect(allowed.statusCode).toBe(201);
    // Operator (all scope) reuse=true can hit the existing device.
    const opHit = await createSession("op", { kind: "serial", path: "COM9", baudRate: 115200 }, "/api/v1/sessions?reuse=true");
    expect(opHit.statusCode).toBe(200);
    expect(opHit.json().id).toBe(opSerial.json().id);
  });

  it("applies quota to operator-role connections too and checks per-connection quota before global registry quota", async () => {
    const opConn = await createAgent({ name: "op-conn-quota", role: "operator", scope: "all", limits: { maxSessions: 1 } });
    expect((await createSession(opConn.token, { kind: "shell" })).statusCode).toBe(201);
    const blocked = await createSession(opConn.token, { kind: "shell" });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().code).toBe("AGENT_LIMIT_REACHED");

    // Global registry quota: config limits.maxSessions=2, connection limit 5 -> third create hits QUOTA_EXCEEDED.
    await app.close();
    app = await newApp({ maxSessions: 2 });
    const q = await createAgent({ name: "global-quota", scope: "owned", limits: { maxSessions: 5 } });
    expect((await createSession(q.token, { kind: "shell" })).statusCode).toBe(201);
    expect((await createSession(q.token, { kind: "shell" })).statusCode).toBe(201);
    const global = await createSession(q.token, { kind: "shell" });
    expect(global.statusCode).toBe(429);
    expect(global.json().code).toBe("QUOTA_EXCEEDED");
    // When both limits are exhausted at the same time, the per-connection limit wins.
    const q2 = await createAgent({ name: "global-and-conn", scope: "owned", limits: { maxSessions: 1 } });
    // Registry is already full, but this connection has 0 active: registry global quota still rejects with QUOTA_EXCEEDED.
    const whenFull = await createSession(q2.token, { kind: "shell" });
    expect(whenFull.statusCode).toBe(429);
    expect(whenFull.json().code).toBe("QUOTA_EXCEEDED");

    // With registry capacity available and a connection limit of 1, AGENT_LIMIT_REACHED precedes QUOTA_EXCEEDED.
    await app.close();
    app = await newApp({ maxSessions: 2 });
    const r = await createAgent({ name: "precedence", scope: "owned", limits: { maxSessions: 1 } });
    expect((await createSession(r.token, { kind: "shell" })).statusCode).toBe(201);
    // Fill the global registry with an operator session so both quotas are exhausted simultaneously.
    expect((await createSession("op", { kind: "shell" })).statusCode).toBe(201);
    const second = await createSession(r.token, { kind: "shell" });
    expect(second.statusCode).toBe(429);
    expect(second.json().code).toBe("AGENT_LIMIT_REACHED");
    expect(second.json().detail).toEqual({ connectionId: r.agent.id, limit: 1, active: 1 });
  });
});
