import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { spawn } from "node:child_process";
import { loadConfig } from "../config";
import { ApiClient } from "../cli/client";

export interface McpOptions {
  url?: string;
  token?: string;
  ensureServer?: boolean;
  /** 默认会话：read/write 等可以省略 id，直接作用于它 */
  session?: string;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const TOOLS: ToolDef[] = [
  {
    name: "create_session",
    description:
      "创建串口或终端会话。串口：{kind:serial, path:COM11, baudRate:115200}；终端：{kind:shell, shell:powershell|pwsh|cmd|bash|wsl}。串口名可用 list_ports 查；reuse:true 时复用已打开的同一串口会话",
    inputSchema: {
      type: "object",
      required: ["kind"],
      properties: {
        kind: { type: "string", enum: ["serial", "shell"] },
        path: { type: "string" },
        baudRate: { type: "number" },
        name: { type: "string" },
        reuse: { type: "boolean", description: "同一设备已有会话时直接复用而不是报 409" },
        cwd: { type: "string" },
        shell: {
          type: "string",
          description: "终端预设或可执行路径：powershell / pwsh / cmd / bash / wsl",
        },
        args: { type: "array", items: { type: "string" }, description: "传给 shell 的参数" },
        cols: { type: "number" },
        rows: { type: "number" },
      },
    },
  },
  {
    name: "list_ports",
    description: "列出本机串口（path、label、是否已被会话占用），打开串口前先调用它拿端口名",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_sessions",
    description: "列出会话，返回 id、state、head、next（next 用作 read 的初始 cursor）",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "read_session",
    description: "增量读取会话输出；cursor 使用上次返回的 cursor。省略 id 时用启动参数 --session 指定的默认会话",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "省略时用默认会话" },
        cursor: { type: ["number", "string"] },
        silence: { type: "number" },
        pattern: { type: "string" },
        timeout: { type: "number" },
        maxBytes: { type: "number" },
      },
    },
  },
  {
    name: "write_session",
    description: "向会话写入并可选等待输出；一次调用拿到命令结果。省略 id 时用启动参数 --session 指定的默认会话",
    inputSchema: {
      type: "object",
      required: ["data"],
      properties: {
        id: { type: "string", description: "省略时用默认会话" },
        data: { type: "string" },
        mode: { type: "string", enum: ["line", "raw"] },
        waitPrompt: { type: "boolean" },
        pattern: { type: "string" },
        timeoutMs: { type: "number" },
      },
    },
  },
  {
    name: "signal_session",
    description: "发送 Ctrl-C 或 break。省略 id 时用启动参数 --session 指定的默认会话",
    inputSchema: {
      type: "object",
      required: ["kind"],
      properties: {
        id: { type: "string", description: "省略时用默认会话" },
        kind: { type: "string", enum: ["int", "break"] },
      },
    },
  },
  {
    name: "close_session",
    description: "关闭并销毁会话。省略 id 时用启动参数 --session 指定的默认会话",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "省略时用默认会话" } } },
  },
];

export async function callTool(
  client: ApiClient,
  name: string,
  args: Record<string, unknown>,
  defaultSession?: string,
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  const text = (v: unknown) => [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }];
  const requireId = (): string | { content: { type: "text"; text: string }[]; isError: true } => {
    const id = (args.id as string | undefined) ?? defaultSession;
    if (id) return id;
    const msg = `missing id：当前 MCP 没有 --session 默认会话，请显式传 id（先 list_sessions 拿会话 id）`;
    return { content: text(msg) as { type: "text"; text: string }[], isError: true };
  };
  try {
    switch (name) {
      case "create_session": {
        const body: Record<string, unknown> = { kind: args.kind };
        for (const k of ["path", "baudRate", "name", "cwd", "shell", "args", "cols", "rows"]) {
          if (args[k] !== undefined) body[k] = args[k];
        }
        return { content: text(await client.createSession(body, { reuse: args.reuse === true })) };
      }
      case "list_ports":
        return { content: text(await client.listPorts()) };
      case "list_sessions":
        return { content: text(await client.listSessions()) };
      case "read_session": {
        const id = requireId();
        if (typeof id !== "string") return id;
        const until: Record<string, unknown> = {};
        if (args.silence !== undefined) until.silence = args.silence;
        if (args.pattern !== undefined) until.pattern = args.pattern;
        return {
          content: text(
            await client.read(id, {
              cursor: args.cursor ?? 0,
              until: Object.keys(until).length ? until : { silence: 800 },
              timeout: args.timeout ?? 25000,
              maxBytes: args.maxBytes,
            }),
          ),
        };
      }
      case "write_session": {
        const id = requireId();
        if (typeof id !== "string") return id;
        const waitFor = args.pattern
          ? { pattern: args.pattern }
          : args.waitPrompt
            ? { prompt: true }
            : undefined;
        return {
          content: text(
            await client.write(id, {
              data: args.data,
              mode: args.mode ?? "line",
              waitFor,
              timeoutMs: args.timeoutMs ?? 10000,
            }),
          ),
        };
      }
      case "signal_session": {
        const id = requireId();
        if (typeof id !== "string") return id;
        return { content: text(await client.signal(id, args.kind as string)) };
      }
      case "close_session": {
        const id = requireId();
        if (typeof id !== "string") return id;
        return { content: text(await client.deleteSession(id)) };
      }
      default:
        return { content: text(`unknown tool: ${name}`), isError: true };
    }
  } catch (err) {
    return { content: text(`${(err as Error).name}: ${(err as Error).message}`), isError: true };
  }
}

async function ensureServer(baseUrl: string): Promise<void> {
  try {
    const res = await fetch(`${baseUrl}/api/v1/health`);
    const json = (await res.json()) as { app?: string };
    if (json?.app === "ttyhub") return;
  } catch {
    /* 继续尝试拉起 */
  }
  const child = spawn(process.execPath, [process.argv[1]!, "serve"], { detached: true, stdio: "ignore" });
  child.unref();
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    try {
      const res = await fetch(`${baseUrl}/api/v1/health`);
      const json = (await res.json()) as { app?: string };
      if (json?.app === "ttyhub") return;
    } catch {
      /* 继续等 */
    }
  }
  throw new Error("无法启动 ttyhub serve，请手动运行");
}

export async function startMcpServer(opts: McpOptions): Promise<void> {
  const cfg = loadConfig();
  const baseUrl = opts.url ?? `http://127.0.0.1:${cfg.port}`;
  if (opts.ensureServer) await ensureServer(baseUrl);
  const client = new ApiClient({ baseUrl, token: opts.token ?? cfg.tokens.agent });

  const server = new Server({ name: "ttyhub", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) =>
    callTool(client, req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>, opts.session),
  );
  await server.connect(new StdioServerTransport());
}
