import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { existsSync, mkdtempSync, readFileSync, rmSync, appendFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../src/server/app";
import { AuditLog, type AuditInput, type AuditRecord } from "../src/server/audit";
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

function readRecords(file: string): AuditRecord[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as AuditRecord);
}

function toolHeaders(base: Record<string, string>, tool: string): Record<string, string> {
  return { ...base, "x-ttyhub-mcp-tool": tool };
}

let tmpDir: string;
let auditFile: string;
let app: FastifyInstance;
let registry: SessionRegistry;

async function newApp(): Promise<FastifyInstance> {
  registry = new SessionRegistry({ ringBytes: 64 * 1024, maxSessions: 64, ringBytesTotal: 64 * 1024 * 1024 });
  const instance = buildApp({
    config: cfg,
    registry,
    sessions: fakeService(registry),
    agentsFile: null,
    auditFile,
  });
  await instance.ready();
  return instance;
}

beforeEach(async () => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "ttyhub-audit-hooks-"));
  auditFile = path.join(tmpDir, "nested", "audit.jsonl");
  app = await newApp();
});

afterEach(async () => {
  await app.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

async function createSession(headers: Record<string, string> = OP, payload: Record<string, unknown> = { kind: "shell", name: "build" }) {
  return app.inject({ method: "POST", url: "/api/v1/sessions", headers, payload });
}

describe("audit hooks — agents management", () => {
  it("records every agents action with whitelisted detail and never records tokens or tokenHash", async () => {
    const before = readRecords(auditFile).length;
    expect(before).toBe(0);

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: OP,
      payload: { name: "codex-builder", client: "codex", role: "agent", scope: "owned", limits: { maxSessions: 5 } },
    });
    expect(created.statusCode).toBe(201);
    const { agent, token } = created.json();

    let recs = readRecords(auditFile);
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({
      actor: "static:operator",
      role: "operator",
      via: "bearer",
      connectionId: null,
      connectionName: null,
      action: "agents.create",
      sessionId: null,
      method: "POST",
      path: "/api/v1/agents",
      status: 201,
      ok: true,
      errorCode: null,
      detail: { agentId: agent.id, name: "codex-builder", role: "agent", scope: "owned", client: "codex", maxSessions: 5 },
    });
    expect(typeof recs[0]!.id).toBe("string");
    expect(typeof recs[0]!.ts).toBe("number");
    expect(Object.keys(recs[0]!).sort()).toEqual(
      [
        "id",
        "ts",
        "actor",
        "role",
        "via",
        "connectionId",
        "connectionName",
        "action",
        "sessionId",
        "method",
        "path",
        "status",
        "ok",
        "errorCode",
        "detail",
      ].sort(),
    );

    await app.inject({ method: "GET", url: "/api/v1/agents?includeRevoked=true", headers: OP });
    await app.inject({ method: "GET", url: `/api/v1/agents/${agent.id}`, headers: OP });
    await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${agent.id}`,
      headers: OP,
      payload: { role: "viewer", limits: { maxSessions: 9 } },
    });
    const rotated = await app.inject({ method: "POST", url: `/api/v1/agents/${agent.id}/rotate-token`, headers: OP });
    expect(rotated.statusCode).toBe(200);
    const newToken: string = rotated.json().token;
    // Agent token is recorded with its own identity when it hits a forbidden management endpoint.
    await app.inject({
      method: "GET",
      url: "/api/v1/agents",
      headers: { authorization: `Bearer ${newToken}` },
    });
    await app.inject({ method: "DELETE", url: `/api/v1/agents/${agent.id}`, headers: OP });

    recs = readRecords(auditFile);
    expect(recs.map((r) => r.action)).toEqual([
      "agents.create",
      "agents.list",
      "agents.get",
      "agents.update",
      "agents.rotate_token",
      "agents.list",
      "agents.revoke",
    ]);
    expect(recs[1]!.detail).toEqual({ includeRevoked: true });
    expect(recs[1]!.path).toBe("/api/v1/agents");
    expect(recs[2]!.detail).toEqual({ agentId: agent.id });
    expect(recs[3]!.detail).toEqual({ agentId: agent.id, fields: ["role", "limits"] });
    expect(recs[4]!.detail).toEqual({ agentId: agent.id });
    expect(recs[4]!.status).toBe(200);
    expect(recs[5]).toMatchObject({
      actor: `agent:${agent.id}`,
      role: "viewer",
      via: "bearer",
      connectionId: agent.id,
      connectionName: "codex-builder",
      action: "agents.list",
      status: 403,
      ok: false,
      errorCode: "FORBIDDEN",
    });
    expect(recs[6]).toMatchObject({ action: "agents.revoke", status: 200, ok: true, detail: { agentId: agent.id } });

    const raw = readFileSync(auditFile, "utf8");
    for (const secret of [token, newToken, agent.tokenHash]) {
      if (typeof secret === "string" && secret.length > 0) expect(raw).not.toContain(secret);
    }
    expect(raw).not.toContain("tokenHash");
    expect(raw).not.toContain("authorization");
    for (const rec of recs) {
      if (rec.detail) {
        expect(rec.detail).not.toHaveProperty("token");
        expect(rec.detail).not.toHaveProperty("tokenHash");
      }
    }
  });

  it("records failed and unauthenticated agents operations with proper ok/errorCode and minimal failure detail", async () => {
    // Unauthenticated -> actor null, via none, UNAUTHORIZED
    const unauth = await app.inject({ method: "GET", url: "/api/v1/agents" });
    expect(unauth.statusCode).toBe(401);
    let recs = readRecords(auditFile);
    expect(recs[0]).toMatchObject({
      actor: null,
      role: null,
      via: "none",
      connectionId: null,
      connectionName: null,
      action: "agents.list",
      status: 401,
      ok: false,
      errorCode: "UNAUTHORIZED",
      detail: { includeRevoked: false },
    });

    // Validation failure: only name? may appear, never the rejected token-like fields.
    const bad = await app.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: OP,
      payload: { name: "bad", token: "ttyhub_ag_FORGED", secret: "nope", role: "root" },
    });
    expect(bad.statusCode).toBe(400);
    recs = readRecords(auditFile);
    expect(recs[1]).toMatchObject({
      action: "agents.create",
      actor: "static:operator",
      role: "operator",
      via: "bearer",
      status: 400,
      ok: false,
      errorCode: "BAD_REQUEST",
      detail: { name: "bad" },
    });
    expect(JSON.stringify(recs[1]!.detail)).not.toContain("FORGED");

    // Conflict failure keeps only name.
    await app.inject({ method: "POST", url: "/api/v1/agents", headers: OP, payload: { name: "dup" } });
    const conflict = await app.inject({ method: "POST", url: "/api/v1/agents", headers: OP, payload: { name: "DUP" } });
    expect(conflict.statusCode).toBe(409);
    recs = readRecords(auditFile);
    expect(recs[recs.length - 1]).toMatchObject({
      action: "agents.create",
      status: 409,
      ok: false,
      errorCode: "AGENT_NAME_CONFLICT",
      detail: { name: "DUP" },
    });

    // Unknown agent id -> AGENT_NOT_FOUND with detail agentId.
    const missing = await app.inject({ method: "GET", url: "/api/v1/agents/ag_000000000000", headers: OP });
    expect(missing.statusCode).toBe(404);
    recs = readRecords(auditFile);
    expect(recs[recs.length - 1]).toMatchObject({
      action: "agents.get",
      status: 404,
      ok: false,
      errorCode: "AGENT_NOT_FOUND",
      detail: { agentId: "ag_000000000000" },
    });

    // Forbidden by viewer / static agent.
    const viewerList = await app.inject({ method: "GET", url: "/api/v1/agents", headers: VW });
    expect(viewerList.statusCode).toBe(403);
    recs = readRecords(auditFile);
    expect(recs[recs.length - 1]).toMatchObject({
      action: "agents.list",
      actor: "static:viewer",
      role: "viewer",
      via: "bearer",
      status: 403,
      ok: false,
      errorCode: "FORBIDDEN",
    });

    const raw = readFileSync(auditFile, "utf8");
    expect(raw).not.toContain("ttyhub_ag_FORGED");
    expect(raw).not.toContain("nope");
    expect(raw).not.toContain("Bearer");
  });
});

describe("audit hooks — sessions, leases and tool calls", () => {
  it("records session create/read/write/signal/rename/reconfigure/reconnect/delete with whitelisted details", async () => {
    const created = await createSession(OP, { kind: "shell", name: "build" });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;

    let recs = readRecords(auditFile);
    expect(recs[0]).toMatchObject({
      action: "session.create",
      actor: "static:operator",
      role: "operator",
      sessionId: id,
      method: "POST",
      path: "/api/v1/sessions",
      status: 201,
      ok: true,
      errorCode: null,
      detail: { kind: "shell", name: "build", reuse: false, sessionId: id },
    });

    // reuse flow (first creates, second reuses -> 200 with same sessionId, no new session).
    const serialBody = { kind: "serial", path: "COM11", baudRate: 115200 };
    const firstSerial = await app.inject({
      method: "POST",
      url: "/api/v1/sessions?reuse=true",
      headers: OP,
      payload: serialBody,
    });
    expect(firstSerial.statusCode).toBe(201);
    const sid = firstSerial.json().id as string;
    const secondSerial = await app.inject({
      method: "POST",
      url: "/api/v1/sessions?reuse=true",
      headers: OP,
      payload: serialBody,
    });
    expect(secondSerial.statusCode).toBe(200);
    recs = readRecords(auditFile);
    const reuseRecs = recs.filter((r) => r.action === "session.create");
    expect(reuseRecs[1]).toMatchObject({
      status: 201,
      detail: { kind: "serial", name: null, reuse: true, sessionId: sid },
    });
    expect(reuseRecs[2]).toMatchObject({
      status: 200,
      ok: true,
      detail: { kind: "serial", name: null, reuse: true, sessionId: sid },
    });

    const badCreate = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "bogus" },
    });
    expect(badCreate.statusCode).toBe(400);
    recs = readRecords(auditFile);
    expect(recs[recs.length - 1]).toMatchObject({
      action: "session.create",
      sessionId: null,
      status: 400,
      ok: false,
      errorCode: "BAD_REQUEST",
      detail: { kind: "bogus", name: null, reuse: false, sessionId: null },
    });

    // GET /sessions, GET /sessions/:id and GET /:id/mcp are not audited.
    const countBeforeReads = readRecords(auditFile).length;
    await app.inject({ method: "GET", url: "/api/v1/sessions", headers: OP });
    await app.inject({ method: "GET", url: `/api/v1/sessions/${id}`, headers: OP });
    await app.inject({ method: "GET", url: `/api/v1/sessions/${id}/mcp`, headers: OP });
    expect(readRecords(auditFile)).toHaveLength(countBeforeReads);

    const readPost = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/read`,
      headers: OP,
      payload: { cursor: 0, until: { idle: true } },
    });
    expect(readPost.statusCode).toBe(200);
    const readGet = await app.inject({
      method: "GET",
      url: `/api/v1/sessions/${id}/read?cursor=0&timeout=1`,
      headers: OP,
    });
    expect(readGet.statusCode).toBe(200);

    const writeRaw = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/write`,
      headers: OP,
      payload: { data: "hello", mode: "raw" },
    });
    expect(writeRaw.statusCode).toBe(200);

    const longData = "😀".repeat(201);
    const writeLong = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/write`,
      headers: OP,
      payload: { data: longData },
    });
    expect(writeLong.statusCode).toBe(200);

    const writeToken = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/write`,
      headers: OP,
      payload: { data: "echo ttyhub_ag_LEAKME12345 done", mode: "line" },
    });
    expect(writeToken.statusCode).toBe(200);

    const badWrite = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/write`,
      headers: OP,
      payload: { mode: "line" },
    });
    expect(badWrite.statusCode).toBe(400);

    const signal = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/signal`,
      headers: OP,
      payload: { kind: "int" },
    });
    expect(signal.statusCode).toBe(200);
    const badSignal = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/signal`,
      headers: OP,
      payload: { kind: "term" },
    });
    expect(badSignal.statusCode).toBe(400);

    const rename = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${id}`,
      headers: OP,
      payload: { name: "renamed" },
    });
    expect(rename.statusCode).toBe(200);
    const reconfig = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${id}`,
      headers: OP,
      payload: { name: "renamed2", writerPolicy: "shared" },
    });
    expect(reconfig.statusCode).toBe(200);
    const reconfigPolicy = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${id}`,
      headers: OP,
      payload: { writerPolicy: "human-only" },
    });
    expect(reconfigPolicy.statusCode).toBe(200);
    const reconnect = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/reconnect`,
      headers: OP,
    });
    expect(reconnect.statusCode).toBe(200);
    const del = await app.inject({ method: "DELETE", url: `/api/v1/sessions/${id}`, headers: OP });
    expect(del.statusCode).toBe(200);
    const delAgain = await app.inject({ method: "DELETE", url: `/api/v1/sessions/${id}`, headers: OP });
    expect(delAgain.statusCode).toBe(404);

    recs = readRecords(auditFile);
    const actions = recs.map((r) => r.action);
    expect(actions).toContain("session.write");

    const byAction = (action: string) => recs.filter((r) => r.action === action);
    const readRecs = byAction("session.read");
    expect(readRecs).toHaveLength(2);
    expect(readRecs[0]).toMatchObject({
      sessionId: id,
      method: "POST",
      path: `/api/v1/sessions/${id}/read`,
      status: 200,
      detail: {},
    });
    expect(readRecs[1]).toMatchObject({
      sessionId: id,
      method: "GET",
      path: `/api/v1/sessions/${id}/read`,
      status: 200,
      detail: {},
    });

    const writeRecs = byAction("session.write");
    expect(writeRecs).toHaveLength(4);
    expect(writeRecs[0]).toMatchObject({
      sessionId: id,
      method: "POST",
      path: `/api/v1/sessions/${id}/write`,
      status: 200,
      detail: { mode: "raw", dataBytes: 5, dataPreview: "hello", dataTruncated: false },
    });
    expect(writeRecs[1]!.detail).toEqual({
      mode: "line",
      dataBytes: Buffer.byteLength(longData, "utf8"),
      dataPreview: "😀".repeat(200) + "…",
      dataTruncated: true,
    });
    expect(writeRecs[2]!.detail).toEqual({
      mode: "line",
      dataBytes: Buffer.byteLength("echo ttyhub_ag_LEAKME12345 done", "utf8"),
      dataPreview: "echo [REDACTED_TOKEN] done",
      dataTruncated: false,
    });
    expect(writeRecs[3]).toMatchObject({
      status: 400,
      ok: false,
      errorCode: "BAD_REQUEST",
      detail: { mode: "line", dataBytes: 0, dataPreview: "", dataTruncated: false },
    });

    const signalRecs = byAction("session.signal");
    expect(signalRecs[0]).toMatchObject({
      sessionId: id,
      detail: { kind: "int" },
      status: 200,
    });
    expect(signalRecs[1]).toMatchObject({
      status: 400,
      ok: false,
      errorCode: "BAD_REQUEST",
      detail: { kind: "term" },
    });

    const renameRec = byAction("session.rename");
    expect(renameRec).toHaveLength(1);
    expect(renameRec[0]).toMatchObject({ sessionId: id, detail: { name: "renamed" }, status: 200 });
    const reconfigRecs = byAction("session.reconfigure");
    expect(reconfigRecs).toHaveLength(2);
    expect(reconfigRecs[0]).toMatchObject({ sessionId: id, detail: { fields: ["writerPolicy"] } });
    expect(reconfigRecs[1]).toMatchObject({ sessionId: id, detail: { fields: ["writerPolicy"] } });

    expect(byAction("session.reconnect")).toHaveLength(1);
    expect(byAction("session.reconnect")[0]).toMatchObject({ sessionId: id, detail: {}, status: 200 });

    const deleteRecs = byAction("session.delete");
    expect(deleteRecs).toHaveLength(2);
    expect(deleteRecs[0]).toMatchObject({ sessionId: id, detail: {}, status: 200, ok: true });
    expect(deleteRecs[1]).toMatchObject({ sessionId: id, detail: {}, status: 404, ok: false, errorCode: "SESSION_NOT_FOUND" });

    const raw = readFileSync(auditFile, "utf8");
    expect(raw).not.toContain("LEAKME12345");
    expect(raw).not.toContain("ttyhub_ag_");
    expect(raw).not.toContain("😀".repeat(201));
    // dataPreview keeps the first 200 code points.
    expect(raw).toContain("😀".repeat(200) + "…");
    expect(raw).not.toContain("Authorization");
    expect(raw).not.toContain("Bearer");
  });

  it("records lease actions with whitelisted detail and failure codes", async () => {
    const id = (await createSession()).json().id as string;
    readRecords(auditFile); // drain setup
    const baseLen = readRecords(auditFile).length;

    const status = await app.inject({ method: "GET", url: `/api/v1/sessions/${id}/lease`, headers: VW });
    expect(status.statusCode).toBe(200);
    const claim = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/lease/claim`,
      headers: OP,
      payload: { ttlMs: 10000 },
    });
    expect(claim.statusCode).toBe(200);
    const renew = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/lease/renew`,
      headers: OP,
      payload: { ttlMs: 12000 },
    });
    expect(renew.statusCode).toBe(200);
    const release = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/lease/release`,
      headers: OP,
      payload: { force: true },
    });
    expect(release.statusCode).toBe(200);
    const claimNoBody = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/lease/claim`,
      headers: OP,
    });
    expect(claimNoBody.statusCode).toBe(200);
    const releaseIdle = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/lease/release`,
      headers: OP,
    });
    expect(releaseIdle.statusCode).toBe(200);
    const badTtl = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/lease/claim`,
      headers: OP,
      payload: { ttlMs: 1000 },
    });
    expect(badTtl.statusCode).toBe(400);
    const viewerClaim = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/lease/claim`,
      headers: VW,
      payload: { ttlMs: 10000 },
    });
    expect(viewerClaim.statusCode).toBe(403);

    const recs = readRecords(auditFile).slice(baseLen);
    expect(recs.map((r) => r.action)).toEqual([
      "lease.status",
      "lease.claim",
      "lease.renew",
      "lease.release",
      "lease.claim",
      "lease.release",
      "lease.claim",
      "lease.claim",
    ]);
    expect(recs[0]).toMatchObject({
      actor: "static:viewer",
      role: "viewer",
      sessionId: id,
      method: "GET",
      path: `/api/v1/sessions/${id}/lease`,
      detail: {},
      ok: true,
    });
    expect(recs[1]).toMatchObject({ detail: { ttlMs: 10000 }, sessionId: id, method: "POST", ok: true });
    expect(recs[2]).toMatchObject({ detail: { ttlMs: 12000 } });
    expect(recs[3]).toMatchObject({ detail: { force: true } });
    expect(recs[4]).toMatchObject({ detail: {} });
    expect(recs[5]).toMatchObject({ detail: { force: false } });
    expect(recs[6]).toMatchObject({
      detail: { ttlMs: 1000 },
      status: 400,
      ok: false,
      errorCode: "BAD_REQUEST",
    });
    expect(recs[7]).toMatchObject({
      actor: "static:viewer",
      role: "viewer",
      detail: { ttlMs: 10000 },
      status: 403,
      ok: false,
      errorCode: "FORBIDDEN",
    });
  });

  it("adds mcp.tool_call records for authenticated tool REST calls and skips excluded routes", async () => {
    // whoami via tool header -> only mcp.tool_call (no ordinary action).
    const who = await app.inject({
      method: "GET",
      url: "/api/v1/whoami",
      headers: toolHeaders(OP, "whoami"),
    });
    expect(who.statusCode).toBe(200);
    let recs = readRecords(auditFile);
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({
      actor: "static:operator",
      role: "operator",
      via: "bearer",
      connectionId: null,
      connectionName: null,
      action: "mcp.tool_call",
      sessionId: null,
      method: "GET",
      path: "/api/v1/whoami",
      status: 200,
      ok: true,
      errorCode: null,
      detail: { tool: "whoami", restAction: null, restStatus: 200 },
    });

    // Plain whoami without header is not audited.
    await app.inject({ method: "GET", url: "/api/v1/whoami", headers: OP });
    expect(readRecords(auditFile)).toHaveLength(1);

    // create_session -> ordinary session.create + mcp.tool_call.
    const beforeCreate = readRecords(auditFile).length;
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: toolHeaders(OP, "create_session"),
      payload: { kind: "shell", name: "mcp-session" },
    });
    expect(created.statusCode).toBe(201);
    const sid = created.json().id as string;
    recs = readRecords(auditFile).slice(beforeCreate);
    expect(recs.map((r) => r.action)).toEqual(["session.create", "mcp.tool_call"]);
    expect(recs[0]).toMatchObject({ action: "session.create", sessionId: sid, detail: { sessionId: sid, name: "mcp-session" } });
    expect(recs[1]).toMatchObject({
      action: "mcp.tool_call",
      actor: "static:operator",
      role: "operator",
      via: "bearer",
      sessionId: sid,
      method: "POST",
      path: "/api/v1/sessions",
      status: 201,
      ok: true,
      errorCode: null,
      detail: { tool: "create_session", restAction: "session.create", restStatus: 201 },
    });

    // write_session -> session.write + mcp.tool_call with same sessionId.
    const beforeWrite = readRecords(auditFile).length;
    const write = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid}/write`,
      headers: toolHeaders(OP, "write_session"),
      payload: { data: "ping", mode: "raw" },
    });
    expect(write.statusCode).toBe(200);
    recs = readRecords(auditFile).slice(beforeWrite);
    expect(recs.map((r) => r.action)).toEqual(["session.write", "mcp.tool_call"]);
    expect(recs[1]).toMatchObject({
      sessionId: sid,
      path: `/api/v1/sessions/${sid}/write`,
      detail: { tool: "write_session", restAction: "session.write", restStatus: 200 },
      ok: true,
    });

    // read_log (no ordinary REST action) still yields mcp.tool_call with sessionId null.
    const beforeLog = readRecords(auditFile).length;
    const log = await app.inject({
      method: "GET",
      url: `/api/v1/sessions/${sid}/log`,
      headers: toolHeaders(OP, "read_log"),
    });
    expect(log.statusCode).toBe(200);
    recs = readRecords(auditFile).slice(beforeLog);
    expect(recs.map((r) => r.action)).toEqual(["mcp.tool_call"]);
    expect(recs[0]).toMatchObject({
      action: "mcp.tool_call",
      sessionId: null,
      path: `/api/v1/sessions/${sid}/log`,
      detail: { tool: "read_log", restAction: null, restStatus: 200 },
    });

    // wait_events via GET /events -> only mcp.tool_call.
    const beforeEvents = readRecords(auditFile).length;
    const events = await app.inject({
      method: "GET",
      url: "/api/v1/events?timeoutMs=0",
      headers: toolHeaders(OP, "wait_events"),
    });
    expect(events.statusCode).toBe(200);
    recs = readRecords(auditFile).slice(beforeEvents);
    expect(recs.map((r) => r.action)).toEqual(["mcp.tool_call"]);
    expect(recs[0]).toMatchObject({
      action: "mcp.tool_call",
      sessionId: null,
      path: "/api/v1/events",
      detail: { tool: "wait_events", restAction: null, restStatus: 200 },
    });

    // Failed tool call: viewer create_session -> 403 ordinary + mcp.tool_call.
    const beforeViewer = readRecords(auditFile).length;
    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: toolHeaders(VW, "create_session"),
      payload: { kind: "shell" },
    });
    expect(denied.statusCode).toBe(403);
    recs = readRecords(auditFile).slice(beforeViewer);
    expect(recs.map((r) => r.action)).toEqual(["session.create", "mcp.tool_call"]);
    expect(recs[0]).toMatchObject({ status: 403, ok: false, errorCode: "FORBIDDEN" });
    expect(recs[1]).toMatchObject({
      actor: "static:viewer",
      role: "viewer",
      via: "bearer",
      action: "mcp.tool_call",
      sessionId: null,
      status: 403,
      ok: false,
      errorCode: "FORBIDDEN",
      detail: { tool: "create_session", restAction: "session.create", restStatus: 403 },
    });

    // Invalid tool header values never produce mcp.tool_call.
    for (const badTool of ["Bad-Tool", "tool-with-dash", "a".repeat(65), "has space", "工具"]) {
      const before = readRecords(auditFile).length;
      await app.inject({
        method: "GET",
        url: "/api/v1/whoami",
        headers: toolHeaders(OP, badTool),
      });
      expect(readRecords(auditFile), badTool).toHaveLength(before);
    }
    // Valid boundary names produce mcp.tool_call.
    for (const goodTool of ["a".repeat(64), "read_session2", "list_ports"]) {
      const before = readRecords(auditFile).length;
      await app.inject({ method: "GET", url: "/api/v1/whoami", headers: toolHeaders(OP, goodTool) });
      const added = readRecords(auditFile).slice(before);
      expect(added).toHaveLength(1);
      expect(added[0]!.detail?.tool).toBe(goodTool);
    }

    // Unauthenticated request with tool header -> no mcp.tool_call (only the failed ordinary action if any).
    const beforeUnauth = readRecords(auditFile).length;
    const unauth = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: toolHeaders({}, "create_session"),
      payload: { kind: "shell" },
    });
    expect(unauth.statusCode).toBe(401);
    recs = readRecords(auditFile).slice(beforeUnauth);
    expect(recs.map((r) => r.action)).toEqual(["session.create"]);
    expect(recs[0]).toMatchObject({ actor: null, role: null, via: "none", errorCode: "UNAUTHORIZED" });

    // Excluded routes: audit query and templates never produce records even with a tool header.
    const beforeExcluded = readRecords(auditFile).length;
    const auditRes = await app.inject({
      method: "GET",
      url: "/api/v1/audit?limit=5",
      headers: toolHeaders(OP, "read_audit"),
    });
    expect(auditRes.statusCode).toBe(200);
    const tmplGet = await app.inject({
      method: "GET",
      url: "/api/v1/mcp/templates",
      headers: toolHeaders(OP, "list_templates"),
    });
    expect(tmplGet.statusCode).toBe(200);
    const tmplPost = await app.inject({
      method: "POST",
      url: "/api/v1/mcp/templates",
      headers: toolHeaders(OP, "render_template"),
      payload: { target: "generic" },
    });
    expect([200, 400]).toContain(tmplPost.statusCode);
    expect(readRecords(auditFile)).toHaveLength(beforeExcluded);
  });

  it("records cookie identity/via and CSRF failures without leaking cookie values", async () => {
    const login = await app.inject({ method: "POST", url: "/api/v1/login", payload: { token: "op" } });
    expect(login.statusCode).toBe(200);
    expect(readRecords(auditFile)).toHaveLength(0); // login is not audited
    const csrf = login.json().csrfToken as string;
    const cookie = cookieHeader(login.headers["set-cookie"]);

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: { cookie, "x-csrf-token": csrf },
      payload: { name: "cookie-agent" },
    });
    expect(created.statusCode).toBe(201);
    const agentId = created.json().agent.id as string;

    const noCsrf = await app.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: { cookie },
      payload: { name: "should-not-exist" },
    });
    expect(noCsrf.statusCode).toBe(403);

    const deleteNoCsrf = await app.inject({
      method: "DELETE",
      url: `/api/v1/agents/${agentId}`,
      headers: { cookie },
    });
    expect(deleteNoCsrf.statusCode).toBe(403);

    const recs = readRecords(auditFile);
    expect(recs).toHaveLength(3);
    expect(recs[0]).toMatchObject({
      action: "agents.create",
      actor: "static:operator",
      role: "operator",
      via: "cookie",
      status: 201,
      ok: true,
      errorCode: null,
      detail: { agentId, name: "cookie-agent", role: "agent", scope: "owned", client: "generic", maxSessions: 8 },
    });
    expect(recs[1]).toMatchObject({
      action: "agents.create",
      actor: "static:operator",
      role: "operator",
      via: "cookie",
      status: 403,
      ok: false,
      errorCode: "FORBIDDEN",
      detail: {},
    });
    expect(recs[2]).toMatchObject({
      action: "agents.revoke",
      actor: "static:operator",
      role: "operator",
      via: "cookie",
      detail: { agentId },
      status: 403,
      ok: false,
      errorCode: "FORBIDDEN",
    });

    const raw = readFileSync(auditFile, "utf8");
    expect(raw).not.toContain("ttyhub_session");
    expect(raw).not.toContain(csrf);
    expect(raw).not.toContain("x-csrf-token");
    expect(raw).not.toContain("ttyhub_csrf");
    // Rejected request did not create the second agent.
    const list = await app.inject({ method: "GET", url: "/api/v1/agents", headers: OP });
    expect(list.json().agents.map((a: any) => a.name)).toEqual(["cookie-agent"]);
  });
});

