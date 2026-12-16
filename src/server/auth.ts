import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig, Role } from "../config";
import { AppError } from "../core/errors";
import type { McpConnection, McpConnectionStore } from "./mcp-connections";
import type { AgentClient, AgentConnection, AgentConnectionStore, AgentLimits, AgentScope } from "./agents";

export type CredentialKind = "static" | "session" | "agent";

export interface Identity {
  role: Role;
  via: "bearer" | "cookie";
  actor: string;
  credentialKind: CredentialKind;
  connectionId: string | null;
  connectionName: string | null;
  client: AgentClient;
  scope: AgentScope;
  sessionIds: string[];
  limits: AgentLimits | null;
}

export interface AuthDeps {
  mcpConnections?: McpConnectionStore;
  agents?: AgentConnectionStore;
}

/** Minimal request shape accepted by authenticateBearer: FastifyRequest or the raw IncomingMessage. */
export interface AuthRequestLike {
  headers: { authorization?: string | string[] | undefined };
}

interface CacheEntry {
  source: "bearer" | "cookie" | "none";
  identity: Identity | null;
  error: AppError | null;
}

const ROLES: readonly Role[] = ["operator", "agent", "viewer"];
const BEARER_RE = /^Bearer\s+(.+)$/i;

function constantTimeTokenEqual(expected: string, provided: string): boolean {
  const a = createHash("sha256").update(expected, "utf8").digest();
  const b = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(a, b);
}

function staticIdentity(role: Role, via: "bearer" | "cookie"): Identity {
  return {
    role,
    via,
    actor: `static:${role}`,
    credentialKind: "static",
    connectionId: null,
    connectionName: null,
    client: "generic",
    scope: "all",
    sessionIds: [],
    limits: null,
  };
}

function sessionIdentity(conn: McpConnection, via: "bearer" | "cookie"): Identity {
  return {
    role: conn.role,
    via,
    actor: `session-mcp:${conn.sessionId}`,
    credentialKind: "session",
    connectionId: null,
    connectionName: null,
    client: "generic",
    scope: "all",
    sessionIds: [],
    limits: null,
  };
}

function agentIdentity(agent: AgentConnection, via: "bearer" | "cookie" = "bearer"): Identity {
  return {
    role: agent.role,
    via,
    actor: `agent:${agent.id}`,
    credentialKind: "agent",
    connectionId: agent.id,
    connectionName: agent.name,
    client: agent.client,
    scope: agent.scope,
    sessionIds: [...agent.sessionIds],
    limits: { ...agent.limits },
  };
}

function isMcpConnectionStore(value: unknown): value is McpConnectionStore {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as McpConnectionStore).roleOfToken === "function" &&
    typeof (value as McpConnectionStore).getByToken === "function"
  );
}

export class Auth {
  private readonly cfg: AppConfig;
  private readonly mcpConnections?: McpConnectionStore;
  private readonly agents?: AgentConnectionStore;
  private readonly cache = new WeakMap<object, CacheEntry>();

  constructor(cfg: AppConfig, deps?: McpConnectionStore | AuthDeps) {
    this.cfg = cfg;
    if (isMcpConnectionStore(deps)) {
      this.mcpConnections = deps;
      this.agents = undefined;
    } else {
      this.mcpConnections = deps?.mcpConnections;
      this.agents = deps?.agents;
    }
  }

  /** Legacy only: static role tokens and per-session MCP tokens. Never resolves AgentConnection tokens. */
  roleOf(token: string): Role | null {
    const legacy = this.resolveLegacy(token, "bearer");
    return legacy ? legacy.role : null;
  }

  /**
   * Resolve a legacy credential (static or session-specific MCP token) into a full Identity.
   * Used for cookie sessions and WebSocket query tokens; AgentConnection tokens are rejected here.
   */
  resolveLegacy(token: string, via: "bearer" | "cookie" = "bearer"): Identity | null {
    if (typeof token !== "string" || token.length === 0) return null;
    for (const role of ROLES) {
      const expected = this.cfg.tokens[role];
      if (typeof expected === "string" && expected.length > 0 && constantTimeTokenEqual(expected, token)) {
        return staticIdentity(role, via);
      }
    }
    const conn = this.mcpConnections?.getByToken(token);
    if (conn) return sessionIdentity(conn, via);
    return null;
  }

  private resolveBearerToken(token: string): Identity {
    // Fixed resolution order: static role token -> session MCP token -> AgentConnection token.
    for (const role of ROLES) {
      const expected = this.cfg.tokens[role];
      if (typeof expected === "string" && expected.length > 0 && constantTimeTokenEqual(expected, token)) {
        return staticIdentity(role, "bearer");
      }
    }
    const conn = this.mcpConnections?.getByToken(token);
    if (conn) return sessionIdentity(conn, "bearer");
    if (this.agents) {
      const resolved = this.agents.resolveToken(token);
      if (resolved) {
        if (resolved.status === "revoked") {
          throw new AppError("AGENT_REVOKED", "agent connection has been revoked");
        }
        this.agents.touch(resolved.agent.id);
        return agentIdentity(resolved.agent, "bearer");
      }
    }
    throw new AppError("UNAUTHORIZED", "invalid token");
  }

