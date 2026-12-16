import path from "node:path";
import { AppError } from "../core/errors";

export type TemplateTarget = "generic" | "dsh" | "claude-desktop" | "claude-code" | "codex" | "cursor";
export type TemplateTransport = "stdio" | "http";
export type TemplateFormat = "json" | "yaml" | "toml";

export const TEMPLATE_TARGETS: TemplateTarget[] = [
  "generic",
  "dsh",
  "claude-desktop",
  "claude-code",
  "codex",
  "cursor",
];

/** 冻结的 target → 适用 transport 映射与顺序（§7.1）。 */
export const TEMPLATE_TRANSPORTS: Record<TemplateTarget, TemplateTransport[]> = {
  generic: ["stdio", "http"],
  dsh: ["stdio"],
  "claude-desktop": ["stdio"],
  "claude-code": ["stdio", "http"],
  codex: ["stdio", "http"],
  cursor: ["stdio", "http"],
};

export const TEMPLATE_FORMATS: Record<TemplateTarget, TemplateFormat> = {
  generic: "json",
  dsh: "yaml",
  "claude-desktop": "json",
  "claude-code": "json",
  codex: "toml",
  cursor: "json",
};

export const TEMPLATE_LOCATIONS: Record<TemplateTarget, string> = {
  generic: "任意支持 mcpServers JSON 的 MCP 客户端配置（无固定文件）",
  dsh: "~/.dsh/profiles/<profile>/cordis.patch.yml",
  "claude-desktop": "claude_desktop_config.json",
  "claude-code": ".mcp.json",
  codex: "~/.codex/config.toml",
  cursor: ".cursor/mcp.json",
};

export const TEMPLATE_TOKEN_PLACEHOLDER = "<YOUR_TTYHUB_TOKEN>";
export const DEFAULT_TOKEN_ENV_VAR = "TTYHUB_TOKEN";

export interface TemplateRenderInput {
  target: TemplateTarget;
  transport?: TemplateTransport;
  url: string;
  command?: string;
  entry?: string;
  cwd?: string;
  serverName?: string;
  sessionId?: string;
  includeToken?: boolean;
  token?: string;
  tokenEnvVar?: string;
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

const SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const SESSION_ID_RE = /^[a-z0-9]{1,24}$/i;
const ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function bad(message: string): never {
  throw new AppError("BAD_REQUEST", message);
}

function normalizeUrl(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim().length === 0) bad("url is required");
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    bad("url must be a valid http(s) origin");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") bad("url must use http or https");
  if (parsed.username || parsed.password) bad("url must not contain credentials");
  if (parsed.search || parsed.hash) bad("url must be an origin without query or fragment");
  if (parsed.pathname !== "/" && parsed.pathname !== "") bad("url must be an origin without a path");
  return parsed.origin;
}

function validateToken(raw: unknown): string {
  if (typeof raw !== "string") bad("token is required when includeToken is true");
  if (raw.length < 1 || raw.length > 512) bad("token must be 1-512 characters");
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(raw)) bad("token must not contain whitespace or control characters");
  return raw;
}

function optionalNonEmptyString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) bad(`${field} must be a non-empty string`);
  return value;
}

