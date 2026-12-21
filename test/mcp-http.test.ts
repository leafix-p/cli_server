import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import type { NetworkInterfaceInfo } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import { MCP_INSTRUCTIONS, TOOLS } from "../src/mcp/tools";
import { TEMPLATE_TOKEN_PLACEHOLDER } from "../src/mcp/templates";
import { parseDshYaml } from "./helpers/dsh-yaml";

const OP = "static-operator-token-for-http-tests";
const AG = "static-agent-token-for-http-tests";
const VW = "static-viewer-token-for-http-tests";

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
        deviceKey: input.deviceKey,
        createdByActor: input.createdByActor,
        createdByConnectionId: input.createdByConnectionId,
      });
    },
    async write() {},
    async signal() {},
    async close(session) {
      session.close();
      registry.remove(session.id);
    },
  };
}

interface Broker {
  baseUrl: string;
  app: FastifyInstance;
  dir: string;
  registry: SessionRegistry;
  auditFile: string;
  agentsFile: string;
  createAgent(body: Record<string, unknown>): Promise<{ agent: any; token: string }>;
  patchAgent(id: string, body: Record<string, unknown>): Promise<Response>;
  rotateAgent(id: string): Promise<{ agent: any; token: string }>;
  revokeAgent(id: string): Promise<Response>;
  api(method: string, apiPath: string, token: string | null, body?: unknown): Promise<Response>;
}

const apps: FastifyInstance[] = [];
const clients: Client[] = [];
const dirs: string[] = [];

async function createBroker(
  extra: {
    bind?: string;
    lanInterfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
    mcpSessionIdleMs?: number;
    mcpRequestsPerMinute?: number;
  } = {},
): Promise<Broker> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ttyhub-mcp-http-"));
  dirs.push(dir);
  const registry = new SessionRegistry({ ringBytes: 1024 * 1024, maxSessions: 32, ringBytesTotal: 64 * 1024 * 1024 });
  const sessions = fakeService(registry);
  const auditFile = path.join(dir, "audit.jsonl");
  const agentsFile = path.join(dir, "agents.json");
  const app = buildApp({
    config: {
      bind: extra.bind ?? "0.0.0.0",
      port: 0,
      dataDir: path.join(dir, "data"),
      tokens: { operator: OP, agent: AG, viewer: VW },
      limits: {
        maxSessions: 32,
        ringBytesTotal: 64 * 1024 * 1024,
        idleTimeoutMs: 0,
        ...(extra.mcpRequestsPerMinute !== undefined ? { mcpRequestsPerMinute: extra.mcpRequestsPerMinute } : {}),
      },
    },
    registry,
    sessions,
    agentsFile,
    auditFile,
    lanInterfaces: extra.lanInterfaces,
    mcpSessionIdleMs: extra.mcpSessionIdleMs,
  });
  apps.push(app);
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const baseUrl = address.replace("0.0.0.0", "127.0.0.1");
  const broker: Broker = {
    baseUrl,
    app,
    dir,
    registry,
    auditFile,
    agentsFile,
    async api(method, apiPath, token, body) {
      const headers: Record<string, string> = {};
      if (token) headers.authorization = `Bearer ${token}`;
      if (body !== undefined) headers["content-type"] = "application/json";
      return fetch(`${baseUrl}/api/v1${apiPath}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    },
    async createAgent(body) {
      const res = await broker.api("POST", "/agents", OP, body);
      expect(res.status).toBe(201);
      return (await res.json()) as { agent: any; token: string };
    },
    patchAgent(id, body) {
      return broker.api("PATCH", `/agents/${id}`, OP, body);
    },
    async rotateAgent(id) {
      const res = await broker.api("POST", `/agents/${id}/rotate-token`, OP, {});
      expect(res.status).toBe(200);
      return (await res.json()) as { agent: any; token: string };
    },
    revokeAgent(id) {
      return broker.api("DELETE", `/agents/${id}`, OP);
    },
  };
  return broker;
}

async function connectSdk(
  broker: Broker,
  token: string,
  name = "ttyhub-test-client",
): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(`${broker.baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name, version: "0.0.1" });
  await client.connect(transport);
  clients.push(client);
  return { client, transport };
}

function parseToolJson(result: any): any {
  const text = (result?.content ?? [])
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join("");
  return JSON.parse(text);
}

function toolText(result: any): string {
  return (result?.content ?? [])
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join("");
}

async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  return client.callTool({ name, arguments: args });
}

afterEach(async () => {
  for (const client of clients.splice(0)) {
    try {
      await client.close();
    } catch {
      /* 可能已被吊销/关闭 */
    }
  }
  for (const app of apps.splice(0)) {
    try {
      await app.close();
    } catch {
      /* 忽略关闭竞态 */
    }
  }
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows 文件锁忽略 */
    }
  }
});

const INIT_PARAMS = {
  protocolVersion: "2025-03-26",
  capabilities: {},
  clientInfo: { name: "raw-test", version: "1.0.0" },
};

function initBody(id: number | string = 1) {
  return { jsonrpc: "2.0", id, method: "initialize", params: INIT_PARAMS };
}

function mcpHeaders(token: string | null, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...extra,
  };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  return headers;
}