describe("GET /api/v1/audit query endpoint", () => {
  async function seedAudit(): Promise<AuditRecord[]> {
    let tick = 1000;
    let seq = 0;
    const audit = new AuditLog(auditFile, { now: () => ++tick, newId: () => `seed-${++seq}` });
    const base: Omit<AuditInput, "action"> = {
      actor: "static:operator",
      role: "operator",
      via: "bearer",
      connectionId: null,
      connectionName: null,
      method: "POST",
      path: "/api/v1/sessions/x/write",
      status: 200,
      ok: true,
      errorCode: null,
      detail: {},
    };
    const inputs: AuditInput[] = [
      { ...base, action: "session.write", sessionId: "s1" },
      { ...base, action: "session.read", sessionId: "s1" },
      { ...base, action: "session.write", sessionId: "s2", actor: "agent:ag_0123456789ab", role: "agent", connectionId: "ag_0123456789ab", connectionName: "builder" },
      { ...base, action: "agents.create", sessionId: null, actor: "static:viewer", role: "viewer" },
      { ...base, action: "session.signal", sessionId: "s2", ok: false, status: 403, errorCode: "FORBIDDEN" },
      { ...base, action: "session.delete", sessionId: "s1", ok: false, status: 404, errorCode: "SESSION_NOT_FOUND" },
    ];
    const records = inputs.map((i) => audit.record(i));
    await audit.flush();
    return records;
  }

  it("returns records newest-first with pagination and all documented filters", async () => {
    const seeded = await seedAudit();
    const idsNewestFirst = seeded.map((r) => r.id).reverse();

    const all = await app.inject({ method: "GET", url: "/api/v1/audit", headers: OP });
    expect(all.statusCode).toBe(200);
    expect(all.json().records.map((r: any) => r.id)).toEqual(idsNewestFirst);
    expect(all.json().next).toBeNull();

    // pagination limit=2 across 3 pages
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url: string = cursor === null ? "/api/v1/audit?limit=2" : `/api/v1/audit?limit=2&cursor=${cursor}`;
      const res = await app.inject({ method: "GET", url, headers: OP });
      expect(res.statusCode).toBe(200);
      const body: { records: Array<{ id: string }>; next: string | null } = res.json();
      expect(body.records.length).toBeLessThanOrEqual(2);
      seen.push(...body.records.map((r) => r.id));
      cursor = body.next;
      pages++;
    } while (cursor !== null && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toEqual(idsNewestFirst);

    const check = async (qs: string, expectedIds: string[]) => {
      const res = await app.inject({ method: "GET", url: `/api/v1/audit?${qs}`, headers: OP });
      expect(res.statusCode, qs).toBe(200);
      expect(res.json().records.map((r: any) => r.id), qs).toEqual(expectedIds);
    };
    await check("actor=static:operator", [seeded[5]!.id, seeded[4]!.id, seeded[1]!.id, seeded[0]!.id]);
    await check("role=agent", [seeded[2]!.id]);
    await check("action=session.write", [seeded[2]!.id, seeded[0]!.id]);
    await check("sessionId=s1", [seeded[5]!.id, seeded[1]!.id, seeded[0]!.id]);
    await check("ok=false", [seeded[5]!.id, seeded[4]!.id]);
    await check("ok=true", [seeded[3]!.id, seeded[2]!.id, seeded[1]!.id, seeded[0]!.id]);
    await check(`since=${seeded[2]!.ts}&until=${seeded[4]!.ts}`, [seeded[4]!.id, seeded[3]!.id, seeded[2]!.id]);
    await check(`since=${seeded[2]!.ts}&until=${seeded[4]!.ts}&ok=true`, [seeded[3]!.id, seeded[2]!.id]);
    await check(`actor=agent:ag_0123456789ab&action=session.write&sessionId=s2`, [seeded[2]!.id]);
    await check("actor=&limit=&cursor=&role=", idsNewestFirst);

    // Empty filters and unknown params are harmless; limit > 500 is clamped, not rejected.
    const clamped = await app.inject({ method: "GET", url: "/api/v1/audit?limit=9999", headers: OP });
    expect(clamped.statusCode).toBe(200);
    expect(clamped.json().records).toHaveLength(6);

    // Querying the audit log never writes audit records.
    const linesBefore = readRecords(auditFile).length;
    await app.inject({ method: "GET", url: "/api/v1/audit?limit=1", headers: OP });
    await app.inject({ method: "GET", url: "/api/v1/audit?limit=1", headers: OP });
    expect(readRecords(auditFile)).toHaveLength(linesBefore);
    expect(linesBefore).toBe(6);
  });

  it("validates query parameters with 400 BAD_REQUEST", async () => {
    const seeded = await seedAudit();
    const badQueries = [
      "limit=0",
      "limit=-1",
      "limit=abc",
      "limit=1.5",
      "cursor=does-not-exist",
      "role=admin",
      "role=OPERATOR",
      "ok=yes",
      "ok=1",
      "since=abc",
      "until=Infinity",
      "since=NaN",
      "until=-Infinity",
    ];
    for (const qs of badQueries) {
      const res = await app.inject({ method: "GET", url: `/api/v1/audit?${qs}`, headers: OP });
      expect(res.statusCode, qs).toBe(400);
      expect(res.json().code, qs).toBe("BAD_REQUEST");
    }
    // invalid cursor pointing nowhere even with other filters
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/audit?cursor=${seeded[2]!.id}&limit=1`,
      headers: OP,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().records.map((r: any) => r.id)).toEqual([seeded[1]!.id]);
    expect(res.json().next).toBe(seeded[1]!.id);
  });

  it("restricts audit queries to operator role and permits operator-role AgentConnection or operator cookie", async () => {
    await seedAudit();
    for (const headers of [AG, VW]) {
      const res = await app.inject({ method: "GET", url: "/api/v1/audit", headers });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe("FORBIDDEN");
    }
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: OP,
      payload: { name: "auditor", role: "operator", scope: "all" },
    });
    expect(created.statusCode).toBe(201);
    const opToken: string = created.json().token;
    const ok = await app.inject({ method: "GET", url: "/api/v1/audit", headers: { authorization: `Bearer ${opToken}` } });
    expect(ok.statusCode).toBe(200);

    // Demoting the connection immediately removes audit access.
    await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${created.json().agent.id}`,
      headers: OP,
      payload: { role: "agent" },
    });
    const denied = await app.inject({ method: "GET", url: "/api/v1/audit", headers: { authorization: `Bearer ${opToken}` } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe("FORBIDDEN");

    // Operator cookie can query; agent cookie cannot.
    const loginOp = await app.inject({ method: "POST", url: "/api/v1/login", payload: { token: "op" } });
    const cookieOp = cookieHeader(loginOp.headers["set-cookie"]);
    expect((await app.inject({ method: "GET", url: "/api/v1/audit", headers: { cookie: cookieOp } })).statusCode).toBe(200);
    const loginAgent = await app.inject({ method: "POST", url: "/api/v1/login", payload: { token: "ag" } });
    const cookieAgent = cookieHeader(loginAgent.headers["set-cookie"]);
    expect((await app.inject({ method: "GET", url: "/api/v1/audit", headers: { cookie: cookieAgent } })).statusCode).toBe(403);
  });

  it("tolerates corrupt tail/middle lines, survives restart and keeps new records after restart", async () => {
    const seeded = await seedAudit();
    appendFileSync(auditFile, '{"partial": ', "utf8");
    const withCorrupt = await app.inject({ method: "GET", url: "/api/v1/audit", headers: OP });
    expect(withCorrupt.statusCode).toBe(200);
    expect(withCorrupt.json().records.map((r: any) => r.id)).toEqual(seeded.map((r) => r.id).reverse());
    // New write after corrupt tail is still queryable (newline is inserted before append).
    const created = await app.inject({ method: "POST", url: "/api/v1/agents", headers: OP, payload: { name: "after-corrupt" } });
    expect(created.statusCode).toBe(201);
    const after = await app.inject({ method: "GET", url: "/api/v1/audit?action=agents.create", headers: OP });
    expect(after.statusCode).toBe(200);
    expect(after.json().records).toHaveLength(2);
    expect(after.json().records[0].detail.name).toBe("after-corrupt");
    // Corrupt fragment still present in the file (never rewritten/cleaned).
    expect(readFileSync(auditFile, "utf8")).toContain('{"partial": ');

    // Restart on the same file.
    await app.close();
    app = await newApp();
    const persisted = await app.inject({ method: "GET", url: "/api/v1/audit", headers: OP });
    expect(persisted.statusCode).toBe(200);
    expect(persisted.json().records).toHaveLength(seeded.length + 1);
    expect(persisted.json().records[0].detail.name).toBe("after-corrupt");
    // Old cursor still valid after restart.
    const older = await app.inject({
      method: "GET",
      url: `/api/v1/audit?cursor=${after.json().records[0].id}&limit=2`,
      headers: OP,
    });
    expect(older.statusCode).toBe(200);
    expect(older.json().records.map((r: any) => r.id)).toEqual([seeded[5]!.id, seeded[4]!.id]);
    expect(older.json().next).toBe(seeded[4]!.id);
  });
});
