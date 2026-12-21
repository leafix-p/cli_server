import type { FastifyInstance, FastifyRequest } from "fastify";
import vm from "node:vm";
import v8 from "node:v8";
import type { AppConfig } from "../../config";
import { stripAnsi as stripAnsiText } from "../../core/decoder";
import { MatchWindow } from "../../core/decoder";
import { AppError } from "../../core/errors";
import type { SessionRegistry } from "../../core/registry";
import type { Session } from "../../core/session";
import type { Chunk, Matched, ReadPage, SessionState, Until } from "../../core/types";
import type { Auth } from "../auth";
import { detectPrompt } from "../../core/prompt";
import { assertSessionVisible } from "../policy";
import { linkInjectAbort } from "../inject-abort";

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

export interface TailInfo {
  /** 请求的 N（tailLines）。 */
  lines: number;
  /** 实际返回行数 min(N, 总行数)。 */
  returnedLines: number;
  /** 最近 N 行文本（=== 返回 chunks 的 text 拼接，保留原始 \r\n/\n/末尾未换行部分）。 */
  text: string;
  /** ring 保留的输出多于 N 行而被 tailLines 主动截取。 */
  truncated: boolean;
  /** ring 曾经淘汰过至少一个 out chunk。 */
  evicted: boolean;
}

export interface TailView extends ReadView {
  chunks: ChunkView[];
  cursor: number;
  dropped: { from: number; to: number } | null;
  more: false;
  matched: null;
  timedOut: false;
  state: SessionState;
  tail: TailInfo;
}

export interface ReadCtx {
  auth: Auth;
  registry: SessionRegistry;
  config: AppConfig;
}

const TAIL_MAX_LINES = 5000;

export function validateTailLines(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > TAIL_MAX_LINES) {
    throw new AppError("BAD_REQUEST", `tailLines must be an integer between 1 and ${TAIL_MAX_LINES}`);
  }
  return value;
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

/**
 * tailLines 最近 N 行：只统计 ring 中仍保留的 out chunk 派生文本（先按 chunk 可选 stripAnsi，再拼接切行）。
 * 忽略 cursor/until/timeout/maxBytes；同步立即返回，不订阅。tail.text === chunks.map(c=>c.text).join("")。
 */
export function tailView(session: Session, tailLines: number, stripAnsi = false): TailView {
  const N = validateTailLines(tailLines);
  const outChunks = session.retainedChunks().filter((c) => c.dir === "out");
  const evicted = session.firstEvictedOutSeq !== null;
  const droppedFor = (returnedLines: number): { from: number; to: number } | null =>
    evicted && returnedLines < N
      ? { from: session.firstEvictedSeq ?? 1, to: session.head }
      : null;

  const empty = (): TailView => ({
    chunks: [],
    cursor: session.lastSeq,
    dropped: droppedFor(0),
    more: false,
    matched: null,
    timedOut: false,
    state: session.state,
    tail: { lines: N, returnedLines: 0, text: "", truncated: false, evicted },
  });
  if (outChunks.length === 0) return empty();

  const views = outChunks.map((c) => chunkView(c, stripAnsi));
  const C = views.map((v) => v.text).join("");
  if (C === "") return empty();

  // 行分隔符是 \n；紧邻 \n 的单个 \r 属于 \r\n 行结束符，保留在原始文本切片中但不算额外分隔。
  const parts = C.split("\n");
  if (C.endsWith("\n") && parts[parts.length - 1] === "") parts.pop();
  const totalLines = parts.length;
  const starts: number[] = [];
  let pos = 0;
  for (const part of parts) {
    starts.push(pos);
    pos += part.length + 1; // 跳过该行后的 "\n"
  }

  const returnedLines = Math.min(N, totalLines);
  const truncated = totalLines > N;
  const G = N >= totalLines ? 0 : starts[totalLines - N]!;
  const tailText = C.slice(G);

  const chunkStarts: number[] = [];
  let at = 0;
  for (const v of views) {
    chunkStarts.push(at);
    at += v.text.length;
  }

  let startIdx = 0;
  if (G > 0) {
    startIdx = views.findIndex((v, i) => G >= chunkStarts[i]! && G < chunkStarts[i]! + v.text.length);
    if (startIdx < 0) startIdx = views.length - 1;
  }

  const chunks: ChunkView[] = [];
  for (let i = startIdx; i < views.length; i++) {
    const v = views[i]!;
    if (i === startIdx) {
      const off = G - chunkStarts[i]!;
      chunks.push(off > 0 ? { ...v, text: v.text.slice(off) } : v);
    } else {
      chunks.push(v);
    }
  }

  return {
    chunks,
    cursor: session.lastSeq,
    dropped: droppedFor(returnedLines),
    more: false,
    matched: null,
    timedOut: false,
    state: session.state,
    tail: { lines: N, returnedLines, text: tailText, truncated, evicted },
  };
}

