import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppConfig } from "../../config";
import { AppError } from "../../core/errors";
import { Journal } from "../../core/journal";
import type { SessionRegistry } from "../../core/registry";
import type { Auth } from "../auth";
import { canSeeSession } from "../policy";
import type { SessionService } from "../service";

export interface LogCtx {
  auth: Auth;
  config: AppConfig;
  registry: SessionRegistry;
  sessions: SessionService;
}

const ID_RE = /^[a-z0-9]{1,24}$/i;

function intParam(q: Record<string, unknown>, name: string): string | undefined {
  const value = q[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new AppError("BAD_REQUEST", `${name} must be a single integer`);
  if (value === "") return undefined;
  if (!/^\d+$/.test(value)) throw new AppError("BAD_REQUEST", `${name} must be an integer`);
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new AppError("BAD_REQUEST", `${name} out of range`);
  return value;
}

export function registerLogRoutes(app: FastifyInstance, ctx: LogCtx): void {
  app.get("/sessions/:id/log", async (req: FastifyRequest) => {
    const identity = ctx.auth.requireRead(req);
    const { id } = req.params as { id: string };
    if (!ID_RE.test(id)) throw new AppError("BAD_REQUEST", "invalid session id");
    // 日志特例：不要求会话仍在 registry；不可见一律 403 SESSION_OUT_OF_SCOPE（不区分历史日志是否存在）。
    if (!canSeeSession(identity, id, ctx.registry)) {
      throw new AppError("SESSION_OUT_OF_SCOPE", `session ${id} is out of scope`);
    }
    const q = (req.query ?? {}) as Record<string, unknown>;
    const sinceRaw = intParam(q, "sinceSeq");
    const sinceSeq = sinceRaw === undefined ? 1 : Number(sinceRaw);
    if (sinceSeq < 0) throw new AppError("BAD_REQUEST", "sinceSeq must be a non-negative integer");
    const limitRaw = intParam(q, "limit");
    let limit = 2000;
    if (limitRaw !== undefined) {
      const n = Number(limitRaw);
      if (n < 1) throw new AppError("BAD_REQUEST", "limit must be at least 1");
      limit = Math.min(n, 10000);
    }
    let grep: string | undefined;
    if (q.grep !== undefined) {
      if (typeof q.grep !== "string") throw new AppError("BAD_REQUEST", "grep must be a single string");
      grep = q.grep;
    }
    const rows = ctx.sessions.queryLog
      ? await ctx.sessions.queryLog(id, sinceSeq, limit, grep)
      : await new Journal(ctx.config.dataDir, id, { createDir: false }).query(sinceSeq, limit, grep);
    return {
      chunks: rows.map((r) => ({
        seq: r.seq,
        ts: r.ts,
        dir: r.dir,
        source: r.source,
        text: r.text ?? Buffer.from(r.data).toString("utf8"),
      })),
    };
  });
}
