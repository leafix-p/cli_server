/**
 * 智能体接入面板（连接管理 / 一次性 token / 多客户端接入模板 / 审计）。
 *
 * 契约：docs/superpowers/specs/2026-12-15-mcp-multi-client-design.md §2.3、§3、§6.7、§7。
 * 设计约束：
 * - 只消费冻结的 REST 字段；不引入任何运行时依赖。
 * - 一次性明文 token 只存在于本模块闭包内存里：不写 localStorage/sessionStorage、URL、日志；
 *   关闭面板、点击隐藏、吊销对应连接或刷新页面后立即清除。
 * - 模板由后端 `POST /api/v1/mcp/templates` 生成；含真实 token 的模板默认打码显示，复制时才用真值。
 * - 所有服务端返回的字符串都通过 textContent 写入 DOM，不拼接 HTML。
 */

import { openWindowTab } from "./window-tabs";

export type Role = "operator" | "agent" | "viewer";
export type AgentClient = "generic" | "dsh" | "claude-desktop" | "claude-code" | "codex" | "cursor";
export type AgentScope = "all" | "owned" | "selected";
export type TemplateTarget = AgentClient;
export type TemplateTransport = "stdio" | "http";
export type TemplateFormat = "json" | "yaml" | "toml";

export interface AgentLimits {
  maxSessions: number;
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

export interface RenderedTemplate {
  target: TemplateTarget;
  transport: TemplateTransport;
  format: TemplateFormat;
  location: string;
  content: string;
  includesToken: boolean;
  env?: Record<string, string>;
  notes: string[];
}

export interface TemplateTargetEntry {
  target: TemplateTarget;
  transports: TemplateTransport[];
  format: TemplateFormat;
  location: string;
}

export type TemplateLanInfo =
  | { available: true; url: string; addresses: string[] }
  | { available: false; url: null; addresses: string[]; reason: string };

export interface TemplateDirectory {
  targets: TemplateTargetEntry[];
  tokenPlaceholder: string;
  tokenEnvVar: string;
  /** 当前 broker 的局域网可达地址信息；旧服务未提供时为 undefined。 */
  lan?: TemplateLanInfo;
}

export type AuditVia = "bearer" | "cookie" | "none";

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
  detail: unknown;
}

export interface AgentSessionInfo {
  id: string;
  kind?: string;
  name?: string | null;
  state?: string;
}

export interface AgentsPanelDeps {
  dialog: HTMLDialogElement;
  confirmDialog: HTMLDialogElement;
  trigger: HTMLButtonElement;
  getCsrf(): string;
  getRole(): string;
  getSessions(): AgentSessionInfo[];
  copyText(text: string): Promise<boolean>;
  syncSelect(select: HTMLSelectElement): void;
  closeSelects(): void;
}

export interface AgentsPanelController {
  open(): Promise<void>;
  close(): void;
}

/* ---------------------------------------------------------------- 冻结常量与文案 */

export const AGENT_CLIENTS: readonly AgentClient[] = ["generic", "dsh", "claude-desktop", "claude-code", "codex", "cursor"];
export const AGENT_ROLES: readonly Role[] = ["operator", "agent", "viewer"];
export const AGENT_SCOPES: readonly AgentScope[] = ["all", "owned", "selected"];
export const TEMPLATE_TARGETS: readonly TemplateTarget[] = ["generic", "dsh", "claude-desktop", "claude-code", "codex", "cursor"];

/** §7.1 冻结矩阵：仅作为后端目录尚未加载时的校验/展示兜底，实际以 GET /mcp/templates 为准。 */
export const TEMPLATE_SUPPORTED: Record<TemplateTarget, readonly TemplateTransport[]> = {
  generic: ["stdio", "http"],
  dsh: ["stdio"],
  "claude-desktop": ["stdio"],
  "claude-code": ["stdio", "http"],
  codex: ["stdio", "http"],
  cursor: ["stdio", "http"],
};

export const TEMPLATE_TOKEN_PLACEHOLDER = "<YOUR_TTYHUB_TOKEN>";
export const DEFAULT_TOKEN_ENV_VAR = "TTYHUB_TOKEN";

export const CLIENT_LABELS: Record<AgentClient, string> = {
  generic: "通用 MCP 客户端",
  dsh: "DSH",
  "claude-desktop": "Claude Desktop",
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
};

export const ROLE_LABELS: Record<Role, string> = {
  operator: "operator · 完全控制",
  agent: "agent · 读写",
  viewer: "viewer · 只读",
};

export const SCOPE_LABELS: Record<AgentScope, string> = {
  all: "全部会话（all）",
  owned: "仅自己创建的会话（owned）",
  selected: "自建 + 指定会话（selected）",
};

export const TEMPLATE_TARGET_LABELS: Record<TemplateTarget, string> = {
  generic: "通用 MCP 客户端（mcpServers JSON）",
  dsh: "DSH（cordis.patch.yml）",
  "claude-desktop": "Claude Desktop（claude_desktop_config.json）",
  "claude-code": "Claude Code（.mcp.json）",
  codex: "Codex（config.toml）",
  cursor: "Cursor（.cursor/mcp.json）",
};

export const AUDIT_ACTION_LABELS: Record<string, string> = {
  "agents.list": "查看连接列表",
  "agents.create": "新建连接",
  "agents.get": "查看连接",
  "agents.update": "更新连接",
  "agents.revoke": "吊销连接",
  "agents.rotate_token": "轮换 token",
  "session.create": "创建会话",
  "session.delete": "删除会话",
  "session.rename": "会话改名",
  "session.reconfigure": "重配会话",
  "session.reconnect": "重连会话",
  "session.read": "读取输出",
  "session.write": "写入数据",
  "session.signal": "发送信号",
  "lease.status": "查看租约",
  "lease.claim": "申请租约",
  "lease.renew": "续租",
  "lease.release": "释放租约",
  "mcp.tool_call": "MCP 工具调用",
};

export const DEFAULT_TEMPLATE_TARGETS: readonly TemplateTargetEntry[] = TEMPLATE_TARGETS.map((target) => ({
  target,
  transports: [...TEMPLATE_SUPPORTED[target]],
  format: target === "dsh" ? "yaml" : target === "codex" ? "toml" : "json",
  location: "",
}));

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isAgentClient(value: unknown): value is AgentClient {
  return typeof value === "string" && (AGENT_CLIENTS as readonly string[]).includes(value);
}

export function clientLabel(client: string): string {
  return isAgentClient(client) ? CLIENT_LABELS[client] : client || "未知客户端";
}

export function roleLabel(role: string): string {
  return (AGENT_ROLES as readonly string[]).includes(role) ? ROLE_LABELS[role as Role] : role || "未知角色";
}

export function scopeLabel(scope: string): string {
  return (AGENT_SCOPES as readonly string[]).includes(scope) ? SCOPE_LABELS[scope as AgentScope] : scope || "未知范围";
}

export function actionLabel(action: string): string {
  return AUDIT_ACTION_LABELS[action] ?? "";
}

export function templateTargetLabel(target: string): string {
  return (TEMPLATE_TARGETS as readonly string[]).includes(target)
    ? TEMPLATE_TARGET_LABELS[target as TemplateTarget]
    : target;
}

export function clientToTarget(client: string): TemplateTarget {
  return (TEMPLATE_TARGETS as readonly string[]).includes(client) ? (client as TemplateTarget) : "generic";
}

/* ---------------------------------------------------------------- 纯函数：格式化 / 脱敏 / 校验 / 请求体 */

export function formatTime(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "—";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function isoTime(ms: number): string | undefined {
  if (!Number.isFinite(ms)) return undefined;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** 展示用打码值：保留 `ttyhub_ag_` 前缀便于辨认类型，其余不泄露长度与内容。 */
export function maskToken(token: string): string {
  const dots = "•".repeat(12);
  return token.startsWith("ttyhub_ag_") ? `ttyhub_ag_${dots}` : dots;
}

/** 把文本里出现的真实 token 全部替换为打码值；空 token 时原样返回。 */
export function maskText(text: string, token: string | null | undefined): string {
  if (!token) return text;
  return text.split(token).join(maskToken(token));
}

export type UrlResult = { ok: true; url: string } | { ok: false; error: string };

/** §7.2/§7.4：broker 基地址只允许 http/https 的 origin（可以带尾部 /，不能带路径/查询/凭据）。 */
export function normalizeBrokerUrl(raw: string): UrlResult {
  const text = (raw ?? "").trim();
  if (!text) return { ok: false, error: "请填写 broker 基地址，例如 http://192.168.1.10:8848。" };
  if (/\s/.test(text)) return { ok: false, error: "broker 地址不能包含空白字符。" };
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return { ok: false, error: "broker 地址格式无效：需要 http:// 或 https:// 开头，例如 http://192.168.1.10:8848。" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "broker 地址只支持 http:// 或 https://。" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "broker 地址不能包含用户名或密码。" };
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    return { ok: false, error: "broker 地址只填协议、主机和端口（origin），不要带路径，例如 http://192.168.1.10:8848。" };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: "broker 地址不能带查询参数或 # 片段。" };
  }
  return { ok: true, url: parsed.origin };
}

/** 判断 origin 是否为本机回环地址（localhost / 127.* / ::1）：这种地址只在本机可达，远端客户端会连接失败。 */
export function isLoopbackOrigin(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1" || host.startsWith("127.");
  } catch {
    return false;
  }
}

export function validateAgentName(raw: string): { ok: true; name: string } | { ok: false; error: string } {
  const name = (raw ?? "").trim();
  if (name.length < 1) return { ok: false, error: "请填写连接名称。" };
  if (name.length > 64) return { ok: false, error: "连接名称不能超过 64 个字符。" };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return { ok: false, error: "连接名称不能包含控制字符。" };
  return { ok: true, name };
}

export function parseMaxSessions(raw: string | number): { ok: true; value: number } | { ok: false; error: string } {
  const text = String(raw ?? "").trim();
  if (!/^\d+$/.test(text)) return { ok: false, error: "maxSessions 必须是 1–64 的整数。" };
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1 || value > 64) {
    return { ok: false, error: "maxSessions 必须是 1–64 的整数。" };
  }
  return { ok: true, value };
}

/** 把「手动添加」输入拆成候选会话 id：合法项去重保留首次出现，非法项单独返回供提示。 */
export function parseSessionIdTokens(raw: string): { ids: string[]; invalid: string[] } {
  const parts = (raw ?? "")
    .split(/[\s,，;；]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const ids: string[] = [];
  const invalid: string[] = [];
  for (const part of parts) {
    if (!/^[a-z0-9]{1,24}$/i.test(part)) {
      invalid.push(part);
      continue;
    }
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ids.push(part);
  }
  return { ids, invalid };
}

export function normalizeSessionIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = String(raw ?? "").trim();
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(id);
  }
  return out;
}

export function sameSessionIdSet(a: readonly string[], b: readonly string[]): boolean {
  const left = normalizeSessionIds(a).map((id) => id.toLowerCase()).sort();
  const right = normalizeSessionIds(b).map((id) => id.toLowerCase()).sort();
  if (left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

export interface AgentFormState {
  name: string;
  client: string;
  role: string;
  scope: string;
  sessionIds: string[];
  maxSessions: string | number;
}

export type FieldResult<T> = { ok: true; payload: T } | { ok: false; error: string; field?: string };
export type PatchResult =
  | { ok: true; payload: Record<string, unknown>; noChanges: boolean }
  | { ok: false; error: string; field?: string };

function validateSelectedSessionIds(ids: readonly string[]): { ok: true; ids: string[] } | { ok: false; error: string } {
  const normalized = normalizeSessionIds(ids);
  if (normalized.length === 0) {
    return { ok: false, error: "会话范围设为「指定会话（selected）」时，至少选择一个会话或填写一个会话 id。" };
  }
  if (normalized.length > 256) return { ok: false, error: "指定会话最多 256 个。" };
  for (const id of normalized) {
    if (!/^[a-z0-9]{1,24}$/i.test(id)) {
      return { ok: false, error: `会话 id「${id}」格式无效：需为 1–24 位字母或数字。` };
    }
  }
  return { ok: true, ids: normalized };
}

interface ValidatedForm {
  name: string;
  client: AgentClient;
  role: Role;
  scope: AgentScope;
  maxSessions: number;
}

function validateCommonForm(form: AgentFormState): { ok: true; value: ValidatedForm } | { ok: false; error: string; field?: string } {
  const name = validateAgentName(form.name);
  if (!name.ok) return { ok: false, error: name.error, field: "agentsName" };
  if (!isAgentClient(form.client)) {
    return { ok: false, error: "客户端类型无效，请重新选择。", field: "agentsClient" };
  }
  if (!(AGENT_ROLES as readonly string[]).includes(form.role)) {
    return { ok: false, error: "角色无效，请重新选择。", field: "agentsRole" };
  }
  if (!(AGENT_SCOPES as readonly string[]).includes(form.scope)) {
    return { ok: false, error: "会话范围无效，请重新选择。", field: "agentsScope" };
  }
  const max = parseMaxSessions(form.maxSessions);
  if (!max.ok) return { ok: false, error: max.error, field: "agentsMaxSessions" };
  return {
    ok: true,
    value: {
      name: name.name,
      client: form.client,
      role: form.role as Role,
      scope: form.scope as AgentScope,
      maxSessions: max.value,
    },
  };
}

/** POST /api/v1/agents 请求体：只包含契约冻结字段；sessionIds 仅在 selected 时提交。 */
export function buildCreateAgentPayload(form: AgentFormState): FieldResult<Record<string, unknown>> {
  const common = validateCommonForm(form);
  if (!common.ok) return common;
  const { name, client, role, scope, maxSessions } = common.value;
  const payload: Record<string, unknown> = {
    name,
    client,
    role,
    scope,
    limits: { maxSessions },
  };
  if (scope === "selected") {
    const ids = validateSelectedSessionIds(form.sessionIds);
    if (!ids.ok) return { ok: false, error: ids.error, field: "agentsSessionAdd" };
    payload.sessionIds = ids.ids;
  }
  return { ok: true, payload };
}

/**
 * PATCH /api/v1/agents/:id 请求体：只提交真正变化的字段。
 * - scope 由 all/owned 改为 selected 时必须带非空 sessionIds；
 * - scope 改为 all/owned 时不提交 sessionIds（服务端自动清空）；
 * - limits 只含 maxSessions（服务端与当前值合并）。
 */
export function buildPatchAgentPayload(original: AgentView, form: AgentFormState): PatchResult {
  const common = validateCommonForm(form);
  if (!common.ok) return common;
  const { name, client, role, scope, maxSessions } = common.value;
  const payload: Record<string, unknown> = {};

  if (name !== original.name) payload.name = name;
  if (client !== original.client) payload.client = client;
  if (role !== original.role) payload.role = role;

  if (scope === "selected") {
    const ids = validateSelectedSessionIds(form.sessionIds);
    if (!ids.ok) return { ok: false, error: ids.error, field: "agentsSessionAdd" };
    if (scope !== original.scope) {
      payload.scope = scope;
      payload.sessionIds = ids.ids;
    } else if (!sameSessionIdSet(ids.ids, original.sessionIds)) {
      payload.sessionIds = ids.ids;
    }
  } else if (scope !== original.scope) {
    payload.scope = scope;
  }

  if (maxSessions !== original.limits.maxSessions) {
    payload.limits = { maxSessions };
  }
  return { ok: true, payload, noChanges: Object.keys(payload).length === 0 };
}

export type TemplateUrlMode = "current" | "custom";

export interface TemplateFormState {
  target: string;
  transport: string;
  transportsForTarget: readonly string[];
  urlMode: TemplateUrlMode;
  currentOrigin: string;
  customUrl: string;
  /** 后端目录探测到的当前设备局域网基地址（如 http://192.168.1.33:8848）；自定义输入留空时默认使用它。 */
  lanUrl?: string | null;
  /** 后端无法提供局域网地址时的原因（如仅监听回环/未检测到可用网卡）。 */
  lanReason?: string;
  serverName: string;
  sessionId: string;
  includeToken: boolean;
  token: string | null;
}

/** 解析模板实际使用的 broker 基地址：当前访问地址 / 手填自定义地址 / 局域网模式留空时自动用当前设备 IP。 */
export function resolveTemplateBrokerUrl(
  form: Pick<TemplateFormState, "urlMode" | "currentOrigin" | "customUrl" | "lanUrl" | "lanReason">,
): UrlResult {
  if (form.urlMode === "current") return normalizeBrokerUrl(form.currentOrigin);
  const typed = (form.customUrl ?? "").trim();
  if (typed) return normalizeBrokerUrl(typed);
  const auto = (form.lanUrl ?? "").trim();
  if (auto) return normalizeBrokerUrl(auto);
  const reason = (form.lanReason ?? "").trim();
  if (reason) {
    return {
      ok: false,
      error: `留空需要自动使用当前设备的局域网地址，但无法自动识别：${reason}。请手动填写远端客户端可达的 broker 地址（例如 http://192.168.1.10:8848）。`,
    };
  }
  return {
    ok: false,
    error: "留空需要自动使用当前设备的局域网地址，但未获取到 broker 的可用局域网地址；请手动填写远端客户端可达的 broker 地址（例如 http://192.168.1.10:8848）。",
  };
}

/** POST /api/v1/mcp/templates 请求体。includeToken=false 时绝不发送 token 字段。 */
export function buildTemplatePayload(form: TemplateFormState): FieldResult<Record<string, unknown>> {
  if (!(TEMPLATE_TARGETS as readonly string[]).includes(form.target)) {
    return { ok: false, error: "不支持的目标客户端。" };
  }
  const target = form.target as TemplateTarget;
  if (form.transport !== "stdio" && form.transport !== "http") {
    return { ok: false, error: "传输方式无效。" };
  }
  const transport = form.transport as TemplateTransport;
  if (!form.transportsForTarget.includes(transport)) {
    return {
      ok: false,
      error: `${templateTargetLabel(target)} 不支持 ${transport === "http" ? "Streamable HTTP" : "stdio"} 传输。`,
    };
  }
  const url = resolveTemplateBrokerUrl(form);
  if (!url.ok) return { ok: false, error: url.error, field: form.urlMode === "custom" ? "agentsTplUrl" : undefined };

  const payload: Record<string, unknown> = { target, transport, url: url.url };
  const serverName = (form.serverName ?? "").trim();
  if (serverName) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(serverName)) {
      return { ok: false, error: "serverName 需以字母或数字开头，仅含字母、数字、-、_，最长 32 个字符。", field: "agentsTplServerName" };
    }
    payload.serverName = serverName;
  }
  if (transport === "stdio") {
    const sessionId = (form.sessionId ?? "").trim();
    if (sessionId) {
      if (!/^[a-z0-9]{1,24}$/i.test(sessionId)) {
        return { ok: false, error: "会话 id 需为 1–24 位字母或数字。", field: "agentsTplSession" };
      }
      payload.sessionId = sessionId;
    }
  }
  if (form.includeToken) {
    const token = form.token ?? "";
    if (!token || token.length > 512 || /[\s\u0000-\u001f\u007f]/.test(token)) {
      return { ok: false, error: "当前内存中的一次性 token 无效，无法生成含真实 token 的模板。" };
    }
    payload.includeToken = true;
    payload.token = token;
  }
  return { ok: true, payload };
}