const MAX_PATTERN_LENGTH = 512;

const REGEX_MATCH_TIMEOUT_MS = 50;

// 优先让 V8 在回溯过量时回退到线性时间引擎（普通灾难性回溯正则秒级完成）；
// 不被线性引擎支持的模式（反向引用、前后瞻等）由下面的 VM 超时兜底。
try {
  v8.setFlagsFromString("--enable-experimental-regexp-engine-on-excessive-backtracks");
} catch {
  /* 不支持该开关的运行时仍由 VM 超时保护 */
}

const regexSandbox = vm.createContext({ __re: /x/, __text: "" }) as vm.Context & { __re: RegExp; __text: string };
const regexTestScript = new vm.Script("__re.test(__text)");

/** 在带超时的隔离上下文中执行正则匹配，保留 JavaScript RegExp 语义并阻止灾难性回溯长时间占用事件循环。 */
export class CompiledPattern {
  constructor(private readonly regex: RegExp) {}

  get source(): string {
    return this.regex.source;
  }

  test(text: string): boolean {
    regexSandbox.__re = this.regex;
    regexSandbox.__text = text;
    try {
      return Boolean(regexTestScript.runInContext(regexSandbox, { timeout: REGEX_MATCH_TIMEOUT_MS }));
    } catch (err) {
      if ((err as { code?: string }).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
        throw new AppError("BAD_REQUEST", `pattern match timed out (possible catastrophic backtracking): ${this.regex.source}`);
      }
      throw err;
    }
  }
}

/**
 * 预编译 until.pattern。只在请求处理路径调用：非法正则在进入等待/订阅之前就转换为 BAD_REQUEST，
 * 避免异常从 Session.append 的同步订阅回调里冒泡成 uncaughtException 杀死 broker 进程。
 */
export function compileUntilPattern(until: Until | undefined): CompiledPattern | undefined {
  if (!until?.pattern) return undefined;
  if (until.pattern.length > MAX_PATTERN_LENGTH) {
    throw new AppError("BAD_REQUEST", `pattern too long (max ${MAX_PATTERN_LENGTH} characters)`);
  }
  try {
    return new CompiledPattern(new RegExp(until.pattern));
  } catch {
    throw new AppError("BAD_REQUEST", `invalid pattern: ${until.pattern}`);
  }
}

