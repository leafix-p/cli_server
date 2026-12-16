import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import path from "node:path";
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
}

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
  private readonly memory: AuditRecord[] = [];

  constructor(file: string | null, opts?: AuditLogOptions) {
    this.file = file ?? null;
    this.now = opts?.now ?? Date.now;
    this.newId = opts?.newId ?? randomUUID;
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
      this.append(rec);
    }
    return cloneRecord(rec);
  }

  private append(rec: AuditRecord): void {
    const file = this.file as string;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      let prefix = "";
      try {
        const st = statSync(file);
        if (st.isFile() && st.size > 0) {
          const fd = openSync(file, "r");
          try {
            const byte = Buffer.alloc(1);
            readSync(fd, byte, 0, 1, st.size - 1);
            if (byte[0] !== 0x0a) prefix = "\n";
          } finally {
            closeSync(fd);
          }
        }
      } catch {
        /* missing/unreadable file: append will create or fail silently below */
      }
      appendFileSync(file, `${prefix}${JSON.stringify(rec)}\n`, "utf8");
    } catch {
      /* audit append failures must never affect business responses */
    }
  }

  private loadFileRecords(): AuditRecord[] {
    const file = this.file as string;
    if (!existsSync(file)) return [];
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return [];
    }
    const out: AuditRecord[] = [];
    for (const line of text.split("\n")) {
      if (line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (isValidRecord(parsed)) out.push(parsed);
    }
    return out;
  }

  query(q: AuditQuery = {}): { records: AuditRecord[]; next: string | null } {
    const all = this.file === null ? this.memory : this.loadFileRecords();

    let upper = all.length;
    if (q.cursor !== undefined) {
      const index = all.findIndex((r) => r.id === q.cursor);
      if (index < 0) throw new AppError("BAD_REQUEST", `unknown audit cursor: ${q.cursor}`);
      upper = index;
    }

    let limit = q.limit === undefined ? 100 : q.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
      throw new AppError("BAD_REQUEST", "limit must be a positive integer");
    }
    if (limit > 500) limit = 500;

    const matched: AuditRecord[] = [];
    for (let i = 0; i < upper; i++) {
      const r = all[i] as AuditRecord;
      if (q.actor !== undefined && r.actor !== q.actor) continue;
      if (q.role !== undefined && r.role !== q.role) continue;
      if (q.action !== undefined && r.action !== q.action) continue;
      if (q.sessionId !== undefined && r.sessionId !== q.sessionId) continue;
      if (q.ok !== undefined && r.ok !== q.ok) continue;
      if (q.since !== undefined && !(r.ts >= q.since)) continue;
      if (q.until !== undefined && !(r.ts <= q.until)) continue;
      matched.push(r);
    }
    // Newest first. `matched` is a fresh array; reversing it does not mutate stored records.
    matched.reverse();
    const page = matched.slice(0, limit);
    const next = matched.length > limit ? (page[page.length - 1] as AuditRecord).id : null;
    return { records: page.map(cloneRecord), next };
  }
}

// ---------------------------------------------------------------------------
// Request audit hooks
// ---------------------------------------------------------------------------

const RECONFIG_FIELDS = ["path", "baudRate", "shell", "cwd", "writerPolicy"] as const;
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

interface CapturedRequest {
  method: string;
  path: string;
  status: number;
  errorCode: string | null;
  route: RouteAuditInfo | null;
  tool: string | null;
}

const captured = new WeakMap<FastifyRequest, CapturedRequest>();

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
      captured.set(req, { method, path: pathOnly, status, errorCode, route, tool });
    } catch {
      /* never interfere with the response */
    }
    return payload;
  });

  app.addHook("onResponse", async (req, reply) => {
    try {
      const info = captured.get(req);
      captured.delete(req);
      const url = req.url ?? "";
      const qIndex = url.indexOf("?");
      const pathOnly = qIndex >= 0 ? url.slice(0, qIndex) : url;
      if (!pathOnly.startsWith("/api/v1/")) return;
      const method = req.method.toUpperCase();
      const status = info?.status ?? reply.statusCode;
      const errorCode = info?.errorCode ?? deriveErrorCode(status, null);
      const route = info?.route ?? null;
      const tool = info?.tool ?? null;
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
    } catch (err) {
      // Swallow everything: auditing must never break request completion.
      void hookErrorMessage(err);
    }
  });
}
