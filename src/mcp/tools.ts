import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { ApiError, type ApiClient } from "../cli/client";
import { USAGE_TOPICS, renderUsage } from "./usage";

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export type ToolApi = ApiClient;

export interface McpRequestInfo {
  signal?: AbortSignal;
  authInfo?: { token?: string; extra?: Record<string, unknown> };
}

export interface CreateMcpServerOptions {
  defaultSession?: string;
  /**
   * HTTP 嵌入模式：每次 tools/call 根据 SDK 传入的 extra（含本次请求重新认证得到的
   * AuthInfo.token / extra.identity）构造调用者专属客户端；stdio 不传此函数，复用 api。
   */
  apiFor?: (toolName: string, extra: McpRequestInfo) => ToolApi;
}

/**
 * MCP 初始化时返回给客户端的简版参数使用说明（initialize.result.instructions）。
 * 详细参数、默认值、示例与主题说明由本地工具 get_usage 按需查询（不访问 broker）。
 */
export const MCP_INSTRUCTIONS = `TTYHub 是终端与串口会话 broker 的 MCP 服务：人、多个智能体共享串口与本地终端会话。以下是简版参数使用说明，随时可调用 get_usage 主动查询详细用法。

【主动查询】get_usage({}) 返回全部工具速查与通用规则；get_usage({"tool":"<工具名>"}) 返回该工具的完整参数表、默认值、示例与注意事项；get_usage({"topic":"<主题>"}) 查主题说明（${USAGE_TOPICS.join(" / ")}）。tool 与 topic 最多传一个。

【通用规则】
- id：带 id 的工具先用 list_sessions({}) 取 id；HTTP /mcp 必须显式传 id，stdio 可省略 id 使用 --session 默认会话（显式 id 优先）。create_session 返回的新 id 立即记住，不要假设固定 id 或复用已关闭会话。
- 身份：whoami({}) 查实时角色/scope/limits；只可操作可见会话；工具失败返回 isError:true 的 ApiError: CODE: message，根据错误码调整，不要盲目重试。不要泄露 token。
【常用工具与参数】
- list_sessions({})：列出可见会话（id/state/next/writerPolicy/lease/活动时间）；list_ports({})：列出串口及占用。
- read_session({id, tailLines?, stripAnsi?, cursor?, silence?, pattern?, timeout?, maxBytes?})：tailLines(1–5000) 立即返回最近 N 行并忽略 cursor/等待；否则增量读（cursor 默认 0 读历史，只看新输出用 next；silence 默认 800；timeout 默认 25000；maxBytes 默认 256KiB；stripAnsi:true 去颜色）。more:true 时用返回 cursor 续读。
- write_session({id, data, mode?, waitPrompt?, pattern?, silence?, timeoutMs?, cursor?, stripAnsi?, stripEcho?})：data 必填；mode 默认 line（line 自动加行结束符/半行保护，raw 原样）；等待优先级 pattern（正则）> waitPrompt:true > silence（毫秒，>0 生效）；timeoutMs 默认 10000；都不给则写完即返回；stripAnsi 仅剥返回文本，stripEcho 剔除回显；cursor 指定返回游标（默认只看写入后新输出）。串口或提示符不稳用 pattern 或 silence。
- signal_session({id, kind})：kind="int" 发 Ctrl-C；kind="break" 发 0x00。
- create_session({kind, path?, baudRate?, dataBits?, stopBits?, parity?, rtscts?, encoding?, writerPolicy?, shell?, args?, cwd?, name?, reuse?, cols?, rows?})：kind 必填 "shell"|"serial"；串口先 list_ports，path 必填，baudRate 默认 115200，可带串口细参数/encoding/writerPolicy，reuse:true 只对同串口复用；终端 shell 省略用服务端默认，cwd 省略用服务端默认工作目录（默认 tmp_cli），cols/rows 默认 120/30。返回会话 JSON（含新 id）。
- rename_session({id, name})：name trim 后 1–64 字符无控制字符。reconfigure_session({id, path?, baudRate?, dataBits?, stopBits?, parity?, rtscts?, shell?, cwd?, args?, writerPolicy?})：至少一项；串口细参数/args 重开会话连接，writerPolicy 取 shared|exclusive-lease|human-only（立即生效）。reconnect_session({id})：串口重开，终端只记事件不重启。close_session({id})：销毁会话并释放设备/租约。
- wait_events({since?, kinds?, sessionId?, timeoutMs?, limit?})：长轮询协作事件（session_created/session_closed/session_state/session_renamed/session_reconfigured/lease_claimed/lease_released）。since 省略只看新事件，显式 since 返回 id>since；把 next 作为下次 since。timeoutMs 默认 25000、上限 30000；limit 默认 100、上限 500。
- read_log({id, sinceSeq?, limit?, grep?})：读磁盘历史；grep 是区分大小写字面子串；sinceSeq 默认 1；limit 默认 2000（上限 10000）。
- lease_session({id, action, ttlMs?, force?})：action="claim"|"renew"|"release"|"status"；ttlMs 5000–300000（默认 30000）。exclusive-lease 下 agent 写/信号前先 claim，完成后 release；human-only 禁止 agent 写/信号；operator 豁免。写等待期间自动续租，结束后不自动释放；force:true 仅 operator 且仅用于 release。
【更多】完整参数、默认值、示例与主题：get_usage({"tool":"read_session"})、get_usage({"topic":"lease"})。`;

