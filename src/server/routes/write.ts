import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "../../config";
import type { LockManager } from "../../core/locks";
import { AppError } from "../../core/errors";
import type { SessionRegistry } from "../../core/registry";
import type { SessionService } from "../service";
import type { Auth } from "../auth";
import { compileUntilPattern, toView, waitFor, type ReadView } from "./read";
import type { Until } from "../../core/types";
import type { LeaseManager } from "../../core/leases";
import { assertSessionVisible, assertWriteAllowed } from "../policy";
import { linkInjectAbort } from "../inject-abort";

export interface WriteView extends ReadView {
  written: number;
}

export interface WriteCtx {
  auth: Auth;
  registry: SessionRegistry;
  sessions: SessionService;
  config: AppConfig;
  locks: LockManager;
  leases: LeaseManager;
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

const ECHO_WINDOW_MS = 200;

/**
 * 仅影响本次返回视图（不改 ring/journal）：写入后 200ms 内到达、且以本次写入内容开头的
 * 第一段 out 输出视为 PTY/设备回显，剔除回显文本及其后的单个换行。
 */
function stripEchoFromView(
  view: ReadView,
  input: { data: string; guard: Uint8Array | null; writeAt: number },
): ReadView {
  if (!input.data) return view;
  const out = view.chunks.filter((c) => c.dir === "out");
  const first = out[0];
  if (!first || first.ts < input.writeAt || first.ts - input.writeAt > ECHO_WINDOW_MS) return view;
  const combined = out.map((c) => c.text ?? "").join("");
  const candidates = [input.data];
  if (input.guard && input.guard.length > 0) {
    candidates.push(`\r\n${input.data}`, `\r${input.data}`, `\n${input.data}`);
  }
  let removeLen = 0;
  for (const candidate of candidates) {
    if (combined.startsWith(candidate)) {
      removeLen = candidate.length;
      break;
    }
  }
  if (removeLen === 0) return view;
  const lineBreak = combined.slice(removeLen).match(/^\r\n|^\r|^\n/);
  if (lineBreak) removeLen += lineBreak[0].length;

  let remaining = removeLen;
  const chunks = view.chunks.map((chunk) => {
    if (remaining <= 0 || chunk.dir !== "out") return chunk;
    const text = chunk.text ?? "";
    if (remaining >= text.length) {
      remaining -= text.length;
      return { ...chunk, text: "" };
    }
    const next = text.slice(remaining);
    remaining = 0;
    return { ...chunk, text: next };
  });
  return {
    ...view,
    chunks: chunks.filter(
      (chunk, index) =>
        !(chunk.dir === "out" && (chunk.text ?? "") === "" && (view.chunks[index]?.text ?? "") !== ""),
    ),
  };
}

export function registerWriteRoutes(app: FastifyInstance, ctx: WriteCtx): void {
  const { auth, registry, sessions, config, locks, leases } = ctx;

  const handler = async (req: FastifyRequest, reply: FastifyReply): Promise<WriteView> => {
    const identity = auth.requireWrite(req);
    auth.assertCsrf(req, reply);
    const { id } = req.params as { id: string };
    const session = registry.get(id);
    if (!session) throw new AppError("SESSION_NOT_FOUND", id);
    assertSessionVisible(identity, session);

    const body = (req.body ?? {}) as Record<string, unknown>;
    const data = body.data;
    if (typeof data !== "string") throw new AppError("BAD_REQUEST", "data must be a string");
    if (body.mode !== undefined && body.mode !== "line" && body.mode !== "raw") {
      throw new AppError("BAD_REQUEST", "mode must be line or raw");
    }
    if (body.stripEcho !== undefined && typeof body.stripEcho !== "boolean") {
      throw new AppError("BAD_REQUEST", "stripEcho must be a boolean");
    }
    const stripEcho = body.stripEcho === true;
    const mode = (body.mode as "line" | "raw" | undefined) ?? "line";
    const cursor = (body.cursor as number | string | undefined) ?? session.next - 1;

    // 写策略/租约门禁必须在取得写锁、调用 SessionService.write 之前：被拒时无 in chunk、无 lineGuard 变化。
    assertWriteAllowed({ session, config, identity, kind: "write", leases });
    // 写入前先校验 waitFor.pattern：非法正则直接返回 400，不能先向 PTY/串口写入命令或触发半行保护。
    compileUntilPattern(body.waitFor as Until | undefined);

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
      return await leases.withRenewal(session.id, identity.actor, async () => {
        // 半行保护：人类打到一半时先收尾，防止 -> "ps -efls"
        const guard = session.lineGuard.beforeWrite(identity.role === "agent" ? "agent" : "human", mode);
        const payload = concat([
          guard ?? new Uint8Array(),
          new Uint8Array(Buffer.from(data, "utf8")),
          mode === "line" ? endingBytes(config.defaults.lineEnding) : new Uint8Array(),
        ]);

        let writeAt = Date.now();
        await locks.withWriteLock(session.id, () => {
          writeAt = Date.now();
          return sessions.write(session, payload, identity.role === "agent" ? "agent" : "human");
        });
        if (identity.role === "agent") session.lineGuard.noteAgentWrite();

        if (body.waitFor) {
          let view = await waitFor(
            session,
            cursor,
            {
              until: body.waitFor as never,
              timeout: body.timeoutMs as number | undefined,
              maxBytes: body.maxBytes as number | undefined,
              stripAnsi: body.stripAnsi as boolean | undefined,
              signal: controller.signal,
            },
            config,
          );
          if (stripEcho) view = stripEchoFromView(view, { data, guard, writeAt });
          return { written: payload.length, ...view } as WriteView;
        }

        const page = session.read0(cursor, config.defaults.maxBytes, { split: false });
        let view = toView(session, page, body.stripAnsi === true);
        if (stripEcho) view = stripEchoFromView(view, { data, guard, writeAt });
        return { written: payload.length, ...view, matched: null, timedOut: false } as WriteView;
      });
    } finally {
      settled = true;
      unlinkInject();
      req.raw.removeListener("aborted", onAborted);
      reply.raw.removeListener("close", onClose);
    }
  };

  app.post("/sessions/:id/write", handler);

  app.post("/sessions/:id/signal", async (req: FastifyRequest, reply: FastifyReply) => {
    const identity = auth.requireWrite(req);
    auth.assertCsrf(req, reply);
    const { id } = req.params as { id: string };
    const session = registry.get(id);
    if (!session) throw new AppError("SESSION_NOT_FOUND", id);
    assertSessionVisible(identity, session);
    const body = (req.body ?? {}) as { kind?: string };
    if (body.kind !== "int" && body.kind !== "break") {
      throw new AppError("BAD_REQUEST", "kind must be int or break");
    }
    assertWriteAllowed({ session, config, identity, kind: "signal", leases });
    await leases.withRenewal(session.id, identity.actor, () =>
      sessions.signal(session, body.kind!, identity.role === "agent" ? "agent" : "human"),
    );
    return { ok: true, seq: session.lastSeq };
  });
}
