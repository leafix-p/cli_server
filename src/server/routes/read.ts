import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppConfig } from "../../config";
import { stripAnsi as stripAnsiText } from "../../core/decoder";
import { MatchWindow } from "../../core/decoder";
import { AppError } from "../../core/errors";
import type { SessionRegistry } from "../../core/registry";
import type { Session } from "../../core/session";
import type { Chunk, Matched, ReadPage, SessionState, Until } from "../../core/types";
import type { Auth } from "../auth";
import { detectPrompt } from "../../core/prompt";

export interface ChunkView {
  seq: number;
  ts: number;
  dir: string;
  source: string;
  text: string;
  binary: boolean;
  data?: string;
}

export interface ReadView {
  chunks: ChunkView[];
  cursor: number | string;
  dropped: { from: number; to: number } | null;
  more: boolean;
  matched?: Matched | null;
  timedOut?: boolean;
  state?: SessionState;
}

export interface ReadCtx {
  auth: Auth;
  registry: SessionRegistry;
  config: AppConfig;
}

export function chunkView(c: Chunk, stripAnsi: boolean): ChunkView {
  const raw = c.text ?? "";
  const text = stripAnsi ? stripAnsiText(raw) : raw;
  const view: ChunkView = {
    seq: c.seq,
    ts: c.ts,
    dir: c.dir,
    source: c.source,
    text,
    binary: c.binary ?? false,
  };
  if (c.binary) view.data = Buffer.from(c.data).toString("base64");
  return view;
}

export function toView(session: Session, page: ReadPage, stripAnsi: boolean): ReadView {
  return {
    chunks: page.chunks.map((c) => chunkView(c, stripAnsi)),
    cursor: page.cursor,
    dropped: page.dropped,
    more: page.more,
    state: session.state,
  };
}

export function matchUntil(
  chunks: ChunkView[],
  window: MatchWindow,
  until: Until | undefined,
  bytes: number,
): Matched | null {
  if (!until) return null;
  const lastSeq = chunks.length > 0 ? chunks[chunks.length - 1]!.seq : undefined;
  if (until.pattern) {
    let re: RegExp;
    try {
      re = new RegExp(until.pattern);
    } catch {
      throw new AppError("BAD_REQUEST", `invalid pattern: ${until.pattern}`);
    }
    if (re.test(window.value)) return { kind: "pattern", value: until.pattern, seq: lastSeq };
  }
  if (typeof until.bytes === "number" && bytes >= until.bytes) {
    return { kind: "bytes", seq: lastSeq };
  }
  if (until.prompt && detectPrompt(window.value)) {
    return { kind: "prompt", seq: lastSeq };
  }
  return null;
}

export async function waitFor(
  session: Session,
  cursor: number | string,
  req: {
    until?: Until;
    timeout?: number;
    maxBytes?: number;
    stripAnsi?: boolean;
  },
  config: AppConfig,
): Promise<ReadView> {
  const maxBytes = Math.min(req.maxBytes ?? config.defaults.maxBytes, 4 * 1024 * 1024);
  const timeoutMs = Math.min(req.timeout ?? config.defaults.readTimeoutMs, 120000);
  const stripAnsi = req.stripAnsi === true;

  // 优先级：已有未读的「输出」才立即返回；只有自己写入的 in chunk 时必须继续等回显
  const immediate = session.read0(cursor, maxBytes, { split: false });
  const immediateOut = immediate.chunks.filter((c) => c.dir === "out");
  if (immediateOut.length > 0) {
    const window = new MatchWindow();
    let bytes = 0;
    for (const c of immediateOut) {
      window.push(stripAnsiText(c.text ?? ""));
      bytes += c.data.length;
    }
    const view = toView(session, immediate, stripAnsi);
    view.matched = matchUntil(view.chunks, window, req.until, bytes);
    view.timedOut = false;
    return view;
  }

  if (req.until?.idle) {
    const view = toView(session, immediate, stripAnsi);
    view.matched = { kind: "idle" };
    view.timedOut = false;
    return view;
  }

  return new Promise<ReadView>((resolve) => {
    const window = new MatchWindow();
    let bytes = 0;
    let settled = false;
    let silenceTimer: NodeJS.Timeout | null = null;

    const finish = (matched: Matched | null, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      off();
      clearTimeout(hardTimer);
      if (silenceTimer) clearTimeout(silenceTimer);
      const page = session.read0(cursor, maxBytes, { split: false });
      const view = toView(session, page, stripAnsi);
      view.matched = matched;
      view.timedOut = timedOut;
      resolve(view);
    };

    const off = session.subscribe((c) => {
      if (c.dir !== "out") return;
      const text = stripAnsi ? stripAnsiText(c.text ?? "") : (c.text ?? "");
      window.push(stripAnsiText(c.text ?? ""));
      bytes += c.data.length;
      const matched = matchUntil(
        [{ seq: c.seq, ts: c.ts, dir: c.dir, source: c.source, text, binary: c.binary ?? false }],
        window,
        req.until,
        bytes,
      );
      if (matched) return finish(matched, false);
      if (req.until?.silence) {
        if (silenceTimer) clearTimeout(silenceTimer);
        silenceTimer = setTimeout(() => finish({ kind: "silence", seq: c.seq }, false), req.until.silence);
      }
    });

    if (req.until?.silence) {
      silenceTimer = setTimeout(() => finish({ kind: "silence" }, false), req.until.silence);
    }

    const hardTimer = setTimeout(() => finish(null, true), timeoutMs);
  });
}

export function registerReadRoutes(app: FastifyInstance, ctx: ReadCtx): void {
  const { auth, registry, config } = ctx;

  app.post("/sessions/:id/read", async (req: FastifyRequest) => {
    auth.requireRead(req);
    const { id } = req.params as { id: string };
    const session = registry.get(id);
    if (!session) throw new AppError("SESSION_NOT_FOUND", id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const cursor = (body.cursor as number | string | undefined) ?? session.next - 1;
    return waitFor(session, cursor, body as never, config);
  });

  app.get("/sessions/:id/read", async (req: FastifyRequest) => {
    auth.requireRead(req);
    const { id } = req.params as { id: string };
    const session = registry.get(id);
    if (!session) throw new AppError("SESSION_NOT_FOUND", id);
    const q = req.query as Record<string, string>;
    const body: Record<string, unknown> = {};
    if (q.cursor) body.cursor = Number.isFinite(Number(q.cursor)) ? Number(q.cursor) : q.cursor;
    if (q.silence) body.until = { silence: Number(q.silence) };
    else if (q.pattern) body.until = { pattern: q.pattern };
    if (q.timeout) body.timeout = Number(q.timeout);
    if (q.maxBytes) body.maxBytes = Number(q.maxBytes);
    if (q.stripAnsi) body.stripAnsi = q.stripAnsi === "true";
    return waitFor(session, (body.cursor as number | string | undefined) ?? session.next - 1, body as never, config);
  });
}