/** JSON 片段统一缩进两格并以 \n 结尾；YAML/TOML 字符串标量复用 JSON.stringify 的转义。 */
function jsonText(obj: unknown): string {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

function scalar(s: string): string {
  return JSON.stringify(s);
}

function renderOne(
  target: TemplateTarget,
  transport: TemplateTransport,
  ctx: {
    url: string;
    command: string;
    entry: string;
    cwd: string;
    serverName: string;
    sessionId?: string;
    includeToken: boolean;
    tokenValue: string;
    tokenEnvVar: string;
  },
): RenderedTemplate {
  const { url, command, entry, cwd, serverName, sessionId, includeToken, tokenValue, tokenEnvVar } = ctx;
  const httpUrl = `${url}/mcp`;
  const bearer = `Bearer ${tokenValue}`;
  const authHeaders = { Authorization: bearer };
  const stdioArgs = [
    entry,
    "mcp",
    "--url",
    url,
    ...(sessionId !== undefined ? ["--session", sessionId] : []),
    "--token",
    tokenValue,
  ];
  const format = TEMPLATE_FORMATS[target];
  const location = TEMPLATE_LOCATIONS[target];

  const placeholderNote = `token 当前为占位符 ${TEMPLATE_TOKEN_PLACEHOLDER}，粘贴前替换为真实 token（来自智能体连接创建/轮换响应或 broker 配置）。`;
  const secretNote =
    "模板内容包含真实 token，请妥善保管：不要提交到版本库，也不要写入日志或分享截图；需要更换时请轮换连接 token。";
  const tokenNote = includeToken ? secretNote : placeholderNote;
  const sessionNote =
    sessionId !== undefined
      ? `已为 --session 填入会话 id ${sessionId}：仅 stdio 工具省略 id 时默认作用于该会话。`
      : undefined;
  const stdioPathNote =
    "运行 MCP 客户端的机器必须能执行 command 且 entry 路径存在（需要 Node）；command/entry/cwd 默认取自渲染时的 broker 进程，复制到其它机器时须改成该机实际路径。";
  const httpBaseNotes = [
    `HTTP 变体直接访问 ${httpUrl}（Streamable HTTP，broker 根路径 /mcp），凭据通过 Authorization: Bearer 传递；远程客户端无需安装 cli_server 或 Node。`,
    "HTTP 为明文且无 OAuth，仅适合本机或可信局域网。",
  ];
  const notes: string[] = [];
  let content = "";
  let env: Record<string, string> | undefined;

  if (target === "generic") {
    if (transport === "stdio") {
      content = jsonText({ mcpServers: { [serverName]: { command, args: stdioArgs } } });
      notes.push(
        "通用 mcpServers JSON 片段：合并到任意支持该格式的 MCP 客户端配置中（无固定文件位置）。",
        stdioPathNote,
      );
      if (sessionNote) notes.push(sessionNote);
      notes.push(tokenNote);
    } else {
      content = jsonText({ mcpServers: { [serverName]: { type: "http", url: httpUrl, headers: authHeaders } } });
      notes.push(
        "通用 mcpServers HTTP 描述（type:\"http\" + url + headers）：合并到支持该格式的 MCP 客户端配置中（无固定文件位置）。",
        ...httpBaseNotes,
        tokenNote,
      );
    }
  } else if (target === "dsh") {
    const id = serverName === "ttyhub" ? "ttyhub-mcp" : `ttyhub-mcp-${serverName}`;
    const lines = [
      `# ${id}: begin`,
      "# TTYHub MCP（stdio 桥接；需已运行 ttyhub serve）",
      "- insert:",
      `    - id: ${id}`,
      '      name: "@deepseek-ai/dsh-mcp-client"',
      "      config:",
      `        serverName: ${scalar(serverName)}`,
      '        transport: "stdio"',
      `        command: ${scalar(command)}`,
      "        args:",
      ...stdioArgs.map((arg) => `          - ${scalar(arg)}`),
      `        cwd: ${scalar(cwd)}`,
      "        failOnStartupError: false",
      `# ${id}: end`,
    ];
    content = `${lines.join("\n")}\n`;
    notes.push(
      "追加/合并到 ~/.dsh/profiles/<profile>/cordis.patch.yml（Windows：C:\\Users\\<user>\\.dsh\\profiles\\<profile>\\cordis.patch.yml）的 insert 列表。",
      "DSH 仅确认 stdio 配置，不提供 HTTP 变体；远程 DSH 若不在 broker 机器运行，stdio 桥仍需本机有 Node 与 cli_server 源码/发布包，或改用已支持 HTTP 的客户端。",
      stdioPathNote,
    );
    if (sessionNote) notes.push(sessionNote);
    notes.push(tokenNote);
  } else if (target === "claude-desktop") {
    content = jsonText({ mcpServers: { [serverName]: { command, args: stdioArgs } } });
    notes.push(
      "写入 claude_desktop_config.json 的 mcpServers（Windows：%APPDATA%\\Claude\\claude_desktop_config.json；macOS：~/Library/Application Support/Claude/claude_desktop_config.json；Linux：~/.config/Claude/claude_desktop_config.json），或合并到已有 mcpServers。",
      "Claude Desktop 仅确认 stdio 配置，不提供 HTTP 变体，不生成远程 connectors 配置。",
      stdioPathNote,
    );
    if (sessionNote) notes.push(sessionNote);
    notes.push(tokenNote);
  } else if (target === "claude-code") {
    if (transport === "stdio") {
      content = jsonText({ mcpServers: { [serverName]: { type: "stdio", command, args: stdioArgs } } });
      notes.push(
        "写入项目根 .mcp.json 的 mcpServers（项目作用域），或合并到用户级 ~/.claude.json 的 mcpServers 字段。",
        stdioPathNote,
      );
      if (sessionNote) notes.push(sessionNote);
      notes.push(tokenNote);
    } else {
      content = jsonText({ mcpServers: { [serverName]: { type: "http", url: httpUrl, headers: authHeaders } } });
      notes.push(
        "写入项目根 .mcp.json 的 mcpServers（或用户级 ~/.claude.json 的 mcpServers 字段）；Claude Code 支持 type:\"http\" + url + headers。",
        ...httpBaseNotes,
        tokenNote,
      );
    }
  } else if (target === "codex") {
    if (transport === "stdio") {
      content = `[mcp_servers.${serverName}]\ncommand = ${scalar(command)}\nargs = [${stdioArgs.map(scalar).join(", ")}]\n`;
      notes.push(
        "追加到 ~/.codex/config.toml（或 $CODEX_HOME/config.toml）的 [mcp_servers.<name>] 表。",
        stdioPathNote,
      );
      if (sessionNote) notes.push(sessionNote);
      notes.push(tokenNote);
    } else {
      content = `[mcp_servers.${serverName}]\nurl = ${scalar(httpUrl)}\nbearer_token_env_var = ${scalar(tokenEnvVar)}\n`;
      env = { [tokenEnvVar]: tokenValue };
      notes.push(
        "追加到 ~/.codex/config.toml（或 $CODEX_HOME/config.toml）的 [mcp_servers.<name>] 表；凭据只通过环境变量传入，不写入 TOML 主串。",
        ...httpBaseNotes,
        `在运行客户端的机器上设置环境变量 ${tokenEnvVar} 为 env 中的值（PowerShell：$env:${tokenEnvVar} = "..."；bash：export ${tokenEnvVar}=...）。`,
        tokenNote,
      );
    }
  } else {
    // cursor
    if (transport === "stdio") {
      content = jsonText({ mcpServers: { [serverName]: { command, args: stdioArgs } } });
      notes.push(
        "写入项目 .cursor/mcp.json 或用户级 ~/.cursor/mcp.json 的 mcpServers。",
        stdioPathNote,
      );
      if (sessionNote) notes.push(sessionNote);
      notes.push(tokenNote);
    } else {
      content = jsonText({ mcpServers: { [serverName]: { url: httpUrl, headers: authHeaders } } });
      notes.push(
        "写入项目 .cursor/mcp.json 或用户级 ~/.cursor/mcp.json 的 mcpServers；Cursor HTTP 使用 url + headers。",
        ...httpBaseNotes,
        tokenNote,
      );
    }
  }

  const rendered: RenderedTemplate = {
    target,
    transport,
    format,
    location,
    content,
    includesToken: includeToken,
    notes,
  };
  if (env !== undefined) rendered.env = env;
  return rendered;
}

/** 对单个 target 渲染指定/全部适用 transport 的变体；纯函数，不读写文件、不记录日志。 */
export function renderClientTemplates(input: TemplateRenderInput): RenderedTemplate[] {
  if (!input || typeof input !== "object") bad("render input must be an object");
  const target = input.target;
  if (typeof target !== "string" || !Object.prototype.hasOwnProperty.call(TEMPLATE_TRANSPORTS, target)) {
    bad(`unsupported template target: ${String(target)}`);
  }
  const supported = TEMPLATE_TRANSPORTS[target as TemplateTarget];

  let transport: TemplateTransport | undefined;
  if (input.transport !== undefined) {
    if (input.transport !== "stdio" && input.transport !== "http") {
      bad("transport must be stdio or http");
    }
    if (!supported.includes(input.transport)) {
      bad(`transport ${input.transport} is not supported for target ${target}`);
    }
    transport = input.transport;
  }

  const url = normalizeUrl(input.url);
  const command = optionalNonEmptyString(input.command, "command") ?? "ttyhub";
  const entry = optionalNonEmptyString(input.entry, "entry") ?? "dist/index.js";
  const cwd = optionalNonEmptyString(input.cwd, "cwd") ?? path.dirname(entry);

  let serverName = "ttyhub";
  if (input.serverName !== undefined) {
    if (typeof input.serverName !== "string" || !SERVER_NAME_RE.test(input.serverName)) {
      bad("serverName must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$");
    }
    serverName = input.serverName;
  }

  let sessionId: string | undefined;
  if (input.sessionId !== undefined) {
    if (typeof input.sessionId !== "string" || !SESSION_ID_RE.test(input.sessionId)) {
      bad("sessionId must match ^[a-z0-9]{1,24}$ (case-insensitive)");
    }
    sessionId = input.sessionId;
  }

  if (input.includeToken !== undefined && typeof input.includeToken !== "boolean") {
    bad("includeToken must be a boolean");
  }
  const includeToken = input.includeToken === true;

  let tokenEnvVar = DEFAULT_TOKEN_ENV_VAR;
  if (input.tokenEnvVar !== undefined) {
    if (typeof input.tokenEnvVar !== "string" || !ENV_VAR_RE.test(input.tokenEnvVar)) {
      bad("tokenEnvVar must match ^[A-Za-z_][A-Za-z0-9_]*$");
    }
    tokenEnvVar = input.tokenEnvVar;
  }

  // includeToken:false 时完全忽略 token（不校验、不回显、不进入任何输出）。
  const tokenValue = includeToken ? validateToken(input.token) : TEMPLATE_TOKEN_PLACEHOLDER;

  let transports: TemplateTransport[];
  if (transport !== undefined) {
    transports = [transport];
  } else if (sessionId !== undefined) {
    transports = ["stdio"];
  } else {
    transports = [...supported];
  }
  if (sessionId !== undefined && !transports.includes("stdio")) {
    bad("sessionId is only supported for stdio transport");
  }

  return transports.map((t) =>
    renderOne(target as TemplateTarget, t, {
      url,
      command,
      entry,
      cwd,
      serverName,
      sessionId,
      includeToken,
      tokenValue,
      tokenEnvVar,
    }),
  );
}