export interface AuditFilters {
  ok: string;
  role: string;
  action: string;
  actor: string;
  sessionId: string;
  limit: number;
}

export function buildAuditQuery(filters: AuditFilters, cursor?: string | null): string {
  const params = new URLSearchParams();
  params.set("limit", String(filters.limit));
  if (filters.ok === "true" || filters.ok === "false") params.set("ok", filters.ok);
  if (filters.role === "operator" || filters.role === "agent" || filters.role === "viewer") params.set("role", filters.role);
  if (filters.action) params.set("action", filters.action);
  const actor = filters.actor.trim();
  if (actor) params.set("actor", actor);
  const sessionId = filters.sessionId.trim();
  if (sessionId) params.set("sessionId", sessionId);
  if (cursor) params.set("cursor", cursor);
  return params.toString();
}

/* ---------------------------------------------------------------- 错误模型与中文提示 */

export class AgentsApiError extends Error {
  status: number;
  code: string;
  detail: unknown;

  constructor(status: number, code: string, message: string, detail?: unknown) {
    super(message);
    this.name = "AgentsApiError";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export type ErrorContext = "agents" | "audit" | "templates" | "generic";

/** 把契约错误码映射为可操作的中文提示；保留服务端 message 作为补充，不吞掉越权错误。 */
export function describeError(err: unknown, context: ErrorContext = "generic", role = ""): string {
  if (err instanceof AgentsApiError) {
    const server = err.message && err.message !== err.code ? err.message : "";
    const suffix = server ? `（服务端说明：${server}）` : "";
    switch (err.code) {
      case "FORBIDDEN":
        if (context === "audit") {
          return `无权限查看审计记录（FORBIDDEN）：审计仅 operator 可用${role ? `，当前登录身份为 ${role}` : ""}。`;
        }
        if (context === "templates") {
          return `当前身份无权生成含真实 token 的模板（FORBIDDEN）：需要 operator 权限。`;
        }
        return `无权执行此操作（FORBIDDEN）：智能体连接管理仅 operator 可用${role ? `，当前登录身份为 ${role}` : ""}。`;
      case "AGENT_NAME_CONFLICT":
        return `名称冲突（AGENT_NAME_CONFLICT）：已有同名连接；名称不区分大小写，已吊销的连接也占用名称。${suffix}`;
      case "AGENT_INACTIVE":
        return "该连接已吊销（AGENT_INACTIVE），不能编辑或轮换 token；如需恢复接入请新建连接。";
      case "AGENT_NOT_FOUND":
        return "连接不存在（AGENT_NOT_FOUND），可能已被移除；请刷新列表后重试。";
      case "BAD_REQUEST":
        return `请求参数无效（400 BAD_REQUEST）：${server || "请检查填写内容。"}`;
      case "UNAUTHORIZED":
      case "AGENT_REVOKED":
        return err.status === 401 ? `登录或凭据已失效（${err.code}），请重新登录后再试。` : `认证失败（${err.code}）。`;
      default:
        break;
    }
    if (err.status === 0 || err.code === "NETWORK") {
      return "无法连接到 broker 服务，请检查服务是否正在运行后重试。";
    }
    if (err.status === 403) {
      return `无权限（FORBIDDEN）${role ? `：当前登录身份为 ${role}` : ""}。${suffix}`;
    }
    if (err.status === 404) {
      return `请求的资源不存在（404）${server ? `：${server}` : ""}。`;
    }
    if (err.status >= 500) {
      return `服务端内部错误（HTTP ${err.status}）${server ? `：${server}` : ""}，请稍后重试。`;
    }
    return `请求失败（HTTP ${err.status}${err.code ? ` ${err.code}` : ""}）${server ? `：${server}` : ""}。`;
  }
  if (err instanceof TypeError) {
    return "无法连接到 broker 服务，请检查服务是否正在运行后重试。";
  }
  if (err instanceof Error && err.message) return err.message;
  return "发生未知错误，请重试。";
}

/* ---------------------------------------------------------------- 响应归一化（只取契约字段） */

function toFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function toAgentView(raw: unknown): AgentView | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.name !== "string") return null;
  const limitsRaw = isRecord(raw.limits) ? raw.limits.maxSessions : undefined;
  const maxSessions = typeof limitsRaw === "number" && Number.isFinite(limitsRaw) ? limitsRaw : 8;
  const client: AgentClient = isAgentClient(raw.client) ? raw.client : "generic";
  const role: Role = typeof raw.role === "string" && (AGENT_ROLES as readonly string[]).includes(raw.role) ? (raw.role as Role) : "agent";
  const scope: AgentScope =
    typeof raw.scope === "string" && (AGENT_SCOPES as readonly string[]).includes(raw.scope) ? (raw.scope as AgentScope) : "owned";
  const sessionIds = Array.isArray(raw.sessionIds) ? raw.sessionIds.filter((id): id is string => typeof id === "string") : [];
  const revokedAt = toFiniteNumber(raw.revokedAt);
  const lastUsedAt = toFiniteNumber(raw.lastUsedAt);
  return {
    id: raw.id,
    name: raw.name,
    client,
    role,
    scope,
    sessionIds,
    limits: { maxSessions },
    createdAt: toFiniteNumber(raw.createdAt) ?? 0,
    updatedAt: toFiniteNumber(raw.updatedAt) ?? 0,
    lastUsedAt,
    revokedAt,
    status: raw.status === "revoked" || revokedAt !== null ? "revoked" : "active",
    activeSessions: toFiniteNumber(raw.activeSessions) ?? 0,
  };
}

function toRenderedTemplate(raw: unknown): RenderedTemplate | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.content !== "string") return null;
  if (raw.transport !== "stdio" && raw.transport !== "http") return null;
  if (!(TEMPLATE_TARGETS as readonly string[]).includes(String(raw.target))) return null;
  if (raw.format !== "json" && raw.format !== "yaml" && raw.format !== "toml") return null;
  let env: Record<string, string> | undefined;
  if (isRecord(raw.env)) {
    const entries = Object.entries(raw.env).filter((entry): entry is [string, string] => typeof entry[1] === "string");
    if (entries.length > 0) env = Object.fromEntries(entries);
  }
  return {
    target: raw.target as TemplateTarget,
    transport: raw.transport,
    format: raw.format,
    location: typeof raw.location === "string" ? raw.location : "",
    content: raw.content,
    includesToken: raw.includesToken === true,
    env,
    notes: Array.isArray(raw.notes) ? raw.notes.filter((note): note is string => typeof note === "string") : [],
  };
}

const AUDIT_ROLES: readonly Role[] = ["operator", "agent", "viewer"];
const AUDIT_VIAS: readonly AuditVia[] = ["bearer", "cookie", "none"];

export function toAuditRecord(raw: unknown): AuditRecord | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || typeof raw.action !== "string") return null;
  const ts = toFiniteNumber(raw.ts);
  if (ts === null) return null;
  const role = typeof raw.role === "string" && (AUDIT_ROLES as readonly string[]).includes(raw.role) ? (raw.role as Role) : null;
  const via: AuditVia = typeof raw.via === "string" && (AUDIT_VIAS as readonly string[]).includes(raw.via) ? (raw.via as AuditVia) : "none";
  return {
    id: raw.id,
    ts,
    actor: typeof raw.actor === "string" ? raw.actor : null,
    role,
    via,
    connectionId: typeof raw.connectionId === "string" ? raw.connectionId : null,
    connectionName: typeof raw.connectionName === "string" ? raw.connectionName : null,
    action: raw.action,
    sessionId: typeof raw.sessionId === "string" ? raw.sessionId : null,
    method: typeof raw.method === "string" ? raw.method : null,
    path: typeof raw.path === "string" ? raw.path : null,
    status: toFiniteNumber(raw.status),
    ok: raw.ok === true,
    errorCode: typeof raw.errorCode === "string" ? raw.errorCode : null,
    detail: raw.detail === undefined ? null : raw.detail,
  };
}

function toRenderedDirectory(raw: unknown): TemplateDirectory | null {
  if (!isRecord(raw) || !Array.isArray(raw.targets)) return null;
  const targets: TemplateTargetEntry[] = [];
  for (const item of raw.targets) {
    if (!isRecord(item) || !isAgentClient(item.target)) continue;
    const target = item.target;
    const allowed = TEMPLATE_SUPPORTED[target];
    const transports = Array.isArray(item.transports)
      ? item.transports.filter(
          (transport): transport is TemplateTransport =>
            (transport === "stdio" || transport === "http") && (allowed as readonly string[]).includes(transport),
        )
      : [];
    if (transports.length === 0) continue;
    const format: TemplateFormat = item.format === "yaml" || item.format === "toml" || item.format === "json" ? item.format : target === "dsh" ? "yaml" : target === "codex" ? "toml" : "json";
    targets.push({
      target,
      transports,
      format,
      location: typeof item.location === "string" ? item.location : "",
    });
  }
  if (targets.length === 0) return null;
  let lan: TemplateLanInfo | undefined;
  const network = isRecord(raw.network) ? raw.network : null;
  const lanRaw = network && isRecord(network.lan) ? network.lan : null;
  if (lanRaw) {
    const addresses = Array.isArray(lanRaw.addresses) ? lanRaw.addresses.filter((item): item is string => typeof item === "string") : [];
    if (lanRaw.available === true && typeof lanRaw.url === "string" && lanRaw.url) {
      lan = { available: true, url: lanRaw.url, addresses };
    } else {
      lan = {
        available: false,
        url: null,
        addresses,
        reason: typeof lanRaw.reason === "string" && lanRaw.reason ? lanRaw.reason : "未检测到可用的局域网 IPv4 地址",
      };
    }
  }
  return {
    targets,
    tokenPlaceholder: typeof raw.tokenPlaceholder === "string" && raw.tokenPlaceholder ? raw.tokenPlaceholder : TEMPLATE_TOKEN_PLACEHOLDER,
    tokenEnvVar: typeof raw.tokenEnvVar === "string" && raw.tokenEnvVar ? raw.tokenEnvVar : DEFAULT_TOKEN_ENV_VAR,
    ...(lan ? { lan } : {}),
  };
}

/* ---------------------------------------------------------------- 面板控制器 */

type TabId = "connections" | "templates" | "audit";
type MessageKind = "" | "ok" | "err";

interface RevealState {
  token: string;
  agent: AgentView;
  created: boolean;
  target: TemplateTarget;
  config: RenderedTemplate | null;
  configLoading: boolean;
  configError: string;
  configSeq: number;
}

interface Capabilities {
  manageAgents: boolean;
  readAudit: boolean;
  renderRealTokenTemplates: boolean;
}

interface TemplateState {
  directory: TemplateDirectory | null;
  dirLoading: boolean;
  dirError: string;
  target: TemplateTarget;
  transport: TemplateTransport;
  /** 用户是否手动点选过传输方式；未手选时，支持 HTTP 的客户端默认使用 Streamable HTTP（远端无需 Node/CLI Server）。 */
  transportChosen: boolean;
  urlMode: TemplateUrlMode;
  /** 用户是否已经手动点选过地址来源；否则在回环页面打开且局域网可用时自动切到局域网（留空即用当前设备 IP）。 */
  urlModeChosen: boolean;
  customUrl: string;
  serverName: string;
  sessionId: string;
  pendingTarget: TemplateTarget | null;
  templates: RenderedTemplate[] | null;
  tokenUsed: string | null;
  loading: boolean;
  error: string;
  showSecrets: boolean;
  msg: string;
  msgKind: MessageKind;
  seq: number;
}

