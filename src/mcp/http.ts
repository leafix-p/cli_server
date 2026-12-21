import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { AppConfig } from "../config";
import { AppError } from "../core/errors";
import type { Auth, Identity } from "../server/auth";
import type { AgentConnectionStore } from "../server/agents";
import type { AuditLog } from "../server/audit";
import { createLocalApiClient, type RestInvoker } from "./local-api";
import { createMcpServer, type McpRequestInfo, type ToolApi } from "./tools";

export interface McpHttpDeps {
  auth: Auth;
  config: AppConfig;
  agents: AgentConnectionStore;
  audit: AuditLog;
  invokeRest: RestInvoker;
  /** 空闲 MCP 会话回收时长；测试可注入更短值，默认 10 分钟。 */
  sessionIdleMs?: number;
}

export const MCP_SESSION_IDLE_MS = 10 * 60 * 1000;

type RawWithAuth = IncomingMessage & { auth?: AuthInfo };

interface McpSessionRecord {
  transport: StreamableHTTPServerTransport;
  server: Server;
  tokenHash: string;
  connectionId: string | null;
  sessionId?: string;
  closed: boolean;
  initialized: boolean;
  lastSeenAt: number;
  activeRequests: number;
}

const MCP_PATH = "/mcp";
const BEARER_RE = /^Bearer\s+(.+)$/i;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function headerValue(req: FastifyRequest, name: string): string | undefined {
  const raw = req.headers[name];
  if (Array.isArray(raw)) return raw[0];
  return typeof raw === "string" ? raw : undefined;
}

function bearerTokenOf(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = BEARER_RE.exec(header);
  const token = match?.[1]?.trim() ?? "";
  return token.length > 0 ? token : null;
}

function isInitializeMessage(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return rec.method === "initialize" && rec.id !== undefined && rec.id !== null;
}

function isInitializeBody(body: unknown): boolean {
  if (Array.isArray(body)) return body.some((m) => isInitializeMessage(m));
  return isInitializeMessage(body);
}

function jsonRpcErrorBody(code: number, message: string) {
  return { jsonrpc: "2.0", error: { code, message }, id: null };
}

function sendJsonRpcError(reply: FastifyReply, status: number, code: number, message: string): void {
  reply.code(status).header("content-type", "application/json; charset=utf-8").send(jsonRpcErrorBody(code, message));
}

function sendRawJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  try {
    const text = JSON.stringify(payload);
    res.statusCode = status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("content-length", Buffer.byteLength(text));
    res.end(text);
  } catch {
    try {
      res.destroy();
    } catch {
      /* 连接已关闭 */
    }
  }
}

function sendRawJsonRpcError(res: ServerResponse, status: number, code: number, message: string): void {
  sendRawJson(res, status, jsonRpcErrorBody(code, message));
}

function sendAuthFailure(reply: FastifyReply, err: unknown): void {
  if (err instanceof AppError && (err.code === "UNAUTHORIZED" || err.code === "AGENT_REVOKED")) {
    reply
      .code(401)
      .header("www-authenticate", 'Bearer realm="ttyhub"')
      .header("content-type", "application/json; charset=utf-8")
      .send({ code: String(err.code), message: err.message });
    return;
  }
  if (err instanceof AppError) {
    reply
      .code(err.status)
      .header("content-type", "application/json; charset=utf-8")
      .send({ code: String(err.code), message: err.message });
    return;
  }
  reply
    .code(401)
    .header("www-authenticate", 'Bearer realm="ttyhub"')
    .header("content-type", "application/json; charset=utf-8")
    .send({ code: "UNAUTHORIZED", message: "missing or invalid bearer token" });
}

function attachAuth(request: FastifyRequest, identity: Identity, token: string, abortSignal?: AbortSignal): void {
  const raw = request.raw as RawWithAuth;
  raw.auth = {
    token,
    clientId: identity.actor,
    scopes: [identity.role],
    extra: { identity, ...(abortSignal ? { abortSignal } : {}) },
  };
}

/**
 * 在根路径 /mcp 暴露有状态的 Streamable HTTP MCP（POST/GET/DELETE）。
 * 每个请求独立做 Bearer 鉴权与凭据绑定校验；工具调用通过内嵌 REST 以调用者身份执行。
 */
