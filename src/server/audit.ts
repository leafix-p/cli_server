import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, promises as fsp, readSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Role } from "../config";
import { AppError } from "../core/errors";
import type { Auth } from "./auth";

export type AuditVia = "bearer" | "cookie" | "none";

export interface AuditInput {
  actor: string | null;
  role: Role | null;
  via: AuditVia;
  connectionId: string | null;
  connectionName: string | null;
  action: string;
  sessionId?: string | null;
  method?: string | null;
  path?: string | null;
  status?: number | null;
  ok: boolean;
  errorCode?: string | null;
  detail?: Record<string, unknown> | null;
}

export interface AuditRecord {
  id: string;
  ts: number;
  actor: string | null;
  role: Role | null;
  via: AuditVia;
  connectionId: string | null;
  connectionName: string | null;
  action: string;
  sessionId: string | null;
  method: string | null;
  path: string | null;
  status: number | null;
  ok: boolean;
  errorCode: string | null;
  detail: Record<string, unknown> | null;
}

export interface AuditQuery {
  cursor?: string;
  limit?: number;
  actor?: string;
  role?: Role;
  action?: string;
  sessionId?: string;
  ok?: boolean;
  since?: number;
  until?: number;
}

export interface AuditLogOptions {
  now?: () => number;
  newId?: () => string;
  /** 单文件大小上限；超出后把当前文件轮转成 `.1`（保留 1 份备份）；0 表示不轮转。 */
  maxBytes?: number;
}

export const DEFAULT_AUDIT_MAX_BYTES = 10 * 1024 * 1024;
const AUDIT_FLUSH_MS = 50;
const AUDIT_FLUSH_BATCH = 100;

const SENSITIVE_KEYS = new Set(["token", "tokenhash", "authorization", "cookie", "password", "secret"]);
const AGENT_TOKEN_FRAGMENT = /ttyhub_ag_[A-Za-z0-9_-]*/g;
const AUDIT_ROLES: readonly Role[] = ["operator", "agent", "viewer"];
const AUDIT_VIAS: readonly AuditVia[] = ["bearer", "cookie", "none"];

function sanitizeString(value: string): string {
  return value.includes("ttyhub_ag_") ? value.replace(AGENT_TOKEN_FRAGMENT, "[REDACTED_TOKEN]") : value;
}

/** Recursively apply the audit redaction whitelist rules to a detail value. */
export function sanitizeAuditDetail(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === "string") return sanitizeString(value);
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "undefined") return null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAuditDetail(item, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = sanitizeAuditDetail(val, seen);
    }
  }
  return out;
}