  /** Authenticate strictly from `Authorization: Bearer`; cookies and query tokens are never consulted. */
  authenticateBearer(req: FastifyRequest | AuthRequestLike): Identity {
    const headers = (req as AuthRequestLike)?.headers ?? {};
    const header = headers.authorization;
    if (typeof header !== "string") {
      throw new AppError("UNAUTHORIZED", "missing bearer token");
    }
    const cached = this.cache.get(req as object);
    if (cached && cached.source === "bearer") {
      if (cached.error) throw cached.error;
      if (cached.identity) return cached.identity;
    }
    const match = BEARER_RE.exec(header);
    const token = match?.[1]?.trim() ?? "";
    if (!match || token.length === 0) {
      const error = new AppError("UNAUTHORIZED", "invalid authorization header");
      this.cache.set(req as object, { source: "bearer", identity: null, error });
      throw error;
    }
    try {
      const identity = this.resolveBearerToken(token);
      this.cache.set(req as object, { source: "bearer", identity, error: null });
      return identity;
    } catch (err) {
      const error =
        err instanceof AppError ? err : new AppError("UNAUTHORIZED", (err as Error)?.message ?? "invalid token");
      this.cache.set(req as object, { source: "bearer", identity: null, error });
      throw error;
    }
  }

  /**
   * Per-request identity resolution shared by all route guards and the audit hook.
   * When an Authorization header is present only Bearer is considered (no cookie fallback).
   * AgentConnection tokens are accepted only here via Bearer, never via cookie.
   */
  identity(req: FastifyRequest): Identity | null {
    const cached = this.cache.get(req);
    if (cached) return cached.identity;

    const header = req.headers?.authorization;
    if (header !== undefined) {
      if (typeof header !== "string") {
        const error = new AppError("UNAUTHORIZED", "invalid authorization header");
        this.cache.set(req, { source: "bearer", identity: null, error });
        return null;
      }
      try {
        const identity = this.authenticateBearer(req);
        return identity;
      } catch (err) {
        const error =
          err instanceof AppError ? err : new AppError("UNAUTHORIZED", (err as Error)?.message ?? "invalid token");
        this.cache.set(req, { source: "bearer", identity: null, error });
        return null;
      }
    }

    const cookies = req.cookies as Record<string, string | undefined> | undefined;
    const session = cookies?.ttyhub_session;
    if (typeof session === "string" && session.length > 0) {
      const identity = this.resolveLegacy(session, "cookie");
      if (identity) {
        this.cache.set(req, { source: "cookie", identity, error: null });
        return identity;
      }
      this.cache.set(req, {
        source: "cookie",
        identity: null,
        error: new AppError("UNAUTHORIZED", "invalid session cookie"),
      });
      return null;
    }
    this.cache.set(req, {
      source: "none",
      identity: null,
      error: new AppError("UNAUTHORIZED", "missing or invalid token"),
    });
    return null;
  }

  private resolve(req: FastifyRequest): Identity {
    const id = this.identity(req);
    const cached = this.cache.get(req);
    if (cached?.error) throw cached.error;
    if (!id) throw new AppError("UNAUTHORIZED", "missing or invalid token");
    return id;
  }

  /** 读接口：任意有效身份；写接口：operator / agent；viewer 一律拒绝。 */
  requireRead(req: FastifyRequest): Identity {
    return this.resolve(req);
  }

  requireWrite(req: FastifyRequest): Identity {
    const id = this.resolve(req);
    if (id.role === "viewer") throw new AppError("FORBIDDEN", "viewer token is read-only");
    return id;
  }

  requireOperator(req: FastifyRequest): Identity {
    const id = this.resolve(req);
    if (id.role !== "operator") throw new AppError("FORBIDDEN", "operator role required");
    return id;
  }

  /** Cookie 会话的写请求必须带 CSRF 头，且同源。 */
  assertCsrf(req: FastifyRequest, reply: FastifyReply): void {
    const id = this.identity(req);
    if (!id || id.via !== "cookie") return;
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return;

    const cookies = req.cookies as Record<string, string | undefined>;
    const expected = cookies?.ttyhub_csrf;
    const provided = req.headers["x-csrf-token"];
    if (!expected || typeof provided !== "string" || provided !== expected) {
      throw new AppError("FORBIDDEN", "csrf token missing or mismatched");
    }

    const origin = req.headers.origin;
    if (origin) {
      try {
        const originHost = new URL(origin).host;
        if (originHost !== req.headers.host) {
          throw new AppError("FORBIDDEN", "cross-origin write rejected");
        }
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw new AppError("FORBIDDEN", "invalid origin");
      }
    }
  }
}
