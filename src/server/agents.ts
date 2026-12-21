import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Role } from "../config";
import { AppError } from "../core/errors";
import type { SessionRegistry } from "../core/registry";

export type AgentClient = "generic" | "dsh" | "claude-desktop" | "claude-code" | "codex" | "cursor";
export type AgentScope = "all" | "owned" | "selected";

export interface AgentLimits {
  maxSessions: number;
}

export interface AgentConnection {
  id: string;
  name: string;
  client: AgentClient;
  role: Role;
  scope: AgentScope;
  sessionIds: string[];
  limits: AgentLimits;
  tokenHash: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export interface AgentView {
  id: string;
  name: string;
  client: AgentClient;
  role: Role;
  scope: AgentScope;
  sessionIds: string[];
  limits: AgentLimits;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
  status: "active" | "revoked";
  activeSessions: number;
}

export interface CreateAgentInput {
  name: string;
  client?: AgentClient;
  role?: Role;
  scope?: AgentScope;
  sessionIds?: string[];
  limits?: { maxSessions?: number };
}

export interface UpdateAgentInput {
  name?: string;
  client?: AgentClient;
  role?: Role;
  scope?: AgentScope;
  sessionIds?: string[];
  limits?: { maxSessions?: number };
}

export type AgentTokenResolution =
  | { status: "active"; agent: AgentConnection }
  | { status: "revoked"; agent: AgentConnection };

export const AGENT_CLIENTS: readonly AgentClient[] = [
  "generic",
  "dsh",
  "claude-desktop",
  "claude-code",
  "codex",
  "cursor",
];
export const AGENT_SCOPES: readonly AgentScope[] = ["all", "owned", "selected"];
export const AGENT_ROLES: readonly Role[] = ["operator", "agent", "viewer"];
export const AGENT_DEFAULT_MAX_SESSIONS = 8;
export const AGENT_MAX_SESSIONS_UPPER = 64;
export const AGENT_MAX_SELECTED_SESSIONS = 256;
export const AGENT_TOKEN_PREFIX = "ttyhub_ag_";
export const AGENT_NAME_MAX = 64;
/** lastUsedAt 持久化最小间隔：首次认证立即落盘，之后的认证在间隔内只更新内存。 */
export const AGENT_TOUCH_PERSIST_INTERVAL_MS = 30_000;

const AGENT_ID_RE = /^ag_[0-9a-f]{12}$/;
const SESSION_ID_RE = /^[a-z0-9]{1,24}$/i;
const TOKEN_HASH_RE = /^[0-9a-f]{64}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const CREATE_KEYS = ["name", "client", "role", "scope", "sessionIds", "limits"] as const;
const UPDATE_KEYS = ["name", "client", "role", "scope", "sessionIds", "limits"] as const;

export function hashAgentToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) {
    // Still perform a comparison to keep timing flat for mismatched lengths.
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

function cloneAgent(agent: AgentConnection): AgentConnection {
  return {
    ...agent,
    sessionIds: [...agent.sessionIds],
    limits: { ...agent.limits },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeNameKey(name: string): string {
  return name.trim().toLowerCase();
}

function normalizeName(raw: unknown): string {
  if (typeof raw !== "string") throw new AppError("BAD_REQUEST", "name must be a string");
  const name = raw.trim();
  if (name.length < 1 || name.length > AGENT_NAME_MAX) {
    throw new AppError("BAD_REQUEST", `name must be 1-${AGENT_NAME_MAX} characters after trimming`);
  }
  if (CONTROL_RE.test(name)) throw new AppError("BAD_REQUEST", "name must not contain control characters");
  return name;
}

function normalizeClient(raw: unknown): AgentClient {
  if (typeof raw !== "string" || !(AGENT_CLIENTS as readonly string[]).includes(raw)) {
    throw new AppError("BAD_REQUEST", `client must be one of ${AGENT_CLIENTS.join(", ")}`);
  }
  return raw as AgentClient;
}

function normalizeRole(raw: unknown): Role {
  if (typeof raw !== "string" || !(AGENT_ROLES as readonly string[]).includes(raw)) {
    throw new AppError("BAD_REQUEST", "role must be operator, agent, or viewer");
  }
  return raw as Role;
}

function normalizeScope(raw: unknown): AgentScope {
  if (typeof raw !== "string" || !(AGENT_SCOPES as readonly string[]).includes(raw)) {
    throw new AppError("BAD_REQUEST", "scope must be all, owned, or selected");
  }
  return raw as AgentScope;
}

function normalizeSessionIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new AppError("BAD_REQUEST", "sessionIds must be an array");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !SESSION_ID_RE.test(item)) {
      throw new AppError("BAD_REQUEST", "sessionIds entries must match [a-z0-9]{1,24}");
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  if (out.length > AGENT_MAX_SELECTED_SESSIONS) {
    throw new AppError("BAD_REQUEST", `sessionIds allows at most ${AGENT_MAX_SELECTED_SESSIONS} entries`);
  }
  return out;
}

function normalizeMaxSessions(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > AGENT_MAX_SESSIONS_UPPER) {
    throw new AppError("BAD_REQUEST", `limits.maxSessions must be an integer between 1 and ${AGENT_MAX_SESSIONS_UPPER}`);
  }
  return raw;
}

/** Validate a `limits` patch and merge it with a current value. Only `maxSessions` is allowed. */
function mergeLimits(raw: unknown, current: AgentLimits): AgentLimits {
  if (!isPlainObject(raw)) throw new AppError("BAD_REQUEST", "limits must be an object");
  const keys = Object.keys(raw);
  for (const key of keys) {
    if (key !== "maxSessions") throw new AppError("BAD_REQUEST", `unknown limits field: ${key}`);
  }
  if (raw.maxSessions === undefined) return { ...current };
  return { maxSessions: normalizeMaxSessions(raw.maxSessions) };
}

function validateLoadedAgent(raw: unknown, index: number): AgentConnection {
  const fail = (why: string): never => {
    throw new Error(`invalid agents file: record ${index} ${why}`);
  };
  if (!isPlainObject(raw)) return fail("is not an object");
  const id = raw.id;
  if (typeof id !== "string" || !AGENT_ID_RE.test(id)) return fail("has invalid id");
  if (typeof raw.name !== "string") return fail("has invalid name");
  let name: string;
  try {
    name = normalizeName(raw.name);
  } catch {
    return fail("has invalid name");
  }
  if (name !== raw.name) return fail("has untrimmed name");
  if (typeof raw.client !== "string" || !(AGENT_CLIENTS as readonly string[]).includes(raw.client)) {
    return fail("has invalid client");
  }
  if (typeof raw.role !== "string" || !(AGENT_ROLES as readonly string[]).includes(raw.role)) {
    return fail("has invalid role");
  }
  if (typeof raw.scope !== "string" || !(AGENT_SCOPES as readonly string[]).includes(raw.scope)) {
    return fail("has invalid scope");
  }
  if (!Array.isArray(raw.sessionIds)) return fail("has invalid sessionIds");
  const ids: string[] = [];
  for (const s of raw.sessionIds) {
    if (typeof s !== "string" || !SESSION_ID_RE.test(s)) return fail("has invalid sessionIds entry");
    if (ids.includes(s)) return fail("has duplicate sessionIds");
    ids.push(s);
  }
  if (raw.scope === "selected" && ids.length === 0) return fail("has empty sessionIds for selected scope");
  if (raw.scope !== "selected" && ids.length > 0) return fail("has non-empty sessionIds for non-selected scope");
  if (ids.length > AGENT_MAX_SELECTED_SESSIONS) return fail("has too many sessionIds");
  if (!isPlainObject(raw.limits)) return fail("has invalid limits");
  let maxSessions: number;
  try {
    maxSessions = normalizeMaxSessions(raw.limits.maxSessions);
  } catch {
    return fail("has invalid limits.maxSessions");
  }
  if (Object.keys(raw.limits).some((k) => k !== "maxSessions")) return fail("has unknown limits field");
  if (typeof raw.tokenHash !== "string" || !TOKEN_HASH_RE.test(raw.tokenHash)) {
    return fail("has invalid tokenHash");
  }
  const checkTime = (v: unknown): v is number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (!checkTime(raw.createdAt)) return fail("has invalid createdAt");
  if (!checkTime(raw.updatedAt)) return fail("has invalid updatedAt");
  if (raw.lastUsedAt !== null && !checkTime(raw.lastUsedAt)) return fail("has invalid lastUsedAt");
  if (raw.revokedAt !== null && !checkTime(raw.revokedAt)) return fail("has invalid revokedAt");
  return {
    id,
    name,
    client: raw.client as AgentClient,
    role: raw.role as Role,
    scope: raw.scope as AgentScope,
    sessionIds: ids,
    limits: { maxSessions },
    tokenHash: raw.tokenHash,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    lastUsedAt: raw.lastUsedAt as number | null,
    revokedAt: raw.revokedAt as number | null,
  };
}

export interface AgentStoreOptions {
  now?: () => number;
  /** Static role tokens whose sha256 must never collide with a generated agent token. */
  staticTokens?: string[];
}

export class AgentConnectionStore {
  private readonly file: string | null;
  private readonly now: () => number;
  private readonly records = new Map<string, AgentConnection>();
  private byHash = new Map<string, string>();
  private readonly reservedHashes = new Set<string>();
  private readonly lastTouchPersistAt = new Map<string, number>();
  private readonly listeners = new Set<(connectionId: string, reason: "revoked" | "rotated") => void>();

  constructor(file: string | null, opts?: AgentStoreOptions) {
    this.file = file ?? null;
    this.now = opts?.now ?? Date.now;
    for (const token of opts?.staticTokens ?? []) {
      if (typeof token === "string" && token.length > 0) this.reservedHashes.add(hashAgentToken(token));
    }
    if (this.file !== null) this.load();
    this.rebuildIndex();
  }

  private load(): void {
    const file = this.file as string;
    if (!existsSync(file)) return;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      throw new Error(`failed to read agents file: ${(err as Error).message}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(`invalid agents file: ${(err as Error).message}`);
    }
    if (!isPlainObject(parsed)) throw new Error("invalid agents file: top-level must be an object");
    if (parsed.version !== 1) throw new Error("invalid agents file: unsupported version");
    if (!Array.isArray(parsed.agents)) throw new Error("invalid agents file: agents must be an array");
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();
    parsed.agents.forEach((raw, index) => {
      const agent = validateLoadedAgent(raw, index);
      if (seenIds.has(agent.id)) throw new Error(`invalid agents file: duplicate id ${agent.id}`);
      const nameKey = normalizeNameKey(agent.name);
      if (seenNames.has(nameKey)) throw new Error(`invalid agents file: duplicate name at record ${index}`);
      seenIds.add(agent.id);
      seenNames.add(nameKey);
      this.records.set(agent.id, agent);
    });
  }

  private rebuildIndex(): void {
    this.byHash = new Map();
    for (const agent of this.records.values()) this.byHash.set(agent.tokenHash, agent.id);
  }

  /** Serialize a candidate record set and atomically replace the target file. Throws on failure without touching memory. */
  private persist(candidate: AgentConnection[]): void {
    if (this.file === null) return;
    const file = this.file;
    const dir = path.dirname(file);
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(tmp, JSON.stringify({ version: 1, agents: candidate }), "utf8");
      renameSync(tmp, file);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        /* temp file may not exist */
      }
      throw new Error(`failed to persist agents file: ${(err as Error).message}`);
    }
  }

  private snapshot(candidate: AgentConnection): AgentConnection[] {
    const out: AgentConnection[] = [];
    for (const rec of this.records.values()) {
      out.push(rec.id === candidate.id ? candidate : rec);
    }
    if (!this.records.has(candidate.id)) out.push(candidate);
    return out.map(cloneAgent);
  }

  private ensureNameAvailable(name: string, exceptId?: string): void {
    const key = normalizeNameKey(name);
    for (const rec of this.records.values()) {
      if (rec.id === exceptId) continue;
      if (normalizeNameKey(rec.name) === key) {
        throw new AppError("AGENT_NAME_CONFLICT", `agent name already exists: ${name}`);
      }
    }
  }

  private newId(): string {
    for (let i = 0; i < 1000; i++) {
      const id = `ag_${randomBytes(6).toString("hex")}`;
      if (!this.records.has(id)) return id;
    }
    throw new Error("unable to allocate agent id");
  }

  private newToken(): { token: string; tokenHash: string } {
    for (let i = 0; i < 1000; i++) {
      const token = `${AGENT_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
      const tokenHash = hashAgentToken(token);
      if (this.reservedHashes.has(tokenHash)) continue;
      let clash = false;
      for (const rec of this.records.values()) {
        if (constantTimeEqualHex(rec.tokenHash, tokenHash)) {
          clash = true;
          break;
        }
      }
      if (!clash) return { token, tokenHash };
    }
    throw new Error("unable to allocate agent token");
  }

  private notifyInvalidate(connectionId: string, reason: "revoked" | "rotated"): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(connectionId, reason);
      } catch {
        /* listeners must never break the governance operation */
      }
    }
  }

  onInvalidate(listener: (connectionId: string, reason: "revoked" | "rotated") => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  list(opts?: { includeRevoked?: boolean }): AgentConnection[] {
    const includeRevoked = opts?.includeRevoked === true;
    return [...this.records.values()]
      .filter((a) => includeRevoked || a.revokedAt === null)
      .sort((a, b) => (a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(cloneAgent);
  }

  get(id: string): AgentConnection | undefined {
    const rec = this.records.get(id);
    return rec ? cloneAgent(rec) : undefined;
  }

  getByName(name: string): AgentConnection | undefined {
    if (typeof name !== "string") return undefined;
    const key = normalizeNameKey(name);
    for (const rec of this.records.values()) {
      if (normalizeNameKey(rec.name) === key) return cloneAgent(rec);
    }
    return undefined;
  }

  create(input: CreateAgentInput): { agent: AgentConnection; token: string } {
    if (!isPlainObject(input)) throw new AppError("BAD_REQUEST", "request body must be an object");
    for (const key of Object.keys(input)) {
      if (!(CREATE_KEYS as readonly string[]).includes(key)) {
        throw new AppError("BAD_REQUEST", `unknown field: ${key}`);
      }
    }
    const name = normalizeName(input.name);
    const client = input.client === undefined ? "generic" : normalizeClient(input.client);
    const role = input.role === undefined ? "agent" : normalizeRole(input.role);
    const scope = input.scope === undefined ? "owned" : normalizeScope(input.scope);

    let sessionIds: string[] = [];
    if (input.sessionIds !== undefined) {
      const parsed = normalizeSessionIds(input.sessionIds);
      if (scope !== "selected" && parsed.length > 0) {
        throw new AppError("BAD_REQUEST", "sessionIds is only allowed when scope is selected");
      }
      sessionIds = scope === "selected" ? parsed : [];
    }
    if (scope === "selected" && sessionIds.length === 0) {
      throw new AppError("BAD_REQUEST", "sessionIds must be non-empty when scope is selected");
    }

    const limits =
      input.limits === undefined
        ? { maxSessions: AGENT_DEFAULT_MAX_SESSIONS }
        : mergeLimits(input.limits, { maxSessions: AGENT_DEFAULT_MAX_SESSIONS });

    this.ensureNameAvailable(name);

    const { token, tokenHash } = this.newToken();
    const ts = this.now();
    const agent: AgentConnection = {
      id: this.newId(),
      name,
      client,
      role,
      scope,
      sessionIds,
      limits,
      tokenHash,
      createdAt: ts,
      updatedAt: ts,
      lastUsedAt: null,
      revokedAt: null,
    };
    this.persist(this.snapshot(agent));
    this.records.set(agent.id, agent);
    this.byHash.set(agent.tokenHash, agent.id);
    return { agent: cloneAgent(agent), token };
  }

  update(id: string, patch: UpdateAgentInput): AgentConnection {
    const current = this.records.get(id);
    if (!current) throw new AppError("AGENT_NOT_FOUND", `agent not found: ${id}`);
    if (current.revokedAt !== null) throw new AppError("AGENT_INACTIVE", `agent is revoked: ${id}`);
    if (!isPlainObject(patch)) throw new AppError("BAD_REQUEST", "request body must be an object");
    for (const key of Object.keys(patch)) {
      if (!(UPDATE_KEYS as readonly string[]).includes(key)) {
        throw new AppError("BAD_REQUEST", `unknown field: ${key}`);
      }
    }
    const provided = UPDATE_KEYS.filter((key) => (patch as Record<string, unknown>)[key] !== undefined);
    if (provided.length === 0) throw new AppError("BAD_REQUEST", "at least one field is required");

    let name = current.name;
    if (patch.name !== undefined) {
      name = normalizeName(patch.name);
      this.ensureNameAvailable(name, id);
    }
    const client = patch.client !== undefined ? normalizeClient(patch.client) : current.client;
    const role = patch.role !== undefined ? normalizeRole(patch.role) : current.role;
    const scope = patch.scope !== undefined ? normalizeScope(patch.scope) : current.scope;

    let sessionIds = [...current.sessionIds];
    if (patch.sessionIds !== undefined) {
      const parsed = normalizeSessionIds(patch.sessionIds);
      if (scope !== "selected") {
        if (parsed.length > 0) {
          throw new AppError("BAD_REQUEST", "sessionIds is only allowed when scope is selected");
        }
        sessionIds = [];
      } else {
        if (parsed.length === 0) {
          throw new AppError("BAD_REQUEST", "sessionIds must be non-empty when scope is selected");
        }
        sessionIds = parsed;
      }
    } else if (patch.scope !== undefined) {
      if (scope !== "selected") {
        sessionIds = [];
      } else if (sessionIds.length === 0) {
        throw new AppError("BAD_REQUEST", "sessionIds must be non-empty when scope is selected");
      }
    }
    if (scope === "selected" && sessionIds.length === 0) {
      throw new AppError("BAD_REQUEST", "sessionIds must be non-empty when scope is selected");
    }

    const limits = patch.limits !== undefined ? mergeLimits(patch.limits, current.limits) : { ...current.limits };

    const candidate: AgentConnection = {
      ...current,
      name,
      client,
      role,
      scope,
      sessionIds,
      limits,
      updatedAt: this.now(),
    };
    this.persist(this.snapshot(candidate));
    this.records.set(id, candidate);
    return cloneAgent(candidate);
  }

  rotateToken(id: string): { agent: AgentConnection; token: string } {
    const current = this.records.get(id);
    if (!current) throw new AppError("AGENT_NOT_FOUND", `agent not found: ${id}`);
    if (current.revokedAt !== null) throw new AppError("AGENT_INACTIVE", `agent is revoked: ${id}`);
    const { token, tokenHash } = this.newToken();
    const candidate: AgentConnection = {
      ...current,
      tokenHash,
      updatedAt: this.now(),
    };
    this.persist(this.snapshot(candidate));
    this.records.set(id, candidate);
    this.rebuildIndex();
    this.notifyInvalidate(id, "rotated");
    return { agent: cloneAgent(candidate), token };
  }

  revoke(id: string): AgentConnection {
    const current = this.records.get(id);
    if (!current) throw new AppError("AGENT_NOT_FOUND", `agent not found: ${id}`);
    if (current.revokedAt !== null) return cloneAgent(current);
    const ts = this.now();
    const candidate: AgentConnection = {
      ...current,
      revokedAt: ts,
      updatedAt: ts,
    };
    this.persist(this.snapshot(candidate));
    this.records.set(id, candidate);
    this.notifyInvalidate(id, "revoked");
    return cloneAgent(candidate);
  }

  resolveToken(token: string): AgentTokenResolution | null {
    if (typeof token !== "string" || token.length === 0) return null;
    const hash = hashAgentToken(token);
    const id = this.byHash.get(hash);
    if (!id) return null;
    const rec = this.records.get(id);
    if (!rec) return null;
    if (!constantTimeEqualHex(rec.tokenHash, hash)) return null;
    const agent = cloneAgent(rec);
    return rec.revokedAt === null ? { status: "active", agent } : { status: "revoked", agent };
  }

  /**
   * Record a successful authentication. Updates `lastUsedAt` (never `updatedAt`) in memory;
   * persists immediately on first use and then at most once per interval to avoid a sync disk
   * rewrite on every request. Persistence failures are suppressed so auth still works on a
   * read-only disk.
   */
  touch(id: string): void {
    const current = this.records.get(id);
    if (!current || current.revokedAt !== null) return;
    const now = this.now();
    const updated: AgentConnection = { ...current, lastUsedAt: now };
    this.records.set(id, updated);
    const lastPersist = this.lastTouchPersistAt.get(id);
    if (lastPersist !== undefined && now - lastPersist < AGENT_TOUCH_PERSIST_INTERVAL_MS) return;
    this.lastTouchPersistAt.set(id, now);
    try {
      this.persist(this.snapshot(updated));
    } catch {
      /* touch persistence failures must not fail the request */
    }
  }
}

export function agentView(agent: AgentConnection, activeSessions: number): AgentView {
  return {
    id: agent.id,
    name: agent.name,
    client: agent.client,
    role: agent.role,
    scope: agent.scope,
    sessionIds: [...agent.sessionIds],
    limits: { ...agent.limits },
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    lastUsedAt: agent.lastUsedAt,
    revokedAt: agent.revokedAt,
    status: agent.revokedAt === null ? "active" : "revoked",
    activeSessions,
  };
}

const LIVE_STATES: readonly string[] = ["starting", "running", "reconnecting"];

/** Live-session ownership count used by AgentView.activeSessions. */
export function countActiveSessionsForConnection(registry: Pick<SessionRegistry, "list">, connectionId: string): number {
  let count = 0;
  for (const session of registry.list()) {
    const owner = (session as { createdByConnectionId?: string | null }).createdByConnectionId ?? null;
    if (owner === connectionId && LIVE_STATES.includes(session.state)) count += 1;
  }
  return count;
}