interface AuditState {
  records: AuditRecord[];
  next: string | null;
  loaded: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string;
  moreError: string;
  seq: number;
  filters: AuditFilters;
}

function defaultAuditFilters(): AuditFilters {
  return { ok: "", role: "", action: "", actor: "", sessionId: "", limit: 100 };
}

export function mountAgentsPanel(deps: AgentsPanelDeps): AgentsPanelController {
  const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const input = (id: string) => byId<HTMLInputElement>(id);
  const select = (id: string) => byId<HTMLSelectElement>(id);
  const button = (id: string) => byId<HTMLButtonElement>(id);

  let dialogOpen = false;
  let isMounted = false;
  let mutationSeq = 0;
  let capsSeq = 0;
  let capsLoading = false;
  let capsLoaded = false;
  let capsNotice = "";
  let role = "";
  let caps: Capabilities = { manageAgents: false, readAudit: false, renderRealTokenTemplates: false };
  let activeTab: TabId = "connections";

  let agents: AgentView[] = [];
  let includeRevoked = false;
  let listLoaded = false;
  let listLoading = false;
  let listError = "";
  let listSeq = 0;
  let listMsg: { text: string; kind: "ok" | "err" } | null = null;
  let rowBusy = false;

  let formMode: "create" | "edit" | null = null;
  let editing: AgentView | null = null;
  let submitting = false;
  let formSelectedIds: string[] = [];
  let formError = "";
  let sessionHint = "";
  let sessionHintKind: MessageKind = "";

  let reveal: RevealState | null = null;
  let tokenMsg = "";
  let tokenMsgKind: MessageKind = "";

  let tplContextAgent: AgentView | null = null;
  let tpl: TemplateState = freshTemplateState();
  let dirPromise: Promise<void> | null = null;
  let dirSeq = 0;

  let audit: AuditState = freshAuditState();
  let confirmResolve: ((value: boolean) => void) | null = null;

  function freshTemplateState(): TemplateState {
    return {
      directory: null,
      dirLoading: false,
      dirError: "",
      target: "generic",
      transport: "http",
      transportChosen: false,
      urlMode: "current",
      urlModeChosen: false,
      customUrl: "",
      serverName: "",
      sessionId: "",
      pendingTarget: null,
      templates: null,
      tokenUsed: null,
      loading: false,
      error: "",
      showSecrets: false,
      msg: "",
      msgKind: "",
      seq: 0,
    };
  }

  function freshAuditState(): AuditState {
    return {
      records: [],
      next: null,
      loaded: false,
      loading: false,
      loadingMore: false,
      error: "",
      moreError: "",
      seq: 0,
      filters: defaultAuditFilters(),
    };
  }

  /* ------------------------------------------------------------ 网络请求 */

  async function request<T>(path: string, init: { method?: string; body?: string } = {}): Promise<T> {
    const headers: Record<string, string> = { "x-csrf-token": deps.getCsrf() };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    let res: Response;
    try {
      res = await fetch(path, {
        method: init.method ?? "GET",
        headers,
        body: init.body,
        credentials: "same-origin",
        cache: "no-store",
      });
    } catch {
      throw new AgentsApiError(0, "NETWORK", "无法连接到 broker 服务");
    }
    let payload: unknown = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
    if (!res.ok) {
      const code = isRecord(payload) && typeof payload.code === "string" ? payload.code : "";
      const message = isRecord(payload) && typeof payload.message === "string" ? payload.message : "";
      const detail = isRecord(payload) ? payload.detail : undefined;
      throw new AgentsApiError(res.status, code, message || `HTTP ${res.status}`, detail);
    }
    if (payload === null) throw new Error("服务返回了无法解析的数据，请重试。");
    return payload as T;
  }

  /* ------------------------------------------------------------ 小型 DOM 工具 */

  function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function setMsgBox(node: HTMLElement, text: string, kind: "ok" | "err") {
    node.textContent = text;
    node.dataset.kind = kind;
  }

  function setErrorBox(node: HTMLElement, message: string, retry?: () => void) {
    node.replaceChildren();
    if (!message) {
      node.hidden = true;
      return;
    }
    const text = el("span", "agents-err-box-text", message);
    node.appendChild(text);
    if (retry) {
      const retryBtn = el("button", "ghost small", "重试");
      retryBtn.type = "button";
      retryBtn.addEventListener("click", retry);
      node.appendChild(retryBtn);
    }
    node.hidden = false;
  }

  function setState(node: HTMLElement, opts: { title?: string; desc?: string; actionLabel?: string; onAction?: () => void; text?: string } | null) {
    node.replaceChildren();
    if (!opts) {
      node.hidden = true;
      return;
    }
    if (opts.title) node.appendChild(el("span", "agents-state-title", opts.title));
    if (opts.desc) node.appendChild(el("span", "agents-state-desc", opts.desc));
    if (opts.text) node.appendChild(el("span", "agents-state-text", opts.text));
    if (opts.actionLabel && opts.onAction) {
      const btn = el("button", "ghost small", opts.actionLabel);
      btn.type = "button";
      btn.addEventListener("click", opts.onAction);
      node.appendChild(btn);
    }
    node.hidden = false;
  }

  function syncSelectValue(id: string) {
    const node = document.getElementById(id);
    if (node instanceof HTMLSelectElement) deps.syncSelect(node);
  }

  /* ------------------------------------------------------------ 确认弹窗 */

  function finishConfirm(value: boolean) {
    const resolve = confirmResolve;
    confirmResolve = null;
    if (deps.confirmDialog.open) deps.confirmDialog.close();
    resolve?.(value);
  }

  function confirmAction(opts: {
    title: string;
    text: string;
    note?: string;
    confirmLabel: string;
    danger?: boolean;
  }): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (confirmResolve) finishConfirm(false);
      if (!deps.confirmDialog.open) {
        confirmResolve = resolve;
        byId("agentsConfirmTitle").textContent = opts.title;
        byId("agentsConfirmText").textContent = opts.text;
        const note = byId("agentsConfirmNote");
        note.hidden = !opts.note;
        note.textContent = opts.note ?? "";
        const ok = button("agentsConfirmOk");
        ok.textContent = opts.confirmLabel;
        ok.className = opts.danger ? "ghost agents-danger" : "primary";
        deps.closeSelects();
        openWindowTab(deps.confirmDialog);
        // 破坏性操作默认把焦点放在「取消」，避免回车误触。
        button("agentsConfirmCancel").focus({ preventScroll: true });
      } else {
        resolve(false);
      }
    });
  }

  /* ------------------------------------------------------------ 敏感状态清理 */

  function invalidateTemplateData(): void {
    tpl.seq += 1;
    tpl.loading = false;
    tpl.templates = null;
    tpl.tokenUsed = null;
    tpl.error = "";
    tpl.showSecrets = false;
    tpl.msg = "";
    tpl.msgKind = "";
    // 立即清掉已渲染的模板 DOM（可能含真实 token 或环境变量），不要等下一次切页。
    renderTemplates();
  }

  function activeTemplateToken(): string | null {
    if (!caps.renderRealTokenTemplates || !reveal) return null;
    if (reveal.agent.status !== "active") return null;
    if (tplContextAgent && tplContextAgent.id !== reveal.agent.id) return null;
    return reveal.token;
  }

  function clearReveal(reloadTemplates: boolean): void {
    if (!reveal) return;
    reveal = null;
    tokenMsg = "";
    tokenMsgKind = "";
    renderTokenPanel();
    invalidateTemplateData();
    if (reloadTemplates && dialogOpen && activeTab === "templates" && tpl.directory && !tpl.dirError) {
      void loadTemplates();
    } else {
      renderTemplates();
    }
  }

  function purgeSensitive(): void {
    reveal = null;
    tokenMsg = "";
    tokenMsgKind = "";
    renderTokenPanel();
    tplContextAgent = null;
    invalidateTemplateData();
    tpl.seq += 1;
    // 面板关闭后不在隐藏 DOM 里保留任何模板正文/环境变量/元信息。
    const code = document.getElementById("agentsTplContent");
    if (code) {
      code.textContent = "";
      delete code.dataset.masked;
    }
    const envCode = document.getElementById("agentsTplEnv");
    if (envCode) {
      envCode.textContent = "";
      delete envCode.dataset.masked;
    }
    const envWrap = document.getElementById("agentsTplEnvWrap");
    if (envWrap) envWrap.hidden = true;
    const notes = document.getElementById("agentsTplNotes");
    if (notes) notes.replaceChildren();
    const notesWrap = document.getElementById("agentsTplNotesWrap");
    if (notesWrap) notesWrap.hidden = true;
    const meta = document.getElementById("agentsTplMeta");
    if (meta) meta.replaceChildren();
    const status = document.getElementById("agentsTplStatus");
    if (status) {
      status.textContent = "";
      delete status.dataset.ok;
    }
    const toggle = document.getElementById("agentsTplToggle");
    if (toggle instanceof HTMLButtonElement) toggle.hidden = true;
  }

  /* ------------------------------------------------------------ 角色与能力 */

  async function loadCapabilities(): Promise<void> {
    const seq = ++capsSeq;
    const baseRole = deps.getRole();
    let nextRole = baseRole;
    let nextCaps: Capabilities = {
      manageAgents: baseRole === "operator",
      readAudit: baseRole === "operator",
      renderRealTokenTemplates: baseRole === "operator",
    };
    capsNotice = "";
    try {
      const who = await request<Record<string, unknown>>("/api/v1/whoami");
      if (seq !== capsSeq || !dialogOpen) return;
      if (typeof who.role === "string" && who.role) nextRole = who.role;
      const rawCaps = isRecord(who.capabilities) ? who.capabilities : null;
      if (rawCaps) {
        nextCaps = {
          manageAgents: typeof rawCaps.manageAgents === "boolean" ? rawCaps.manageAgents : nextRole === "operator",
          readAudit: typeof rawCaps.readAudit === "boolean" ? rawCaps.readAudit : nextRole === "operator",
          renderRealTokenTemplates:
            typeof rawCaps.renderRealTokenTemplates === "boolean" ? rawCaps.renderRealTokenTemplates : nextRole === "operator",
        };
      } else {
        const isOp = nextRole === "operator";
        nextCaps = { manageAgents: isOp, readAudit: isOp, renderRealTokenTemplates: isOp };
      }
    } catch (err) {
      if (seq !== capsSeq || !dialogOpen) return;
      if (err instanceof AgentsApiError && err.status === 401) {
        nextRole = baseRole;
        nextCaps = { manageAgents: false, readAudit: false, renderRealTokenTemplates: false };
        capsNotice = "登录状态已失效（401），请重新登录后再管理智能体接入。";
      } else {
        // 旧服务或临时网络错误：whoami 不可用时按登录角色回退，后续接口仍会给出准确的 403。
        const isOp = baseRole === "operator";
        nextRole = baseRole;
        nextCaps = { manageAgents: isOp, readAudit: isOp, renderRealTokenTemplates: isOp };
      }
    }
    if (seq !== capsSeq || !dialogOpen) return;
    role = nextRole;
    caps = nextCaps;
    capsLoading = false;
    capsLoaded = true;
    applyRoleUi();
    if (caps.manageAgents) {
      void loadAgents();
    } else {
      renderConnections();
      renderTemplates();
    }
  }

  function applyRoleUi(): void {
    const notice = byId("agentsNotice");
    let text = capsNotice;
    if (!text) {
      if (!capsLoaded) {
        text = "";
      } else if (!caps.manageAgents || !caps.readAudit || !caps.renderRealTokenTemplates) {
        if (role === "operator" && !caps.manageAgents && !caps.readAudit) {
          text = "当前身份缺少连接管理与审计权限，仅可使用占位符接入模板。";
        } else {
          text = `当前登录身份为 ${role || "未知"}，仅可查看与复制占位符接入模板；连接管理与审计日志需要 operator 权限。`;
        }
      }
    }
    notice.textContent = text;
    notice.hidden = !text;

    const auditTab = button("agentsTabAudit");
    auditTab.hidden = !caps.readAudit;
    auditTab.disabled = !caps.readAudit;
    auditTab.tabIndex = activeTab === "audit" && caps.readAudit ? 0 : -1;
    if (activeTab === "audit" && !caps.readAudit) {
      activeTab = "connections";
    }
    const showManage = capsLoaded && caps.manageAgents;
    button("agentsNew").hidden = !showManage;
    button("agentsRefresh").hidden = !showManage;
    byId("agentsRevokedWrap").hidden = !showManage;
    const count = byId("agentsTabCount");
    count.hidden = !(showManage && listLoaded);
    if (!showManage && formMode) closeFormState();
    syncTabs();
  }

  function syncTabs(): void {
    const tabs: TabId[] = ["connections", "templates", "audit"];
    for (const tab of tabs) {
      const tabBtn = button(tabButtonId(tab));
      const pane = byId(paneId(tab));
      const available = tab !== "audit" || (capsLoaded && caps.readAudit);
      const selected = tab === activeTab && available;
      tabBtn.setAttribute("aria-selected", String(selected));
      tabBtn.tabIndex = selected ? 0 : -1;
      pane.hidden = !selected;
    }
  }

  function tabButtonId(tab: TabId): string {
    return tab === "connections" ? "agentsTabConnections" : tab === "templates" ? "agentsTabTemplates" : "agentsTabAudit";
  }

  function paneId(tab: TabId): string {
    return tab === "connections" ? "agentsPaneConnections" : tab === "templates" ? "agentsPaneTemplates" : "agentsPaneAudit";
  }

  function availableTabs(): TabId[] {
    const tabs: TabId[] = ["connections", "templates"];
    if (caps.readAudit) tabs.push("audit");
    return tabs;
  }

  /* ------------------------------------------------------------ 连接列表 */

  async function loadAgents(): Promise<void> {
    if (!caps.manageAgents || !dialogOpen) {
      renderConnections();
      return;
    }
    const seq = ++listSeq;
    listLoading = true;
    listError = "";
    renderConnections();
    try {
      const data = await request<{ agents?: unknown }>(`/api/v1/agents?includeRevoked=${includeRevoked ? "true" : "false"}`);
      if (seq !== listSeq || !dialogOpen) return;
      if (!isRecord(data) || !Array.isArray(data.agents)) throw new Error("服务返回的连接列表格式异常，请重试。");
      const next: AgentView[] = [];
      for (const raw of data.agents) {
        const view = toAgentView(raw);
        if (view) next.push(view);
      }
      agents = next;
      listLoaded = true;
      listLoading = false;
      listError = "";
      // 已显示的一次性 token 对应连接若已不在当前结果中（例如已在别处吊销），不猜测状态，仅保留至用户操作。
      renderConnections();
    } catch (err) {
      if (seq !== listSeq || !dialogOpen) return;
      listLoading = false;
      listError = describeError(err, "agents", role);
      if (!listLoaded) agents = [];
      renderConnections();
    }
  }

  function renderConnections(): void {
    const summary = byId("agentsListSummary");
    const stateBox = byId("agentsListState");
    const errBox = byId("agentsListErr");
    const list = byId("agentsList");
    const msgBox = byId("agentsListMsg");
    const form = byId("agentsForm") as HTMLFormElement;
    const count = byId("agentsTabCount");

    if (listMsg) {
      setMsgBox(msgBox, listMsg.text, listMsg.kind);
      msgBox.hidden = false;
    } else {
      msgBox.hidden = true;
      msgBox.textContent = "";
    }

    form.hidden = formMode === null;
    if (formMode) syncFormChrome();

    if (!capsLoaded) {
      summary.textContent = capsLoading ? "正在读取身份与权限…" : "";
      setErrorBox(errBox, "");
      setState(stateBox, capsLoading ? { text: "正在读取身份与权限…" } : null);
      list.replaceChildren();
      list.setAttribute("aria-busy", "false");
      count.hidden = true;
      return;
    }

    if (!caps.manageAgents) {
      summary.textContent = "";
      setErrorBox(errBox, "");
      list.replaceChildren();
      list.setAttribute("aria-busy", "false");
      count.hidden = true;
      setState(stateBox, capsNotice ? { text: capsNotice } : {
        title: "连接管理仅 operator 可用",
        desc: `当前登录身份为 ${role || "未知"}。你可以切换到「接入模板」复制占位符配置；真实 token 只在 operator 新建或轮换连接后一次性显示。`,
        actionLabel: "去查看接入模板",
        onAction: () => activateTab("templates", true),
      });
      return;
    }

    count.hidden = !listLoaded;
    count.textContent = listLoaded ? String(agents.length) : "";
    if (listLoading && listLoaded) summary.textContent = `正在刷新连接列表…（当前 ${agents.length} 个）`;
    else if (listLoading) summary.textContent = "正在加载连接列表…";
    else if (listError && !listLoaded) summary.textContent = "连接列表加载失败";
    else if (listLoaded) {
      summary.textContent = includeRevoked
        ? `共 ${agents.length} 个连接（含已吊销）`
        : `共 ${agents.length} 个有效连接${agents.length > 0 ? "（已吊销的已隐藏）" : ""}`;
    } else summary.textContent = "";

    list.setAttribute("aria-busy", String(listLoading));
    setErrorBox(errBox, listError, () => void loadAgents());

    if (!listLoaded && listLoading) {
      setState(stateBox, { text: "正在加载连接列表…" });
      list.replaceChildren();
      return;
    }
    if (listError && !listLoaded) {
      setState(stateBox, null);
      list.replaceChildren();
      return;
    }
    if (listLoaded && agents.length === 0) {
      setState(
        stateBox,
        includeRevoked
          ? {
              title: "还没有智能体连接",
              desc: "新建一个连接，为它签发独立 token，并直接复制各客户端的接入配置；已吊销的连接也会保留在这里。",
              actionLabel: "新建连接",
              onAction: () => openForm("create"),
            }
          : {
              title: "还没有有效的智能体连接",
              desc: "新建一个连接，为它签发独立 token，并直接复制各客户端的接入配置。已吊销的连接默认隐藏，可勾选「显示已吊销」查看。",
              actionLabel: "新建连接",
              onAction: () => openForm("create"),
            },
      );
      list.replaceChildren();
      return;
    }
    if (!listLoaded) {
      setState(stateBox, null);
      list.replaceChildren();
      return;
    }
    setState(stateBox, null);
    const frag = document.createDocumentFragment();
    for (const agent of agents) frag.appendChild(renderAgentCard(agent));
    list.replaceChildren(frag);
  }

  function renderAgentCard(agent: AgentView): HTMLElement {
    const card = el("article", "agent-card");
    card.setAttribute("role", "listitem");
    card.dataset.agentId = agent.id;
    card.dataset.status = agent.status;

    const head = el("div", "agent-card-head");
    const identity = el("div", "agent-identity");
    const name = el("h3", "agent-name", agent.name);
    const idEl = el("code", "agent-id", agent.id);
    idEl.title = "连接 id";
    identity.append(name, idEl);

    const chips = el("div", "agent-chips");
    const statusChip = el("span", "agent-chip", agent.status === "active" ? "有效" : "已吊销");
    statusChip.dataset.tone = agent.status === "active" ? "ok" : "danger";
    const roleChip = el("span", "agent-chip", roleLabel(agent.role));
    roleChip.title = `角色 role=${agent.role}`;
    if (agent.role === "operator") roleChip.dataset.tone = "warn";
    const clientChip = el("span", "agent-chip", `${clientLabel(agent.client)}（${agent.client}）`);
    clientChip.title = `客户端类型 client=${agent.client}`;
    chips.append(statusChip, roleChip, clientChip);
    head.append(identity, chips);
    card.appendChild(head);

    const meta = el("dl", "agent-meta");
    const addMeta = (label: string, value: string, tone?: string) => {
      const item = el("div", "agent-meta-item");
      if (tone) item.dataset.tone = tone;
      item.append(el("dt", undefined, label), el("dd", undefined, value));
      meta.appendChild(item);
    };
    addMeta("会话范围", scopeLabel(agent.scope));
    addMeta("会话配额", `进行中 ${agent.activeSessions} / 上限 ${agent.limits.maxSessions}`);
    addMeta("最后使用", agent.lastUsedAt === null ? "从未使用" : formatTime(agent.lastUsedAt));
    addMeta("创建时间", formatTime(agent.createdAt));
    addMeta("更新时间", formatTime(agent.updatedAt));
    if (agent.revokedAt !== null) addMeta("吊销时间", formatTime(agent.revokedAt), "danger");
    card.appendChild(meta);

    if (agent.scope === "selected") {
      const details = el("details", "agent-scope-list");
      const summary = el("summary", undefined, `指定会话（${agent.sessionIds.length} 个）`);
      details.appendChild(summary);
      const chipsWrap = el("div", "agent-scope-chips");
      if (agent.sessionIds.length === 0) {
        chipsWrap.appendChild(el("span", "agent-scope-chip", "未指定会话"));
      } else {
        for (const id of agent.sessionIds) chipsWrap.appendChild(el("code", "agent-scope-chip", id));
      }
      details.appendChild(chipsWrap);
      card.appendChild(details);
    }

    if (caps.manageAgents) {
      const actions = el("div", "agent-actions");
      if (agent.status === "active") {
        const actionBtn = (label: string, action: string, cls = "ghost small") => {
          const btn = el("button", cls, label);
          btn.type = "button";
          btn.dataset.agentAction = action;
          btn.dataset.agentId = agent.id;
          btn.disabled = rowBusy;
          return btn;
        };
        actions.append(
          actionBtn("接入模板", "templates"),
          actionBtn("编辑", "edit"),
          actionBtn("轮换 token", "rotate"),
          actionBtn("吊销", "revoke", "ghost small agents-danger"),
        );
      } else {
        actions.appendChild(
          el("p", "agent-revoked-note", "已吊销：token 已失效，记录保留且名称仍被占用；不可编辑、轮换或重新启用，如需恢复接入请新建连接。"),
        );
      }
      card.appendChild(actions);
    }
    return card;
  }

  function openTemplatesForAgent(agent: AgentView): void {
    setTplContext(agent, true);
    // 行操作明确指定了要查看的连接，不能被「当前一次性 token 属于别的连接」覆盖。
    activateTab("templates", true, { preserveTemplateContext: true });
  }

  async function handleRowAction(action: string, agentId: string): Promise<void> {
    if (rowBusy) return;
    if (!caps.manageAgents) {
      listMsg = { text: "仅 operator 可以管理智能体连接。", kind: "err" };
      renderConnections();
      return;
    }
    const agent = agents.find((item) => item.id === agentId);
    if (!agent) {
      listMsg = { text: "连接已不在当前列表中，请刷新后重试。", kind: "err" };
      renderConnections();
      return;
    }
    if (action === "templates") {
      openTemplatesForAgent(agent);
      return;
    }
    if (action === "edit") {
      openForm("edit", agent);
      return;
    }
    if (action === "rotate") {
      await rotateAgent(agent);
      return;
    }
    if (action === "revoke") {
      await revokeAgent(agent);
    }
  }

  async function refreshAfterMutation(): Promise<void> {
    // 不打断当前操作焦点/提示；静默刷新列表以同步 activeSessions 与服务端排序。
    if (!dialogOpen || !caps.manageAgents) return;
    const seq = ++listSeq;
    try {
      const data = await request<{ agents?: unknown }>(`/api/v1/agents?includeRevoked=${includeRevoked ? "true" : "false"}`);
      if (seq !== listSeq || !dialogOpen) return;
      if (!isRecord(data) || !Array.isArray(data.agents)) return;
      const next: AgentView[] = [];
      for (const raw of data.agents) {
        const view = toAgentView(raw);
        if (view) next.push(view);
      }
      agents = next;
      listLoaded = true;
      listLoading = false;
      listError = "";
      if (reveal) {
        const fresh = agents.find((item) => item.id === reveal?.agent.id);
        if (fresh) reveal.agent = fresh;
        if (fresh && tplContextAgent?.id === fresh.id) tplContextAgent = fresh;
      }
      if (tplContextAgent) {
        const freshCtx = agents.find((item) => item.id === tplContextAgent?.id);
        if (freshCtx) tplContextAgent = freshCtx;
      }
      renderConnections();
      renderTokenPanel();
      renderTemplates();
    } catch {
      /* 静默刷新失败不影响已完成的写操作结果；用户可手动刷新。 */
    }
  }

  async function rotateAgent(agent: AgentView): Promise<void> {
    const ok = await confirmAction({
      title: `轮换「${agent.name}」的 token？`,
      text: "将立即生成新 token，旧 token 在下一个请求起失效；正在使用旧 token 的 HTTP MCP 会话会被断开，需要把新 token 更新到客户端配置。",
      note: "新 token 只显示这一次；该连接的角色、会话范围、配额与名称保持不变。",
      confirmLabel: "轮换并显示新 token",
      danger: false,
    });
    if (!ok || !dialogOpen || !caps.manageAgents) return;
    if (rowBusy) return;
    rowBusy = true;
    const opSeq = ++mutationSeq;
    listMsg = { text: `正在轮换「${agent.name}」的 token…`, kind: "ok" };
    renderConnections();
    try {
      const data = await request<{ agent?: unknown; token?: unknown }>(
        `/api/v1/agents/${encodeURIComponent(agent.id)}/rotate-token`,
        { method: "POST" },
      );
      if (opSeq !== mutationSeq || !dialogOpen) return;
      const view = toAgentView(data.agent);
      if (!view) throw new Error("服务返回的轮换结果格式异常，请刷新列表确认连接状态。");
      if (typeof data.token !== "string" || !data.token) throw new Error("轮换成功但响应缺少新 token；请刷新后重试或再次轮换。");
      const existing = agents.findIndex((item) => item.id === view.id);
      if (existing >= 0) agents[existing] = view;
      rowBusy = false;
      listMsg = { text: `已为「${view.name}」轮换 token；旧 token 已立即失效。请立即复制并保存新 token。`, kind: "ok" };
      setTplContext(view, true, true);
      invalidateTemplateData();
      reveal = {
        token: data.token,
        agent: view,
        created: false,
        target: clientToTarget(view.client),
        config: null,
        configLoading: false,
        configError: "",
        configSeq: 0,
      };
      tokenMsg = "";
      tokenMsgKind = "";
      renderTokenPanel();
      renderTemplates();
      renderConnections();
      showRevealPanel();
      void loadRevealConfig(reveal);
      void refreshAfterMutation();
    } catch (err) {
      if (opSeq !== mutationSeq || !dialogOpen) return;
      rowBusy = false;
      listMsg = { text: `轮换 token 失败：${describeError(err, "agents", role)}`, kind: "err" };
      renderConnections();
    }
  }

  async function revokeAgent(agent: AgentView): Promise<void> {
    const ok = await confirmAction({
      title: `吊销连接「${agent.name}」？`,
      text: "吊销后该连接的 token 立即失效，已建立的 HTTP MCP 会话会被断开；它已创建的终端/串口会话继续运行，由 operator 或其他有权连接管理。",
      note: "记录会保留并显示为「已吊销」，名称仍被占用，且无法恢复或重新启用；如需恢复接入请新建连接。",
      confirmLabel: "吊销连接",
      danger: true,
    });
    if (!ok || !dialogOpen || !caps.manageAgents) return;
    if (rowBusy) return;
    rowBusy = true;
    const opSeq = ++mutationSeq;
    listMsg = { text: `正在吊销「${agent.name}」…`, kind: "ok" };
    renderConnections();
    try {
      const data = await request<{ ok?: unknown; agent?: unknown }>(`/api/v1/agents/${encodeURIComponent(agent.id)}`, {
        method: "DELETE",
      });
      if (opSeq !== mutationSeq || !dialogOpen) return;
      const view = toAgentView(data.agent);
      if (!view) throw new Error("服务返回的吊销结果格式异常，请刷新列表确认连接状态。");
      rowBusy = false;
      const wasRevealed = reveal?.agent.id === agent.id;
      if (wasRevealed) {
        clearReveal(false);
      }
      if (tplContextAgent?.id === view.id) {
        tplContextAgent = null;
        tpl.pendingTarget = null;
        invalidateTemplateData();
      }
      const existing = agents.findIndex((item) => item.id === view.id);
      if (existing >= 0) agents[existing] = view;
      listMsg = {
        text: `已吊销连接「${agent.name}」；其 token 已立即失效${wasRevealed ? "，面板中未保存的一次性 token 已清除" : ""}${includeRevoked ? "" : "，已从默认列表隐藏"}。`,
        kind: "ok",
      };
      renderTokenPanel();
      renderConnections();
      if (activeTab === "templates") renderTemplates();
      const list = byId("agentsList");
      list.focus({ preventScroll: true });
      void refreshAfterMutation();
    } catch (err) {
      if (opSeq !== mutationSeq || !dialogOpen) return;
      rowBusy = false;
      listMsg = { text: `吊销失败：${describeError(err, "agents", role)}`, kind: "err" };
      renderConnections();
    }
  }

  /* ------------------------------------------------------------ 新建 / 编辑表单 */

  function closeFormState(): void {
    formMode = null;
    editing = null;
    submitting = false;
    formSelectedIds = [];
    formError = "";
    sessionHint = "";
    sessionHintKind = "";
    const form = document.getElementById("agentsForm");
    if (form) {
      form.hidden = true;
      const err = document.getElementById("agentsFormErr");
      if (err) err.textContent = "";
    }
  }

  function openForm(mode: "create" | "edit", agent?: AgentView): void {
    if (!caps.manageAgents) return;
    listMsg = null;
    formMode = mode;
    editing = mode === "edit" && agent ? agent : null;
    submitting = false;
    formError = "";
    sessionHint = "";
    sessionHintKind = "";
    formSelectedIds = editing ? [...editing.sessionIds] : [];

    input("agentsName").value = editing?.name ?? "";
    select("agentsClient").value = editing?.client ?? "generic";
    select("agentsRole").value = editing?.role ?? "agent";
    select("agentsScope").value = editing?.scope ?? "owned";
    input("agentsMaxSessions").value = String(editing?.limits.maxSessions ?? 8);
    input("agentsSessionAdd").value = "";
    byId<HTMLDetailsElement>("agentsFormAdvanced").open = mode === "edit";
    for (const id of ["agentsClient", "agentsRole", "agentsScope"]) syncSelectValue(id);
    byId("agentsFormErr").textContent = "";
    byId("agentsForm").hidden = false;
    renderSessionPicker();
    syncFormChrome();
    renderConnections();
    input("agentsName").focus();
  }

  function syncFormChrome(): void {
    const editingMode = formMode === "edit" && editing !== null;
    byId("agentsFormTitle").textContent = editingMode ? `编辑连接「${editing?.name ?? ""}」` : "新建连接";
    byId("agentsFormSub").textContent = editingMode
      ? "只提交修改过的字段；保存后对下一个请求立即生效，不会轮换 token。"
      : "填写名称和客户端类型即可创建；创建后会在顶部直接显示可复制的完整配置。";
    const submit = button("agentsFormSubmit");
    submit.textContent = submitting ? (editingMode ? "正在保存…" : "正在创建…") : editingMode ? "保存修改" : "创建连接";
    submit.disabled = submitting;
    button("agentsFormCancel").disabled = submitting;

    const roleValue = select("agentsRole").value;
    const roleHint = byId("agentsRoleHint");
    roleHint.textContent =
      roleValue === "operator"
        ? "operator 可管理与审计连接，并豁免会话写策略，请谨慎授予。"
        : roleValue === "viewer"
          ? "viewer 只读：可读取其可见会话，但不能写入、发信号或删除。"
          : "agent 可读写其可见会话，但不能管理连接或查看审计。";
    const scopeValue = select("agentsScope").value;
    const scopeHint = byId("agentsScopeHint");
    scopeHint.textContent =
      scopeValue === "all"
        ? "可访问 broker 内全部会话；不包含连接管理或审计权限。"
        : scopeValue === "selected"
          ? "可访问自己新建的会话以及下方指定的会话 id。"
          : "仅可访问由该连接自己创建的会话（默认）。";

    const sessionsField = byId("agentsSessionsField");
    const showSessions = scopeValue === "selected";
    if (sessionsField.hidden === showSessions) {
      sessionsField.hidden = !showSessions;
      if (showSessions) renderSessionPicker();
    }

    const note = byId("agentsFormNote");
    if (editingMode) {
      note.hidden = false;
      note.textContent =
        "修改角色、会话范围或配额不会轮换 token，但对下一个请求立即生效；修改为 operator 会立即授予管理与审计权限。若此前有未保存的一次性 token，它仍属于该连接，直到被轮换或吊销。";
    } else {
      note.hidden = true;
      note.textContent = "";
    }
    const err = byId("agentsFormErr");
    err.textContent = formError;
  }

  function addSessionOption(box: HTMLElement, id: string, label: string, stateText: string): void {
    const key = id.toLowerCase();
    const checked = formSelectedIds.some((item) => item.toLowerCase() === key);
    const wrap = el("label", "agent-session-option");
    if (checked) wrap.classList.add("is-checked");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = checked;
    cb.dataset.sessionId = id;
    cb.value = id;
    cb.addEventListener("change", () => {
      if (cb.checked) {
        if (!formSelectedIds.some((item) => item.toLowerCase() === key)) formSelectedIds.push(id);
      } else {
        formSelectedIds = formSelectedIds.filter((item) => item.toLowerCase() !== key);
      }
      wrap.classList.toggle("is-checked", cb.checked);
      if (!cb.checked && wrap.dataset.custom === "true") wrap.remove();
      sessionHint = formSelectedIds.length > 0 ? `已指定 ${formSelectedIds.length} 个会话。` : "";
      sessionHintKind = "";
      renderSessionHint();
    });
    wrap.append(cb, el("span", "agent-session-id", id), el("span", "agent-session-label", label), el("span", "agent-session-state", stateText));
    box.appendChild(wrap);
  }

  function renderSessionHint(): void {
    const hint = byId("agentsSessionHint");
    hint.textContent = sessionHint;
    if (sessionHintKind) hint.dataset.kind = sessionHintKind;
    else delete hint.dataset.kind;
  }

  function renderSessionPicker(): void {
    const box = byId("agentsSessionList");
    box.replaceChildren();
    const sessions = deps.getSessions();
    const seen = new Set<string>();
    for (const session of sessions) {
      const key = String(session.id).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const kindText = session.kind === "serial" ? "串口" : "终端";
      const label = session.name ? `${kindText} · ${session.name}` : kindText;
      addSessionOption(box, session.id, label, session.state ?? "");
    }
    for (const id of formSelectedIds) {
      const key = id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const before = box.children.length;
      addSessionOption(box, id, "不在当前会话列表（可能已关闭、重启后历史未恢复或不在可见范围）", "手动指定");
      const added = box.lastElementChild as HTMLElement | null;
      if (added && box.children.length > before) added.dataset.custom = "true";
    }
    if (box.children.length === 0) {
      box.appendChild(el("div", "agents-session-empty", "当前没有可见的会话；可在下方手动输入会话 id（1–24 位字母或数字）。"));
    }
    renderSessionHint();
  }

  function addManualSessions(): void {
    const addInput = input("agentsSessionAdd");
    const parsed = parseSessionIdTokens(addInput.value);
    const messages: string[] = [];
    if (parsed.invalid.length > 0) {
      messages.push(`以下会话 id 格式无效（需为 1–24 位字母或数字）：${parsed.invalid.join("、")}`);
    }
    let added = 0;
    for (const id of parsed.ids) {
      if (formSelectedIds.some((item) => item.toLowerCase() === id.toLowerCase())) continue;
      if (formSelectedIds.length >= 256) {
        messages.push("指定会话最多 256 个，多余的未添加。");
        break;
      }
      formSelectedIds.push(id);
      added += 1;
    }
    if (parsed.ids.length === 0 && parsed.invalid.length === 0) {
      messages.push("请先输入会话 id。");
    }
    if (messages.length > 0) {
      sessionHint = messages.join(" ");
      sessionHintKind = "err";
    } else {
      sessionHint = added > 0 ? `已添加 ${added} 个会话，当前共指定 ${formSelectedIds.length} 个。` : `这些会话已在指定列表中（共 ${formSelectedIds.length} 个）。`;
      sessionHintKind = added > 0 ? "ok" : "";
      addInput.value = "";
    }
    renderSessionPicker();
    addInput.focus();
  }

  function focusFormField(fieldId?: string): void {
    if (!fieldId) return;
    const node = document.getElementById(fieldId);
    if (node instanceof HTMLInputElement || node instanceof HTMLSelectElement) {
      if (node instanceof HTMLSelectElement && node.classList.contains("ui-select-native")) {
        const trigger = document.getElementById(`${fieldId}-trigger`);
        if (trigger instanceof HTMLElement) {
          trigger.focus();
          return;
        }
      }
      node.focus();
    }
  }

  async function submitForm(ev: Event): Promise<void> {
    ev.preventDefault();
    if (submitting || !formMode) return;
    if (!caps.manageAgents) {
      formError = "仅 operator 可以管理智能体连接。";
      syncFormChrome();
      return;
    }
    formError = "";
    const state: AgentFormState = {
      name: input("agentsName").value,
      client: select("agentsClient").value,
      role: select("agentsRole").value,
      scope: select("agentsScope").value,
      sessionIds: [...formSelectedIds],
      maxSessions: input("agentsMaxSessions").value,
    };
    const mode = formMode;
    const target = editing;

    let payload: Record<string, unknown> | null = null;
    if (mode === "create") {
      const built = buildCreateAgentPayload(state);
      if (!built.ok) {
        formError = built.error;
        syncFormChrome();
        focusFormField(built.field);
        return;
      }
      const wanted = String(built.payload.name ?? "").toLowerCase();
      const duplicate = agents.find((item) => item.name.trim().toLowerCase() === wanted);
      if (duplicate) {
        const hint = duplicate.status === "revoked" ? "（同名连接已吊销，但仍占用名称）" : "";
        formError = `名称「${String(built.payload.name)}」已被占用${hint}；名称不区分大小写唯一。`;
        syncFormChrome();
        focusFormField("agentsName");
        return;
      }
      payload = built.payload;
    } else {
      if (!target) return;
      const built = buildPatchAgentPayload(target, state);
      if (!built.ok) {
        formError = built.error;
        syncFormChrome();
        focusFormField(built.field);
        return;
      }
      if (built.noChanges) {
        closeFormState();
        listMsg = { text: "未检测到任何修改。", kind: "ok" };
        renderConnections();
        button("agentsNew").focus({ preventScroll: true });
        return;
      }
      payload = built.payload;
    }
    if (!payload) return;

    submitting = true;
    syncFormChrome();
    const opSeq = ++mutationSeq;
    try {
      if (mode === "create") {
        const data = await request<{ agent?: unknown; token?: unknown }>("/api/v1/agents", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        if (opSeq !== mutationSeq || !dialogOpen) return;
        const view = toAgentView(data.agent);
        if (!view) throw new Error("服务返回的创建结果格式异常，请刷新列表确认是否已创建。");
        if (typeof data.token !== "string" || !data.token) {
          submitting = false;
          closeFormState();
          reveal = null;
          invalidateTemplateData();
          renderTokenPanel();
          listMsg = { text: `连接「${view.name}」已创建，但响应中没有一次性 token；请立即在列表中轮换 token 获取新值。`, kind: "err" };
          renderConnections();
          void refreshAfterMutation();
          return;
        }
        submitting = false;
        closeFormState();
        if (!agents.some((item) => item.id === view.id)) agents.push(view);
        listLoaded = true;
        listMsg = { text: `已创建连接「${view.name}」，完整配置已生成在顶部，可直接复制给智能体。`, kind: "ok" };
        setTplContext(view, true, true);
        invalidateTemplateData();
        reveal = {
          token: data.token,
          agent: view,
          created: true,
          target: clientToTarget(view.client),
          config: null,
          configLoading: false,
          configError: "",
          configSeq: 0,
        };
        tokenMsg = "";
        tokenMsgKind = "";
        renderTokenPanel();
        renderTemplates();
        renderConnections();
        showRevealPanel();
        void loadRevealConfig(reveal);
        void refreshAfterMutation();
      } else {
        if (!target) return;
        const data = await request<{ agent?: unknown }>(`/api/v1/agents/${encodeURIComponent(target.id)}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        if (opSeq !== mutationSeq || !dialogOpen) return;
        const view = toAgentView(data.agent);
        if (!view) throw new Error("服务返回的更新结果格式异常，请刷新列表确认修改是否生效。");
        submitting = false;
        closeFormState();
        const existing = agents.findIndex((item) => item.id === view.id);
        if (existing >= 0) agents[existing] = view;
        if (reveal && reveal.agent.id === view.id) reveal.agent = view;
        if (tplContextAgent && tplContextAgent.id === view.id) {
          tplContextAgent = view;
          tpl.pendingTarget = clientToTarget(view.client);
          if (tpl.directory) applyPendingTarget();
          invalidateTemplateData();
          if (activeTab === "templates" && tpl.directory && !tpl.dirError) void loadTemplates();
          else renderTemplates();
        }
        renderTokenPanel();
        const roleChanged = Object.prototype.hasOwnProperty.call(payload, "role");
        listMsg = {
          text: `已保存连接「${view.name}」的修改${roleChanged ? "；角色变更已生效，对下一个请求立即按新角色校验" : ""}。`,
          kind: "ok",
        };
        renderConnections();
        byId("agentsList").focus({ preventScroll: true });
        void refreshAfterMutation();
      }
    } catch (err) {
      if (opSeq !== mutationSeq || !dialogOpen) return;
      submitting = false;
      formError = describeError(err, "agents", role);
      syncFormChrome();
      if (/名称|AGENT_NAME_CONFLICT/i.test(formError)) focusFormField("agentsName");
      else if (/AGENT_INACTIVE|AGENT_NOT_FOUND/i.test(formError)) void refreshAfterMutation();
    }
  }

  /* ------------------------------------------------------------ 一次性 token 面板 */

  function showRevealPanel(): void {
    if (!reveal) return;
    const panel = byId("agentsTokenPanel");
    panel.hidden = false;
    try {
      panel.scrollIntoView({ block: "nearest" });
    } catch {
      /* 滚动失败不影响显示 */
    }
    button("agentsRevealCopy").focus({ preventScroll: true });
  }

  function populateRevealTargetSelect(): void {
    const targetSelect = select("agentsRevealTarget");
    const targets = (tpl.directory?.targets.map((item) => item.target) ?? [...TEMPLATE_TARGETS]).filter((target) =>
      (TEMPLATE_TARGETS as readonly string[]).includes(target),
    );
    const wanted = reveal?.target ?? "generic";
    const signature = targets.join(",");
    if (targetSelect.dataset.options !== signature) {
      targetSelect.replaceChildren();
      for (const target of targets) {
        const opt = document.createElement("option");
        opt.value = target;
        opt.textContent = templateTargetLabel(target);
        targetSelect.appendChild(opt);
      }
      targetSelect.dataset.options = signature;
    }
    const selected = targets.includes(wanted) ? wanted : (targets[0] ?? "generic");
    if (targetSelect.value !== selected) targetSelect.value = selected;
    targetSelect.disabled = !reveal;
    deps.syncSelect(targetSelect);
  }

  /** 创建/轮换成功后自动生成当前所选智能体工具可直接使用的完整配置，展示在顶部面板中。 */
  async function loadRevealConfig(current: RevealState): Promise<void> {
    if (!caps.renderRealTokenTemplates || !dialogOpen || reveal !== current) return;
    const seq = ++current.configSeq;
    current.configLoading = true;
    current.configError = "";
    current.config = null;
    renderTokenPanel();
    try {
      await ensureDirectory();
      if (!dialogOpen || reveal !== current || current.configSeq !== seq) return;
      const target = current.target;
      const entry = tpl.directory?.targets.find((item) => item.target === target);
      const supported = entry?.transports ?? [...TEMPLATE_SUPPORTED[target]];
      const transport: TemplateTransport = supported.includes("http") ? "http" : (supported[0] ?? "stdio");
      const lan = tpl.directory?.lan;
      const url = isLoopbackOrigin(window.location.origin) && lan?.available ? lan.url : window.location.origin;
      const data = await request<{ templates?: unknown }>("/api/v1/mcp/templates", {
        method: "POST",
        body: JSON.stringify({ target, transport, url, includeToken: true, token: current.token }),
      });
      if (!dialogOpen || reveal !== current || current.configSeq !== seq) return;
      const rawList = isRecord(data) && Array.isArray(data.templates) ? data.templates : null;
      const first = rawList && rawList.length > 0 ? toRenderedTemplate(rawList[0]) : null;
      if (!first) throw new Error("服务返回的模板为空或格式异常。");
      current.config = first;
      current.configLoading = false;
      current.configError = "";
      renderTokenPanel();
    } catch (err) {
      if (!dialogOpen || reveal !== current || current.configSeq !== seq) return;
      current.configLoading = false;
      current.configError = `生成完整配置失败：${describeError(err, "templates", role)}`;
      renderTokenPanel();
    }
  }

  function renderTokenPanel(): void {
    const panel = byId("agentsTokenPanel");
    const sub = byId("agentsTokenSub");
    const title = byId("agentsTokenTitle");
    const msg = byId("agentsTokenMsg");
    const loading = byId("agentsRevealLoading");
    const errBox = byId("agentsRevealErr");
    const meta = byId("agentsRevealMeta");
    const code = byId("agentsRevealConfig");
    const envWrap = byId("agentsRevealEnvWrap");
    const envCode = byId("agentsRevealEnv");
    const copyBtn = button("agentsRevealCopy");
    const envPs = button("agentsRevealEnvPs");
    const envSh = button("agentsRevealEnvSh");
    populateRevealTargetSelect();
    if (!reveal) {
      panel.hidden = true;
      sub.textContent = "";
      loading.hidden = true;
      setErrorBox(errBox, "");
      meta.replaceChildren();
      code.textContent = "";
      code.removeAttribute("aria-busy");
      delete code.dataset.masked;
      envWrap.hidden = true;
      envCode.textContent = "";
      copyBtn.disabled = true;
      envPs.disabled = true;
      envSh.disabled = true;
      msg.textContent = "";
      delete msg.dataset.kind;
      return;
    }
    panel.hidden = false;
    const agent = reveal.agent;
    const value = reveal.config;
    title.textContent = reveal.created ? "连接已创建：复制完整配置给智能体" : "新 token 已生成：复制完整配置给智能体";
    sub.textContent = `连接「${agent.name}」 · ${clientLabel(agent.client)}（${agent.client}） · ${roleLabel(agent.role)} · ${scopeLabel(agent.scope)} · ${agent.id}`;
    loading.hidden = !reveal.configLoading;
    setErrorBox(errBox, reveal.configError, reveal.configError ? () => { if (reveal) void loadRevealConfig(reveal); } : undefined);
    meta.replaceChildren();
    if (value) {
      const addMeta = (label: string, text: string, mono = false) => {
        const item = el("span", "agents-tpl-meta-item");
        item.append(el("span", "agents-tpl-meta-label", `${label} `), el(mono ? "code" : "span", undefined, text));
        meta.appendChild(item);
      };
      addMeta("目标", templateTargetLabel(value.target));
      addMeta("传输", value.transport);
      addMeta("格式", value.format.toUpperCase());
      if (value.location) addMeta("写入位置", value.location, true);
      code.textContent = value.content;
      code.dataset.masked = "false";
    } else {
      code.textContent = "";
      delete code.dataset.masked;
    }
    code.setAttribute("aria-busy", String(reveal.configLoading));
    const env = value?.env;
    if (env && Object.keys(env).length > 0) {
      envWrap.hidden = false;
      envCode.textContent = Object.entries(env)
        .map(([key, val]) => `${key}=${val}`)
        .join("\n");
    } else {
      envWrap.hidden = true;
      envCode.textContent = "";
    }
    const busy = reveal.configLoading;
    copyBtn.disabled = !value || busy;
    envPs.disabled = !env || busy;
    envSh.disabled = !env || busy;
    msg.textContent = tokenMsg;
    if (tokenMsgKind) msg.dataset.kind = tokenMsgKind;
    else delete msg.dataset.kind;
  }

  async function copyRevealConfig(): Promise<void> {
    const current = reveal;
    const value = current?.config;
    if (!current || !value || current.configLoading) {
      tokenMsg = "完整配置尚未生成完成，请稍后重试。";
      tokenMsgKind = "err";
      renderTokenPanel();
      return;
    }
    const ok = await deps.copyText(value.content);
    if (reveal !== current) return;
    const envTip = value.env && Object.keys(value.env).length > 0 ? " 别忘了在运行客户端的机器上设置下方环境变量。" : "";
    tokenMsg = ok
      ? `已复制 ${templateTargetLabel(value.target)}（${value.transport}）完整配置，包含真实 token，请妥善保管。${envTip}`.trim()
      : "复制失败，请手动选中上方完整配置复制。";
    tokenMsgKind = ok ? "ok" : "err";
    renderTokenPanel();
  }

  async function copyRevealEnv(format: "ps" | "sh"): Promise<void> {
    const current = reveal;
    const env = current?.config?.env;
    if (!current || !env || Object.keys(env).length === 0) return;
    const entries = Object.entries(env);
    const text =
      format === "ps"
        ? entries.map(([key, value]) => `$env:${key} = '${value.replace(/'/g, "''")}'`).join("\n")
        : entries.map(([key, value]) => `export ${key}='${value.replace(/'/g, "'\\''")}'`).join("\n");
    const ok = await deps.copyText(text);
    if (reveal !== current) return;
    tokenMsg = ok
      ? `已复制${format === "ps" ? " PowerShell" : " Bash"}环境变量设置（含真实 token）。`
      : "复制失败，请手动选中下方环境变量内容复制。";
    tokenMsgKind = ok ? "ok" : "err";
    renderTokenPanel();
  }

  function setTplContext(agent: AgentView | null, preferTarget: boolean, force = false): void {
    const changed = force || (tplContextAgent?.id ?? null) !== (agent?.id ?? null);
    tplContextAgent = agent;
    if (changed) {
      tpl.pendingTarget = agent ? clientToTarget(agent.client) : null;
      tpl.sessionId = "";
      tpl.serverName = "";
      const sessionInput = document.getElementById("agentsTplSession");
      if (sessionInput instanceof HTMLInputElement) sessionInput.value = "";
      const serverInput = document.getElementById("agentsTplServerName");
      if (serverInput instanceof HTMLInputElement) serverInput.value = "";
      invalidateTemplateData();
    }
    if (preferTarget && agent && tpl.directory) applyPendingTarget();
    renderTemplates();
  }

  /* ------------------------------------------------------------ 接入模板 */

  function applyPendingTarget(): void {
    const dir = tpl.directory;
    if (!dir) return;
    const preferred = tpl.pendingTarget;
    tpl.pendingTarget = null;
    if (preferred && dir.targets.some((entry) => entry.target === preferred)) {
      tpl.target = preferred;
    } else if (!dir.targets.some((entry) => entry.target === tpl.target)) {
      tpl.target = dir.targets[0]?.target ?? "generic";
    }
    const entry = dir.targets.find((item) => item.target === tpl.target);
    const supported = entry?.transports ?? [];
    if (!tpl.transportChosen && supported.includes("http")) tpl.transport = "http";
    else if (!supported.includes(tpl.transport)) tpl.transport = supported.includes("http") ? "http" : supported[0] ?? "stdio";
    const targetSelect = select("agentsTplTarget");
    if (targetSelect.value !== tpl.target) targetSelect.value = tpl.target;
    deps.syncSelect(targetSelect);
  }

  function populateTargetSelect(): void {
    const dir = tpl.directory;
    if (!dir) return;
    const targetSelect = select("agentsTplTarget");
    const previous = targetSelect.value;
    targetSelect.replaceChildren();
    for (const entry of dir.targets) {
      const opt = document.createElement("option");
      opt.value = entry.target;
      opt.textContent = templateTargetLabel(entry.target);
      targetSelect.appendChild(opt);
    }
    const wanted = tpl.target && dir.targets.some((entry) => entry.target === tpl.target) ? tpl.target : dir.targets[0]?.target ?? "generic";
    targetSelect.value = previous && dir.targets.some((entry) => entry.target === previous) ? previous : wanted;
    deps.syncSelect(targetSelect);
  }

  /**
   * 页面经 localhost/127.0.0.1 打开时，“当前访问地址”生成的配置只能在本机连接。
   * 若 broker 可通过局域网访问，默认切到「局域网 / 自定义地址」且输入留空 → 自动使用当前设备的局域网 IP。
   * 用户手动点过地址来源后不再覆盖。
   */
  function applyNetworkDefaultUrlMode(): void {
    if (tpl.urlModeChosen || tpl.urlMode !== "current") return;
    const lan = tpl.directory?.lan;
    if (lan?.available && isLoopbackOrigin(window.location.origin)) tpl.urlMode = "custom";
  }

  function ensureDirectory(): Promise<void> {
    if (tpl.directory) return Promise.resolve();
    if (dirPromise) return dirPromise;
    const myDirSeq = ++dirSeq;
    tpl.dirLoading = true;
    tpl.dirError = "";
    renderTemplates();
    const promise = (async () => {
      try {
        const data = await request<unknown>("/api/v1/mcp/templates");
        if (myDirSeq !== dirSeq) return;
        const dir = toRenderedDirectory(data);
        if (!dir) throw new Error("服务返回的模板目录为空或格式异常。");
        tpl.directory = dir;
        tpl.dirLoading = false;
        tpl.dirError = "";
        applyNetworkDefaultUrlMode();
        populateTargetSelect();
        applyPendingTarget();
        renderTemplates();
      } catch (err) {
        if (myDirSeq !== dirSeq) return;
        tpl.dirLoading = false;
        tpl.dirError = `读取模板目录失败：${describeError(err, "templates", role)}`;
        renderTemplates();
      }
    })();
    dirPromise = promise;
    void promise.finally(() => {
      if (dirPromise === promise) dirPromise = null;
    });
    return promise;
  }

  async function enterTemplatesTab(): Promise<void> {
    if (!dialogOpen) return;
    await ensureDirectory();
    if (!dialogOpen || activeTab !== "templates" || !tpl.directory) return;
    await loadTemplates();
  }

  async function loadTemplates(): Promise<boolean> {
    if (!dialogOpen || !capsLoaded) {
      renderTemplates();
      return false;
    }
    if (!tpl.directory) {
      renderTemplates();
      return false;
    }
    const entry = tpl.directory.targets.find((item) => item.target === tpl.target);
    const transports = entry?.transports ?? [];
    const token = activeTemplateToken();
    const includeToken = token !== null && caps.renderRealTokenTemplates;
    const lan = tpl.directory?.lan;
    const built = buildTemplatePayload({
      target: tpl.target,
      transport: tpl.transport,
      transportsForTarget: transports,
      urlMode: tpl.urlMode,
      currentOrigin: window.location.origin,
      customUrl: tpl.customUrl,
      lanUrl: lan?.available ? lan.url : null,
      lanReason: lan && !lan.available ? lan.reason : "",
      serverName: tpl.serverName,
      sessionId: tpl.sessionId,
      includeToken,
      token,
    });
    const seq = ++tpl.seq;
    const sentToken = includeToken ? token : null;
    tpl.loading = true;
    tpl.templates = null;
    tpl.tokenUsed = null;
    tpl.error = "";
    tpl.showSecrets = false;
    tpl.msg = "";
    tpl.msgKind = "";
    if (!built.ok) {
      tpl.loading = false;
      tpl.error = built.error;
      renderTemplates();
      return false;
    }
    renderTemplates();
    try {
      const data = await request<{ templates?: unknown }>("/api/v1/mcp/templates", {
        method: "POST",
        body: JSON.stringify(built.payload),
      });
      if (seq !== tpl.seq || !dialogOpen) return false;
      const rawList = isRecord(data) && Array.isArray(data.templates) ? data.templates : null;
      const first = rawList && rawList.length > 0 ? toRenderedTemplate(rawList[0]) : null;
      if (!first) throw new Error("服务返回的模板为空或格式异常。");
      tpl.loading = false;
      tpl.templates = [first];
      tpl.tokenUsed = sentToken;
      tpl.error = "";
      renderTemplates();
      return true;
    } catch (err) {
      if (seq !== tpl.seq || !dialogOpen) return false;
      tpl.loading = false;
      tpl.templates = null;
      tpl.tokenUsed = null;
      tpl.error = `生成接入模板失败：${describeError(err, "templates", role)}`;
      renderTemplates();
      return false;
    }
  }

  function currentTemplate(): RenderedTemplate | null {
    return tpl.templates && tpl.templates.length > 0 ? (tpl.templates[0] ?? null) : null;
  }

  function renderTemplateContext(): void {
    const box = byId("agentsTplContext");
    box.replaceChildren();
    const placeholder = tpl.directory?.tokenPlaceholder ?? TEMPLATE_TOKEN_PLACEHOLDER;
    const appendStrong = (text: string) => box.appendChild(el("strong", undefined, text));
    const appendCode = (text: string) => box.appendChild(el("code", undefined, text));
    const token = activeTemplateToken();
    if (!caps.renderRealTokenTemplates) {
      box.dataset.kind = "muted";
      box.append("当前登录身份为 ");
      appendStrong(role || "未知");
      box.append("：只能生成占位符模板（真实 token 仅 operator 可写入模板）。复制后请把 ");
      appendCode(placeholder);
      box.append(" 替换为对应连接的 token。");
      return;
    }
    if (token && reveal) {
      box.dataset.kind = "real";
      box.append("当前凭据：连接 ");
      appendStrong(`「${reveal.agent.name}」`);
      box.append(` · ${clientLabel(reveal.agent.client)} · ${roleLabel(reveal.agent.role)}。模板来自刚刚创建/轮换的一次性明文，只保存在当前页面内存中：默认打码显示，点「显示 token」查看，复制按钮始终使用真值。`);
      return;
    }
    box.dataset.kind = "muted";
    if (tplContextAgent) {
      box.append("连接 ");
      appendStrong(`「${tplContextAgent.name}」`);
      box.append(" 当前没有可用的明文 token（服务端只保存哈希，明文仅在创建或轮换时显示一次）。以下为占位符模板：复制后请把 ");
      appendCode(placeholder);
      box.append(" 替换为该连接的 token；或回到连接管理轮换 token 后获取含真实 token 的完整配置。");
      return;
    }
    box.append("未选择连接：以下为通用占位符模板，复制后请把 ");
    appendCode(placeholder);
    box.append(" 替换为某个连接的 token；在新建或轮换连接后，可直接用一次性明文生成并复制真实配置。");
  }

  function syncTemplateControls(): void {
    const dir = tpl.directory;
    const targetSelect = select("agentsTplTarget");
    if (dir && targetSelect.value !== tpl.target) targetSelect.value = tpl.target;

    for (const btn of byId("agentsTplTransport").querySelectorAll<HTMLButtonElement>("button[data-transport]")) {
      const transport = btn.dataset.transport === "http" ? "http" : "stdio";
      const entry = dir?.targets.find((item) => item.target === tpl.target);
      const supported = entry ? entry.transports : [...TEMPLATE_SUPPORTED[tpl.target]];
      const isSupported = supported.includes(transport);
      btn.hidden = !isSupported;
      btn.disabled = !isSupported || tpl.loading || tpl.dirLoading;
      btn.setAttribute("aria-pressed", String(transport === tpl.transport));
    }
    for (const btn of byId("agentsTplUrlMode").querySelectorAll<HTMLButtonElement>("button[data-urlmode]")) {
      const mode: TemplateUrlMode = btn.dataset.urlmode === "custom" ? "custom" : "current";
      btn.setAttribute("aria-pressed", String(mode === tpl.urlMode));
    }
    const lan = tpl.directory?.lan;
    const urlInput = input("agentsTplUrl");
    urlInput.hidden = tpl.urlMode !== "custom";
    urlInput.placeholder = lan?.available ? `留空自动使用 ${lan.url}` : "http://192.168.1.10:8848";
    if (urlInput.value !== tpl.customUrl) urlInput.value = tpl.customUrl;
    const serverInput = input("agentsTplServerName");
    if (serverInput.value !== tpl.serverName) serverInput.value = tpl.serverName;
    const sessionInput = input("agentsTplSession");
    if (sessionInput.value !== tpl.sessionId) sessionInput.value = tpl.sessionId;
    const isHttp = tpl.transport === "http";
    sessionInput.disabled = isHttp || tpl.loading || tpl.dirLoading;
    sessionInput.setAttribute("aria-disabled", String(sessionInput.disabled));
    const effectiveUrl = resolveTemplateBrokerUrl({
      urlMode: tpl.urlMode,
      currentOrigin: window.location.origin,
      customUrl: tpl.customUrl,
      lanUrl: lan?.available ? lan.url : null,
      lanReason: lan && !lan.available ? lan.reason : "",
    });

    const transportHint = byId("agentsTplTransportHint");
    if (tpl.target === "dsh" || tpl.target === "claude-desktop") {
      transportHint.textContent = `${clientLabel(tpl.target)} 仅确认支持 stdio 桥接：运行客户端的机器需要有 Node 与 CLI Server 源码/发布包，并把这些路径改成该机实际路径；远程客户端可改用 Claude Code、Codex、Cursor 或通用 HTTP 配置。`;
    } else if (isHttp) {
      const endpoint = effectiveUrl.ok ? `${effectiveUrl.url}/mcp` : "所选 broker 地址下的 /mcp";
      transportHint.textContent = `HTTP 变体直接访问 ${endpoint}：远程客户端无需安装 CLI Server 或 Node，凭据用 Authorization: Bearer；HTTP 为明文，仅适合可信局域网。`;
    } else {
      transportHint.textContent = "stdio 变体由当前 broker 进程生成 command/entry/cwd 的绝对路径：仅适用于能访问这些路径且装有 Node 的机器；远程客户端请改用 Streamable HTTP。";
    }
    const urlHint = byId("agentsTplUrlHint");
    const setUrlHint = (text: string | null): void => {
      urlHint.hidden = text === null;
      urlHint.textContent = text ?? "";
    };
    const typedUrl = tpl.customUrl.trim();
    if (tpl.urlMode === "custom") {
      if (typedUrl) {
        const parsed = normalizeBrokerUrl(typedUrl);
        // 合法自定义地址直接体现在输入框与模板内容中，不再额外占一行提示导致工具栏下移。
        setUrlHint(parsed.ok ? null : `${parsed.error} 清空输入框可自动使用当前设备的局域网地址。`);
      } else if (lan === undefined) {
        setUrlHint("留空会自动尝试使用当前设备的局域网地址；也可填远端客户端可达的 broker 地址（只填协议://主机:端口，不要带路径）。");
      } else if (lan.available) {
        // 自动地址直接显示在输入框 placeholder 上（如「留空自动使用 http://192.168.x.x:8848」），保持常用分辨率下工具栏可见。
        setUrlHint(null);
      } else {
        setUrlHint(`留空无法自动使用当前设备的局域网地址：${lan.reason}。请手动填写远端客户端可达的 broker 地址（只填协议://主机:端口），或以 --bind 0.0.0.0 重启 broker。`);
      }
    } else {
      if (isLoopbackOrigin(window.location.origin)) {
        if (lan?.available) {
          setUrlHint(`当前页面是本机回环地址 ${window.location.origin}，用它生成的配置只能在当前本机连接，远端会失败。请改选「局域网 / 自定义地址」：输入留空会自动使用当前设备的局域网地址 ${lan.url}。`);
        } else {
          setUrlHint(`当前页面是本机回环地址 ${window.location.origin}，用它生成的配置只能在当前本机连接，远端会失败。${lan ? `当前无法自动提供局域网地址：${lan.reason}。` : ""}请改选「局域网 / 自定义地址」并填写远端可达的地址，或以 --bind 0.0.0.0 重启 broker。`);
        }
      } else {
        setUrlHint(`使用当前页面地址 ${window.location.origin}（远端客户端需能访问该地址）。`);
      }
    }

    // 单会话候选项来自当前可见会话列表，仅作输入建议。
    const datalist = byId("agentsTplSessionList");
    datalist.replaceChildren();
    for (const session of deps.getSessions()) {
      const opt = document.createElement("option");
      opt.value = session.id;
      opt.label = `${session.name ? `${session.name} · ` : ""}${session.state ?? ""}`.trim();
      datalist.appendChild(opt);
    }
  }

  function renderTemplates(): void {
    renderTemplateContext();
    syncTemplateControls();

    const status = byId("agentsTplStatus");
    const errBox = byId("agentsTplErr");
    const meta = byId("agentsTplMeta");
    const code = byId("agentsTplContent");
    const envWrap = byId("agentsTplEnvWrap");
    const envCode = byId("agentsTplEnv");
    const notesWrap = byId("agentsTplNotesWrap");
    const notes = byId("agentsTplNotes");
    const msg = byId("agentsTplMsg");
    const toggle = button("agentsTplToggle");
    const copyBtn = button("agentsTplCopy");
    const refreshBtn = button("agentsTplRefresh");
    const envPs = button("agentsTplEnvPs");
    const envSh = button("agentsTplEnvSh");
    const tplValue = currentTemplate();
    const busy = tpl.loading || tpl.dirLoading;

    msg.textContent = tpl.msg;
    if (tpl.msgKind) msg.dataset.kind = tpl.msgKind;
    else delete msg.dataset.kind;

    let errorText = tpl.dirError || tpl.error;
    if (errorText) {
      setErrorBox(errBox, errorText, () => {
        if (!tpl.directory) void ensureDirectory().then(() => { if (activeTab === "templates") void loadTemplates(); });
        else void loadTemplates();
      });
    } else {
      setErrorBox(errBox, "");
    }

    refreshBtn.disabled = busy;
    refreshBtn.textContent = tpl.dirLoading ? "读取目录…" : tpl.loading ? "生成中…" : "重新生成";
    const hasReal = !!tplValue && tplValue.includesToken;
    toggle.hidden = !hasReal;
    toggle.disabled = !hasReal || busy;
    toggle.textContent = tpl.showSecrets ? "隐藏 token" : "显示 token";
    toggle.setAttribute("aria-pressed", String(tpl.showSecrets));
    toggle.setAttribute("aria-label", tpl.showSecrets ? "隐藏模板中的真实 token" : "显示模板中的真实 token");
    copyBtn.disabled = !tplValue || busy;
    code.setAttribute("aria-busy", String(busy));
    envPs.disabled = !tplValue?.env || busy;
    envSh.disabled = !tplValue?.env || busy;

    if (tpl.dirLoading) {
      status.textContent = "读取模板目录…";
      delete status.dataset.ok;
    } else if (tpl.loading) {
      status.textContent = "生成中…";
      delete status.dataset.ok;
    } else if (tplValue) {
      if (tplValue.includesToken) {
        status.textContent = tpl.showSecrets ? "真实 token · 已显示" : "真实 token · 已打码";
        status.dataset.ok = "true";
      } else {
        status.textContent = "占位符模板";
        status.dataset.ok = "false";
      }
    } else {
      status.textContent = tpl.error || tpl.dirError ? "生成失败" : "";
      delete status.dataset.ok;
    }

    meta.replaceChildren();
    if (tplValue) {
      const addMeta = (label: string, value: string, mono = false) => {
        const item = el("span", "agents-tpl-meta-item");
        item.append(el("span", "agents-tpl-meta-label", `${label} `), el(mono ? "code" : "span", undefined, value));
        meta.appendChild(item);
      };
      addMeta("目标", templateTargetLabel(tplValue.target));
      addMeta("传输", tplValue.transport);
      addMeta("格式", tplValue.format.toUpperCase());
      if (tplValue.location) addMeta("位置", tplValue.location, true);
    }

    if (tpl.loading) {
      code.textContent = "正在生成模板…";
    } else if (tplValue) {
      const masked = tplValue.includesToken && !tpl.showSecrets;
      code.textContent = masked ? maskText(tplValue.content, tpl.tokenUsed) : tplValue.content;
      code.dataset.masked = String(masked);
    } else {
      code.textContent = tpl.dirError || tpl.error ? "" : "选择目标客户端后将在这里生成可直接粘贴的配置片段。";
      delete code.dataset.masked;
    }

    const env = tplValue?.env;
    if (env && Object.keys(env).length > 0) {
      envWrap.hidden = false;
      const hideSecrets = !!tplValue?.includesToken && !tpl.showSecrets;
      envCode.textContent = Object.entries(env)
        .map(([key, value]) => `${key}=${hideSecrets ? maskToken(value) : value}`)
        .join("\n");
      envCode.dataset.masked = String(hideSecrets);
    } else {
      envWrap.hidden = true;
      envCode.textContent = "";
      delete envCode.dataset.masked;
    }

    notes.replaceChildren();
    if (tplValue && tplValue.notes.length > 0) {
      notesWrap.hidden = false;
      for (const note of tplValue.notes) notes.appendChild(el("li", undefined, note));
    } else {
      notesWrap.hidden = true;
    }
  }

  async function copyTemplate(): Promise<boolean> {
    const tplValue = currentTemplate();
    if (!tplValue || tpl.loading) {
      tpl.msg = "当前没有可复制的模板，请先生成成功。";
      tpl.msgKind = "err";
      renderTemplates();
      return false;
    }
    const ok = await deps.copyText(tplValue.content);
    if (!dialogOpen) return false;
    if (ok) {
      const real = tplValue.includesToken;
      const envTip = tplValue.env && Object.keys(tplValue.env).length > 0 ? " 别忘了在客户端机器上设置下方环境变量。" : "";
      tpl.msg = real
        ? `已复制 ${templateTargetLabel(tplValue.target)}（${tplValue.transport}）配置，包含真实 token，请妥善保管；${envTip}`.trim()
        : `已复制 ${templateTargetLabel(tplValue.target)}（${tplValue.transport}）占位符配置；请替换 ${tpl.directory?.tokenPlaceholder ?? TEMPLATE_TOKEN_PLACEHOLDER} 后再使用。${envTip}`.trim();
      tpl.msgKind = "ok";
    } else {
      tpl.msg = "复制失败：请点击「显示 token」后手动选中上方配置复制。";
      tpl.msgKind = "err";
    }
    renderTemplates();
    return ok;
  }

  async function copyEnv(format: "ps" | "sh"): Promise<void> {
    const tplValue = currentTemplate();
    const env = tplValue?.env;
    if (!env || Object.keys(env).length === 0) return;
    const entries = Object.entries(env);
    const text =
      format === "ps"
        ? entries.map(([key, value]) => `$env:${key} = '${value.replace(/'/g, "''")}'`).join("\n")
        : entries.map(([key, value]) => `export ${key}='${value.replace(/'/g, "'\\''")}'`).join("\n");
    const ok = await deps.copyText(text);
    if (!dialogOpen) return;
    tpl.msg = ok
      ? `已复制 ${format === "ps" ? "PowerShell 环境变量设置" : "Bash 导出命令"}${tplValue?.includesToken ? "（含真实 token）" : "（占位符）"}。`
      : "复制失败，请手动选中下方环境变量内容复制。";
    tpl.msgKind = ok ? "ok" : "err";
    renderTemplates();
  }

  function useRevealForTemplates(): void {
    if (!reveal || !dialogOpen) return;
    const target = reveal.target;
    setTplContext(reveal.agent, true, true);
    tpl.pendingTarget = target;
    activateTab("templates", true, { preserveTemplateContext: true });
  }

  /* ------------------------------------------------------------ 审计 */

  function readAuditControls(): AuditFilters {
    return {
      ok: select("auditOk").value,
      role: select("auditRole").value,
      action: select("auditAction").value,
      actor: input("auditActor").value,
      sessionId: input("auditSession").value,
      limit: Number(select("auditLimit").value) || 100,
    };
  }

  function auditHasFilters(filters: AuditFilters): boolean {
    return !!(filters.ok || filters.role || filters.action || filters.actor.trim() || filters.sessionId.trim());
  }

  async function loadAuditPage(reset: boolean): Promise<void> {
    if (!caps.readAudit || !dialogOpen) {
      renderAudit();
      return;
    }
    if (!reset && (!audit.next || audit.loadingMore || audit.loading)) return;
    const mySeq = reset ? ++audit.seq : audit.seq;
    const filters = readAuditControls();
    audit.filters = filters;
    if (reset) {
      audit.records = [];
      audit.next = null;
      audit.loaded = false;
      audit.loading = true;
      audit.loadingMore = false;
      audit.error = "";
      audit.moreError = "";
    } else {
      audit.loadingMore = true;
      audit.moreError = "";
    }
    renderAudit();
    try {
      const qs = buildAuditQuery(filters, reset ? null : audit.next);
      const data = await request<{ records?: unknown; next?: unknown }>(`/api/v1/audit?${qs}`);
      if (mySeq !== audit.seq || !dialogOpen) return;
      if (!isRecord(data) || !Array.isArray(data.records)) throw new Error("服务返回的审计记录格式异常。");
      const records: AuditRecord[] = [];
      for (const raw of data.records) {
        const record = toAuditRecord(raw);
        if (record) records.push(record);
      }
      const next = typeof data.next === "string" && data.next ? data.next : null;
      if (reset) {
        audit.records = records;
        audit.next = next;
        audit.loaded = true;
        audit.loading = false;
        audit.error = "";
      } else {
        const seen = new Set(audit.records.map((item) => item.id));
        for (const record of records) {
          if (seen.has(record.id)) continue;
          seen.add(record.id);
          audit.records.push(record);
        }
        audit.next = next;
        audit.loadingMore = false;
        audit.moreError = "";
      }
      renderAudit();
    } catch (err) {
      if (mySeq !== audit.seq || !dialogOpen) return;
      const message = describeError(err, "audit", role);
      if (reset) {
        audit.loading = false;
        audit.loaded = true;
        audit.loadingMore = false;
        audit.error = message;
        audit.next = null;
        audit.records = [];
      } else {
        audit.loadingMore = false;
        audit.moreError = message;
      }
      renderAudit();
    }
  }

  function renderAuditRow(record: AuditRecord): HTMLElement {
    const row = el("article", "audit-row");
    row.setAttribute("role", "listitem");
    row.dataset.auditId = record.id;
    row.dataset.action = record.action;
    row.dataset.ok = String(record.ok);

    const head = el("div", "audit-row-head");
    const when = el("div", "audit-when");
    const time = el("time", "audit-time", formatTime(record.ts));
    time.dateTime = isoTime(record.ts) ?? "";
    when.appendChild(time);
    when.appendChild(el("span", "audit-action-code", record.action));
    head.appendChild(when);
    const result = el("span", "audit-result", "");
    result.dataset.ok = String(record.ok);
    const statusText = record.status === null ? "—" : String(record.status);
    result.textContent = record.ok
      ? `成功 · ${statusText}`
      : `失败 · ${statusText}${record.errorCode ? ` ${record.errorCode}` : ""}`;
    head.appendChild(result);
    row.appendChild(head);

    const fields = el("dl", "audit-fields");
    const addField = (label: string, value: string | Node[], wide = false, mono = false) => {
      const field = el("div", "audit-field");
      if (wide) field.classList.add("audit-field-wide");
      field.appendChild(el("dt", undefined, label));
      const dd = el("dd");
      if (Array.isArray(value)) dd.append(...value);
      else dd.appendChild(el(mono ? "code" : "span", undefined, value));
      field.appendChild(dd);
      fields.appendChild(field);
    };
    const label = actionLabel(record.action);
    addField("动作", label ? [el("span", "audit-action-label", label), el("code", "audit-inline-code", record.action)] : [el("code", "audit-inline-code", record.action)]);

    const identityNodes: Node[] = [];
    if (record.actor) identityNodes.push(el("code", "audit-inline-code", record.actor));
    else identityNodes.push(el("span", undefined, "未认证"));
    const extra: string[] = [];
    if (record.role) extra.push(`角色 ${record.role}`);
    if (record.via) extra.push(`via ${record.via}`);
    if (extra.length > 0) identityNodes.push(el("span", "audit-inline-muted", ` · ${extra.join(" · ")}`));
    addField("身份", identityNodes);
    addField(
      "连接名",
      record.connectionName || record.connectionId
        ? [record.connectionName ? el("span", undefined, record.connectionName) : el("span", "audit-inline-muted", "（未命名）"), ...(record.connectionId ? [el("code", "audit-inline-code", ` ${record.connectionId}`)] : [])]
        : [el("span", "audit-inline-muted", "—")],
    );
    addField("会话", record.sessionId ? [el("code", "audit-inline-code", record.sessionId)] : [el("span", "audit-inline-muted", "—")]);
    if (record.method || record.path) {
      addField("请求", [el("code", "audit-inline-code", `${record.method ?? ""}${record.method && record.path ? " " : ""}${record.path ?? ""}`)], true);
    }
    row.appendChild(fields);

    if (record.detail !== null && record.detail !== undefined) {
      let detailText = "";
      try {
        detailText = typeof record.detail === "string" ? record.detail : JSON.stringify(record.detail, null, 2);
      } catch {
        detailText = String(record.detail);
      }
      if (detailText && detailText !== "{}") {
        const details = el("details", "audit-detail");
        details.appendChild(el("summary", undefined, "查看详情"));
        details.appendChild(el("pre", undefined, detailText));
        row.appendChild(details);
      }
    }
    return row;
  }

  function renderAudit(): void {
    const summary = byId("auditSummary");
    const errBox = byId("auditErr");
    const loadingBox = byId("auditLoading");
    const list = byId("auditList");
    const empty = byId("auditEmpty");
    const more = button("auditMore");
    const end = byId("auditEnd");
    const refresh = button("auditRefresh");
    if (!caps.readAudit) {
      summary.textContent = "";
      setErrorBox(errBox, "");
      loadingBox.hidden = true;
      list.replaceChildren();
      empty.hidden = true;
      more.hidden = true;
      end.hidden = true;
      refresh.disabled = true;
      return;
    }
    const errorText = audit.error || audit.moreError;
    setErrorBox(errBox, errorText, errorText ? () => void loadAuditPage(audit.error !== "") : undefined);
    refresh.disabled = audit.loading || audit.loadingMore;
    loadingBox.hidden = !(audit.loading && audit.records.length === 0);
    list.setAttribute("aria-busy", String(audit.loading || audit.loadingMore));

    if (audit.loading && audit.records.length === 0) summary.textContent = "正在读取审计记录…";
    else if (audit.loadingMore) summary.textContent = `正在加载更早的记录…（已加载 ${audit.records.length} 条）`;
    else if (audit.error) summary.textContent = "审计记录加载失败";
    else if (audit.loaded) summary.textContent = `已加载 ${audit.records.length} 条 · 按时间从新到旧`;
    else summary.textContent = "";

    const showEmpty = audit.loaded && !audit.loading && !audit.error && audit.records.length === 0;
    if (showEmpty) {
      empty.textContent = auditHasFilters(audit.filters)
        ? "没有符合筛选条件的审计记录，可调整筛选或点「刷新」重试。"
        : "暂无审计记录。连接管理与会话操作（含失败的尝试）会记录在这里。";
      empty.hidden = false;
    } else {
      empty.hidden = true;
      empty.textContent = "";
    }

    if (audit.loading && audit.records.length === 0) {
      list.replaceChildren();
    } else {
      const frag = document.createDocumentFragment();
      for (const record of audit.records) frag.appendChild(renderAuditRow(record));
      list.replaceChildren(frag);
    }

    more.hidden = !(audit.next !== null && audit.records.length > 0);
    more.disabled = audit.loading || audit.loadingMore;
    more.textContent = audit.loadingMore ? "正在加载…" : "加载更早的记录";
    end.hidden = !(audit.loaded && !audit.loading && !audit.loadingMore && !errorText && audit.next === null && audit.records.length > 0);
    end.textContent = "已加载全部符合条件的记录";
  }

  function resetAuditControls(): void {
    select("auditOk").value = "";
    select("auditRole").value = "";
    select("auditAction").value = "";
    select("auditLimit").value = "100";
    input("auditActor").value = "";
    input("auditSession").value = "";
    for (const id of ["auditOk", "auditRole", "auditAction", "auditLimit"]) syncSelectValue(id);
  }

  function onAuditFilterChanged(): void {
    if (!caps.readAudit) return;
    if (activeTab === "audit") void loadAuditPage(true);
    else audit.loaded = false;
  }

  /* ------------------------------------------------------------ 标签切换与生命周期 */

  function activateTab(next: TabId, focus = false, opts: { preserveTemplateContext?: boolean } = {}): void {
    if (next === "audit" && !(capsLoaded && caps.readAudit)) return;
    if (!capsLoaded && next !== "connections") return;
    deps.closeSelects();
    activeTab = next;
    syncTabs();
    if (focus) button(tabButtonId(next)).focus({ preventScroll: true });
    if (next === "templates") {
      if (opts.preserveTemplateContext) {
        if (tplContextAgent && tpl.directory) applyPendingTarget();
      } else if (reveal) {
        if (tplContextAgent?.id !== reveal.agent.id) setTplContext(reveal.agent, true);
        else if (tpl.directory) applyPendingTarget();
      } else if (tplContextAgent && tplContextAgent.status === "revoked") {
        setTplContext(null, false);
      }
      void enterTemplatesTab();
    } else if (next === "audit") {
      if (caps.readAudit && !audit.loaded && !audit.loading) void loadAuditPage(true);
      else renderAudit();
    } else {
      renderConnections();
    }
  }

  function resetForOpen(): void {
    mutationSeq += 1;
    capsSeq += 1;
    listSeq += 1;
    dirSeq += 1;
    dirPromise = null;
    reveal = null;
    tokenMsg = "";
    tokenMsgKind = "";
    agents = [];
    includeRevoked = false;
    input("agentsIncludeRevoked").checked = false;
    listLoaded = false;
    listLoading = false;
    listError = "";
    listMsg = null;
    rowBusy = false;
    closeFormState();
    capsLoading = true;
    capsLoaded = false;
    capsNotice = "";
    role = deps.getRole();
    caps = { manageAgents: false, readAudit: false, renderRealTokenTemplates: false };
    activeTab = "connections";
    tplContextAgent = null;
    tpl = freshTemplateState();
    audit = freshAuditState();
    resetAuditControls();
    renderTokenPanel();
    renderTemplates();
    renderAudit();
    applyRoleUi();
    renderConnections();
  }

  async function open(): Promise<void> {
    if (dialogOpen) {
      openWindowTab(deps.dialog);
      return;
    }
    resetForOpen();
    dialogOpen = true;
    openWindowTab(deps.dialog);
    button("agentsTabConnections").focus({ preventScroll: true });
    await loadCapabilities();
  }

  function close(): void {
    if (deps.confirmDialog.open) finishConfirm(false);
    if (deps.dialog.open) deps.dialog.close();
  }

  function onDialogClosed(): void {
    dialogOpen = false;
    mutationSeq += 1;
    capsSeq += 1;
    listSeq += 1;
    audit.seq += 1;
    dirSeq += 1;
    dirPromise = null;
    audit.loading = false;
    audit.loadingMore = false;
    listLoading = false;
    rowBusy = false;
    submitting = false;
    if (deps.confirmDialog.open) deps.confirmDialog.close();
    deps.closeSelects();
    purgeSensitive();
    byId("agentsFormErr").textContent = "";
    formError = "";
  }

  /* ------------------------------------------------------------ 事件绑定 */

  function bindEvents(): void {
    button("agentsCloseTop").addEventListener("click", close);
    button("agentsCloseBottom").addEventListener("click", close);
    deps.dialog.addEventListener("close", onDialogClosed);
    deps.confirmDialog.addEventListener("close", () => {
      if (confirmResolve) {
        const resolve = confirmResolve;
        confirmResolve = null;
        resolve(false);
      }
    });
    button("agentsConfirmOk").addEventListener("click", () => finishConfirm(true));
    button("agentsConfirmCancel").addEventListener("click", () => finishConfirm(false));

    // tabs：点击 + 左右方向键/Home/End（自动激活）。
    const tablist = byId("agentsTabConnections").parentElement;
    tablist?.addEventListener("click", (ev) => {
      const target = ev.target instanceof Element ? ev.target.closest<HTMLButtonElement>("button.agents-tab") : null;
      if (!target || target.disabled) return;
      const tab = target.dataset.agentsTab as TabId | undefined;
      if (tab) activateTab(tab, true);
    });
    tablist?.addEventListener("keydown", (ev) => {
      const target = ev.target instanceof Element ? ev.target.closest<HTMLButtonElement>("button.agents-tab") : null;
      if (!target) return;
      const tabs = availableTabs();
      const current = tabs.indexOf((target.dataset.agentsTab ?? "") as TabId);
      if (current < 0) return;
      let next = -1;
      if (ev.key === "ArrowRight") next = (current + 1) % tabs.length;
      else if (ev.key === "ArrowLeft") next = (current - 1 + tabs.length) % tabs.length;
      else if (ev.key === "Home") next = 0;
      else if (ev.key === "End") next = tabs.length - 1;
      if (next < 0) return;
      ev.preventDefault();
      const nextTab = tabs[next];
      if (nextTab) activateTab(nextTab, true);
    });

    input("agentsIncludeRevoked").addEventListener("change", () => {
      includeRevoked = input("agentsIncludeRevoked").checked;
      listMsg = null;
      if (caps.manageAgents) void loadAgents();
    });
    button("agentsRefresh").addEventListener("click", () => {
      listMsg = null;
      if (caps.manageAgents) void loadAgents();
    });
    button("agentsNew").addEventListener("click", () => openForm("create"));

    byId("agentsList").addEventListener("click", (ev) => {
      const target = ev.target instanceof Element ? ev.target.closest<HTMLButtonElement>("button[data-agent-action]") : null;
      if (!target || target.disabled) return;
      const action = target.dataset.agentAction;
      const id = target.dataset.agentId;
      if (action && id) void handleRowAction(action, id);
    });

    const form = byId("agentsForm") as HTMLFormElement;
    form.addEventListener("submit", (ev) => void submitForm(ev));
    button("agentsFormCancel").addEventListener("click", () => {
      if (submitting) return;
      const wasEditingId = editing?.id ?? null;
      closeFormState();
      renderConnections();
      const card = wasEditingId ? byId("agentsList").querySelector<HTMLButtonElement>(`button[data-agent-action="edit"][data-agent-id="${CSS.escape(wasEditingId)}"]`) : null;
      (card ?? button("agentsNew")).focus({ preventScroll: true });
    });
    input("agentsName").addEventListener("input", () => {
      if (!formError) return;
      formError = "";
      byId("agentsFormErr").textContent = "";
    });
    input("agentsMaxSessions").addEventListener("input", () => {
      if (!formError) return;
      formError = "";
      byId("agentsFormErr").textContent = "";
    });
    select("agentsRole").addEventListener("change", () => syncFormChrome());
    select("agentsScope").addEventListener("change", () => {
      syncFormChrome();
      if (select("agentsScope").value === "selected") renderSessionPicker();
    });
    byId("agentsSessionList").addEventListener("change", () => {
      if (!formError) return;
      formError = "";
      byId("agentsFormErr").textContent = "";
    });
    button("agentsSessionAddBtn").addEventListener("click", addManualSessions);
    input("agentsSessionAdd").addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter") return;
      ev.preventDefault();
      addManualSessions();
    });

    select("agentsRevealTarget").addEventListener("change", () => {
      const value = select("agentsRevealTarget").value;
      if (!reveal || !(TEMPLATE_TARGETS as readonly string[]).includes(value)) return;
      reveal.target = value as TemplateTarget;
      tokenMsg = "";
      tokenMsgKind = "";
      void loadRevealConfig(reveal);
    });
    button("agentsRevealCopy").addEventListener("click", () => void copyRevealConfig());
    button("agentsRevealEnvPs").addEventListener("click", () => void copyRevealEnv("ps"));
    button("agentsRevealEnvSh").addEventListener("click", () => void copyRevealEnv("sh"));
    button("agentsTokenDismiss").addEventListener("click", () => {
      const current = reveal;
      if (!current) return;
      clearReveal(true);
      listMsg = { text: `已隐藏并清除连接「${current.agent.name}」的明文与完整配置；之后只能通过轮换 token 获取新值。`, kind: "ok" };
      renderConnections();
      if (activeTab === "templates") renderTemplates();
      button("agentsNew").focus({ preventScroll: true });
    });
    button("agentsTokenUseTpl").addEventListener("click", () => useRevealForTemplates());

    select("agentsTplTarget").addEventListener("change", () => {
      const value = select("agentsTplTarget").value;
      if (!(TEMPLATE_TARGETS as readonly string[]).includes(value)) return;
        tpl.target = value as TemplateTarget;
        const entry = tpl.directory?.targets.find((item) => item.target === tpl.target);
        const supported = entry?.transports ?? [...TEMPLATE_SUPPORTED[tpl.target]];
        if (!tpl.transportChosen && supported.includes("http")) tpl.transport = "http";
        else if (!supported.includes(tpl.transport)) tpl.transport = supported.includes("http") ? "http" : supported[0] ?? "stdio";
        void loadTemplates();
      });
    for (const btn of byId("agentsTplTransport").querySelectorAll<HTMLButtonElement>("button[data-transport]")) {
      btn.addEventListener("click", () => {
          if (btn.disabled) return;
          const next = btn.dataset.transport === "http" ? "http" : "stdio";
          tpl.transportChosen = true;
          if (next === tpl.transport) return;
          tpl.transport = next;
        void loadTemplates();
      });
    }
    for (const btn of byId("agentsTplUrlMode").querySelectorAll<HTMLButtonElement>("button[data-urlmode]")) {
      btn.addEventListener("click", () => {
        const next: TemplateUrlMode = btn.dataset.urlmode === "custom" ? "custom" : "current";
        tpl.urlModeChosen = true;
        if (next === tpl.urlMode) return;
        tpl.urlMode = next;
        syncTemplateControls();
        if (next === "custom") input("agentsTplUrl").focus();
        void loadTemplates();
      });
    }
    input("agentsTplUrl").addEventListener("change", () => {
      tpl.customUrl = input("agentsTplUrl").value.trim();
      void loadTemplates();
    });
    input("agentsTplServerName").addEventListener("change", () => {
      tpl.serverName = input("agentsTplServerName").value;
      void loadTemplates();
    });
    input("agentsTplSession").addEventListener("change", () => {
      tpl.sessionId = input("agentsTplSession").value;
      void loadTemplates();
    });
    button("agentsTplRefresh").addEventListener("click", () => {
      tpl.msg = "";
      tpl.msgKind = "";
      if (!tpl.directory) {
        void ensureDirectory().then(() => {
          if (dialogOpen && activeTab === "templates" && tpl.directory) void loadTemplates();
        });
      } else {
        void loadTemplates();
      }
    });
    button("agentsTplToggle").addEventListener("click", () => {
      const current = currentTemplate();
      if (!current || !current.includesToken) return;
      tpl.showSecrets = !tpl.showSecrets;
      renderTemplates();
    });
    button("agentsTplCopy").addEventListener("click", () => void copyTemplate());
    button("agentsTplEnvPs").addEventListener("click", () => void copyEnv("ps"));
    button("agentsTplEnvSh").addEventListener("click", () => void copyEnv("sh"));

    for (const id of ["auditOk", "auditRole", "auditAction", "auditLimit"]) {
      select(id).addEventListener("change", onAuditFilterChanged);
    }
    for (const id of ["auditActor", "auditSession"]) {
      input(id).addEventListener("change", onAuditFilterChanged);
      input(id).addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          onAuditFilterChanged();
        }
      });
    }
    button("auditRefresh").addEventListener("click", () => void loadAuditPage(true));
    button("auditMore").addEventListener("click", () => void loadAuditPage(false));
  }

  function ensureMounted(): void {
    if (isMounted) return;
    isMounted = true;
    bindEvents();
  }

  // 构造时即绑定；此时 index.html 中的静态 DOM 已就绪。
  ensureMounted();

  return {
    open,
    close,
  };
}
