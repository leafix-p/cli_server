import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Role } from "../../config";
import { AppError } from "../../core/errors";
import type { AuditLog, AuditQuery } from "../audit";
import type { Auth } from "../auth";

export interface AuditRouteCtx {
  auth: Auth;
  audit: AuditLog;
}

const ROLES: readonly Role[] = ["operator", "agent", "viewer"];

function rawParam(req: FastifyRequest, key: string): string | undefined {
  const query = req.query as Record<string, unknown> | undefined;
  if (!query || !Object.prototype.hasOwnProperty.call(query, key)) return undefined;
  const raw = query[key];
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string") throw new AppError("BAD_REQUEST", `invalid query parameter: ${key}`);
  return raw;
}

function parseAuditQuery(req: FastifyRequest): AuditQuery {
  const q: AuditQuery = {};

  const limitRaw = rawParam(req, "limit");
  if (limitRaw !== undefined) {
    if (!/^-?\d+$/.test(limitRaw)) throw new AppError("BAD_REQUEST", "limit must be an integer");
    const limit = Number(limitRaw);
    if (limitRaw.startsWith("-") || !(limit >= 1)) {
      throw new AppError("BAD_REQUEST", "limit must be an integer >= 1");
    }
    q.limit = limit > 500 ? 500 : Math.trunc(limit);
  }

  const cursor = rawParam(req, "cursor");
  if (cursor !== undefined) q.cursor = cursor;

  const actor = rawParam(req, "actor");
  if (actor !== undefined) q.actor = actor;

  const roleRaw = rawParam(req, "role");
  if (roleRaw !== undefined) {
    if (!(ROLES as readonly string[]).includes(roleRaw)) {
      throw new AppError("BAD_REQUEST", "role must be operator, agent, or viewer");
    }
    q.role = roleRaw as Role;
  }

  const action = rawParam(req, "action");
  if (action !== undefined) q.action = action;

  const sessionId = rawParam(req, "sessionId");
  if (sessionId !== undefined) q.sessionId = sessionId;

  const okRaw = rawParam(req, "ok");
  if (okRaw !== undefined) {
    if (okRaw !== "true" && okRaw !== "false") throw new AppError("BAD_REQUEST", "ok must be true or false");
    q.ok = okRaw === "true";
  }

  for (const key of ["since", "until"] as const) {
    const raw = rawParam(req, key);
    if (raw === undefined) continue;
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new AppError("BAD_REQUEST", `${key} must be a finite number`);
    q[key] = value;
  }

  return q;
}

export function registerAuditRoutes(app: FastifyInstance, ctx: AuditRouteCtx): void {
  const { auth, audit } = ctx;

  app.get("/audit", async (req: FastifyRequest) => {
    auth.requireOperator(req);
    const query = parseAuditQuery(req);
    return audit.query(query);
  });
}