export const EVENT_KINDS = [
  "session_created",
  "session_closed",
  "session_state",
  "session_renamed",
  "session_reconfigured",
  "lease_claimed",
  "lease_released",
] as const;

const ID_DESCRIPTION = "省略时用启动参数 --session 指定的默认会话";
const DEFAULT_SESSION_NOTE = "省略 id 时用启动参数 --session 指定的默认会话";

export const TOOLS: ToolDef[] = [
  {
    name: "create_session",
    description:
      "创建一个串口或终端会话（需要会话时先调用；创建成功后立即记住返回的 id，不要假设固定 id，也不要复用已关闭会话）。串口：{kind:\"serial\", path:\"COM11\", baudRate:115200, dataBits?:8, stopBits?:1, parity?:\"none\", rtscts?:false, encoding?:\"utf8\", writerPolicy?:\"shared\"}，串口名可先用 list_ports 查；终端：{kind:\"shell\", shell:\"powershell|pwsh|cmd|bash|wsl\", args?}。reuse:true 时仅对同一串口复用已打开会话，命中返回已有会话。返回增强 SessionView（含 id/state/writerPolicy/lease 等）",
    inputSchema: {
      type: "object",
      required: ["kind"],
      properties: {
        kind: { type: "string", enum: ["serial", "shell"] },
        path: { type: "string", description: "串口设备路径（kind=serial 时必填；先用 list_ports 查端口名）" },
        baudRate: { type: "number", description: "串口波特率，默认 115200" },
        dataBits: { type: "number", enum: [5, 6, 7, 8], description: "串口数据位，可选 5/6/7/8，默认 8" },
        stopBits: { type: "number", enum: [1, 2], description: "串口停止位，可选 1/2，默认 1" },
        parity: {
          type: "string",
          enum: ["none", "even", "odd", "mark", "space"],
          description: "串口校验位，默认 none",
        },
        rtscts: { type: "boolean", description: "串口硬件流控（RTS/CTS），默认 false" },
        encoding: { type: "string", enum: ["utf8", "gbk", "binary"], description: "会话输出文本编码，默认取服务端 defaults.encoding（未设置时 utf8）" },
        writerPolicy: {
          type: "string",
          enum: ["shared", "exclusive-lease", "human-only"],
          description: "会话写策略，默认取服务端 defaults.writerPolicy（未设置时 shared）；创建后仅 operator 可修改",
        },
        name: { type: "string", description: "会话显示名（可选）" },
        reuse: { type: "boolean", description: "仅对串口 path 生效：同一设备已有会话时直接复用而不是报 409" },
        cwd: { type: "string", description: "终端工作目录；缺省使用服务端默认工作目录（workspace.defaultDir / TTYHUB_WORKDIR，未设置时为 broker 项目根下 tmp_cli）" },
        shell: {
          type: "string",
          description: "终端预设或可执行路径：powershell / pwsh / cmd / bash / wsl",
        },
        args: { type: "array", items: { type: "string" }, description: "传给 shell 的参数" },
        cols: { type: "number", description: "终端列数，默认 120" },
        rows: { type: "number", description: "终端行数，默认 30" },
      },
    },
  },
  {
    name: "list_ports",
    description:
      "发现：列出 broker 主机串口（path、label、是否已被会话占用、占用会话 sessionId）。打开串口前先调用它拿端口名",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_sessions",
    description:
      "概览：列出调用者 scope 可见的会话，返回 id、kind、name、state、head、next、createdAt、lastActivityAt、lastOutputAt、createdBy、createdByActor、createdByConnectionId、params、writerPolicy、lease。next 可直接作为 read_session 只看新输出的初始 cursor；最近输出用 read_session 的 tailLines；lease 为当前租约实时快照",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "read_session",
    description:
      "读取会话输出：用上次返回的 cursor 增量读取（首次只看新输出可用 list_sessions 返回的 next；不传 cursor 默认 0 读 ring 保留历史）。提供 tailLines（整数 1–5000）进入 tail 模式，忽略 cursor/until/timeout/maxBytes，立即返回最近 tailLines 行输出（tail.text/chunks/tail.evicted 等）。stripAnsi:true 仅剥离返回文本里的 ANSI。省略 id 时用启动参数 --session 指定的默认会话",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: ID_DESCRIPTION },
        cursor: { type: ["number", "string"], description: "增量游标；默认 0（读 ring 保留历史）。只想看新输出可传 list_sessions 的 next 或上次返回的 cursor" },
        silence: { type: "number", description: "静默多少毫秒后返回，默认 800" },
        pattern: { type: "string", description: "正则：输出匹配时返回；与 silence 同时给出时先满足任一即返回" },
        timeout: { type: "number", description: "等待上限（毫秒），默认 25000，上限 120000；超时返回 timedOut:true" },
        maxBytes: { type: "number", description: "单次最多返回字节数，默认 262144（256KiB），上限 4MiB；more:true 时用返回 cursor 续读" },
        stripAnsi: { type: "boolean", description: "仅影响返回文本，默认 false" },
        tailLines: { type: "number", description: "整数 1–5000；提供即 tail 模式，同步返回最近 N 行" },
      },
    },
  },
  {
    name: "write_session",
    description:
      "向会话写入并可选等待输出，一次调用拿到命令结果（写入前可按 list_sessions 的 writerPolicy 判断：exclusive-lease 下 agent 角色需先 lease_session claim；human-only 下 agent 角色不可写；shared 无需租约）。省略 id 时用启动参数 --session 指定的默认会话",
    inputSchema: {
      type: "object",
      required: ["data"],
      properties: {
        id: { type: "string", description: ID_DESCRIPTION },
        data: { type: "string", description: "要写入的字符串（必填）" },
        mode: { type: "string", enum: ["line", "raw"], description: "line（默认）追加行结束符并启用半行保护；raw 原样写入" },
        waitPrompt: { type: "boolean", description: "true 时等到终端提示符出现再返回；适合本地终端" },
        pattern: { type: "string", description: "等到输出匹配该正则再返回；与 waitPrompt/silence 同时给出时 pattern 优先" },
        silence: { type: "number", description: "等输出静默该毫秒数再返回（仅 >0 生效；pattern > waitPrompt > silence；0 等同不等待）" },
        timeoutMs: { type: "number", description: "等待上限（毫秒），默认 10000；超时返回 timedOut:true，已收输出仍在 chunks" },
        cursor: {
          type: ["number", "string"],
          description: "本次返回从该游标开始读（默认从写入前最新 seq 起，即只看本次写入后的输出）",
        },
        stripAnsi: { type: "boolean", description: "true 时仅剥离返回文本中的 ANSI（默认 false，不改存储）" },
        stripEcho: {
          type: "boolean",
          description: "true 时从返回文本中剔除 200ms 内以本次写入内容开头的回显（不改存储）",
        },
      },
    },
  },
  {
    name: "signal_session",
    description:
      "发送 Ctrl-C（int）或 break。与写入同等受 writerPolicy 约束：exclusive-lease 下 agent 角色需持有租约，human-only 下 agent 角色被拒绝。省略 id 时用启动参数 --session 指定的默认会话",
    inputSchema: {
      type: "object",
      required: ["kind"],
      properties: {
        id: { type: "string", description: ID_DESCRIPTION },
        kind: { type: "string", enum: ["int", "break"], description: "int 发送 Ctrl-C（0x03）；break 发送 0x00（不是串口线路 BREAK）" },
      },
    },
  },
  {
    name: "close_session",
    description:
      "关闭并销毁会话（释放租约与设备；关闭后不要复用该 id）。省略 id 时用启动参数 --session 指定的默认会话",
    inputSchema: { type: "object", properties: { id: { type: "string", description: ID_DESCRIPTION } } },
  },
  {
    name: "wait_events",
    description:
      "长轮询协作事件（不消耗事件，多个调用者各自用游标续读）：返回 {events,next,timedOut,dropped?}；把 next 作为下次的 since。kinds 仅可取 session_created/session_closed/session_state/session_renamed/session_reconfigured/lease_claimed/lease_released；timeoutMs 默认 25000（服务端夹到 30000），超时返回 timedOut:true 不算错误；只返回调用者 scope 可见会话的事件",
    inputSchema: {
      type: "object",
      properties: {
        since: { type: "number", description: "上次返回的 next；省略则只关注调用之后的新事件" },
        kinds: {
          type: "array",
          items: { type: "string", enum: [...EVENT_KINDS] },
          description: "事件类型过滤；省略为全部",
        },
        sessionId: { type: "string", description: "只接收该会话的事件（可选）" },
        timeoutMs: { type: "number", description: "默认 25000；0 表示立即返回" },
        limit: { type: "number", description: "单批最多返回条数，默认 100，上限 500" },
      },
    },
  },
  {
    name: "rename_session",
    description:
      "修改会话显示名（只改名，不重连/不重启；成功且名称变化时发 session_renamed 事件）。name 去首尾空白后 1–64 字符且不含控制字符。省略 id 时用启动参数 --session 指定的默认会话",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        id: { type: "string", description: ID_DESCRIPTION },
        name: { type: "string", description: "新名称：trim 后 1–64 字符，不含控制字符" },
      },
    },
  },
  {
    name: "reconnect_session",
    description:
      "重连会话（串口重开设备；shell 只记录系统事件不重启进程），返回更新后的 SessionView。省略 id 时用启动参数 --session 指定的默认会话",
    inputSchema: { type: "object", properties: { id: { type: "string", description: ID_DESCRIPTION } } },
  },
  {
    name: "reconfigure_session",
    description:
      "重配会话连接参数或写策略（不改变会话 id；改名请用 rename_session）：至少提供 path（serial 非空）、baudRate（serial 正整数）、dataBits（serial 5/6/7/8）、stopBits（serial 1/2）、parity（serial none/even/odd/mark/space）、rtscts（serial 布尔）、shell（shell）、cwd（shell）、args（shell 字符串数组）、writerPolicy（shared|exclusive-lease|human-only）之一；返回更新后的 SessionView。省略 id 时用启动参数 --session 指定的默认会话",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: ID_DESCRIPTION },
        path: { type: "string", description: "serial 设备路径，非空" },
        baudRate: { type: "number", description: "serial 波特率，正整数" },
        dataBits: { type: "number", enum: [5, 6, 7, 8], description: "serial 数据位，5/6/7/8" },
        stopBits: { type: "number", enum: [1, 2], description: "serial 停止位，1/2" },
        parity: {
          type: "string",
          enum: ["none", "even", "odd", "mark", "space"],
          description: "serial 校验位",
        },
        rtscts: { type: "boolean", description: "serial 硬件流控 RTS/CTS" },
        shell: { type: "string", description: "shell 预设或可执行路径" },
        cwd: { type: "string", description: "shell 工作目录" },
        args: { type: "array", items: { type: "string" }, description: "shell 启动参数（重启终端生效）" },
        writerPolicy: {
          type: "string",
          enum: ["shared", "exclusive-lease", "human-only"],
          description: "写策略，立即生效",
        },
      },
    },
  },
  {
    name: "read_log",
    description:
      "按 seq/limit/grep 读取会话磁盘 journal 历史（可跨重启、会话删除后仍可读，受 scope 约束）：返回 {chunks:[{seq,ts,dir,source,text}]} 原样；grep 为区分大小写的字面子串（不是正则），不剥离 ANSI。sinceSeq 整数 ≥0 默认 1；limit 整数默认 2000（服务端上限 10000）。省略 id 时用启动参数 --session 指定的默认会话",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: ID_DESCRIPTION },
        sinceSeq: { type: "number", description: "起始 seq，整数 ≥0，默认 1" },
        limit: { type: "number", description: "最多返回条数，整数 ≥1，默认 2000" },
        grep: { type: "string", description: "区分大小写的字面子串过滤" },
      },
    },
  },
  {
    name: "lease_session",
    description:
      "管理会话写租约（exclusive-lease 下 agent 角色写入/信号前先 claim，必要时 renew，完成后 release；status 只读；operator 角色可在 release 时 force:true 强制释放他人租约；shared 无需租约）。返回 {sessionId,writerPolicy,lease,...}。省略 id 时用启动参数 --session 指定的默认会话",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        id: { type: "string", description: ID_DESCRIPTION },
        action: { type: "string", enum: ["claim", "renew", "release", "status"] },
        ttlMs: { type: "number", description: "租约 TTL，整数 5000–300000 毫秒；默认 30000，省略沿用现有 TTL" },
        force: { type: "boolean", description: "仅 release 且调用者实时角色为 operator 时允许 true" },
      },
    },
  },
  {
    name: "whoami",
    description:
      "发现：查看本次 MCP 调用所用凭据的实时身份（actor、role、via、credentialKind、connectionId、connectionName、client、scope、sessionIds、limits 与 capabilities），用于确认可读写/可管理/可读审计等能力；任何有效角色均可调用",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_usage",
    description:
      "主动查询本 MCP 的参数使用说明（纯本地工具，不访问 broker、不消耗配额、不产生会话操作或 mcp.tool_call 审计；broker 不可用时也可用）：不传参数返回全部工具速查、通用规则与参数约定；传 tool 返回该工具的完整参数表（类型/必填/说明）、默认值、示例与注意事项；传 topic 返回主题说明（quickstart/sessions/reading/writing/lease/events/access/errors）。tool 与 topic 最多传一个。",
    inputSchema: {
      type: "object",
      properties: {
        tool: {
          type: "string",
          description: "工具名，如 read_session、write_session、lease_session、create_session；省略则返回全部工具速查",
        },
        topic: {
          type: "string",
          enum: [...USAGE_TOPICS],
          description: "主题名（与 tool 二选一）：quickstart/sessions/reading/writing/lease/events/access/errors",
        },
      },
    },
  },
];

