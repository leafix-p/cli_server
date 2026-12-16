import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { spawn } from "node:child_process";
import { loadConfig } from "../config";
import { ApiClient } from "../cli/client";
import { createMcpServer } from "./tools";

export { TOOLS, callTool, MCP_INSTRUCTIONS, createMcpServer, EVENT_KINDS } from "./tools";
export type { ToolDef, ToolResult, ToolApi, CreateMcpServerOptions, McpRequestInfo } from "./tools";

export interface McpOptions {
  url?: string;
  token?: string;
  ensureServer?: boolean;
  /** 默认会话：read/write 等可以省略 id，直接作用于它 */
  session?: string;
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
  // 显式给出 --url 与 --token 时不需要读取（并在缺失时创建）用户配置。
  const cfg = !opts.url || !opts.token ? loadConfig() : undefined;
  const baseUrl = opts.url ?? `http://127.0.0.1:${cfg!.port}`;
  if (opts.ensureServer) await ensureServer(baseUrl);
  const client = new ApiClient({ baseUrl, token: opts.token ?? cfg!.tokens.agent });

  const server = createMcpServer(client, { defaultSession: opts.session });
  await server.connect(new StdioServerTransport());
}