function sanitizeDetail(detail: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (detail === null || detail === undefined) return null;
  if (typeof detail !== "object" || Array.isArray(detail)) return null;
  return sanitizeAuditDetail(detail) as Record<string, unknown>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidRecord(raw: unknown): raw is AuditRecord {
  if (!isPlainRecord(raw)) return false;
  if (typeof raw.id !== "string" || raw.id.length === 0) return false;
  if (typeof raw.ts !== "number" || !Number.isFinite(raw.ts)) return false;
  if (typeof raw.action !== "string") return false;
  if (raw.actor !== null && typeof raw.actor !== "string") return false;
  if (raw.role !== null && (typeof raw.role !== "string" || !(AUDIT_ROLES as readonly string[]).includes(raw.role))) {
    return false;
  }
  if (typeof raw.via !== "string" || !(AUDIT_VIAS as readonly string[]).includes(raw.via)) return false;
  if (raw.connectionId !== null && typeof raw.connectionId !== "string") return false;
  if (raw.connectionName !== null && typeof raw.connectionName !== "string") return false;
  if (raw.sessionId !== null && typeof raw.sessionId !== "string") return false;
  if (raw.method !== null && typeof raw.method !== "string") return false;
  if (raw.path !== null && typeof raw.path !== "string") return false;
  if (raw.status !== null && (typeof raw.status !== "number" || !Number.isFinite(raw.status))) return false;
  if (typeof raw.ok !== "boolean") return false;
  if (raw.errorCode !== null && typeof raw.errorCode !== "string") return false;
  if (raw.detail !== null && !isPlainRecord(raw.detail)) return false;
  return true;
}

function cloneRecord(record: AuditRecord): AuditRecord {
  return {
    ...record,
    detail: record.detail === null ? null : (structuredClone(record.detail) as Record<string, unknown>),
  };
}

export class AuditLog {
  private readonly file: string | null;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly maxBytes: number;
  private readonly memory: AuditRecord[] = [];
  private pending: AuditRecord[] = [];
  private inflight: AuditRecord[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private flushChain: Promise<void> = Promise.resolve();

  constructor(file: string | null, opts?: AuditLogOptions) {
    this.file = file ?? null;
    this.now = opts?.now ?? Date.now;
    this.newId = opts?.newId ?? randomUUID;
    const max = opts?.maxBytes;
    this.maxBytes =
      typeof max === "number" && Number.isFinite(max) && max >= 0 ? Math.floor(max) : DEFAULT_AUDIT_MAX_BYTES;
  }

  record(input: AuditInput): AuditRecord {
    const rec: AuditRecord = {
      id: this.newId(),
      ts: this.now(),
      actor: input.actor ?? null,
      role: input.role ?? null,
      via: input.via ?? "none",
      connectionId: input.connectionId ?? null,
      connectionName: input.connectionName ?? null,
      action: input.action,
      sessionId: input.sessionId ?? null,
      method: input.method ?? null,
      path: input.path ?? null,
      status: input.status ?? null,
      ok: input.ok === true,
      errorCode: input.errorCode ?? null,
      detail: sanitizeDetail(input.detail),
    };
    if (this.file === null) {
      this.memory.push(rec);
    } else {
      this.queue(rec);
    }
    return cloneRecord(rec);
  }

  private queue(rec: AuditRecord): void {
    this.pending.push(rec);
    if (this.pending.length >= AUDIT_FLUSH_BATCH) {
      this.flushInBackground();
    } else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.flushInBackground();
      }, AUDIT_FLUSH_MS);
      this.flushTimer.unref?.();
    }
  }

  private flushInBackground(): void {
    void this.flush();
  }

  /** 等待缓冲中的审计记录异步落盘；写盘失败只记录日志，不影响业务请求。 */
  flush(): Promise<void> {
    const run = this.flushChain.then(
      () => this.flushNow(),
      () => this.flushNow(),
    );
    this.flushChain = run;
    return run;
  }

  private async flushNow(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pending.length === 0) return;
    const batch = this.pending;
    this.pending = [];
    this.inflight = batch;
    const file = this.file as string;
    try {
      await fsp.mkdir(path.dirname(file), { recursive: true });
      let prefix = "";
      let size = 0;
      try {
        const st = await fsp.stat(file);
        if (st.isFile() && st.size > 0) {
          size = st.size;
          const handle = await fsp.open(file, "r");
          try {
            const byte = Buffer.alloc(1);
            await handle.read(byte, 0, 1, st.size - 1);
            if (byte[0] !== 0x0a) prefix = "\n";
          } finally {
            await handle.close().catch(() => {});
          }
        }
      } catch {
        /* missing/unreadable file: appendFile will create or fail silently below */
      }
      let payload = `${batch.map((rec) => JSON.stringify(rec)).join("\n")}\n`;
      const payloadBytes = Buffer.byteLength(payload);
      if (this.maxBytes > 0 && size > 0 && size + Buffer.byteLength(prefix) + payloadBytes > this.maxBytes) {
        const backup = `${file}.1`;
        try {
          await fsp.unlink(backup).catch(() => {});
          await fsp.rename(file, backup);
          prefix = "";
          size = 0;
        } catch (err) {
          // 轮转失败时继续追加到当前文件，避免丢日志。
          console.error(`[audit] rotate failed: ${(err as Error)?.message ?? err}`);
        }
      }
      await fsp.appendFile(file, `${prefix}${payload}`, "utf8");
    } catch (err) {
      // 写盘失败静默丢弃本批，不向调用方抛错，不影响业务响应。
      console.error(`[audit] flush failed: ${(err as Error)?.message ?? err}`);
    } finally {
      if (this.inflight === batch) this.inflight = [];
    }
  }

  async close(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flush();
  }

  /** 逐行流式读取单个审计文件，只保留解析后的有效记录，不把整文件读入内存。 */
  private *readAuditFile(file: string): Generator<AuditRecord> {
    if (!existsSync(file)) return;
    let fd: number;
    try {
      fd = openSync(file, "r");
    } catch {
      return;
    }
    const chunk = Buffer.alloc(64 * 1024);
    const decoder = new StringDecoder("utf8");
    let pending = "";
    const parseLine = (line: string): AuditRecord | null => {
      if (line.trim().length === 0) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return null;
      }
      return isValidRecord(parsed) ? parsed : null;
    };
    try {
      for (;;) {
        let bytes = 0;
        try {
          bytes = readSync(fd, chunk, 0, chunk.length, null);
        } catch {
          return;
        }
        if (bytes <= 0) break;
        pending += decoder.write(chunk.subarray(0, bytes));
        let nl = pending.indexOf("\n");
        while (nl >= 0) {
          const line = pending.slice(0, nl);
          pending = pending.slice(nl + 1);
          const rec = parseLine(line);
          if (rec) yield rec;
          nl = pending.indexOf("\n");
        }
      }
      pending += decoder.end();
      const tail = parseLine(pending);
      if (tail) yield tail;
    } finally {
      closeSync(fd);
    }
  }

  /** 旧备份 `.1` → 当前文件 → 正在写盘批次 → 内存待写批次，保持时间顺序。 */
  private *fileRecords(): Generator<AuditRecord> {
    const file = this.file as string;
    yield* this.readAuditFile(`${file}.1`);
    yield* this.readAuditFile(file);
    yield* this.inflight;
    yield* this.pending;
  }

  query(q: AuditQuery = {}): { records: AuditRecord[]; next: string | null } {
    let limit = q.limit === undefined ? 100 : q.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
      throw new AppError("BAD_REQUEST", "limit must be a positive integer");
    }
    if (limit > 500) limit = 500;

    const matches = (r: AuditRecord): boolean => {
      if (q.actor !== undefined && r.actor !== q.actor) return false;
      if (q.role !== undefined && r.role !== q.role) return false;
      if (q.action !== undefined && r.action !== q.action) return false;
      if (q.sessionId !== undefined && r.sessionId !== q.sessionId) return false;
      if (q.ok !== undefined && r.ok !== q.ok) return false;
      if (q.since !== undefined && !(r.ts >= q.since)) return false;
      if (q.until !== undefined && !(r.ts <= q.until)) return false;
      return true;
    };

    // 只保留游标之前（更旧）的最新 limit+1 条匹配记录；文件按从旧到新顺序流式扫描。
    const source: Iterable<AuditRecord> = this.file === null ? this.memory : this.fileRecords();
    const recent: AuditRecord[] = [];
    let cursorFound = q.cursor === undefined;
    for (const r of source) {
      if (q.cursor !== undefined) {
        if (r.id === q.cursor) {
          cursorFound = true;
          break;
        }
      }
      if (!matches(r)) continue;
      recent.push(r);
      if (recent.length > limit + 1) recent.shift();
    }
    if (!cursorFound) throw new AppError("BAD_REQUEST", `unknown audit cursor: ${q.cursor}`);
    const hasMore = recent.length > limit;
    const page = (hasMore ? recent.slice(recent.length - limit) : recent).reverse();
    const next = hasMore ? (page[page.length - 1] as AuditRecord).id : null;
    return { records: page.map(cloneRecord), next };
  }
}