const MISSING_ID_TEXT =
  "missing id：当前 MCP 没有 --session 默认会话，请显式传 id（先 list_sessions 拿会话 id）";

function badRequest(message: string): never {
  throw new ApiError(400, "BAD_REQUEST", message);
}

function textContent(v: unknown): { type: "text"; text: string }[] {
  return [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v ?? null, null, 2) }];
}

function errorResult(err: unknown): ToolResult {
  if (err instanceof ApiError) {
    const message = err.message ?? "";
    if (!message) return { content: textContent(`ApiError: ${err.code}`), isError: true };
    if (message === err.code || message.startsWith(`${err.code}: `)) {
      return { content: textContent(`ApiError: ${message}`), isError: true };
    }
    return { content: textContent(`ApiError: ${err.code}: ${message}`), isError: true };
  }
  if (err instanceof Error) {
    return { content: textContent(`${err.name}: ${err.message}`), isError: true };
  }
  return { content: textContent(`Error: ${String(err)}`), isError: true };
}

function optString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") badRequest(`${key} must be a string`);
  return v;
}

function optFiniteNumber(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) badRequest(`${key} must be a number`);
  return v;
}

function optBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") badRequest(`${key} must be a boolean`);
  return v;
}

function trimmedName(value: unknown): string {
  if (typeof value !== "string") badRequest("name is required and must be a string");
  const name = value.trim();
  if (name.length < 1 || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) {
    badRequest("name must be 1-64 characters after trimming and contain no control characters");
  }
  return name;
}

