import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppConfig } from "../../config";
import type { LockManager } from "../../core/locks";
import { AppError } from "../../core/errors";
import type { SessionRegistry } from "../../core/registry";
import type { SessionService } from "../service";
import type { Auth } from "../auth";
import { waitFor, type ReadView } from "./read";

export interface WriteView extends ReadView {
  written: number;
}

export interface WriteCtx {
  auth: Auth;
  registry: SessionRegistry;
  sessions: SessionService;
  config: AppConfig;
  locks: LockManager;
}

function endingBytes(kind: "cr" | "crlf" | "lf"): Uint8Array {
  if (kind === "cr") return new Uint8Array([0x0d]);
  if (kind === "crlf") return new Uint8Array([0x0d, 0x0a]);
  return new Uint8Array([0x0a]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function registerWriteRoutes(app: FastifyInstance, ctx: WriteCtx): void {
  const { auth, registry, sessions, config, locks } = ctx;

  const handler = async (req: FastifyRequest): Promise<WriteView> => {
    const identity = auth.requireWrite(req);
    const { id } = req.params as { id: string };
    const session = registry.get(id);
    if (!session) throw new AppError("SESSION_NOT_FOUND", id);

    const body = (req.body ?? {}) as Record<string, unknown>;
    const data = body.data;
    if (typeof data !== "string") throw new AppError("BAD_REQUEST", "data must be a string");
    const mode = (body.mode as "line" | "raw" | undefined) ?? "line";
    const cursor = (body.cursor as number | string | undefined) ?? session.next - 1;

    // 半行保护：人类打到一半时先收尾，防止 -> "ps -efls"
    const guard = session.lineGuard.beforeWrite(identity.role === "agent" ? "agent" : "human", mode);
    const payload = concat([
      guard ?? new Uint8Array(),
      new Uint8Array(Buffer.from(data, "utf8")),
      mode === "line" ? endingBytes(config.defaults.lineEnding) : new Uint8Array(),
    ]);

    await locks.withWriteLock(session.id, () =>
      sessions.write(session, payload, identity.role === "agent" ? "agent" : "human"),
    );
    if (identity.role === "agent") session.lineGuard.noteAgentWrite();

    if (body.waitFor) {
      const view = await waitFor(
        session,
        cursor,
        { until: body.waitFor as never, timeout: body.timeoutMs as number | undefined, maxBytes: body.maxBytes as number | undefined, stripAnsi: body.stripAnsi as boolean | undefined },
        config,
      );
      return { written: payload.length, ...view };
    }

    const page = session.read0(cursor, config.defaults.maxBytes, { split: false });
    const view = (await import("./read")).toView(session, page, body.stripAnsi === true);
    return { written: payload.length, ...view, matched: null, timedOut: false };
  };

  app.post("/sessions/:id/write", handler);

  app.post("/sessions/:id/signal", async (req: FastifyRequest) => {
    auth.requireWrite(req);
    const { id } = req.params as { id: string };
    const session = registry.get(id);
    if (!session) throw new AppError("SESSION_NOT_FOUND", id);
    const body = (req.body ?? {}) as { kind?: string };
    if (body.kind !== "int" && body.kind !== "break") {
      throw new AppError("BAD_REQUEST", "kind must be int or break");
    }
    await sessions.signal(session, body.kind);
    return { ok: true, seq: session.lastSeq };
  });
}