// ---------------------------------------------------------------------------
// Request audit hooks
// ---------------------------------------------------------------------------

const RECONFIG_FIELDS = [
  "path",
  "baudRate",
  "dataBits",
  "stopBits",
  "parity",
  "rtscts",
  "shell",
  "cwd",
  "args",
  "writerPolicy",
] as const;
const TOOL_HEADER_RE = /^[a-z0-9_]{1,64}$/;
const AUDIT_EXCLUDED_MCP_PATHS = new Set([
  "/api/v1/audit",
  "/api/v1/mcp/templates",
  "/api/v1/login",
  "/api/v1/health",
]);

interface RouteAuditInfo {
  action: string;
  sessionId: string | null;
  detail: Record<string, unknown>;
}

function parseJsonObject(payload: string | null): Record<string, unknown> | null {
  if (!payload) return null;
  try {
    const parsed = JSON.parse(payload) as unknown;
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function deriveErrorCode(status: number, body: Record<string, unknown> | null): string | null {
  if (status < 400) return null;
  const raw = body?.code;
  if (typeof raw === "string" && raw.length > 0 && raw !== "INTERNAL") return raw;
  if (status === 400) return "BAD_REQUEST";
  return "INTERNAL";
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function bodyOf(req: FastifyRequest): Record<string, unknown> {
  return isPlainRecord(req.body) ? req.body : {};
}

function queryOf(req: FastifyRequest): Record<string, unknown> {
  return isPlainRecord(req.query) ? req.query : {};
}

function buildRouteInfo(
  req: FastifyRequest,
  method: string,
  relPath: string,
  status: number,
  responseBody: Record<string, unknown> | null,
): RouteAuditInfo | null {
  const body = bodyOf(req);
  const query = queryOf(req);
  const ok = status < 400;
  let m: RegExpExecArray | null;

  // --- agents ---
  if (relPath === "/agents" && method === "GET") {
    return { action: "agents.list", sessionId: null, detail: { includeRevoked: query.includeRevoked === "true" } };
  }
  if (relPath === "/agents" && method === "POST") {
    if (ok) {
      const agent = isPlainRecord(responseBody?.agent) ? responseBody.agent : {};
      const limits = isPlainRecord(agent.limits) ? agent.limits : {};
      return {
        action: "agents.create",
        sessionId: null,
        detail: {
          agentId: agent.id ?? null,
          name: agent.name ?? null,
          role: agent.role ?? null,
          scope: agent.scope ?? null,
          client: agent.client ?? null,
          maxSessions: limits.maxSessions ?? null,
        },
      };
    }
    return {
      action: "agents.create",
      sessionId: null,
      detail: typeof body.name === "string" ? { name: body.name } : {},
    };
  }
  if ((m = /^\/agents\/([^/]+)\/rotate-token$/.exec(relPath)) && method === "POST") {
    return { action: "agents.rotate_token", sessionId: null, detail: { agentId: safeDecode(m[1] as string) } };
  }
  if ((m = /^\/agents\/([^/]+)$/.exec(relPath))) {
    const agentId = safeDecode(m[1] as string);
    if (method === "GET") return { action: "agents.get", sessionId: null, detail: { agentId } };
    if (method === "DELETE") return { action: "agents.revoke", sessionId: null, detail: { agentId } };
    if (method === "PATCH") {
      return {
        action: "agents.update",
        sessionId: null,
        detail: { agentId, fields: Object.keys(body) },
      };
    }
  }

  // --- sessions ---
  if (relPath === "/sessions" && method === "POST") {
    let sessionId: string | null = null;
    let name: string | null = typeof body.name === "string" ? body.name : null;
    if (ok && responseBody) {
      if (typeof responseBody.id === "string") sessionId = responseBody.id;
      if (isPlainRecord(responseBody)) {
        if (typeof responseBody.name === "string") name = responseBody.name;
        else if (responseBody.name === null) name = null;
      }
    }
    return {
      action: "session.create",
      sessionId,
      detail: {
        kind: typeof body.kind === "string" ? body.kind : null,
        name,
        reuse: query.reuse === "true",
        sessionId,
      },
    };
  }
  if ((m = /^\/sessions\/([^/]+)\/reconnect$/.exec(relPath)) && method === "POST") {
    return { action: "session.reconnect", sessionId: safeDecode(m[1] as string), detail: {} };
  }
  if ((m = /^\/sessions\/([^/]+)\/read$/.exec(relPath)) && (method === "POST" || method === "GET")) {
    return { action: "session.read", sessionId: safeDecode(m[1] as string), detail: {} };
  }
  if ((m = /^\/sessions\/([^/]+)\/write$/.exec(relPath)) && method === "POST") {
    const data = body.data;
    let mode = "line";
    if (typeof body.mode === "string") mode = body.mode;
    let dataBytes = 0;
    let dataPreview = "";
    let dataTruncated = false;
    if (typeof data === "string") {
      dataBytes = Buffer.byteLength(data, "utf8");
      const codePoints = Array.from(data);
      dataTruncated = codePoints.length > 200;
      dataPreview = codePoints.slice(0, 200).join("") + (dataTruncated ? "…" : "");
    }
    return {
      action: "session.write",
      sessionId: safeDecode(m[1] as string),
      detail: { mode, dataBytes, dataPreview, dataTruncated },
    };
  }
  if ((m = /^\/sessions\/([^/]+)\/signal$/.exec(relPath)) && method === "POST") {
    return {
      action: "session.signal",
      sessionId: safeDecode(m[1] as string),
      detail: { kind: typeof body.kind === "string" ? body.kind : null },
    };
  }
  if ((m = /^\/sessions\/([^/]+)\/lease$/.exec(relPath)) && method === "GET") {
    return { action: "lease.status", sessionId: safeDecode(m[1] as string), detail: {} };
  }
  if ((m = /^\/sessions\/([^/]+)\/lease\/(claim|renew|release)$/.exec(relPath)) && method === "POST") {
    const sessionId = safeDecode(m[1] as string);
    const verb = m[2] as "claim" | "renew" | "release";
    if (verb === "release") {
      return { action: "lease.release", sessionId, detail: { force: body.force === true } };
    }
    const detail: Record<string, unknown> = {};
    if (Object.prototype.hasOwnProperty.call(body, "ttlMs") && body.ttlMs !== undefined) detail.ttlMs = body.ttlMs;
    return { action: `lease.${verb}`, sessionId, detail };
  }
  if ((m = /^\/sessions\/([^/]+)$/.exec(relPath))) {
    const sessionId = safeDecode(m[1] as string);
    if (method === "DELETE") return { action: "session.delete", sessionId, detail: {} };
    if (method === "PATCH") {
      const keys = Object.keys(body);
      const hasReconfigKey = keys.some((k) => (RECONFIG_FIELDS as readonly string[]).includes(k));
      const onlyName = keys.length > 0 && keys.every((k) => k === "name");
      if (onlyName && !hasReconfigKey) {
        return {
          action: "session.rename",
          sessionId,
          detail: { name: typeof body.name === "string" ? body.name.trim() : null },
        };
      }
      return {
        action: "session.reconfigure",
        sessionId,
        detail: { fields: keys.filter((k) => (RECONFIG_FIELDS as readonly string[]).includes(k)) },
      };
    }
  }
  return null;
}

function hookErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function registerAuditHooks(app: FastifyInstance, deps: { audit: AuditLog; auth: Auth }): void {
  const { audit, auth } = deps;

  app.addHook("onSend", async (req, reply, payload) => {
    try {
      const url = req.url ?? "";
      const qIndex = url.indexOf("?");
      const pathOnly = qIndex >= 0 ? url.slice(0, qIndex) : url;
      if (!pathOnly.startsWith("/api/v1/")) return payload;
      const method = req.method.toUpperCase();
      const status = reply.statusCode;
      const text = typeof payload === "string" ? payload : null;
      const responseBody = parseJsonObject(text);
      const errorCode = deriveErrorCode(status, responseBody);
      const relPath = pathOnly.slice("/api/v1".length);
      const route = buildRouteInfo(req, method, relPath, status, responseBody);
      const rawTool = req.headers["x-ttyhub-mcp-tool"];
      const tool = typeof rawTool === "string" && TOOL_HEADER_RE.test(rawTool) ? rawTool : null;
      const identity = auth.identity(req);

      const common = {
        actor: identity?.actor ?? null,
        role: identity?.role ?? null,
        via: identity?.via ?? ("none" as const),
        connectionId: identity?.connectionId ?? null,
        connectionName: identity?.connectionName ?? null,
      };

      if (route) {
        audit.record({
          ...common,
          action: route.action,
          sessionId: route.sessionId,
          method,
          path: pathOnly,
          status,
          ok: status < 400,
          errorCode,
          detail: route.detail,
        });
      }

      if (
        identity &&
        tool &&
        !AUDIT_EXCLUDED_MCP_PATHS.has(pathOnly) &&
        pathOnly.startsWith("/api/v1/")
      ) {
        audit.record({
          ...common,
          action: "mcp.tool_call",
          sessionId: route?.sessionId ?? null,
          method,
          path: pathOnly,
          status,
          ok: status < 400,
          errorCode,
          detail: {
            tool,
            restAction: route?.action ?? null,
            restStatus: status,
          },
        });
      }
      // 响应发出前等待异步写盘完成：不阻塞事件循环，同时保证调用方拿到响应时记录已落盘。
      await audit.flush();
    } catch (err) {
      // Swallow everything: auditing must never break or delay request completion.
      void hookErrorMessage(err);
    }
    return payload;
  });
}
