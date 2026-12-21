import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AppError } from "../../core/errors";
import type { SessionRegistry } from "../../core/registry";
import type { Auth } from "../auth";
import {
  EVENT_LIMIT_DEFAULT,
  EVENT_LIMIT_MAX,
  EVENT_TIMEOUT_MAX_MS,
  EVENT_TYPES,
  type EventHub,
  type EventType,
} from "../events";
import { canSeeSession } from "../policy";
import { linkInjectAbort } from "../inject-abort";

export interface EventRouteCtx {
  auth: Auth;
  events: EventHub;
  registry: SessionRegistry;
}

function singleQuery(q: Record<string, unknown>, name: string): string | undefined {
  const value = q[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new AppError("BAD_REQUEST", `${name} must be a single query parameter`);
  }
  return value === "" ? undefined : value;
}

function nonNegativeInt(raw: string, name: string): number {
  if (!/^\d+$/.test(raw)) throw new AppError("BAD_REQUEST", `${name} must be a non-negative integer`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new AppError("BAD_REQUEST", `${name} must be a safe integer`);
  return n;
}

/**
 * GET /api/v1/events 长轮询：
 * query since / kinds / sessionId / timeoutMs / limit（空字符串等同省略）。
 * 任意有效身份可读，只返回调用者 scope 可见会话的事件；等待者在匹配且可见事件到来或超时返回。
 */
export function registerEventRoutes(app: FastifyInstance, ctx: EventRouteCtx): void {
  const { auth, events, registry } = ctx;

  app.get("/events", async (req: FastifyRequest, reply: FastifyReply) => {
    const identity = auth.requireRead(req);
    const q = (req.query ?? {}) as Record<string, unknown>;

    const sinceRaw = singleQuery(q, "since");
    let since: number | undefined;
    if (sinceRaw !== undefined) since = nonNegativeInt(sinceRaw, "since");

    let timeoutMs = 0;
    const timeoutRaw = singleQuery(q, "timeoutMs");
    if (timeoutRaw !== undefined) {
      timeoutMs = Math.min(nonNegativeInt(timeoutRaw, "timeoutMs"), EVENT_TIMEOUT_MAX_MS);
    }

    let limit = EVENT_LIMIT_DEFAULT;
    const limitRaw = singleQuery(q, "limit");
    if (limitRaw !== undefined) {
      const n = nonNegativeInt(limitRaw, "limit");
      if (n < 1) throw new AppError("BAD_REQUEST", "limit must be at least 1");
      limit = Math.min(n, EVENT_LIMIT_MAX);
    }

    let kinds: EventType[] | undefined;
    const kindsRaw = singleQuery(q, "kinds");
    if (kindsRaw !== undefined) {
      const seen = new Set<EventType>();
      for (const part of kindsRaw.split(",")) {
        const name = part.trim();
        if (name === "" || !(EVENT_TYPES as readonly string[]).includes(name)) {
          throw new AppError("BAD_REQUEST", `unknown event kind: ${name}`);
        }
        seen.add(name as EventType);
      }
      kinds = [...seen];
    }

    const sessionId = singleQuery(q, "sessionId");

    const controller = new AbortController();
    let settled = false;
    const abort = () => {
      if (!settled && !controller.signal.aborted) controller.abort();
    };
    const onAborted = () => abort();
    const onClose = () => {
      if (!settled && !reply.raw.writableEnded) abort();
    };
    req.raw.once("aborted", onAborted);
    reply.raw.once("close", onClose);
    const unlinkInject = linkInjectAbort(req, abort);
    try {
      return await events.wait({
        since,
        kinds,
        sessionId,
        timeoutMs,
        limit,
        identity,
        canSee: (sid) => canSeeSession(identity, sid, registry),
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted && (err as Error)?.name === "AbortError") {
        return { events: [], next: events.lastId, timedOut: false };
      }
      throw err;
    } finally {
      settled = true;
      unlinkInject();
      req.raw.removeListener("aborted", onAborted);
      reply.raw.removeListener("close", onClose);
    }
  });
}