function validateIdArg(rawId: unknown): string | undefined {
  if (rawId === undefined) return undefined;
  if (typeof rawId !== "string") badRequest("id must be a string");
  return rawId;
}

/**
 * 工具层统一调度：stdio（网络 ApiClient）与 HTTP（内嵌本地客户端）共用。
 * 返回给模型的文本：成功为格式化 JSON；失败为 isError:true 文本（ApiError 带错误码）。
 */
export async function callTool(
  client: ToolApi,
  name: string,
  args: Record<string, unknown>,
  defaultSession?: string,
): Promise<ToolResult> {
  // 为本次工具调用附加 x-ttyhub-mcp-tool 头（不修改调用方传入的客户端实例）。
  const tagger = (client as { withTool?: (tool: string) => ToolApi } | undefined)?.withTool;
  const api: ToolApi = typeof tagger === "function" ? tagger.call(client, name) : client;
  const a: Record<string, unknown> = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const requireId = (): string | ToolResult => {
    const explicit = validateIdArg(a.id);
    const id = explicit !== undefined ? explicit : defaultSession;
    if (id) return id;
    return { content: textContent(MISSING_ID_TEXT), isError: true };
  };

  try {
    switch (name) {
      case "create_session": {
        if (a.kind !== "serial" && a.kind !== "shell") badRequest("kind must be serial or shell");
        const body: Record<string, unknown> = { kind: a.kind };
        const path = optString(a, "path");
        const baudRate = optFiniteNumber(a, "baudRate");
        const sessionName = optString(a, "name");
        const cwd = optString(a, "cwd");
        const shell = optString(a, "shell");
        if (a.args !== undefined) {
          if (!Array.isArray(a.args) || a.args.some((x) => typeof x !== "string")) {
            badRequest("args must be an array of strings");
          }
        }
        const cols = optFiniteNumber(a, "cols");
        const rows = optFiniteNumber(a, "rows");
        const reuse = optBoolean(a, "reuse");
        const dataBits = a.dataBits;
        if (dataBits !== undefined && (typeof dataBits !== "number" || ![5, 6, 7, 8].includes(dataBits))) {
          badRequest("dataBits must be 5, 6, 7, or 8");
        }
        const stopBits = a.stopBits;
        if (stopBits !== undefined && stopBits !== 1 && stopBits !== 2) badRequest("stopBits must be 1 or 2");
        const parity = a.parity;
        if (
          parity !== undefined &&
          (typeof parity !== "string" || !["none", "even", "odd", "mark", "space"].includes(parity))
        ) {
          badRequest("parity must be none, even, odd, mark, or space");
        }
        const rtscts = optBoolean(a, "rtscts");
        const encoding = a.encoding;
        if (encoding !== undefined && encoding !== "utf8" && encoding !== "gbk" && encoding !== "binary") {
          badRequest("encoding must be utf8, gbk, or binary");
        }
        const writerPolicy = a.writerPolicy;
        if (
          writerPolicy !== undefined &&
          writerPolicy !== "shared" &&
          writerPolicy !== "exclusive-lease" &&
          writerPolicy !== "human-only"
        ) {
          badRequest("writerPolicy must be shared, exclusive-lease, or human-only");
        }
        if (path !== undefined) body.path = path;
        if (baudRate !== undefined) body.baudRate = baudRate;
        if (dataBits !== undefined) body.dataBits = dataBits;
        if (stopBits !== undefined) body.stopBits = stopBits;
        if (parity !== undefined) body.parity = parity;
        if (rtscts !== undefined) body.rtscts = rtscts;
        if (encoding !== undefined) body.encoding = encoding;
        if (writerPolicy !== undefined) body.writerPolicy = writerPolicy;
        if (sessionName !== undefined) body.name = sessionName;
        if (cwd !== undefined) body.cwd = cwd;
        if (shell !== undefined) body.shell = shell;
        if (a.args !== undefined) body.args = a.args;
        if (cols !== undefined) body.cols = cols;
        if (rows !== undefined) body.rows = rows;
        return { content: textContent(await api.createSession(body, { reuse: reuse === true })) };
      }
      case "list_ports":
        return { content: textContent(await api.listPorts()) };
      case "list_sessions":
        return { content: textContent(await api.listSessions()) };
      case "read_session": {
        const id = requireId();
        if (typeof id !== "string") return id;
        const stripAnsi = optBoolean(a, "stripAnsi");
        if (a.tailLines !== undefined) {
          const tailLines = a.tailLines;
          if (typeof tailLines !== "number" || !Number.isInteger(tailLines) || tailLines < 1 || tailLines > 5000) {
            badRequest("tailLines must be an integer between 1 and 5000");
          }
          return {
            content: textContent(await api.read(id, { tailLines, stripAnsi: stripAnsi === true })),
          };
        }
        if (a.cursor !== undefined) {
          const cursor = a.cursor;
          if (!(typeof cursor === "string" || (typeof cursor === "number" && Number.isFinite(cursor)))) {
            badRequest("cursor must be a number or string");
          }
        }
        const silence = optFiniteNumber(a, "silence");
        const pattern = optString(a, "pattern");
        const timeout = optFiniteNumber(a, "timeout");
        const maxBytes = optFiniteNumber(a, "maxBytes");
        const until: Record<string, unknown> = {};
        if (silence !== undefined) until.silence = silence;
        if (pattern !== undefined) until.pattern = pattern;
        const body: Record<string, unknown> = {
          cursor: a.cursor ?? 0,
          until: Object.keys(until).length ? until : { silence: 800 },
          timeout: timeout ?? 25000,
          stripAnsi: stripAnsi === true,
        };
        if (maxBytes !== undefined) body.maxBytes = maxBytes;
        return { content: textContent(await api.read(id, body)) };
      }
      case "write_session": {
        const id = requireId();
        if (typeof id !== "string") return id;
        if (typeof a.data !== "string") badRequest("data must be a string");
        let mode: "line" | "raw" = "line";
        if (a.mode !== undefined) {
          if (a.mode !== "line" && a.mode !== "raw") badRequest("mode must be line or raw");
          mode = a.mode;
        }
        const waitPrompt = optBoolean(a, "waitPrompt");
        const pattern = optString(a, "pattern");
        const silence = optFiniteNumber(a, "silence");
        if (silence !== undefined && silence < 0) badRequest("silence must be a non-negative number");
        const timeoutMs = optFiniteNumber(a, "timeoutMs");
        const stripEcho = optBoolean(a, "stripEcho");
        const stripAnsi = optBoolean(a, "stripAnsi");
        const cursor = a.cursor;
        if (
          cursor !== undefined &&
          !(typeof cursor === "string" || (typeof cursor === "number" && Number.isFinite(cursor)))
        ) {
          badRequest("cursor must be a number or string");
        }
        const waitFor = pattern
          ? { pattern }
          : waitPrompt === true
            ? { prompt: true }
            : silence !== undefined && silence > 0
              ? { silence }
              : undefined;
        const body: Record<string, unknown> = {
          data: a.data,
          mode,
          timeoutMs: timeoutMs ?? 10000,
        };
        if (waitFor !== undefined) body.waitFor = waitFor;
        if (cursor !== undefined) body.cursor = cursor;
        if (stripAnsi !== undefined) body.stripAnsi = stripAnsi;
        if (stripEcho !== undefined) body.stripEcho = stripEcho;
        return { content: textContent(await api.write(id, body)) };
      }
      case "signal_session": {
        const id = requireId();
        if (typeof id !== "string") return id;
        if (a.kind !== "int" && a.kind !== "break") badRequest("kind must be int or break");
        return { content: textContent(await api.signal(id, a.kind)) };
      }
      case "close_session": {
        const id = requireId();
        if (typeof id !== "string") return id;
        return { content: textContent(await api.deleteSession(id)) };
      }
      case "wait_events": {
        const query: Record<string, string | number | undefined> = {};
        if (a.since !== undefined) {
          if (typeof a.since !== "number" || !Number.isSafeInteger(a.since) || a.since < 0) {
            badRequest("since must be a non-negative integer");
          }
          query.since = a.since;
        }
        if (a.kinds !== undefined) {
          if (!Array.isArray(a.kinds) || a.kinds.some((k) => typeof k !== "string")) {
            badRequest(`kinds must be an array containing only: ${EVENT_KINDS.join(", ")}`);
          }
          const kinds = a.kinds as string[];
          for (const kind of kinds) {
            if (!(EVENT_KINDS as readonly string[]).includes(kind)) {
              badRequest(`unknown event kind: ${kind}; allowed: ${EVENT_KINDS.join(", ")}`);
            }
          }
          if (kinds.length > 0) query.kinds = kinds.join(",");
        }
        const sessionId = optString(a, "sessionId");
        if (sessionId !== undefined) query.sessionId = sessionId;
        let timeoutMs = 25000;
        if (a.timeoutMs !== undefined) {
          if (typeof a.timeoutMs !== "number" || !Number.isSafeInteger(a.timeoutMs) || a.timeoutMs < 0) {
            badRequest("timeoutMs must be a non-negative integer");
          }
          timeoutMs = a.timeoutMs;
        }
        query.timeoutMs = timeoutMs;
        if (a.limit !== undefined) {
          if (typeof a.limit !== "number" || !Number.isSafeInteger(a.limit) || a.limit < 1) {
            badRequest("limit must be an integer >= 1");
          }
          query.limit = a.limit;
        }
        return { content: textContent(await api.events(query)) };
      }
      case "rename_session": {
        const id = requireId();
        if (typeof id !== "string") return id;
        const name = trimmedName(a.name);
        return { content: textContent(await api.patchSession(id, { name })) };
      }
      case "reconnect_session": {
        const id = requireId();
        if (typeof id !== "string") return id;
        return { content: textContent(await api.reconnect(id)) };
      }
      case "reconfigure_session": {
        const id = requireId();
        if (typeof id !== "string") return id;
        if (a.name !== undefined) badRequest("name is not accepted by reconfigure_session; use rename_session");
        const body: Record<string, unknown> = {};
        const path = optString(a, "path");
        if (path !== undefined) {
          if (path.trim().length === 0) badRequest("path must not be empty");
          body.path = path;
        }
        if (a.baudRate !== undefined) {
          if (typeof a.baudRate !== "number" || !Number.isSafeInteger(a.baudRate) || a.baudRate <= 0) {
            badRequest("baudRate must be a positive safe integer");
          }
          body.baudRate = a.baudRate;
        }
        if (a.dataBits !== undefined) {
          if (typeof a.dataBits !== "number" || ![5, 6, 7, 8].includes(a.dataBits)) {
            badRequest("dataBits must be 5, 6, 7, or 8");
          }
          body.dataBits = a.dataBits;
        }
        if (a.stopBits !== undefined) {
          if (a.stopBits !== 1 && a.stopBits !== 2) badRequest("stopBits must be 1 or 2");
          body.stopBits = a.stopBits;
        }
        if (a.parity !== undefined) {
          if (
            typeof a.parity !== "string" ||
            !["none", "even", "odd", "mark", "space"].includes(a.parity)
          ) {
            badRequest("parity must be none, even, odd, mark, or space");
          }
          body.parity = a.parity;
        }
        const rtscts = optBoolean(a, "rtscts");
        if (rtscts !== undefined) body.rtscts = rtscts;
        const shell = optString(a, "shell");
        if (shell !== undefined) body.shell = shell;
        const cwd = optString(a, "cwd");
        if (cwd !== undefined) body.cwd = cwd;
        if (a.args !== undefined) {
          if (!Array.isArray(a.args) || a.args.some((x) => typeof x !== "string")) {
            badRequest("args must be an array of strings");
          }
          body.args = a.args;
        }
        if (a.writerPolicy !== undefined) {
          if (a.writerPolicy !== "shared" && a.writerPolicy !== "exclusive-lease" && a.writerPolicy !== "human-only") {
            badRequest("writerPolicy must be shared, exclusive-lease, or human-only");
          }
          body.writerPolicy = a.writerPolicy;
        }
        if (Object.keys(body).length === 0) {
          badRequest("at least one of path, baudRate, dataBits, stopBits, parity, rtscts, shell, cwd, args, writerPolicy is required");
        }
        return { content: textContent(await api.patchSession(id, body)) };
      }
      case "read_log": {
        const id = requireId();
        if (typeof id !== "string") return id;
        let sinceSeq = 1;
        if (a.sinceSeq !== undefined) {
          if (typeof a.sinceSeq !== "number" || !Number.isSafeInteger(a.sinceSeq) || a.sinceSeq < 0) {
            badRequest("sinceSeq must be an integer >= 0");
          }
          sinceSeq = a.sinceSeq;
        }
        let limit = 2000;
        if (a.limit !== undefined) {
          if (typeof a.limit !== "number" || !Number.isSafeInteger(a.limit) || a.limit < 1) {
            badRequest("limit must be an integer >= 1");
          }
          limit = a.limit;
        }
        const grep = optString(a, "grep");
        const query: Record<string, string | number | undefined> = { sinceSeq, limit };
        if (grep !== undefined) query.grep = grep;
        return { content: textContent(await api.log(id, query)) };
      }
      case "lease_session": {
        const id = requireId();
        if (typeof id !== "string") return id;
        const action = a.action;
        if (action !== "claim" && action !== "renew" && action !== "release" && action !== "status") {
          badRequest("action must be claim, renew, release, or status");
        }
        let ttlMs: number | undefined;
        if (a.ttlMs !== undefined) {
          if (
            typeof a.ttlMs !== "number" ||
            !Number.isSafeInteger(a.ttlMs) ||
            a.ttlMs < 5000 ||
            a.ttlMs > 300000
          ) {
            badRequest("ttlMs must be an integer between 5000 and 300000");
          }
          ttlMs = a.ttlMs;
        }
        let force = false;
        if (a.force !== undefined) {
          if (typeof a.force !== "boolean") badRequest("force must be a boolean");
          force = a.force;
        }
        if (force && action !== "release") badRequest("force is only allowed with action release");
        let body: Record<string, unknown> = {};
        if (action === "claim" || action === "renew") {
          if (ttlMs !== undefined) body = { ttlMs };
        } else if (action === "release") {
          if (force) body = { force: true };
        }
        return { content: textContent(await api.lease(id, action, body)) };
      }
      case "whoami":
        return { content: textContent(await api.whoami()) };
      case "get_usage": {
        const tool = optString(a, "tool");
        const topic = optString(a, "topic");
        if (tool !== undefined && topic !== undefined) badRequest("tool and topic cannot both be provided; pass at most one");
        if (tool !== undefined) {
          if (!TOOLS.some((item) => item.name === tool)) {
            badRequest(`unknown tool: ${tool}; available tools: ${TOOLS.map((item) => item.name).join(", ")}`);
          }
          return { content: textContent(renderUsage(TOOLS, { tool, defaultSession })) };
        }
        if (topic !== undefined) {
          if (!(USAGE_TOPICS as readonly string[]).includes(topic)) {
            badRequest(`unknown topic: ${topic}; available topics: ${USAGE_TOPICS.join(", ")}`);
          }
          return { content: textContent(renderUsage(TOOLS, { topic, defaultSession })) };
        }
        return { content: textContent(renderUsage(TOOLS, { defaultSession })) };
      }
      default:
        return { content: textContent(`unknown tool: ${name}`), isError: true };
    }
  } catch (err) {
    return errorResult(err);
  }
}

export function createMcpServer(api: ToolApi, opts: CreateMcpServerOptions = {}): Server {
  const server = new Server(
    { name: "ttyhub", version: "0.1.0" },
    { capabilities: { tools: {} }, instructions: MCP_INSTRUCTIONS },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const client = opts.apiFor ? opts.apiFor(req.params.name, extra) : api;
    const result = await callTool(
      client,
      req.params.name,
      (req.params.arguments ?? {}) as Record<string, unknown>,
      opts.defaultSession,
    );
    return result as CallToolResult;
  });
  return server;
}
