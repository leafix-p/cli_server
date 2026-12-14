import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppConfig } from "../../config";
import { AppError } from "../../core/errors";
import { Journal } from "../../core/journal";
import type { Auth } from "../auth";

export interface LogCtx {
  auth: Auth;
  config: AppConfig;
}

const ID_RE = /^[a-z0-9]{1,24}$/i;

export function registerLogRoutes(app: FastifyInstance, ctx: LogCtx): void {
  app.get("/sessions/:id/log", async (req: FastifyRequest) => {
    ctx.auth.requireRead(req);
    const { id } = req.params as { id: string };
    if (!ID_RE.test(id)) throw new AppError("BAD_REQUEST", "invalid session id");
    const q = req.query as Record<string, string | undefined>;
    const sinceSeq = Number(q.sinceSeq ?? 1);
    const limit = Math.min(Number(q.limit ?? 2000), 10000);
    const journal = new Journal(ctx.config.dataDir, id);
    const rows = await journal.query(Number.isFinite(sinceSeq) ? sinceSeq : 1, limit, q.grep);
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