describe("Streamable HTTP MCP：官方 SDK Client 基本协议", () => {
  it("initialize 返回 instructions/serverInfo 与 Mcp-Session-Id；tools/list 与 stdio 同一份 15 工具；tools/call whoami/list_sessions/get_usage", async () => {
    const broker = await createBroker();
    const { agent, token } = await broker.createAgent({
      name: "orch",
      client: "cursor",
      role: "agent",
      scope: "all",
    });
    const { client, transport } = await connectSdk(broker, token);
    expect(client.getInstructions()).toBe(MCP_INSTRUCTIONS);
    expect(client.getServerVersion()).toEqual({ name: "ttyhub", version: "0.1.0" });
    expect(transport.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    for (const tool of TOOLS) {
      const remote = listed.tools.find((t) => t.name === tool.name)!;
      expect(remote.description).toBe(tool.description);
    }

    const who: any = await callTool(client, "whoami");
    expect(who.isError).toBeFalsy();
    const me = parseToolJson(who);
    expect(me).toMatchObject({
      actor: `agent:${agent.id}`,
      role: "agent",
      via: "bearer",
      credentialKind: "agent",
      connectionId: agent.id,
      connectionName: "orch",
      client: "cursor",
      scope: "all",
      sessionIds: [],
      limits: { maxSessions: 8 },
      capabilities: {
        read: true,
        write: true,
        manageAgents: false,
        readAudit: false,
        renderRealTokenTemplates: false,
      },
    });

    const listedSessions: any = await callTool(client, "list_sessions");
    expect(parseToolJson(listedSessions)).toEqual({ sessions: [] });

    // 连接后：instructions 是简版参数说明；智能体可主动调用 get_usage（本地工具，经 HTTP /mcp 同样可用）。
    expect(client.getInstructions()).toContain("get_usage");
    const usage: any = await callTool(client, "get_usage");
    expect(usage.isError).toBeFalsy();
    const usageText = toolText(usage);
    expect(usageText).toContain("# TTYHub MCP 参数使用说明");
    expect(usageText).toContain("`get_usage(");
    expect(usageText).toContain(`## 工具速查（${TOOLS.length} 个）`);
    expect(usageText).toContain("没有默认会话");
    for (const tool of TOOLS) expect(usageText).toContain(`\`${tool.name}(`);
    const writeHelp = toolText(await callTool(client, "get_usage", { tool: "write_session" }));
    expect(writeHelp).toContain("调用形式：`write_session(");
    expect(writeHelp).toContain("默认 10000");
    expect(writeHelp).toContain("注意事项：");
    expect(writeHelp).not.toContain("undefined");
    const leaseHelp = toolText(await callTool(client, "get_usage", { topic: "lease" }));
    expect(leaseHelp).toContain("LEASE_HELD");
    expect(leaseHelp).toContain("30000");
    const badUsage: any = await callTool(client, "get_usage", { tool: "no_such_tool" });
    expect(badUsage.isError).toBe(true);
    expect(toolText(badUsage)).toContain("BAD_REQUEST");
    // get_usage 纯本地：不触发任何嵌入 REST / 审计记录（此前的 whoami/list_sessions 会有 mcp.tool_call）。
    const auditText = readFileSync(broker.auditFile, "utf8");
    expect(auditText).not.toContain('"tool":"get_usage"');
  });

  it("多个 HTTP MCP 会话并发、同连接多会话：各自绑定 token，互不共享状态", async () => {
    const broker = await createBroker();
    const a = await broker.createAgent({ name: "concurrent-a", role: "agent", scope: "all", client: "codex" });
    const b = await broker.createAgent({ name: "concurrent-b", role: "viewer", scope: "all", client: "dsh" });
    const a1 = await connectSdk(broker, a.token, "a1");
    const a2 = await connectSdk(broker, a.token, "a2");
    const b1 = await connectSdk(broker, b.token, "b1");
    expect(new Set([a1.transport.sessionId, a2.transport.sessionId, b1.transport.sessionId]).size).toBe(3);

    const results = await Promise.all([
      callTool(a1.client, "whoami"),
      callTool(b1.client, "whoami"),
      callTool(a2.client, "list_sessions"),
      callTool(b1.client, "list_sessions"),
      callTool(a1.client, "whoami"),
    ]);
    expect(parseToolJson(results[0]!).actor).toBe(`agent:${a.agent.id}`);
    expect(parseToolJson(results[0]!).role).toBe("agent");
    expect(parseToolJson(results[1]!).actor).toBe(`agent:${b.agent.id}`);
    expect(parseToolJson(results[1]!).capabilities.write).toBe(false);
    expect(parseToolJson(results[2]!)).toEqual({ sessions: [] });
    expect(parseToolJson(results[3]!)).toEqual({ sessions: [] });
    expect(parseToolJson(results[4]!).actor).toBe(`agent:${a.agent.id}`);

    // 同一连接的并发调用互不串号。
    const many = await Promise.all(
      Array.from({ length: 6 }, (_, i) => callTool(i % 2 ? a1.client : a2.client, "whoami")),
    );
    for (const r of many) expect(parseToolJson(r).actor).toBe(`agent:${a.agent.id}`);
    for (const r of many) expect(parseToolJson(r).capabilities.manageAgents).toBe(false);

    // viewer 的写工具得到 isError 结果（HTTP 200 JSON-RPC result），不是协议错误。
    const denied: any = await callTool(b1.client, "create_session", { kind: "shell" });
    expect(denied.isError).toBe(true);
    expect(toolText(denied)).toContain("ApiError: FORBIDDEN");
  });
});

describe("Streamable HTTP MCP：调用者身份、scope 与审计", () => {
  it("内嵌工具以调用者 token 调 REST：owned scope 隔离，审计记 mcp.tool_call 且不含 token", async () => {
    const broker = await createBroker();
    const alice = await broker.createAgent({ name: "builder-a", client: "codex", role: "agent", scope: "owned" });
    const bob = await broker.createAgent({ name: "builder-b", client: "generic", role: "agent", scope: "owned" });
    const ca = await connectSdk(broker, alice.token, "alice");
    const cb = await connectSdk(broker, bob.token, "bob");

    const created: any = await callTool(ca.client, "create_session", { kind: "shell", name: "A-shell" });
    expect(created.isError).toBeFalsy();
    const session = parseToolJson(created);
    expect(session).toMatchObject({
      kind: "shell",
      name: "A-shell",
      createdBy: "agent",
      createdByActor: `agent:${alice.agent.id}`,
      createdByConnectionId: alice.agent.id,
      writerPolicy: "shared",
      lease: null,
      lastOutputAt: null,
    });
    expect(typeof session.id).toBe("string");
    expect(typeof session.createdAt).toBe("number");

    const listA = parseToolJson(await callTool(ca.client, "list_sessions"));
    expect(listA.sessions.map((s: any) => s.id)).toEqual([session.id]);
    const listB = parseToolJson(await callTool(cb.client, "list_sessions"));
    expect(listB.sessions).toEqual([]);

    const outOfScope: any = await callTool(cb.client, "read_session", { id: session.id, tailLines: 5 });
    expect(outOfScope.isError).toBe(true);
    expect(toolText(outOfScope)).toContain("SESSION_OUT_OF_SCOPE");
    const deleteOutOfScope: any = await callTool(cb.client, "close_session", { id: session.id });
    expect(deleteOutOfScope.isError).toBe(true);
    expect(toolText(deleteOutOfScope)).toContain("SESSION_OUT_OF_SCOPE");

    const whoB = parseToolJson(await callTool(cb.client, "whoami"));
    expect(whoB.actor).toBe(`agent:${bob.agent.id}`);
    expect(whoB.scope).toBe("owned");

    const auditRaw = readFileSync(broker.auditFile, "utf8");
    expect(auditRaw).not.toContain(alice.token);
    expect(auditRaw).not.toContain(bob.token);
    expect(auditRaw).not.toContain("ttyhub_ag_");
    expect(auditRaw).not.toContain("Authorization");
    const records = auditRaw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const createCall = records.find(
      (r) => r.action === "mcp.tool_call" && r.detail?.tool === "create_session" && r.actor === `agent:${alice.agent.id}`,
    );
    expect(createCall).toMatchObject({
      actor: `agent:${alice.agent.id}`,
      role: "agent",
      via: "bearer",
      connectionId: alice.agent.id,
      connectionName: "builder-a",
      sessionId: session.id,
      method: "POST",
      path: "/api/v1/sessions",
      status: 201,
      ok: true,
      errorCode: null,
      detail: { tool: "create_session", restAction: "session.create", restStatus: 201 },
    });
    expect(createCall).not.toHaveProperty("token");
    expect(createCall).not.toHaveProperty("tokenHash");
    const ordinary = records.find((r) => r.action === "session.create" && r.actor === `agent:${alice.agent.id}`);
    expect(ordinary).toMatchObject({ sessionId: session.id, ok: true });
    const whoCall = records.find(
      (r) => r.action === "mcp.tool_call" && r.detail?.tool === "whoami" && r.actor === `agent:${bob.agent.id}`,
    );
    expect(whoCall).toMatchObject({
      sessionId: null,
      method: "GET",
      path: "/api/v1/whoami",
      status: 200,
      ok: true,
      detail: { tool: "whoami", restAction: null, restStatus: 200 },
    });
    const failedCall = records.find(
      (r) => r.action === "mcp.tool_call" && r.detail?.tool === "read_session" && r.actor === `agent:${bob.agent.id}`,
    );
    expect(failedCall).toMatchObject({
      ok: false,
      status: 403,
      errorCode: "SESSION_OUT_OF_SCOPE",
      detail: { tool: "read_session", restAction: "session.read", restStatus: 403 },
    });
  });

  it("PATCH 角色/scope 实时生效：同一已建立 MCP 会话下一次 tools/call 即按新身份执行", async () => {
    const broker = await createBroker();
    const carol = await broker.createAgent({ name: "carol", client: "claude-code", role: "agent", scope: "owned" });
    const { client, transport } = await connectSdk(broker, carol.token);
    const own: any = await callTool(client, "create_session", { kind: "shell", name: "carol-shell" });
    expect(own.isError).toBeFalsy();
    const ownId = parseToolJson(own).id;

    // 静态 operator 建一个不属于 carol 的会话。
    const opRes = await broker.api("POST", "/sessions", OP, { kind: "shell", name: "operator-shell" });
    expect(opRes.status).toBe(201);
    const opId = ((await opRes.json()) as any).id as string;

    const before = parseToolJson(await callTool(client, "list_sessions"));
    expect(before.sessions.map((s: any) => s.id)).toEqual([ownId]);

    // 提权为 operator + scope all：无需重建 MCP 会话。
    const patch1 = await broker.patchAgent(carol.agent.id, { role: "operator", scope: "all" });
    expect(patch1.status).toBe(200);
    const after = parseToolJson(await callTool(client, "list_sessions"));
    expect(after.sessions.map((s: any) => s.id).sort()).toEqual([ownId, opId].sort());
    const who = parseToolJson(await callTool(client, "whoami"));
    expect(who).toMatchObject({ role: "operator", scope: "all", credentialKind: "agent" });
    expect(who.capabilities).toMatchObject({ write: true, manageAgents: true, readAudit: true, renderRealTokenTemplates: true });

    // 降为 viewer：同一会话立即失去写能力。
    const patch2 = await broker.patchAgent(carol.agent.id, { role: "viewer" });
    expect(patch2.status).toBe(200);
    const denied: any = await callTool(client, "create_session", { kind: "shell", name: "should-fail" });
    expect(denied.isError).toBe(true);
    expect(toolText(denied)).toContain("ApiError: FORBIDDEN");
    const afterViewer = parseToolJson(await callTool(client, "whoami"));
    expect(afterViewer.role).toBe("viewer");
    expect(afterViewer.capabilities.write).toBe(false);
    // 会话仍有效：读工具仍可调用。
    const stillReadable: any = await callTool(client, "list_sessions");
    expect(stillReadable.isError).toBeFalsy();
    expect(transport.sessionId).toBeTruthy();
  });
});

describe("Streamable HTTP MCP：Bearer-only 鉴权与原始协议分支", () => {
  it("缺失/无效凭据 401 + WWW-Authenticate；cookie-only 与 query token 被拒绝", async () => {
    const broker = await createBroker();
    const expect401 = async (res: Response, code: string) => {
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe('Bearer realm="ttyhub"');
      const body = await res.json();
      expect(body.code).toBe(code);
      expect(typeof body.message).toBe("string");
    };

    await expect401(await fetch(`${broker.baseUrl}/mcp`, { method: "POST", headers: mcpHeaders(null), body: JSON.stringify(initBody()) }), "UNAUTHORIZED");
    await expect401(await fetch(`${broker.baseUrl}/mcp`, { method: "POST", headers: mcpHeaders("no-such-token"), body: JSON.stringify(initBody()) }), "UNAUTHORIZED");
    await expect401(await fetch(`${broker.baseUrl}/mcp`, { method: "POST", headers: { ...mcpHeaders(null), authorization: "Basic abc" }, body: JSON.stringify(initBody()) }), "UNAUTHORIZED");
    await expect401(await fetch(`${broker.baseUrl}/mcp`, { method: "GET", headers: { accept: "text/event-stream" } }), "UNAUTHORIZED");
    await expect401(await fetch(`${broker.baseUrl}/mcp`, { method: "DELETE" }), "UNAUTHORIZED");
    // query token 不生效（/mcp 只认 Authorization: Bearer）。
    await expect401(await fetch(`${broker.baseUrl}/mcp?token=${encodeURIComponent(OP)}`, { method: "POST", headers: mcpHeaders(null), body: JSON.stringify(initBody()) }), "UNAUTHORIZED");

    // cookie 仅来自 /login（静态 operator），/mcp 永不读取 cookie。
    const login = await fetch(`${broker.baseUrl}/api/v1/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: OP }),
    });
    expect(login.status).toBe(200);
    const setCookies = login.headers.getSetCookie();
    expect(setCookies.length).toBeGreaterThan(0);
    const cookieHeader = setCookies.map((c) => c.split(";")[0]).join("; ");
    expect(cookieHeader).toContain("ttyhub_session=");
    await expect401(
      await fetch(`${broker.baseUrl}/mcp`, { method: "POST", headers: { ...mcpHeaders(null), cookie: cookieHeader }, body: JSON.stringify(initBody()) }),
      "UNAUTHORIZED",
    );
    // 同时带 cookie 与无效 Bearer：只按 Authorization 解析，不回退 cookie。
    await expect401(
      await fetch(`${broker.baseUrl}/mcp`, {
        method: "POST",
        headers: { ...mcpHeaders("invalid-token"), cookie: cookieHeader },
        body: JSON.stringify(initBody()),
      }),
      "UNAUTHORIZED",
    );
    await expect401(
      await fetch(`${broker.baseUrl}/mcp`, {
        method: "GET",
        headers: { accept: "text/event-stream", cookie: cookieHeader, "mcp-session-id": "x" },
      }),
      "UNAUTHORIZED",
    );

    // 静态 token 仍可作为 Bearer 初始化（成功路径对照）。
    const okRes = await fetch(`${broker.baseUrl}/mcp`, { method: "POST", headers: mcpHeaders(OP), body: JSON.stringify(initBody()) });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("mcp-session-id")).toBeTruthy();
  });

  it("无 session 非 initialize → 400；未知/不匹配 session → 404；initialize 缺 Accept → 406；JSON 响应与 202 通知", async () => {
    const broker = await createBroker();
    const owner = await broker.createAgent({ name: "proto-owner", role: "operator", scope: "all" });
    const other = await broker.createAgent({ name: "proto-other", role: "operator", scope: "all" });

    const missing = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(owner.token),
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
    });
    expect(missing.status).toBe(400);
    expect(missing.headers.get("content-type")).toContain("application/json");
    expect(await missing.json()).toEqual({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Bad Request: Mcp-Session-Id header is required" },
      id: null,
    });

    const unknown = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(owner.token, { "mcp-session-id": "00000000-0000-4000-8000-000000000000" }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    });

    // initialize 缺 Accept: text/event-stream → SDK 406 JSON-RPC。
    const badAccept = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(initBody()),
    });
    expect(badAccept.status).toBe(406);
    expect(badAccept.headers.get("content-type")).toContain("application/json");
    const badAcceptBody: any = await badAccept.json();
    expect(badAcceptBody.jsonrpc).toBe("2.0");
    expect(badAcceptBody.error.code).toBe(-32000);
    expect(badAcceptBody.error.message).toContain("Not Acceptable");
    expect(badAccept.headers.get("mcp-session-id")).toBeNull();

    // 正常 initialize：JSON 响应（enableJsonResponse）而非 SSE。
    const initRes = await fetch(`${broker.baseUrl}/mcp`, { method: "POST", headers: mcpHeaders(owner.token), body: JSON.stringify(initBody()) });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("content-type")).toContain("application/json");
    const sid = initRes.headers.get("mcp-session-id")!;
    expect(sid).toBeTruthy();
    const initJson: any = await initRes.json();
    expect(initJson.jsonrpc).toBe("2.0");
    expect(initJson.id).toBe(1);
    expect(initJson.result.instructions).toBe(MCP_INSTRUCTIONS);
    expect(initJson.result.serverInfo).toEqual({ name: "ttyhub", version: "0.1.0" });

    // 通知 → 202 空体。
    const notify = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(owner.token, { "mcp-session-id": sid }),
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notify.status).toBe(202);
    expect(await notify.text()).toBe("");

    // 同会话 tools/list 成功。
    const listRes = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(owner.token, { "mcp-session-id": sid }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("content-type")).toContain("application/json");
    const listJson: any = await listRes.json();
    expect(listJson.result.tools.map((t: any) => t.name)).toEqual(TOOLS.map((t) => t.name));

    // 绑定不匹配（另一有效 token 携带同 session id）→ 404，且不关闭原会话。
    const mismatch = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(other.token, { "mcp-session-id": sid }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    });
    expect(mismatch.status).toBe(404);
    expect(await mismatch.json()).toEqual({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    });
    const stillAlive = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(owner.token, { "mcp-session-id": sid }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
    });
    expect(stillAlive.status).toBe(200);

    // 业务工具错误仍是 HTTP 200 + 正常 JSON-RPC result（isError:true）。
    const toolErr = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(owner.token, { "mcp-session-id": sid }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "read_session", arguments: {} } }),
    });
    expect(toolErr.status).toBe(200);
    const toolErrJson: any = await toolErr.json();
    expect(toolErrJson.id).toBe(5);
    expect(toolErrJson.result.isError).toBe(true);
    expect(toolErrJson.result.content[0].text).toContain("missing id");

    // 非法 JSON-RPC 请求（tools/call 未知工具）依然是 200 结果。
    const unknownTool = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(owner.token, { "mcp-session-id": sid }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "nope", arguments: {} } }),
    });
    expect(unknownTool.status).toBe(200);
    const unknownToolJson: any = await unknownTool.json();
    expect(unknownToolJson.result.isError).toBe(true);
    expect(unknownToolJson.result.content[0].text).toBe("unknown tool: nope");

    // DELETE 成功 200 空体，随后同 id 404；重新 initialize 可恢复。
    const del = await fetch(`${broker.baseUrl}/mcp`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${owner.token}`, "mcp-session-id": sid },
    });
    expect(del.status).toBe(200);
    expect(await del.text()).toBe("");
    const afterDel = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(owner.token, { "mcp-session-id": sid }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }),
    });
    expect(afterDel.status).toBe(404);
    const reinit = await fetch(`${broker.baseUrl}/mcp`, { method: "POST", headers: mcpHeaders(owner.token), body: JSON.stringify(initBody(7)) });
    expect(reinit.status).toBe(200);
    expect(reinit.headers.get("mcp-session-id")).toBeTruthy();
    expect(reinit.headers.get("mcp-session-id")).not.toBe(sid);
  });

  it("GET SSE：缺 session 400、未知 404、Accept 不含 text/event-stream 406、合法连接返回事件流并可关闭", async () => {
    const broker = await createBroker();
    const owner = await broker.createAgent({ name: "sse-owner", role: "agent", scope: "all" });
    const initRes = await fetch(`${broker.baseUrl}/mcp`, { method: "POST", headers: mcpHeaders(owner.token), body: JSON.stringify(initBody()) });
    const sid = initRes.headers.get("mcp-session-id")!;
    await initRes.text();

    const missing = await fetch(`${broker.baseUrl}/mcp`, {
      method: "GET",
      headers: { authorization: `Bearer ${owner.token}`, accept: "text/event-stream" },
    });
    expect(missing.status).toBe(400);
    expect((await missing.json()).error.code).toBe(-32000);

    const unknown = await fetch(`${broker.baseUrl}/mcp`, {
      method: "GET",
      headers: { authorization: `Bearer ${owner.token}`, accept: "text/event-stream", "mcp-session-id": "missing-id" },
    });
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).error.code).toBe(-32001);

    const badAccept = await fetch(`${broker.baseUrl}/mcp`, {
      method: "GET",
      headers: { authorization: `Bearer ${owner.token}`, accept: "application/json", "mcp-session-id": sid },
    });
    expect(badAccept.status).toBe(406);
    expect((await badAccept.json()).error.code).toBe(-32000);

    const sse = await fetch(`${broker.baseUrl}/mcp`, {
      method: "GET",
      headers: { authorization: `Bearer ${owner.token}`, accept: "text/event-stream", "mcp-session-id": sid },
    });
    expect(sse.status).toBe(200);
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    const reader = sse.body!.getReader();
    const drained = (async () => {
      try {
        for (;;) {
          const { done } = await reader.read();
          if (done) break;
        }
      } catch {
        /* 服务端结束/连接关闭都视为流结束 */
      }
    })();
    await new Promise((r) => setTimeout(r, 30));
    // DELETE 终止会话并结束已打开的 GET SSE 流。
    const del = await fetch(`${broker.baseUrl}/mcp`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${owner.token}`, "mcp-session-id": sid },
    });
    expect(del.status).toBe(200);
    expect(await del.text()).toBe("");
    await Promise.race([
      drained,
      new Promise((_, reject) => setTimeout(() => reject(new Error("DELETE 后 SSE 流未结束")), 2000)),
    ]);
    const afterDel = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(owner.token, { "mcp-session-id": sid }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(afterDel.status).toBe(404);
  });
});

describe("Streamable HTTP MCP：吊销/轮换立即失效", () => {
  it("吊销：旧 token 立即 401 AGENT_REVOKED，旧 session id 不再可用，已打开的 GET SSE 被关闭", async () => {
    const broker = await createBroker();
    const rev = await broker.createAgent({ name: "revoke-me", role: "agent", scope: "all", client: "cursor" });
    // 用原始 HTTP 建立会话（官方 SDK 客户端连接后会自动占用该会话唯一的一条 GET SSE 流）。
    const initRes = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(rev.token),
      body: JSON.stringify(initBody()),
    });
    expect(initRes.status).toBe(200);
    const sid = initRes.headers.get("mcp-session-id")!;
    await initRes.text();
    const notify = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(rev.token, { "mcp-session-id": sid }),
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notify.status).toBe(202);
    await notify.text();

    const ac = new AbortController();
    const sse = await fetch(`${broker.baseUrl}/mcp`, {
      method: "GET",
      headers: { authorization: `Bearer ${rev.token}`, accept: "text/event-stream", "mcp-session-id": sid },
      signal: ac.signal,
    });
    expect(sse.status).toBe(200);
    const reader = sse.body!.getReader();
    let streamEnded = false;
    const drain = (async () => {
      try {
        for (;;) {
          const { done } = await reader.read();
          if (done) break;
        }
      } catch {
        /* abort/连接被服务端关闭均视为结束 */
      } finally {
        streamEnded = true;
      }
    })();
    // 给服务端一点时间挂起 SSE 读取。
    await new Promise((r) => setTimeout(r, 50));

    const del = await broker.revokeAgent(rev.agent.id);
    expect(del.status).toBe(200);
    await Promise.race([
      drain,
      new Promise((_, reject) => setTimeout(() => reject(new Error("SSE 未在吊销后关闭")), 3000)),
    ]);
    expect(streamEnded).toBe(true);
    ac.abort();

    const oldInit = await fetch(`${broker.baseUrl}/mcp`, { method: "POST", headers: mcpHeaders(rev.token), body: JSON.stringify(initBody()) });
    expect(oldInit.status).toBe(401);
    expect(oldInit.headers.get("www-authenticate")).toBe('Bearer realm="ttyhub"');
    expect((await oldInit.json()).code).toBe("AGENT_REVOKED");

    const oldSession = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(rev.token, { "mcp-session-id": sid }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(oldSession.status).toBe(401);
    expect((await oldSession.json()).code).toBe("AGENT_REVOKED");

    // 会话登记已被移除：换用有效静态 operator token 携带旧 session id 也得 404。
    const stale = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(OP, { "mcp-session-id": sid }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    });
    expect(stale.status).toBe(404);
    expect((await stale.json()).error.code).toBe(-32001);
  });

  it("轮换：旧 token 401 UNAUTHORIZED，新 token 复用旧 session id 得 404，新 token 可重新 initialize 且身份不变", async () => {
    const broker = await createBroker();
    const rot = await broker.createAgent({ name: "rotate-me", role: "agent", scope: "owned", client: "codex" });
    const old = await connectSdk(broker, rot.token);
    const oldSid = old.transport.sessionId!;
    expect(parseToolJson(await callTool(old.client, "whoami")).actor).toBe(`agent:${rot.agent.id}`);

    const rotated = await broker.rotateAgent(rot.agent.id);
    expect(rotated.token).not.toBe(rot.token);
    expect(rotated.agent.id).toBe(rot.agent.id);

    const oldTokenInit = await fetch(`${broker.baseUrl}/mcp`, { method: "POST", headers: mcpHeaders(rot.token), body: JSON.stringify(initBody()) });
    expect(oldTokenInit.status).toBe(401);
    expect(oldTokenInit.headers.get("www-authenticate")).toBe('Bearer realm="ttyhub"');
    expect((await oldTokenInit.json()).code).toBe("UNAUTHORIZED");

    const oldTokenOldSession = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(rot.token, { "mcp-session-id": oldSid }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(oldTokenOldSession.status).toBe(401);
    expect((await oldTokenOldSession.json()).code).toBe("UNAUTHORIZED");

    const newTokenOldSession = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(rotated.token, { "mcp-session-id": oldSid }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    });
    expect(newTokenOldSession.status).toBe(404);
    expect((await newTokenOldSession.json()).error.code).toBe(-32001);

    const fresh = await connectSdk(broker, rotated.token);
    expect(fresh.transport.sessionId).not.toBe(oldSid);
    const who = parseToolJson(await callTool(fresh.client, "whoami"));
    expect(who.actor).toBe(`agent:${rot.agent.id}`);
    expect(who.role).toBe("agent");
    expect(who.scope).toBe("owned");

    // 旧 SDK 客户端再调用失败。
    let oldFailed = false;
    try {
      const res: any = await callTool(old.client, "whoami");
      oldFailed = res?.isError === true;
    } catch {
      oldFailed = true;
    }
    expect(oldFailed).toBe(true);
  });

  it("同一连接多会话：DELETE 一个会话不影响另一个，吊销时全部失效", async () => {
    const broker = await createBroker();
    const multi = await broker.createAgent({ name: "multi-session", role: "agent", scope: "all" });
    const c1 = await connectSdk(broker, multi.token, "m1");
    const c2 = await connectSdk(broker, multi.token, "m2");
    const sid1 = c1.transport.sessionId!;
    const sid2 = c2.transport.sessionId!;
    expect(sid1).not.toBe(sid2);

    const del1 = await fetch(`${broker.baseUrl}/mcp`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${multi.token}`, "mcp-session-id": sid1 },
    });
    expect(del1.status).toBe(200);
    expect(toolText(await callTool(c2.client, "whoami"))).toContain(`agent:${multi.agent.id}`);
    const dead = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(multi.token, { "mcp-session-id": sid1 }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(dead.status).toBe(404);
    // 原 SDK 客户端 c1 对应的会话已终止：再调用应失败（404）。
    let c1Failed = false;
    try {
      const r: any = await callTool(c1.client, "whoami");
      c1Failed = r?.isError === true;
    } catch {
      c1Failed = true;
    }
    expect(c1Failed).toBe(true);
    expect(toolText(await callTool(c2.client, "whoami"))).toContain(`agent:${multi.agent.id}`);
  });
});