export function registerMcpHttp(app: FastifyInstance, deps: McpHttpDeps): void {
  const { auth, agents, invokeRest } = deps;
  // config/audit 保留在依赖签名中（契约冻结）；外层 /mcp 不写审计，工具内嵌 REST 的 mcp.tool_call 由审计 hooks 记录。
  void deps.config;
  void deps.audit;

  const sessions = new Map<string, McpSessionRecord>();
  const allRecords = new Set<McpSessionRecord>();
  const configuredLimit = deps.config.limits?.mcpRequestsPerMinute;
  const rateLimit =
    typeof configuredLimit === "number" && Number.isFinite(configuredLimit)
      ? Math.max(0, Math.floor(configuredLimit))
      : 600;
  const rateBuckets = new Map<string, { windowStart: number; count: number }>();
  const RATE_WINDOW_MS = 60_000;

  function allowMcpRequest(tokenHash: string): boolean {
    if (rateLimit <= 0) return true;
    const now = Date.now();
    const bucket = rateBuckets.get(tokenHash);
    if (!bucket || now - bucket.windowStart >= RATE_WINDOW_MS) {
      if (rateBuckets.size > 256) {
        for (const [key, rec] of rateBuckets) {
          if (now - rec.windowStart >= RATE_WINDOW_MS) rateBuckets.delete(key);
        }
      }
      rateBuckets.set(tokenHash, { windowStart: now, count: 1 });
      return true;
    }
    if (bucket.count >= rateLimit) return false;
    bucket.count += 1;
    return true;
  }

  const apiFor = (toolName: string, extra: McpRequestInfo): ToolApi => {
    const token = extra.authInfo?.token ?? "";
    const extraInfo = extra.authInfo?.extra as { abortSignal?: AbortSignal } | undefined;
    const signals: AbortSignal[] = [];
    if (extra.signal) signals.push(extra.signal);
    if (extraInfo?.abortSignal) signals.push(extraInfo.abortSignal);
    const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    return createLocalApiClient(invokeRest, token, toolName, signal);
  };

  async function closeRecord(record: McpSessionRecord): Promise<void> {
    if (record.sessionId) sessions.delete(record.sessionId);
    allRecords.delete(record);
    if (record.closed) return;
    record.closed = true;
    try {
      await record.server.close();
    } catch {
      /* 继续强制关闭 transport */
    }
    try {
      await record.transport.close();
    } catch {
      /* 已关闭 */
    }
  }

  type Authed = { identity: Identity; token: string; tokenHash: string };

  function authenticate(req: FastifyRequest, reply: FastifyReply): Authed | null {
    let identity: Identity;
    try {
      identity = auth.authenticateBearer(req.raw);
    } catch (err) {
      sendAuthFailure(reply, err);
      return null;
    }
    const token = bearerTokenOf(req);
    if (!token || !identity || identity.via !== "bearer") {
      sendAuthFailure(reply, new AppError("UNAUTHORIZED", "missing or invalid bearer token"));
      return null;
    }
    const tokenHash = sha256Hex(token);
    if (!allowMcpRequest(tokenHash)) {
      reply
        .code(429)
        .header("retry-after", "60")
        .header("content-type", "application/json; charset=utf-8")
        .send({ jsonrpc: "2.0", error: { code: -32000, message: "Too Many Requests" }, id: null });
      return null;
    }
    return { identity, token, tokenHash };
  }

  function lookupSession(
    req: FastifyRequest,
    reply: FastifyReply,
    authed: Authed,
  ): McpSessionRecord | null {
    const sid = headerValue(req, "mcp-session-id");
    if (sid === undefined) {
      sendJsonRpcError(reply, 400, -32000, "Bad Request: Mcp-Session-Id header is required");
      return null;
    }
    const record = sid ? sessions.get(sid) : undefined;
    if (
      !record ||
      record.closed ||
      record.tokenHash !== authed.tokenHash ||
      record.connectionId !== authed.identity.connectionId
    ) {
      sendJsonRpcError(reply, 404, -32001, "Session not found");
      return null;
    }
    record.lastSeenAt = Date.now();
    return record;
  }

  async function forward(
    req: FastifyRequest,
    reply: FastifyReply,
    record: McpSessionRecord,
    authed: Authed,
    body: { value: unknown } | undefined,
  ): Promise<void> {
    // 外层 HTTP 断开时中止该请求内嵌的 REST 等待与租约续租。
    const controller = new AbortController();
    const abort = () => {
      if (!controller.signal.aborted) controller.abort(new Error("client disconnected"));
    };
    const onClose = () => {
      if (!reply.raw.writableEnded) abort();
    };
    req.raw.once("aborted", abort);
    reply.raw.once("close", onClose);
    attachAuth(req, authed.identity, authed.token, controller.signal);
    reply.hijack();
    // 不 await：GET SSE 可能长挂、tools/call wait_events 最长 ~30s；路由处理函数立即返回后
    // Fastify 不会阻塞 app.close()，由 onClose / 吊销监听关闭 transport 并结束这些流。
    record.activeRequests += 1;
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(
        body
          ? record.transport.handleRequest(req.raw, reply.raw, body.value)
          : record.transport.handleRequest(req.raw, reply.raw),
      );
    } catch (err) {
      record.activeRequests -= 1;
      req.raw.removeListener("aborted", abort);
      reply.raw.removeListener("close", onClose);
      throw err;
    }
    void pending
      .catch(() => {
        sendRawJsonRpcError(reply.raw, 500, -32603, "Internal error");
      })
      .finally(() => {
        req.raw.removeListener("aborted", abort);
        reply.raw.removeListener("close", onClose);
        record.activeRequests = Math.max(0, record.activeRequests - 1);
        record.lastSeenAt = Date.now();
      });
  }

  app.post(MCP_PATH, async (req: FastifyRequest, reply: FastifyReply) => {
    const authed = authenticate(req, reply);
    if (!authed) return;
    const sid = headerValue(req, "mcp-session-id");
    if (sid !== undefined) {
      const record = lookupSession(req, reply, authed);
      if (!record) return;
      await forward(req, reply, record, authed, { value: req.body });
      return;
    }
    if (!isInitializeBody(req.body)) {
      sendJsonRpcError(reply, 400, -32000, "Bad Request: Mcp-Session-Id header is required");
      return;
    }

    // 初始化新 MCP 会话：每个会话独立的 Server + StreamableHTTPServerTransport。
    const record: McpSessionRecord = {
      transport: undefined as unknown as StreamableHTTPServerTransport,
      server: undefined as unknown as Server,
      tokenHash: authed.tokenHash,
      connectionId: authed.identity.connectionId,
      closed: false,
      initialized: false,
      lastSeenAt: Date.now(),
      activeRequests: 0,
    };
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (sessionId) => {
        record.sessionId = sessionId;
        record.initialized = true;
        if (record.closed) {
          sessions.delete(sessionId);
          return;
        }
        sessions.set(sessionId, record);
      },
      onsessionclosed: (sessionId) => {
        sessions.delete(sessionId);
        record.closed = true;
        allRecords.delete(record);
        // SDK 在 DELETE 处理结束后会自行关闭 transport；这里关闭协议层 Server。
        void record.server.close().catch(() => undefined);
      },
    });
    const baseApi = createLocalApiClient(invokeRest, authed.token);
    const server = createMcpServer(baseApi, { apiFor });
    record.transport = transport;
    record.server = server;
    allRecords.add(record);

    const controller = new AbortController();
    const abort = () => {
      if (!controller.signal.aborted) controller.abort(new Error("client disconnected"));
    };
    const onClose = () => {
      if (!reply.raw.writableEnded) abort();
    };
    req.raw.once("aborted", abort);
    reply.raw.once("close", onClose);
    try {
      await server.connect(transport);
      attachAuth(req, authed.identity, authed.token, controller.signal);
      reply.hijack();
      try {
        await transport.handleRequest(req.raw, reply.raw, req.body);
      } catch {
        sendRawJsonRpcError(reply.raw, 500, -32603, "Internal error");
        await closeRecord(record);
        return;
      }
    } catch {
      sendRawJsonRpcError(reply.raw, 500, -32603, "Internal error");
      await closeRecord(record);
      return;
    } finally {
      req.raw.removeListener("aborted", abort);
      reply.raw.removeListener("close", onClose);
    }

    // 初始化未成功（如 406/400 或客户端中止）：销毁临时 transport/server，避免泄漏。
    if (!record.initialized) await closeRecord(record);
  });

  app.get(MCP_PATH, async (req: FastifyRequest, reply: FastifyReply) => {
    const authed = authenticate(req, reply);
    if (!authed) return;
    if (headerValue(req, "mcp-session-id") === undefined) {
      sendJsonRpcError(reply, 400, -32000, "Bad Request: Mcp-Session-Id header is required");
      return;
    }
    const record = lookupSession(req, reply, authed);
    if (!record) return;
    await forward(req, reply, record, authed, undefined);
  });

  app.delete(MCP_PATH, async (req: FastifyRequest, reply: FastifyReply) => {
    const authed = authenticate(req, reply);
    if (!authed) return;
    if (headerValue(req, "mcp-session-id") === undefined) {
      sendJsonRpcError(reply, 400, -32000, "Bad Request: Mcp-Session-Id header is required");
      return;
    }
    const record = lookupSession(req, reply, authed);
    if (!record) return;
    await forward(req, reply, record, authed, undefined);
  });

  // 吊销/轮换：立即移除并关闭该连接的所有 MCP 会话（含挂起的 GET SSE 流）。
  const unsubscribe = agents.onInvalidate((connectionId) => {
    for (const record of [...allRecords]) {
      if (record.connectionId === connectionId) void closeRecord(record);
    }
  });

  const idleMs =
    typeof deps.sessionIdleMs === "number" && Number.isFinite(deps.sessionIdleMs) && deps.sessionIdleMs > 0
      ? deps.sessionIdleMs
      : MCP_SESSION_IDLE_MS;
  const sweepMs = Math.max(20, Math.min(60_000, Math.floor(idleMs / 2)));
  const sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const record of [...allRecords]) {
      if (record.closed || record.activeRequests > 0) continue;
      if (now - record.lastSeenAt >= idleMs) void closeRecord(record);
    }
  }, sweepMs);
  sweepTimer.unref?.();

  async function closeAll(): Promise<void> {
    unsubscribe();
    clearInterval(sweepTimer);
    const records = [...allRecords];
    await Promise.all(records.map((record) => closeRecord(record)));
    sessions.clear();
  }
  // Fastify 的内置 onClose 会先等待 server.close()（含仍在进行的 GET SSE / 长轮询连接）。
  // preClose 在 server.close() 之前执行，先关闭全部 MCP 会话结束这些流，避免 broker 关闭挂起；
  // onClose 再兜底一次（幂等）。
  app.addHook("preClose", async () => {
    await closeAll();
  });
  app.addHook("onClose", async () => {
    await closeAll();
  });
}
