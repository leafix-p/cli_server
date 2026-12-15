import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig, Role } from "../config";
import { AppError } from "../core/errors";
import type { McpConnectionStore } from "./mcp-connections";

export interface Identity {
  role: Role;
  via: "bearer" | "cookie";
}

export class Auth {
  constructor(
    private readonly cfg: AppConfig,
    private readonly mcpConnections?: McpConnectionStore,
  ) {}

  roleOf(token: string): Role | null {
    for (const role of ["operator", "agent", "viewer"] as Role[]) {
      if (this.cfg.tokens[role] === token) return role;
    }
    return this.mcpConnections?.roleOfToken(token) ?? null;
  }

  identity(req: FastifyRequest): Identity | null {
    const header = req.headers.authorization;
    if (header?.startsWith("Bearer ")) {
      const role = this.roleOf(header.slice("Bearer ".length).trim());
      if (role) return { role, via: "bearer" };
    }
    const session = (req.cookies as Record<string, string | undefined>)?.ttyhub_session;
    if (session) {
      const role = this.roleOf(session);
      if (role) return { role, via: "cookie" };
    }
    return null;
  }

  /** 读接口：任意有效身份；写接口：operator / agent；viewer 一律拒绝。 */
  requireRead(req: FastifyRequest): Identity {
    const id = this.identity(req);
    if (!id) throw new AppError("UNAUTHORIZED", "missing or invalid token");
    return id;
  }

  requireWrite(req: FastifyRequest): Identity {
    const id = this.requireRead(req);
    if (id.role === "viewer") throw new AppError("FORBIDDEN", "viewer token is read-only");
    return id;
  }

  requireOperator(req: FastifyRequest): Identity {
    const id = this.requireRead(req);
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