describe("Streamable HTTP MCP：工具经内嵌 REST 的协作语义（写策略/租约/事件/日志）", () => {
  it("wait_events 经 HTTP 长轮询挂起，另一客户端触发匹配事件时被唤醒；超时返回 timedOut:true 非错误", async () => {
    const broker = await createBroker();
    const alice = await broker.createAgent({ name: "watch-a", role: "agent", scope: "all", client: "codex" });
    const bob = await broker.createAgent({ name: "watch-b", role: "agent", scope: "all", client: "cursor" });
    const ca = await connectSdk(broker, alice.token, "watch-a");
    const cb = await connectSdk(broker, bob.token, "watch-b");

    const baseline = parseToolJson(await callTool(ca.client, "wait_events", { timeoutMs: 0 }));
    const since = baseline.next as number;
    expect(typeof since).toBe("number");

    const pending = callTool(ca.client, "wait_events", { since, timeoutMs: 5000, kinds: ["session_created"] });
    await new Promise((r) => setTimeout(r, 60));
    const created: any = await callTool(cb.client, "create_session", { kind: "shell", name: "wake-target" });
    expect(created.isError).toBeFalsy();
    const sessionId = parseToolJson(created).id as string;

    const woke: any = await pending;
    expect(woke.isError).toBeFalsy();
    const batch = parseToolJson(woke);
    expect(batch.timedOut).toBe(false);
    expect(batch.events.map((e: any) => e.type)).toEqual(["session_created"]);
    expect(batch.events[0]).toMatchObject({
      type: "session_created",
      sessionId,
      actor: `agent:${bob.agent.id}`,
    });
    expect(batch.next).toBeGreaterThanOrEqual(since + 1);

    const t0 = Date.now();
    const timed: any = await callTool(ca.client, "wait_events", { since: batch.next, timeoutMs: 80 });
    expect(timed.isError).toBeFalsy();
    const tb = parseToolJson(timed);
    expect(tb).toMatchObject({ events: [], timedOut: true });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("exclusive-lease 下 agent 连接需先 claim；他人写入/抢占被拒；operator force 可释放；事件与审计一致", async () => {
    const broker = await createBroker();
    const alice = await broker.createAgent({ name: "alice", role: "agent", scope: "all", client: "codex" });
    const bob = await broker.createAgent({ name: "bob", role: "agent", scope: "all", client: "cursor" });
    const operator = await broker.createAgent({ name: "ops", role: "operator", scope: "all", client: "dsh" });
    const ca = await connectSdk(broker, alice.token, "alice");
    const cb = await connectSdk(broker, bob.token, "bob");
    const cops = await connectSdk(broker, operator.token, "ops");

    const created = parseToolJson(await callTool(ca.client, "create_session", { kind: "shell", name: "lease-e2e" }));
    const id = created.id as string;
    expect(created.writerPolicy).toBe("shared");

    // 只有 operator 能修改 writerPolicy，避免 agent 自行解除 human-only
    const deniedReconfig: any = await callTool(ca.client, "reconfigure_session", { id, writerPolicy: "exclusive-lease" });
    expect(deniedReconfig.isError).toBe(true);
    expect(toolText(deniedReconfig)).toContain("ApiError: FORBIDDEN");
    const reconfigured = parseToolJson(await callTool(cops.client, "reconfigure_session", { id, writerPolicy: "exclusive-lease" }));
    expect(reconfigured.writerPolicy).toBe("exclusive-lease");
    expect(reconfigured.id).toBe(id);

    // agent 角色无租约写入 → 423 LEASE_REQUIRED（工具层 isError 文本带错误码）。
    const noLease: any = await callTool(ca.client, "write_session", { id, data: "echo hi", mode: "raw" });
    expect(noLease.isError).toBe(true);
    expect(toolText(noLease)).toContain("ApiError: LEASE_REQUIRED");
    const noLeaseSignal: any = await callTool(ca.client, "signal_session", { id, kind: "int" });
    expect(noLeaseSignal.isError).toBe(true);
    expect(toolText(noLeaseSignal)).toContain("ApiError: LEASE_REQUIRED");

    // claim → 持有者可写、可信号。
    const claimed = parseToolJson(await callTool(ca.client, "lease_session", { id, action: "claim", ttlMs: 5000 }));
    expect(claimed).toMatchObject({ sessionId: id, writerPolicy: "exclusive-lease" });
    expect(claimed.lease).toMatchObject({
      sessionId: id,
      owner: `agent:${alice.agent.id}`,
      role: "agent",
      ttlMs: 5000,
    });
    const wrote: any = await callTool(ca.client, "write_session", { id, data: "echo hi", mode: "raw" });
    expect(wrote.isError).toBeFalsy();
    const writeView = parseToolJson(wrote);
    expect(writeView.written).toBeGreaterThan(0);
    const signaled: any = await callTool(ca.client, "signal_session", { id, kind: "int" });
    expect(signaled.isError).toBeFalsy();
    expect(parseToolJson(signaled).ok).toBe(true);

    // 他人写入 → LEASE_HELD；他人 claim → LEASE_HELD；他人非强制 release → LEASE_HELD。
    const heldWrite: any = await callTool(cb.client, "write_session", { id, data: "x", mode: "raw" });
    expect(heldWrite.isError).toBe(true);
    expect(toolText(heldWrite)).toContain("ApiError: LEASE_HELD");
    const heldClaim: any = await callTool(cb.client, "lease_session", { id, action: "claim" });
    expect(heldClaim.isError).toBe(true);
    expect(toolText(heldClaim)).toContain("ApiError: LEASE_HELD");
    const heldRelease: any = await callTool(cb.client, "lease_session", { id, action: "release" });
    expect(heldRelease.isError).toBe(true);
    expect(toolText(heldRelease)).toContain("ApiError: LEASE_HELD");

    // status 任意读角色可查；A renew 延长。
    const statusB = parseToolJson(await callTool(cb.client, "lease_session", { id, action: "status" }));
    expect(statusB.lease.owner).toBe(`agent:${alice.agent.id}`);
    const renewed = parseToolJson(await callTool(ca.client, "lease_session", { id, action: "renew", ttlMs: 6000 }));
    expect(renewed.lease.ttlMs).toBe(6000);
    expect(renewed.lease.claimedAt).toBe(claimed.lease.claimedAt);

    // 非 operator 的 force:true → REST 403 FORBIDDEN（工具层 isError）。
    const forceDenied: any = await callTool(cb.client, "lease_session", { id, action: "release", force: true });
    expect(forceDenied.isError).toBe(true);
    expect(toolText(forceDenied)).toContain("ApiError: FORBIDDEN");

    // operator 角色连接可写入无需租约，并可 force 释放他人租约。
    const opWrite: any = await callTool(cops.client, "write_session", { id, data: "op", mode: "raw" });
    expect(opWrite.isError).toBeFalsy();
    const forced = parseToolJson(await callTool(cops.client, "lease_session", { id, action: "release", force: true }));
    expect(forced).toMatchObject({
      sessionId: id,
      writerPolicy: "exclusive-lease",
      lease: null,
      released: true,
      releasedOwner: `agent:${alice.agent.id}`,
    });
    // 释放后 B 可 claim 并写入。
    const claimedB = parseToolJson(await callTool(cb.client, "lease_session", { id, action: "claim" }));
    expect(claimedB.lease.owner).toBe(`agent:${bob.agent.id}`);
    const wroteB: any = await callTool(cb.client, "write_session", { id, data: "b", mode: "raw" });
    expect(wroteB.isError).toBeFalsy();

    // wait_events：长轮询超时 0 立即返回当前事件；包含租约/配置/创建事件且按 scope。
    // 省略 since 只关注基线之后的新事件 → 先看到空批次；since:0 回放缓冲事件。
    const freshOnly = parseToolJson(await callTool(ca.client, "wait_events", { timeoutMs: 0 }));
    expect(freshOnly.events).toEqual([]);
    expect(freshOnly.timedOut).toBe(false);
    const events = parseToolJson(await callTool(ca.client, "wait_events", { since: 0, timeoutMs: 0 }));
    expect(Array.isArray(events.events)).toBe(true);
    expect(typeof events.next).toBe("number");
    expect(events.timedOut).toBe(false);
    const types = events.events.map((e: any) => e.type);
    expect(types).toContain("session_created");
    expect(types).toContain("session_reconfigured");
    expect(types).toContain("lease_claimed");
    expect(types).toContain("lease_released");
    expect(events.events.every((e: any) => e.sessionId === id)).toBe(true);
    // since 续读无事件时 next 推进；kinds 过滤生效。
    const kindsFiltered = parseToolJson(await callTool(ca.client, "wait_events", { since: 0, kinds: ["lease_released"], timeoutMs: 0 }));
    expect(kindsFiltered.events.map((e: any) => e.type)).toEqual(["lease_released"]);
    // 未知 kind 在工具层被拒绝，isError 文本带 BAD_REQUEST。
    const badKind: any = await callTool(ca.client, "wait_events", { kinds: ["bogus"] });
    expect(badKind.isError).toBe(true);
    expect(toolText(badKind)).toContain("ApiError: BAD_REQUEST");

    // 改名 / 重连 / 日志 / 读取（tail）/ 关闭。
    const renamed = parseToolJson(await callTool(ca.client, "rename_session", { id, name: "  renamed-e2e  " }));
    expect(renamed.name).toBe("renamed-e2e");
    const reconnected = parseToolJson(await callTool(ca.client, "reconnect_session", { id }));
    expect(reconnected.id).toBe(id);
    const log = parseToolJson(await callTool(ca.client, "read_log", { id, sinceSeq: 1, limit: 10 }));
    expect(log).toEqual({ chunks: [] });
    const tail = parseToolJson(await callTool(ca.client, "read_session", { id, tailLines: 5 }));
    expect(tail).toMatchObject({ cursor: expect.any(Number), timedOut: false, more: false, matched: null, dropped: null });
    expect(tail.tail).toMatchObject({ lines: 5, returnedLines: 0, text: "", truncated: false, evicted: false });
    const closed = parseToolJson(await callTool(ca.client, "close_session", { id }));
    expect(closed).toEqual({ ok: true });
    // 关闭后租约清除；id 不再存在。
    const afterClose: any = await callTool(cb.client, "write_session", { id, data: "x" });
    expect(afterClose.isError).toBe(true);
    expect(toolText(afterClose)).toMatch(/SESSION_NOT_FOUND/);

    // 审计中可见 mcp.tool_call + 普通动作，actor 与 token 所属连接一致。
    const audit = readFileSync(broker.auditFile, "utf8");
    expect(audit).not.toContain(alice.token);
    expect(audit).not.toContain(bob.token);
    expect(audit).not.toContain(operator.token);
    const records = audit
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const leaseCalls = records.filter((r) => r.action === "mcp.tool_call" && r.detail?.tool === "lease_session");
    expect(leaseCalls.length).toBeGreaterThanOrEqual(5);
    const opLease = leaseCalls.find((r) => r.actor === `agent:${operator.agent.id}` && r.detail?.restAction === "lease.release");
    expect(opLease).toMatchObject({ ok: true, status: 200, detail: { tool: "lease_session", restAction: "lease.release", restStatus: 200 } });
    const deniedLease = leaseCalls.find((r) => r.actor === `agent:${bob.agent.id}` && r.ok === false && r.errorCode === "FORBIDDEN");
    expect(deniedLease).toMatchObject({ status: 403, detail: { tool: "lease_session", restAction: "lease.release", restStatus: 403 } });
  });
});

describe("模板 REST 接口 /api/v1/mcp/templates", () => {
  it("GET 目录任意有效身份可读且无密钥；POST 占位符任意角色可用；请求/响应完全不写审计", async () => {
    const broker = await createBroker();
    const viewerAgent = await broker.createAgent({ name: "tmpl-viewer", role: "viewer", scope: "owned", client: "cursor" });
    const before = readFileSync(broker.auditFile, "utf8");
    const linesBefore = before.trim() ? before.trim().split("\n").length : 0;

    const noAuth = await fetch(`${broker.baseUrl}/api/v1/mcp/templates`);
    expect(noAuth.status).toBe(401);

    for (const token of [OP, VW, viewerAgent.token]) {
      const res = await broker.api("GET", "/mcp/templates", token);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const catalog: any = await res.json();
      expect(catalog.tokenPlaceholder).toBe(TEMPLATE_TOKEN_PLACEHOLDER);
      expect(catalog.tokenEnvVar).toBe("TTYHUB_TOKEN");
      expect(catalog.targets.map((t: any) => t.target)).toEqual([
        "generic",
        "dsh",
        "claude-desktop",
        "claude-code",
        "codex",
        "cursor",
      ]);
      expect(catalog.targets.find((t: any) => t.target === "dsh")).toMatchObject({
        transports: ["stdio"],
        format: "yaml",
      });
      expect(catalog.targets.find((t: any) => t.target === "codex")).toMatchObject({
        transports: ["stdio", "http"],
        format: "toml",
      });
      expect(JSON.stringify(catalog)).not.toContain("tokenHash");
    }

    const secret = "ttyhub_ag_template_secret_should_never_echo_123456789";
    const placeholder = await broker.api("POST", "/mcp/templates", viewerAgent.token, {
      target: "codex",
      url: "http://192.168.1.10:8848/",
      includeToken: false,
      token: secret,
    });
    expect(placeholder.status).toBe(200);
    expect(placeholder.headers.get("cache-control")).toBe("no-store");
    const placeholderText = await placeholder.text();
    expect(placeholderText).not.toContain(secret);
    expect(placeholderText).toContain(TEMPLATE_TOKEN_PLACEHOLDER);
    const body = JSON.parse(placeholderText);
    expect(body.templates).toHaveLength(2);
    expect(body.templates.map((t: any) => t.transport)).toEqual(["stdio", "http"]);
    const httpVariant = body.templates[1];
    expect(httpVariant.includesToken).toBe(false);
    expect(httpVariant.env).toEqual({ TTYHUB_TOKEN: TEMPLATE_TOKEN_PLACEHOLDER });
    expect(httpVariant.content).toContain('url = "http://192.168.1.10:8848/mcp"');
    expect(httpVariant.content).not.toContain(secret);

    // 未提供 url 时默认用请求 Host（协议://Host）。
    const defaults = await broker.api("POST", "/mcp/templates", VW, { target: "dsh" });
    expect(defaults.status).toBe(200);
    const dsh = (await defaults.json()).templates[0];
    const parsed = parseDshYaml(dsh.content);
    const cfg = parsed[0].insert[0].config;
    expect(cfg.command).toBe(process.execPath);
    expect(cfg.args[0]).toBe(process.argv[1] ?? "dist/index.js");
    expect(cfg.cwd).toBe(process.cwd());
    const host = new URL(broker.baseUrl).host;
    expect(cfg.args).toContain(`http://${host}`);
    expect(cfg.args[cfg.args.indexOf("--url") + 1]).toBe(`http://${host}`);

    // 模板请求与响应不产生任何审计记录，也不把 token 落盘。
    const after = readFileSync(broker.auditFile, "utf8");
    expect(after).toBe(before);
    expect(after.trim() ? after.trim().split("\n").length : 0).toBe(linesBefore);
    expect(after).not.toContain(secret);
  });

  it("includeToken:true 仅实时 operator（含 operator AgentConnection）可用；非 operator 403；错误不回显 token；不写审计", async () => {
    const broker = await createBroker();
    const agent = await broker.createAgent({ name: "tmpl-agent", role: "agent", scope: "owned" });
    const viewer = await broker.createAgent({ name: "tmpl-view", role: "viewer", scope: "owned" });
    const opConn = await broker.createAgent({ name: "tmpl-op", role: "operator", scope: "all" });
    const secret = "ttyhub_ag_realtoken_for_template_test_0123456789";
    const before = readFileSync(broker.auditFile, "utf8");

    for (const [token, label] of [
      [AG, "static-agent"],
      [VW, "static-viewer"],
      [agent.token, "agent-connection"],
      [viewer.token, "viewer-connection"],
    ] as const) {
      const res = await broker.api("POST", "/mcp/templates", token, {
        target: "cursor",
        transport: "http",
        includeToken: true,
        token: secret,
      });
      expect(res.status, label).toBe(403);
      const text = await res.text();
      expect(text).not.toContain(secret);
      expect(JSON.parse(text).code).toBe("FORBIDDEN");
    }

    // 静态 operator 与 operator AgentConnection 均可渲染真实 token。
    for (const token of [OP, opConn.token]) {
      const res = await broker.api("POST", "/mcp/templates", token, {
        target: "cursor",
        transport: "http",
        url: "http://10.0.0.5:8848",
        includeToken: true,
        token: secret,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const data: any = await res.json();
      expect(data.templates).toHaveLength(1);
      expect(data.templates[0].includesToken).toBe(true);
      expect(data.templates[0].content).toContain(`Bearer ${secret}`);
      const codex = await broker.api("POST", "/mcp/templates", token, {
        target: "codex",
        transport: "http",
        includeToken: true,
        token: secret,
      });
      expect(codex.status).toBe(200);
      const codexData: any = await codex.json();
      expect(codexData.templates[0].env).toEqual({ TTYHUB_TOKEN: secret });
      expect(codexData.templates[0].content).not.toContain(secret);
      expect(codexData.templates[0].content).toContain('bearer_token_env_var = "TTYHUB_TOKEN"');
    }

    // 错误路径不回显 token。
    const missingToken = await broker.api("POST", "/mcp/templates", OP, { target: "generic", includeToken: true });
    expect(missingToken.status).toBe(400);
    expect((await missingToken.json()).code).toBe("BAD_REQUEST");
    const badToken = await broker.api("POST", "/mcp/templates", OP, {
      target: "generic",
      includeToken: true,
      token: `has space ${secret}`,
    });
    expect(badToken.status).toBe(400);
    expect((await badToken.text())).not.toContain(secret);
    const tooLong = await broker.api("POST", "/mcp/templates", OP, { target: "generic", includeToken: true, token: "a".repeat(513) });
    expect(tooLong.status).toBe(400);

    // 审计无任何模板记录或明文 token。
    const after = readFileSync(broker.auditFile, "utf8");
    expect(after).toBe(before);
    expect(after).not.toContain(secret);
  });

  it("严格请求体校验：未知字段/类型/目标/组合 → 400 BAD_REQUEST，消息不含 token", async () => {
    const broker = await createBroker();
    const secret = "ttyhub_ag_should_not_leak_in_error_9876543210";
    const cases: Record<string, unknown>[] = [
      {},
      { target: "vscode" },
      { target: "dsh", transport: "http" },
      { target: "claude-desktop", transport: "http" },
      { target: "generic", unknownField: 1 },
      { target: "generic", includeToken: "true" },
      { target: "generic", token: 123 },
      { target: "generic", includeToken: true, token: 123 },
      { target: "generic", url: "ftp://example.com" },
      { target: "generic", url: "http://example.com/path" },
      { target: "generic", serverName: "bad name" },
      { target: "generic", sessionId: "bad/id" },
      { target: "generic", transport: "http", sessionId: "sess1" },
      { target: "codex", transport: "http", tokenEnvVar: "1BAD" },
      { target: "generic", transport: "sse" },
      { target: "generic", includeToken: true, token: `bad\n${secret}` },
    ];
    for (const body of cases) {
      const res = await broker.api("POST", "/mcp/templates", OP, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      const text = await res.text();
      expect(text).not.toContain(secret);
      expect(JSON.parse(text).code).toBe("BAD_REQUEST");
    }
    // 非对象 body 也拒绝。
    const arr = await broker.api("POST", "/mcp/templates", OP, [1, 2, 3]);
    expect(arr.status).toBe(400);
    // 合法覆盖字段。
    const custom = await broker.api("POST", "/mcp/templates", VW, {
      target: "generic",
      transport: "stdio",
      url: "https://broker.lan:9443",
      command: "/usr/local/bin/node",
      entry: "/opt/ttyhub/dist/index.js",
      serverName: "hub1",
      sessionId: "k2m9qa",
    });
    expect(custom.status).toBe(200);
    const tpl = (await custom.json()).templates[0];
    expect(JSON.parse(tpl.content)).toEqual({
      mcpServers: {
        hub1: {
          command: "/usr/local/bin/node",
          args: ["/opt/ttyhub/dist/index.js", "mcp", "--url", "https://broker.lan:9443", "--session", "k2m9qa", "--token", TEMPLATE_TOKEN_PLACEHOLDER],
        },
      },
    });
  });

  it("GET 模板目录返回当前设备局域网地址：通配监听探测实体网卡（虚拟网卡/回环不抢首位），并报告端口与监听信息", async () => {
    const iface = (name: string, address: string, internal = false): NetworkInterfaceInfo =>
      ({
        address,
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal,
        cidr: `${address}/24`,
      }) as NetworkInterfaceInfo;
    const interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
      "VMware Network Adapter VMnet8": [iface("VMware Network Adapter VMnet8", "192.168.48.1")],
      Mihomo: [iface("Mihomo", "198.18.0.1")],
      "WireGuard Tunnel": [iface("WireGuard Tunnel", "10.8.0.2")],
      以太网: [iface("以太网", "192.168.66.20"), iface("以太网", "fe80::1")],
      Loopback: [iface("Loopback", "127.0.0.1", true)],
    };
    const wildcard = await createBroker({ lanInterfaces: interfaces });
    const port = Number(new URL(wildcard.baseUrl).port);
    const res = await wildcard.api("GET", "/mcp/templates", VW);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const catalog: any = await res.json();
    expect(catalog.network).toMatchObject({
      bind: "0.0.0.0",
      port,
      lan: {
        available: true,
        url: `http://192.168.66.20:${port}`,
        addresses: expect.arrayContaining([`http://192.168.66.20:${port}`]),
      },
    });
    expect(catalog.network.lan.addresses[0]).toBe(`http://192.168.66.20:${port}`);
    expect(catalog.network.lan.addresses.join(" ")).not.toContain("127.0.0.1");
    expect(catalog.network.lan.addresses.join(" ")).not.toContain("169.254.");
    // 虚拟网卡/VPN 仍可作为后备候选，但排在实体网卡之后。
    expect(catalog.network.lan.addresses.findIndex((u: string) => u.includes("192.168.48.1"))).toBeGreaterThan(0);
    expect(catalog.network.lan.addresses.findIndex((u: string) => u.includes("198.18.0.1"))).toBeGreaterThan(0);
    expect(catalog.network.lan.addresses.findIndex((u: string) => u.includes("10.8.0.2"))).toBeGreaterThan(0);
    // 目录仍是纯数据、不含密钥。
    expect(JSON.stringify(catalog)).not.toContain("tokenHash");
  });

  it("GET 模板目录：仅监听回环或无可探测 IPv4 时 lan 不可用并给出可操作原因（不猜测错误地址）", async () => {
    const iface = (name: string, address: string, internal = false): NetworkInterfaceInfo =>
      ({
        address,
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal,
        cidr: `${address}/24`,
      }) as NetworkInterfaceInfo;
    const loopbackOnly = await createBroker({ bind: "127.0.0.1", lanInterfaces: { 以太网: [iface("以太网", "192.168.66.20")] } });
    const loopCat: any = await (await loopbackOnly.api("GET", "/mcp/templates", VW)).json();
    expect(loopCat.network.bind).toBe("127.0.0.1");
    expect(loopCat.network.lan).toMatchObject({ available: false, url: null });
    expect(loopCat.network.lan.reason).toContain("仅监听本机地址");
    expect(loopCat.network.lan.reason).toContain("--bind 0.0.0.0");
    expect(loopCat.network.lan.addresses).toEqual([]);

    const noLan = await createBroker({ lanInterfaces: { Loopback: [iface("Loopback", "127.0.0.1", true)] } });
    const noneCat: any = await (await noLan.api("GET", "/mcp/templates", VW)).json();
    expect(noneCat.network.lan).toMatchObject({ available: false, url: null, addresses: [] });
    expect(noneCat.network.lan.reason).toContain("未检测到可用的局域网 IPv4 地址");
  });
});

describe("Streamable HTTP MCP：限流与空闲会话回收", () => {
  it("同一凭据超过每分钟请求上限返回 429 Retry-After，其他凭据不受影响", async () => {
    const broker = await createBroker({ mcpRequestsPerMinute: 2 });
    const init = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(OP),
      body: JSON.stringify(initBody(1)),
    });
    expect(init.status).toBe(200);
    await init.json();
    const sid = init.headers.get("mcp-session-id")!;
    const notify = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(OP, { "mcp-session-id": sid }),
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notify.status).toBe(202);
    await notify.text();
    const limited = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(OP, { "mcp-session-id": sid }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect((await limited.json()).error.message).toBe("Too Many Requests");
    // 另一凭据（静态 agent）独立计数
    const otherInit = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(AG),
      body: JSON.stringify(initBody(1)),
    });
    expect(otherInit.status).toBe(200);
    await otherInit.json();
  });

  it("长期无请求的 MCP 会话被回收，之后携带旧 session id 返回 404", async () => {
    const broker = await createBroker({ mcpSessionIdleMs: 80 });
    const init = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(OP),
      body: JSON.stringify(initBody(1)),
    });
    expect(init.status).toBe(200);
    const sid = init.headers.get("mcp-session-id");
    expect(sid).toBeTruthy();
    const headers = mcpHeaders(OP, { "mcp-session-id": sid! });
    const before = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(before.status).toBe(200);

    // idle 80ms + 扫描间隔 40ms，等足够时间确保已回收
    await new Promise((r) => setTimeout(r, 300));
    const after = await fetch(`${broker.baseUrl}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    });
    expect(after.status).toBe(404);
  });
});
