import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

const cfg = {
  tokens: { operator: "op", agent: "ag", viewer: "vw" },
  port: 8848,
  limits: { maxSessions: 64, ringBytesTotal: 64 * 1024 * 1024, idleTimeoutMs: 0 },
} as any;
const OP = { authorization: "Bearer op" };
const AG = { authorization: "Bearer ag" };
const VW = { authorization: "Bearer vw" };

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

function cookieHeader(setCookie: string | string[] | undefined): string {
  const arr = ([] as string[]).concat(setCookie ?? []);
  return arr.map((c) => c.split(";")[0]).join("; ");
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function newApp(overrides: Record<string, unknown> = {}): Promise<FastifyInstance> {
  const registry = new SessionRegistry({ ringBytes: 1024, maxSessions: 64, ringBytesTotal: 64 * 1024 * 1024 });
  const app = buildApp({ config: cfg, registry, sessions: fakeService(registry), ...overrides });
  await app.ready();
  return app;
}

async function createAgent(app: FastifyInstance, body: Record<string, unknown>, headers: Record<string, string> = OP) {
  const res = await app.inject({ method: "POST", url: "/api/v1/agents", headers, payload: body });
  return res;
}

describe("AgentConnection management API", () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = await newApp();
  });
  afterEach(async () => {
    await app.close();
  });

  it("creates, lists, gets, patches, rotates and revokes with one-time tokens and masked views", async () => {
    const created = await createAgent(app, {
      name: "  codex-builder ",
      client: "codex",
      role: "agent",
      scope: "owned",
      limits: { maxSessions: 4 },
    });
    expect(created.statusCode).toBe(201);
    const createBody = created.json();
    const agent = createBody.agent;
    const token: string = createBody.token;
    expect(token).toMatch(/^ttyhub_ag_[A-Za-z0-9_-]{43}$/);
    expect(agent).toMatchObject({
      name: "codex-builder",
      client: "codex",
      role: "agent",
      scope: "owned",
      sessionIds: [],
      limits: { maxSessions: 4 },
      lastUsedAt: null,
      revokedAt: null,
      status: "active",
      activeSessions: 0,
    });
    expect(agent.id).toMatch(/^ag_[0-9a-f]{12}$/);
    expect(created.body).not.toContain("tokenHash");
    expect(created.body).not.toContain("token_hash");

    const list = await app.inject({ method: "GET", url: "/api/v1/agents", headers: OP });
    expect(list.statusCode).toBe(200);
    expect(list.json().agents).toEqual([agent]);
    expect(list.body).not.toContain(token);
    expect(list.body).not.toContain("tokenHash");

    const got = await app.inject({ method: "GET", url: `/api/v1/agents/${agent.id}`, headers: OP });
    expect(got.statusCode).toBe(200);
    expect(got.json().agent).toEqual(agent);
    expect(got.body).not.toContain(token);
    expect(got.body).not.toContain("tokenHash");

    // Use token: whoami updates lastUsedAt without changing updatedAt.
    const who1 = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(token) });
    expect(who1.statusCode).toBe(200);
    expect(who1.json()).toMatchObject({
      actor: `agent:${agent.id}`,
      role: "agent",
      via: "bearer",
      credentialKind: "agent",
      connectionId: agent.id,
      connectionName: "codex-builder",
      client: "codex",
      scope: "owned",
      sessionIds: [],
      limits: { maxSessions: 4 },
      capabilities: { read: true, write: true, manageAgents: false, readAudit: false, renderRealTokenTemplates: false },
    });
    const afterUse = (await app.inject({ method: "GET", url: `/api/v1/agents/${agent.id}`, headers: OP })).json().agent;
    expect(typeof afterUse.lastUsedAt).toBe("number");
    expect(afterUse.updatedAt).toBe(agent.updatedAt);

    // PATCH role/scope/limits/name/client; token unchanged and effective immediately.
    const patch = await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${agent.id}`,
      headers: OP,
      payload: { role: "viewer" },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().agent.role).toBe("viewer");
    expect(patch.body).not.toContain(token);
    expect(patch.body).not.toContain("tokenHash");
    const who2 = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(token) });
    expect(who2.statusCode).toBe(200);
    expect(who2.json().role).toBe("viewer");
    expect(who2.json().capabilities).toEqual({
      read: true,
      write: false,
      manageAgents: false,
      readAudit: false,
      renderRealTokenTemplates: false,
    });

    const patch2 = await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${agent.id}`,
      headers: OP,
      payload: { role: "operator", scope: "selected", sessionIds: ["abc", "abc", "K2m9qa"], name: "renamed", client: "cursor" },
    });
    expect(patch2.statusCode).toBe(200);
    expect(patch2.json().agent).toMatchObject({
      name: "renamed",
      client: "cursor",
      role: "operator",
      scope: "selected",
      sessionIds: ["abc", "K2m9qa"],
    });
    const who3 = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(token) });
    expect(who3.statusCode).toBe(200);
    expect(who3.json()).toMatchObject({
      role: "operator",
      scope: "selected",
      sessionIds: ["abc", "K2m9qa"],
      connectionName: "renamed",
      client: "cursor",
      capabilities: { read: true, write: true, manageAgents: true, readAudit: true, renderRealTokenTemplates: true },
    });

    // Operator-role connection may manage agents.
    const byAgent = await createAgent(app, { name: "delegated" }, auth(token));
    expect(byAgent.statusCode).toBe(201);

    const patch3 = await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${agent.id}`,
      headers: OP,
      payload: { scope: "all", limits: { maxSessions: 9 } },
    });
    expect(patch3.statusCode).toBe(200);
    expect(patch3.json().agent).toMatchObject({ scope: "all", sessionIds: [], limits: { maxSessions: 9 } });

    // Rotate: old token immediately invalid, new token works; lastUsedAt preserved.
    const beforeRotate = (await app.inject({ method: "GET", url: `/api/v1/agents/${agent.id}`, headers: OP })).json().agent;
    const rotated = await app.inject({
      method: "POST",
      url: `/api/v1/agents/${agent.id}/rotate-token`,
      headers: OP,
    });
    expect(rotated.statusCode).toBe(200);
    const newToken: string = rotated.json().token;
    expect(newToken).toMatch(/^ttyhub_ag_/);
    expect(newToken).not.toBe(token);
    expect(rotated.json().agent.lastUsedAt).toBe(beforeRotate.lastUsedAt);
    expect(rotated.json().agent.updatedAt).toBeGreaterThanOrEqual(beforeRotate.updatedAt);
    expect(rotated.body).not.toContain("tokenHash");
    expect(rotated.body).not.toContain(token);
    const oldAfterRotate = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(token) });
    expect(oldAfterRotate.statusCode).toBe(401);
    expect(oldAfterRotate.json().code).toBe("UNAUTHORIZED");
    const newAfterRotate = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(newToken) });
    expect(newAfterRotate.statusCode).toBe(200);

    // rotate accepts {} and rejects unknown fields.
    const rotateEmpty = await app.inject({
      method: "POST",
      url: `/api/v1/agents/${agent.id}/rotate-token`,
      headers: OP,
      payload: {},
    });
    expect(rotateEmpty.statusCode).toBe(200);
    const newestToken: string = rotateEmpty.json().token;
    expect(newestToken).not.toBe(newToken);
    const rotateBad = await app.inject({
      method: "POST",
      url: `/api/v1/agents/${agent.id}/rotate-token`,
      headers: OP,
      payload: { extra: true },
    });
    expect(rotateBad.statusCode).toBe(400);
    expect(rotateBad.json().code).toBe("BAD_REQUEST");
    const stillWorks = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(newestToken) });
    expect(stillWorks.statusCode).toBe(200);

    // Revoke: token becomes AGENT_REVOKED, record kept, repeat DELETE idempotent.
    const revoked = await app.inject({ method: "DELETE", url: `/api/v1/agents/${agent.id}`, headers: OP });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().ok).toBe(true);
    expect(revoked.json().agent.status).toBe("revoked");
    expect(typeof revoked.json().agent.revokedAt).toBe("number");
    expect(revoked.body).not.toContain("tokenHash");
    expect(revoked.body).not.toContain(newestToken);
    const revokedAgain = await app.inject({ method: "DELETE", url: `/api/v1/agents/${agent.id}`, headers: OP });
    expect(revokedAgain.statusCode).toBe(200);
    expect(revokedAgain.json().agent).toEqual(revoked.json().agent);

    const dead = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(newestToken) });
    expect(dead.statusCode).toBe(401);
    expect(dead.json().code).toBe("AGENT_REVOKED");

    const getRevoked = await app.inject({ method: "GET", url: `/api/v1/agents/${agent.id}`, headers: OP });
    expect(getRevoked.statusCode).toBe(200);
    expect(getRevoked.json().agent.status).toBe("revoked");

    const defList = await app.inject({ method: "GET", url: "/api/v1/agents", headers: OP });
    expect(defList.json().agents.map((a: any) => a.id)).not.toContain(agent.id);
    expect(defList.json().agents.map((a: any) => a.id)).toContain(byAgent.json().agent.id);
    const allList = await app.inject({ method: "GET", url: "/api/v1/agents?includeRevoked=true", headers: OP });
    expect(allList.json().agents.map((a: any) => a.id)).toContain(agent.id);
    const falseList = await app.inject({ method: "GET", url: "/api/v1/agents?includeRevoked=false", headers: OP });
    expect(falseList.json().agents.map((a: any) => a.id)).not.toContain(agent.id);
    const badQuery = await app.inject({ method: "GET", url: "/api/v1/agents?includeRevoked=yes", headers: OP });
    expect(badQuery.statusCode).toBe(400);

    // Inactive records reject PATCH/rotate, and names stay occupied.
    const patchRevoked = await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${agent.id}`,
      headers: OP,
      payload: { role: "agent" },
    });
    expect(patchRevoked.statusCode).toBe(409);
    expect(patchRevoked.json().code).toBe("AGENT_INACTIVE");
    const rotateRevoked = await app.inject({
      method: "POST",
      url: `/api/v1/agents/${agent.id}/rotate-token`,
      headers: OP,
    });
    expect(rotateRevoked.statusCode).toBe(409);
    expect(rotateRevoked.json().code).toBe("AGENT_INACTIVE");
    const conflict = await createAgent(app, { name: "RENAMED" });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().code).toBe("AGENT_NAME_CONFLICT");
  });

  it("returns 404 AGENT_NOT_FOUND for unknown ids across all endpoints", async () => {
    const id = "ag_000000000000";
    const cases: Array<{ method: "GET" | "PATCH" | "DELETE" | "POST"; url: string; payload?: unknown }> = [
      { method: "GET", url: `/api/v1/agents/${id}` },
      { method: "PATCH", url: `/api/v1/agents/${id}`, payload: { role: "viewer" } },
      { method: "DELETE", url: `/api/v1/agents/${id}` },
      { method: "POST", url: `/api/v1/agents/${id}/rotate-token` },
    ];
    for (const c of cases) {
      const res = await app.inject({ method: c.method, url: c.url, headers: OP, payload: c.payload as any });
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe("AGENT_NOT_FOUND");
    }
    // Unknown ids are reported as 404 before body-content checks.
    const emptyPatchMissing = await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${id}`,
      headers: OP,
      payload: {},
    });
    expect(emptyPatchMissing.statusCode).toBe(404);
    expect(emptyPatchMissing.json().code).toBe("AGENT_NOT_FOUND");
  });

  it("validates create/patch bodies strictly with 400 BAD_REQUEST", async () => {
    const badBodies: unknown[] = [
      {},
      { name: "" },
      { name: "   " },
      { name: "x".repeat(65) },
      { name: "bad\nname" },
      { name: "ok", unknown: 1 },
      { name: "ok2", role: "root" },
      { name: "ok2", scope: "team" },
      { name: "ok2", client: "slack" },
      { name: "ok2", scope: "selected" },
      { name: "ok2", scope: "selected", sessionIds: [] },
      { name: "ok2", scope: "owned", sessionIds: ["abc"] },
      { name: "ok2", scope: "all", sessionIds: ["abc"] },
      { name: "ok2", sessionIds: ["bad id"] },
      { name: "ok2", limits: { maxSessions: 0 } },
      { name: "ok2", limits: { maxSessions: 65 } },
      { name: "ok2", limits: { maxSessions: 2.5 } },
      { name: "ok2", limits: { maxSessions: 8, extra: 1 } },
      { name: "ok2", limits: null },
      { name: "ok2", limits: [] },
      ["not-object"],
    ];
    for (const payload of badBodies) {
      const res = await app.inject({ method: "POST", url: "/api/v1/agents", headers: OP, payload: payload as any });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().code).toBe("BAD_REQUEST");
      expect(res.body).not.toContain("tokenHash");
      expect(res.json()).not.toHaveProperty("token");
    }
    expect((await app.inject({ method: "GET", url: "/api/v1/agents", headers: OP })).json().agents).toEqual([]);

    const a = (await createAgent(app, { name: "alpha" })).json().agent;
    const b = (await createAgent(app, { name: "beta" })).json().agent;
    const badPatches: Array<Record<string, unknown>> = [
      {},
      { unknown: true },
      { role: "root" },
      { scope: "selected" },
      { scope: "selected", sessionIds: [] },
      { scope: "all", sessionIds: ["abc"] },
      { sessionIds: ["abc"] },
      { limits: { maxSessions: 0 } },
      { limits: { extra: 2 } },
      { token: "should-be-rejected" },
    ];
    for (const payload of badPatches) {
      const res = await app.inject({
        method: "PATCH",
        url: `/api/v1/agents/${a.id}`,
        headers: OP,
        payload,
      });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().code).toBe("BAD_REQUEST");
    }
    const unchanged = (await app.inject({ method: "GET", url: `/api/v1/agents/${a.id}`, headers: OP })).json().agent;
    expect(unchanged).toMatchObject({ name: "alpha", role: "agent", scope: "owned", sessionIds: [] });
    expect(b.name).toBe("beta");

    const renameConflict = await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${a.id}`,
      headers: OP,
      payload: { name: "BETA" },
    });
    expect(renameConflict.statusCode).toBe(409);
    expect(renameConflict.json().code).toBe("AGENT_NAME_CONFLICT");

    // Duplicate create conflicts case-insensitively without changing state.
    const dup = await createAgent(app, { name: "  ALPHA " });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().code).toBe("AGENT_NAME_CONFLICT");
    expect(dup.json()).not.toHaveProperty("token");

    // Scope transitions via PATCH.
    const selected = await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${a.id}`,
      headers: OP,
      payload: { scope: "selected", sessionIds: ["s1", "s1", "s2"] },
    });
    expect(selected.statusCode).toBe(200);
    expect(selected.json().agent.sessionIds).toEqual(["s1", "s2"]);
    const onlyIds = await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${a.id}`,
      headers: OP,
      payload: { sessionIds: ["s3"] },
    });
    expect(onlyIds.statusCode).toBe(200);
    expect(onlyIds.json().agent.sessionIds).toEqual(["s3"]);
    const toOwned = await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${a.id}`,
      headers: OP,
      payload: { scope: "owned" },
    });
    expect(toOwned.statusCode).toBe(200);
    expect(toOwned.json().agent.sessionIds).toEqual([]);

    // DELETE with non-empty body rejected; empty object accepted.
    const delBody = await app.inject({
      method: "DELETE",
      url: `/api/v1/agents/${b.id}`,
      headers: OP,
      payload: { force: true },
    });
    expect(delBody.statusCode).toBe(400);
    const delEmpty = await app.inject({ method: "DELETE", url: `/api/v1/agents/${b.id}`, headers: OP, payload: {} });
    expect(delEmpty.statusCode).toBe(200);
    expect(delEmpty.json().agent.status).toBe("revoked");
  });
});

describe("GET /api/v1/whoami identity matrix", () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = await newApp();
  });
  afterEach(async () => {
    await app.close();
  });

  it("reports static bearer identites with proper capabilities", async () => {
    const op = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: OP });
    expect(op.statusCode).toBe(200);
    expect(op.json()).toEqual({
      actor: "static:operator",
      role: "operator",
      via: "bearer",
      credentialKind: "static",
      connectionId: null,
      connectionName: null,
      client: "generic",
      scope: "all",
      sessionIds: [],
      limits: null,
      capabilities: { read: true, write: true, manageAgents: true, readAudit: true, renderRealTokenTemplates: true },
    });

    const ag = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: AG });
    expect(ag.json()).toMatchObject({
      actor: "static:agent",
      role: "agent",
      credentialKind: "static",
      limits: null,
      capabilities: { read: true, write: true, manageAgents: false, readAudit: false, renderRealTokenTemplates: false },
    });

    const vw = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: VW });
    expect(vw.json()).toMatchObject({
      actor: "static:viewer",
      role: "viewer",
      credentialKind: "static",
      capabilities: { read: true, write: false, manageAgents: false, readAudit: false, renderRealTokenTemplates: false },
    });

    // Scheme is case-insensitive and token is trimmed.
    const lower = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: { authorization: "bearer   op  " } });
    expect(lower.statusCode).toBe(200);
    expect(lower.json().actor).toBe("static:operator");
  });

  it("reports cookie identities and never falls back to cookie when an Authorization header is present", async () => {
    const login = await app.inject({ method: "POST", url: "/api/v1/login", payload: { token: "op" } });
    expect(login.statusCode).toBe(200);
    const cookie = cookieHeader(login.headers["set-cookie"]);
    const who = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: { cookie } });
    expect(who.statusCode).toBe(200);
    expect(who.json()).toMatchObject({
      actor: "static:operator",
      role: "operator",
      via: "cookie",
      credentialKind: "static",
      capabilities: { manageAgents: true, readAudit: true, renderRealTokenTemplates: true },
    });

    const badBearerPlusCookie = await app.inject({
      method: "GET",
      url: "/api/v1/whoami",
      headers: { cookie, authorization: "Bearer garbage" },
    });
    expect(badBearerPlusCookie.statusCode).toBe(401);
    expect(badBearerPlusCookie.json().code).toBe("UNAUTHORIZED");

    const basicPlusCookie = await app.inject({
      method: "GET",
      url: "/api/v1/whoami",
      headers: { cookie, authorization: "Basic op" },
    });
    expect(basicPlusCookie.statusCode).toBe(401);

    const bearerWins = await app.inject({
      method: "GET",
      url: "/api/v1/whoami",
      headers: { cookie, authorization: "Bearer vw" },
    });
    expect(bearerWins.statusCode).toBe(200);
    expect(bearerWins.json()).toMatchObject({ actor: "static:viewer", via: "bearer" });
  });

  it("rejects missing, malformed, unknown and revoked credentials with the right codes", async () => {
    const missing = await app.inject({ method: "GET", url: "/api/v1/whoami" });
    expect(missing.statusCode).toBe(401);
    expect(missing.json().code).toBe("UNAUTHORIZED");

    for (const authorization of ["Bearer", "Bearer    ", "Basic op", "Token op", "Bearer nope"]) {
      const res = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: { authorization } });
      expect(res.statusCode, authorization).toBe(401);
      expect(res.json().code).toBe("UNAUTHORIZED");
    }

    const unknownAgentLike = await app.inject({
      method: "GET",
      url: "/api/v1/whoami",
      headers: { authorization: "Bearer ttyhub_ag_does_not_exist" },
    });
    expect(unknownAgentLike.statusCode).toBe(401);
    expect(unknownAgentLike.json().code).toBe("UNAUTHORIZED");

    const created = (await createAgent(app, { name: "revokee" })).json();
    const revoked = await app.inject({
      method: "DELETE",
      url: `/api/v1/agents/${created.agent.id}`,
      headers: OP,
    });
    expect(revoked.statusCode).toBe(200);
    const dead = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(created.token) });
    expect(dead.statusCode).toBe(401);
    expect(dead.json().code).toBe("AGENT_REVOKED");

    // AgentConnection tokens are not accepted by /login, by cookies, or by query tokens.
    const loginAgent = await app.inject({ method: "POST", url: "/api/v1/login", payload: { token: created.token } });
    expect(loginAgent.statusCode).toBe(401);
    expect(loginAgent.json().code).toBe("UNAUTHORIZED");

    const fresh = (await createAgent(app, { name: "fresh" })).json();
    const cookieAgent = await app.inject({
      method: "GET",
      url: "/api/v1/whoami",
      headers: { cookie: `ttyhub_session=${fresh.token}` },
    });
    expect(cookieAgent.statusCode).toBe(401);
    expect(cookieAgent.json().code).toBe("UNAUTHORIZED");
    const loginFresh = await app.inject({ method: "POST", url: "/api/v1/login", payload: { token: fresh.token } });
    expect(loginFresh.statusCode).toBe(401);
    expect(loginFresh.json().code).toBe("UNAUTHORIZED");
  });

  it("reports session-specific MCP tokens as legacy session identities and keeps their live role", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "shell", name: "demo" },
    });
    expect(created.statusCode).toBe(201);
    const sessionId = created.json().id as string;
    const configured = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${sessionId}/mcp`,
      headers: OP,
      payload: { role: "agent" },
    });
    expect(configured.statusCode).toBe(200);
    const token = configured.json().args[configured.json().args.indexOf("--token") + 1] as string;
    expect(token).not.toBe("op");

    const who = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(token) });
    expect(who.statusCode).toBe(200);
    expect(who.json()).toEqual({
      actor: `session-mcp:${sessionId}`,
      role: "agent",
      via: "bearer",
      credentialKind: "session",
      connectionId: null,
      connectionName: null,
      client: "generic",
      scope: "all",
      sessionIds: [],
      limits: null,
      capabilities: { read: true, write: true, manageAgents: false, readAudit: false, renderRealTokenTemplates: false },
    });

    // session tokens (legacy) are accepted by /login and cookies
    const login = await app.inject({ method: "POST", url: "/api/v1/login", payload: { token } });
    expect(login.statusCode).toBe(200);
    expect(login.json().role).toBe("agent");
    const cookie = cookieHeader(login.headers["set-cookie"]);
    const cookieWho = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: { cookie } });
    expect(cookieWho.statusCode).toBe(200);
    expect(cookieWho.json()).toMatchObject({
      actor: `session-mcp:${sessionId}`,
      credentialKind: "session",
      via: "cookie",
      role: "agent",
    });

    // Changing the session token role is effective on the next request.
    const reconfigured = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${sessionId}/mcp`,
      headers: OP,
      payload: { role: "viewer" },
    });
    expect(reconfigured.statusCode).toBe(200);
    const afterChange = await app.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(token) });
    expect(afterChange.statusCode).toBe(200);
    expect(afterChange.json()).toMatchObject({ role: "viewer", credentialKind: "session" });
    expect(afterChange.json().capabilities.write).toBe(false);
  });
});

describe("Agent management authorization and CSRF", () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = await newApp();
  });
  afterEach(async () => {
    await app.close();
  });

  it("only operator-role identities may manage agents or audit; static agent/viewer and agent connections get 403", async () => {
    const agent = (await createAgent(app, { name: "worker" })).json();
    const opAgent = (await createAgent(app, { name: "admin", role: "operator", scope: "all" })).json();

    for (const headers of [AG, VW, auth(agent.token)]) {
      for (const req of [
        { method: "GET" as const, url: "/api/v1/agents" },
        { method: "POST" as const, url: "/api/v1/agents", payload: { name: `x-${Math.random()}` } },
        { method: "GET" as const, url: `/api/v1/agents/${agent.agent.id}` },
        { method: "PATCH" as const, url: `/api/v1/agents/${agent.agent.id}`, payload: { role: "operator" } },
        { method: "DELETE" as const, url: `/api/v1/agents/${agent.agent.id}` },
        { method: "POST" as const, url: `/api/v1/agents/${agent.agent.id}/rotate-token` },
        { method: "GET" as const, url: "/api/v1/audit" },
      ]) {
        const res = await app.inject({ ...req, headers });
        expect(res.statusCode, `${req.method} ${req.url}`).toBe(403);
        expect(res.json().code).toBe("FORBIDDEN");
      }
    }
    // Nothing was modified by the rejected requests.
    expect((await app.inject({ method: "GET", url: "/api/v1/agents", headers: OP })).json().agents).toHaveLength(2);
    expect(
      (await app.inject({ method: "GET", url: `/api/v1/agents/${agent.agent.id}`, headers: OP })).json().agent.role,
    ).toBe("agent");

    // An operator-role AgentConnection has management and audit rights.
    const opList = await app.inject({ method: "GET", url: "/api/v1/agents", headers: auth(opAgent.token) });
    expect(opList.statusCode).toBe(200);
    expect(opList.json().agents).toHaveLength(2);
    const opAudit = await app.inject({ method: "GET", url: "/api/v1/audit", headers: auth(opAgent.token) });
    expect(opAudit.statusCode).toBe(200);
  });

  it("enforces cookie CSRF for agents mutations but not for GET or Bearer calls", async () => {
    const login = await app.inject({ method: "POST", url: "/api/v1/login", payload: { token: "op" } });
    const csrf = login.json().csrfToken as string;
    const cookie = cookieHeader(login.headers["set-cookie"]);

    const noCsrf = await app.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: { cookie },
      payload: { name: "cookie-no-csrf" },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(noCsrf.json().code).toBe("FORBIDDEN");

    const wrongCsrf = await app.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: { cookie, "x-csrf-token": "wrong" },
      payload: { name: "cookie-wrong-csrf" },
    });
    expect(wrongCsrf.statusCode).toBe(403);

    const crossOrigin = await app.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: { cookie, "x-csrf-token": csrf, origin: "http://evil.example", host: "ttyhub.local" },
      payload: { name: "cookie-cross-origin" },
    });
    expect(crossOrigin.statusCode).toBe(403);

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: { cookie, "x-csrf-token": csrf, origin: "http://ttyhub.local", host: "ttyhub.local" },
      payload: { name: "cookie-ok" },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().agent.id as string;

    const getNoCsrf = await app.inject({ method: "GET", url: `/api/v1/agents/${id}`, headers: { cookie } });
    expect(getNoCsrf.statusCode).toBe(200);

    const patchNoCsrf = await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${id}`,
      headers: { cookie },
      payload: { role: "viewer" },
    });
    expect(patchNoCsrf.statusCode).toBe(403);
    const patchOk = await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${id}`,
      headers: { cookie, "x-csrf-token": csrf },
      payload: { role: "viewer" },
    });
    expect(patchOk.statusCode).toBe(200);
    expect(patchOk.json().agent.role).toBe("viewer");

    const rotateNoCsrf = await app.inject({
      method: "POST",
      url: `/api/v1/agents/${id}/rotate-token`,
      headers: { cookie },
    });
    expect(rotateNoCsrf.statusCode).toBe(403);
    const rotateOk = await app.inject({
      method: "POST",
      url: `/api/v1/agents/${id}/rotate-token`,
      headers: { cookie, "x-csrf-token": csrf },
    });
    expect(rotateOk.statusCode).toBe(200);

    const deleteNoCsrf = await app.inject({ method: "DELETE", url: `/api/v1/agents/${id}`, headers: { cookie } });
    expect(deleteNoCsrf.statusCode).toBe(403);
    const deleteOk = await app.inject({
      method: "DELETE",
      url: `/api/v1/agents/${id}`,
      headers: { cookie, "x-csrf-token": csrf },
    });
    expect(deleteOk.statusCode).toBe(200);
    expect(deleteOk.json().agent.status).toBe("revoked");

    // Bearer calls need no CSRF token.
    const bearerCreate = await app.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: OP,
      payload: { name: "bearer-no-csrf" },
    });
    expect(bearerCreate.statusCode).toBe(201);
  });
});

describe("Agent persistence through app restarts", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "ttyhub-api-agents-"));
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function appWith(extra: Record<string, unknown> = {}): Promise<FastifyInstance> {
    const app = await newApp(extra);
    return app;
  }

  it("derives agents.json/audit.jsonl from configFile and keeps tokens/roles/revocations/lastUsedAt across restarts", async () => {
    const configFile = path.join(tmpDir, "config.json");
    const agentsPath = path.join(tmpDir, "agents.json");
    const auditPath = path.join(tmpDir, "audit.jsonl");

    const app1 = await appWith({ configFile });
    const a = (await createAgent(app1, { name: "persist-a", scope: "selected", sessionIds: ["k2m9qa"] })).json();
    const b = (await createAgent(app1, { name: "persist-b", role: "viewer" })).json();
    const rotated = (
      await app1.inject({ method: "POST", url: `/api/v1/agents/${b.agent.id}/rotate-token`, headers: OP })
    ).json();
    await app1.inject({ method: "PATCH", url: `/api/v1/agents/${a.agent.id}`, headers: OP, payload: { role: "viewer" } });
    expect((await app1.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(a.token) })).statusCode).toBe(200);
    const c = (await createAgent(app1, { name: "persist-c" })).json();
    await app1.inject({ method: "DELETE", url: `/api/v1/agents/${c.agent.id}`, headers: OP });
    await app1.close();

    expect(existsSync(agentsPath)).toBe(true);
    expect(existsSync(auditPath)).toBe(true);
    expect(existsSync(configFile)).toBe(false);
    const raw = readFileSync(agentsPath, "utf8");
    expect(raw).toContain(`"version":1`);
    for (const secret of [a.token, b.token, rotated.token, c.token]) expect(raw).not.toContain(secret);
    expect(raw.match(/[0-9a-f]{64}/g)?.length).toBe(3);

    const app2 = await appWith({ configFile });
    const whoA = await app2.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(a.token) });
    expect(whoA.statusCode).toBe(200);
    expect(whoA.json()).toMatchObject({ role: "viewer", scope: "selected", sessionIds: ["k2m9qa"] });

    const storedA = (await app2.inject({ method: "GET", url: `/api/v1/agents/${a.agent.id}`, headers: OP })).json().agent;
    expect(typeof storedA.lastUsedAt).toBe("number");
    expect(storedA.updatedAt).toBeGreaterThan(a.agent.updatedAt - 1);

    const oldB = await app2.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(b.token) });
    expect(oldB.statusCode).toBe(401);
    expect(oldB.json().code).toBe("UNAUTHORIZED");
    const newB = await app2.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(rotated.token) });
    expect(newB.statusCode).toBe(200);
    expect(newB.json().role).toBe("viewer");

    const deadC = await app2.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(c.token) });
    expect(deadC.statusCode).toBe(401);
    expect(deadC.json().code).toBe("AGENT_REVOKED");
    const listDefault = (await app2.inject({ method: "GET", url: "/api/v1/agents", headers: OP })).json().agents;
    expect(listDefault.map((x: any) => x.name)).toEqual(["persist-a", "persist-b"]);
    const listAll = (await app2.inject({ method: "GET", url: "/api/v1/agents?includeRevoked=true", headers: OP })).json()
      .agents;
    expect(listAll.map((x: any) => x.name)).toEqual(["persist-a", "persist-b", "persist-c"]);
    await app2.close();

    const app3 = await appWith({ configFile });
    const deadC2 = await app3.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(c.token) });
    expect(deadC2.statusCode).toBe(401);
    expect(deadC2.json().code).toBe("AGENT_REVOKED");
    const whoA3 = await app3.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(a.token) });
    expect(whoA3.statusCode).toBe(200);
    expect(whoA3.json().role).toBe("viewer");
    await app3.close();
  });

  it("honours explicit agentsFile precedence, null pure-memory mode, and fails fast on corrupted files", async () => {
    const configFile = path.join(tmpDir, "config.json");
    const customAgents = path.join(tmpDir, "custom", "agents.json");
    const customAudit = path.join(tmpDir, "audits", "custom.jsonl");
    const app1 = await appWith({ configFile, agentsFile: customAgents, auditFile: customAudit });
    const created = (await createAgent(app1, { name: "custom" })).json();
    await app1.close();
    expect(existsSync(customAgents)).toBe(true);
    expect(existsSync(path.join(tmpDir, "agents.json"))).toBe(false);
    expect(existsSync(customAudit)).toBe(true);
    expect(existsSync(path.join(tmpDir, "audit.jsonl"))).toBe(false);

    const app2 = await appWith({ configFile, agentsFile: null, auditFile: null });
    const mem = (await createAgent(app2, { name: "memory-only" })).json();
    const memAudit = await app2.inject({ method: "GET", url: "/api/v1/audit", headers: OP });
    expect(memAudit.statusCode).toBe(200);
    expect(memAudit.json().records.length).toBeGreaterThan(0);
    const memWho = await app2.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(mem.token) });
    expect(memWho.statusCode).toBe(200);
    await app2.close();
    expect(existsSync(path.join(tmpDir, "agents.json"))).toBe(false);
    expect(existsSync(path.join(tmpDir, "audit.jsonl"))).toBe(false);
    expect(existsSync(configFile)).toBe(false);
    // The custom files from app1 contain only the custom agent.
    const list = JSON.parse(readFileSync(customAgents, "utf8")).agents as any[];
    expect(list.map((a) => a.name)).toEqual(["custom"]);

    // Corrupted agents file makes buildApp throw rather than silently starting empty.
    const corruptFile = path.join(tmpDir, "corrupt-agents.json");
    writeFileSync(corruptFile, "{ definitely not json", "utf8");
    expect(() => buildApp({ config: cfg, agentsFile: corruptFile })).toThrow();
    expect(readFileSync(corruptFile, "utf8")).toBe("{ definitely not json");

    const wrongVersion = path.join(tmpDir, "v2-agents.json");
    writeFileSync(wrongVersion, JSON.stringify({ version: 2, agents: [] }), "utf8");
    expect(() => buildApp({ config: cfg, agentsFile: wrongVersion })).toThrow();

    // The custom-store token still works after restart.
    const app3 = await appWith({ configFile, agentsFile: customAgents, auditFile: customAudit });
    const who = await app3.inject({ method: "GET", url: "/api/v1/whoami", headers: auth(created.token) });
    expect(who.statusCode).toBe(200);
    expect(who.json().actor).toBe(`agent:${created.agent.id}`);
    await app3.close();
  });

  it("returns 500 INTERNAL when persistence fails and leaves in-memory state unchanged", async () => {
    const blocker = path.join(tmpDir, "blocker");
    writeFileSync(blocker, "not-a-directory", "utf8");
    const impossibleAgentsFile = path.join(blocker, "agents.json");
    const app1 = await appWith({ agentsFile: impossibleAgentsFile, auditFile: null });
    const res = await app1.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: OP,
      payload: { name: "cannot-persist" },
    });
    expect(res.statusCode).toBe(500);
    expect(res.json().code).toBe("INTERNAL");
    expect(res.json()).not.toHaveProperty("token");
    expect(res.body).not.toContain("tokenHash");
    const list = await app1.inject({ method: "GET", url: "/api/v1/agents", headers: OP });
    expect(list.json().agents).toEqual([]);
    // Even a duplicate name is still allowed because nothing was committed in memory.
    const again = await app1.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: OP,
      payload: { name: "cannot-persist" },
    });
    expect(again.statusCode).toBe(500);
    expect(again.json().code).toBe("INTERNAL");
    await app1.close();
  });
});