export function matchUntil(
  chunks: ChunkView[],
  window: MatchWindow,
  until: Until | undefined,
  bytes: number,
  patternRe?: CompiledPattern,
): Matched | null {
  if (!until) return null;
  const lastSeq = chunks.length > 0 ? chunks[chunks.length - 1]!.seq : undefined;
  if (until.pattern) {
    const re = patternRe ?? compileUntilPattern(until)!;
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

function hasUntilCondition(until: Until | undefined): until is Until {
  if (!until) return false;
  return Boolean(
    until.pattern ||
      (typeof until.silence === "number" && until.silence > 0) ||
      until.prompt ||
      until.idle ||
      typeof until.bytes === "number",
  );
}

export async function waitFor(
  session: Session,
  cursor: number | string,
  req: {
    until?: Until;
    timeout?: number;
    maxBytes?: number;
    stripAnsi?: boolean;
    signal?: AbortSignal;
  },
  config: AppConfig,
): Promise<ReadView> {
  const maxBytes = Math.min(req.maxBytes ?? config.defaults.maxBytes, 4 * 1024 * 1024);
  const timeoutMs = Math.min(req.timeout ?? config.defaults.readTimeoutMs, 120000);
  const stripAnsi = req.stripAnsi === true;
  const defaultSilence = config.defaults?.silenceMs;
  const until: Until | undefined = hasUntilCondition(req.until)
    ? req.until
    : typeof defaultSilence === "number" && defaultSilence > 0
      ? { silence: defaultSilence }
      : req.until;
  // 在进入任何等待/订阅之前校验并预编译 pattern：非法正则作为 400 返回，不会进入输出回调。
  const patternRe = compileUntilPattern(until);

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
    view.matched = matchUntil(view.chunks, window, until, bytes, patternRe);
    view.timedOut = false;
    return view;
  }

  if (until?.idle) {
    const view = toView(session, immediate, stripAnsi);
    view.matched = { kind: "idle" };
    view.timedOut = false;
    return view;
  }

  if (req.signal?.aborted) {
    const view = toView(session, immediate, stripAnsi);
    view.matched = null;
    view.timedOut = true;
    return view;
  }

  return new Promise<ReadView>((resolve, reject) => {
    const window = new MatchWindow();
    let bytes = 0;
    let settled = false;
    let silenceTimer: NodeJS.Timeout | null = null;
    let hardTimer: NodeJS.Timeout | null = null;
    let off = () => {};
    let onAbort = () => {};

    const cleanup = () => {
      off();
      if (req.signal) req.signal.removeEventListener("abort", onAbort);
      if (hardTimer) clearTimeout(hardTimer);
      if (silenceTimer) clearTimeout(silenceTimer);
    };

    const finish = (matched: Matched | null, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      const page = session.read0(cursor, maxBytes, { split: false });
      const view = toView(session, page, stripAnsi);
      view.matched = matched;
      view.timedOut = timedOut;
      resolve(view);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    onAbort = () => finish(null, true);

    off = session.subscribe((c) => {
      if (settled || c.dir !== "out") return;
      try {
        const text = stripAnsi ? stripAnsiText(c.text ?? "") : (c.text ?? "");
        window.push(stripAnsiText(c.text ?? ""));
        bytes += c.data.length;
        const matched = matchUntil(
          [{ seq: c.seq, ts: c.ts, dir: c.dir, source: c.source, text, binary: c.binary ?? false }],
          window,
          until,
          bytes,
          patternRe,
        );
        if (matched) return finish(matched, false);
        if (until?.silence) {
          if (silenceTimer) clearTimeout(silenceTimer);
          silenceTimer = setTimeout(() => finish({ kind: "silence", seq: c.seq }, false), until.silence);
        }
      } catch (err) {
        // 订阅回调由 Session.append 同步触发：必须兜底，不能把异常抛回数据链路。
        fail(err);
      }
    });

    if (until?.silence) {
      silenceTimer = setTimeout(() => finish({ kind: "silence" }, false), until.silence);
    }

    hardTimer = setTimeout(() => finish(null, true), timeoutMs);
    req.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function withRequestAbort<T>(
  req: FastifyRequest,
  reply: { raw: { once(event: string, listener: () => void): void; removeListener(event: string, listener: () => void): void; writableEnded: boolean } },
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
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
  return run(controller.signal).finally(() => {
    settled = true;
    unlinkInject();
    req.raw.removeListener("aborted", onAborted);
    reply.raw.removeListener("close", onClose);
  });
}

export function registerReadRoutes(app: FastifyInstance, ctx: ReadCtx): void {
  const { auth, registry, config } = ctx;

  app.post("/sessions/:id/read", async (req: FastifyRequest, reply) => {
    const identity = auth.requireRead(req);
    const { id } = req.params as { id: string };
    const session = registry.get(id);
    if (!session) throw new AppError("SESSION_NOT_FOUND", id);
    assertSessionVisible(identity, session);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(body, "tailLines") && body.tailLines !== undefined) {
      return tailView(session, body.tailLines as number, body.stripAnsi === true);
    }
    const cursor = (body.cursor as number | string | undefined) ?? session.next - 1;
    return withRequestAbort(req, reply, (signal) => waitFor(session, cursor, { ...body, signal } as never, config));
  });

  app.get("/sessions/:id/read", async (req: FastifyRequest, reply) => {
    const identity = auth.requireRead(req);
    const { id } = req.params as { id: string };
    const session = registry.get(id);
    if (!session) throw new AppError("SESSION_NOT_FOUND", id);
    assertSessionVisible(identity, session);
    const q = req.query as Record<string, string>;
    if (Object.prototype.hasOwnProperty.call(q, "tailLines")) {
      const raw = q.tailLines;
      if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
        throw new AppError("BAD_REQUEST", "tailLines must be an integer between 1 and 5000");
      }
      return tailView(session, Number(raw), q.stripAnsi === "true");
    }
    const body: Record<string, unknown> = {};
    if (q.cursor) body.cursor = Number.isFinite(Number(q.cursor)) ? Number(q.cursor) : q.cursor;
    if (q.silence) body.until = { silence: Number(q.silence) };
    else if (q.pattern) body.until = { pattern: q.pattern };
    if (q.timeout) body.timeout = Number(q.timeout);
    if (q.maxBytes) body.maxBytes = Number(q.maxBytes);
    if (q.stripAnsi) body.stripAnsi = q.stripAnsi === "true";
    const cursor = (body.cursor as number | string | undefined) ?? session.next - 1;
    return withRequestAbort(req, reply, (signal) => waitFor(session, cursor, { ...body, signal } as never, config));
  });
}
