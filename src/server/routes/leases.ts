import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "../../config";
import { AppError } from "../../core/errors";
import {
  LEASE_TTL_MAX_MS,
  LEASE_TTL_MIN_MS,
  type LeaseManager,
} from "../../core/leases";
import type { SessionRegistry } from "../../core/registry";
import type { Session } from "../../core/session";
import type { Auth, Identity } from "../auth";
import type { EventHub } from "../events";
import { assertSessionVisible, effectiveWriterPolicy } from "../policy";

export interface LeaseRouteCtx {
  auth: Auth;
  registry: SessionRegistry;
  leases: LeaseManager;
  events: EventHub;
  config: AppConfig;
}

function requireSession(
  identity: Identity,
  registry: SessionRegistry,
  id: string,
): Session {
  const session = registry.get(id);
  if (!session) throw new AppError("SESSION_NOT_FOUND", id);
  assertSessionVisible(identity, session);
  return session;
}

function objectBody(req: FastifyRequest): Record<string, unknown> {
  const raw = req.body === undefined ? {} : req.body;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new AppError("BAD_REQUEST", "body must be a JSON object");
  }
  return raw as Record<string, unknown>;
}

function assertOnlyKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw new AppError("BAD_REQUEST", `unknown field: ${key}`);
  }
}

function readTtlMs(body: Record<string, unknown>): number | undefined {
  const value = body.ttlMs;
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < LEASE_TTL_MIN_MS ||
    value > LEASE_TTL_MAX_MS
  ) {
    throw new AppError(
      "BAD_REQUEST",
      `ttlMs must be an integer between ${LEASE_TTL_MIN_MS} and ${LEASE_TTL_MAX_MS}`,
    );
  }
  return value;
}

/**
 * 会话租约 REST：
 *   GET  /sessions/:id/lease           任意有效身份（viewer 可查）
 *   POST /sessions/:id/lease/claim     写角色
 *   POST /sessions/:id/lease/renew     写角色
 *   POST /sessions/:id/lease/release   写角色；force:true 仅实时 operator 角色
 */
export function registerLeaseRoutes(app: FastifyInstance, ctx: LeaseRouteCtx): void {
  const { auth, registry, leases, events, config } = ctx;

  app.get("/sessions/:id/lease", async (req: FastifyRequest) => {
    const identity = auth.requireRead(req);
    const { id } = req.params as { id: string };
    const session = requireSession(identity, registry, id);
    return {
      sessionId: id,
      writerPolicy: effectiveWriterPolicy(session, config),
      lease: leases.status(id),
    };
  });

  app.post("/sessions/:id/lease/claim", async (req: FastifyRequest, reply: FastifyReply) => {
    const identity = auth.requireWrite(req);
    auth.assertCsrf(req, reply);
    const { id } = req.params as { id: string };
    const session = requireSession(identity, registry, id);
    const body = objectBody(req);
    assertOnlyKeys(body, ["ttlMs"]);
    const ttlMs = readTtlMs(body);
    const before = leases.status(id);
    const lease = leases.claim(id, identity.actor, identity.role, ttlMs);
    if (!before) {
      events.emit({
        type: "lease_claimed",
        sessionId: id,
        actor: identity.actor,
        data: {
          owner: lease.owner,
          role: lease.role,
          ttlMs: lease.ttlMs,
          expiresAt: lease.expiresAt,
        },
      });
    }
    return {
      sessionId: id,
      writerPolicy: effectiveWriterPolicy(session, config),
      lease,
    };
  });

  app.post("/sessions/:id/lease/renew", async (req: FastifyRequest, reply: FastifyReply) => {
    const identity = auth.requireWrite(req);
    auth.assertCsrf(req, reply);
    const { id } = req.params as { id: string };
    const session = requireSession(identity, registry, id);
    const body = objectBody(req);
    assertOnlyKeys(body, ["ttlMs"]);
    const ttlMs = readTtlMs(body);
    const lease = leases.renew(id, identity.actor, ttlMs);
    return {
      sessionId: id,
      writerPolicy: effectiveWriterPolicy(session, config),
      lease,
    };
  });

  app.post("/sessions/:id/lease/release", async (req: FastifyRequest, reply: FastifyReply) => {
    const identity = auth.requireWrite(req);
    auth.assertCsrf(req, reply);
    const { id } = req.params as { id: string };
    const session = requireSession(identity, registry, id);
    const body = objectBody(req);
    assertOnlyKeys(body, ["force"]);
    if (body.force !== undefined && typeof body.force !== "boolean") {
      throw new AppError("BAD_REQUEST", "force must be a boolean");
    }
    const force = body.force === true;
    if (force && identity.role !== "operator") {
      throw new AppError("FORBIDDEN", "only operator may force-release a lease");
    }
    const result = leases.release(id, identity.actor, { force });
    if (result.released) {
      events.emit({
        type: "lease_released",
        sessionId: id,
        actor: identity.actor,
        data: {
          owner: result.previousOwner,
          reason: force ? "forced" : "released",
        },
      });
    }
    return {
      sessionId: id,
      writerPolicy: effectiveWriterPolicy(session, config),
      lease: null,
      released: result.released,
      releasedOwner: result.previousOwner,
    };
  });
}
