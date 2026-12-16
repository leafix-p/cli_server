import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import { MCP_INSTRUCTIONS, TOOLS } from "../src/mcp/tools";

const OP = "static-operator-token-for-stdio-tests";

function fakeService(registry: SessionRegistry): SessionService {
  let n = 0;
  return {
    async create(input) {
      return registry.create({
        id: `s${++n}`,
        kind: input.kind,
        name: input.name,
        params: input.params,
        createdBy: input.createdBy,
        deviceKey: input.deviceKey,
        createdByActor: input.createdByActor,
        createdByConnectionId: input.createdByConnectionId,
      });
    },
    async write() {},
    async signal() {},
    async close(session) {
      session.close();
      registry.remove(session.id);
    },
  };
}

const apps: FastifyInstance[] = [];
const clients: Client[] = [];
const dirs: string[] = [];

function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  return { ...env, ...extra };
}

async function startBroker(): Promise<{ baseUrl: string; dir: string; auditFile: string }> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ttyhub-mcp-stdio-"));
  dirs.push(dir);
  const registry = new SessionRegistry({ ringBytes: 1024 * 1024, maxSessions: 32, ringBytesTotal: 64 * 1024 * 1024 });
  const auditFile = path.join(dir, "audit.jsonl");
  const app = buildApp({
    config: {
      port: 0,
      dataDir: path.join(dir, "data"),
      tokens: { operator: OP, agent: "static-agent-token-for-stdio-tests", viewer: "static-viewer-token-for-stdio-tests" },
      limits: { maxSessions: 32, ringBytesTotal: 64 * 1024 * 1024, idleTimeoutMs: 0 },
    },
    registry,
    sessions: fakeService(registry),
    agentsFile: path.join(dir, "agents.json"),
    auditFile,
  });
  apps.push(app);
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  return { baseUrl: address.replace("0.0.0.0", "127.0.0.1"), dir, auditFile };
}

async function connectStdio(
  broker: { baseUrl: string; dir: string },
  token: string,
  extraArgs: string[] = [],
): Promise<{ client: Client; transport: StdioClientTransport }> {
  const tsxCli = path.resolve("node_modules/tsx/dist/cli.mjs");
  const entry = path.resolve("src/index.ts");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsxCli, entry, "mcp", "--url", broker.baseUrl, "--token", token, ...extraArgs],
    cwd: process.cwd(),
    env: cleanEnv({ HOME: broker.dir, USERPROFILE: broker.dir }),
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += String(chunk);
  });
  const client = new Client({ name: "ttyhub-stdio-test", version: "0.0.1" });
  try {
    await client.connect(transport);
  } catch (err) {
    throw new Error(`stdio MCP 启动/握手失败: ${(err as Error).message}\nstderr: ${stderr}`);
  }
  clients.push(client);
  return { client, transport };
}

function textOf(result: any): string {
  return (result?.content ?? [])
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join("");
}

afterEach(async () => {
  for (const client of clients.splice(0)) {
    try {
      await client.close();
    } catch {
      /* 忽略关闭错误 */
    }
  }
  for (const app of apps.splice(0)) {
    try {
      await app.close();
    } catch {
      /* 忽略关闭竞态 */
    }
  }
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows 文件锁忽略 */
    }
  }
});

describe("ttyhub mcp stdio（真实子进程 + 官方 SDK Client）", () => {
  it(
    "可启动、initialize 含简版参数说明、tools/list 15 个工具、tools/call get_usage 主动查用法、whoami 与 mcp.tool_call 审计、缺省 id 报错",
    async () => {
      const broker = await startBroker();
      const create = await fetch(`${broker.baseUrl}/api/v1/agents`, {
        method: "POST",
        headers: { authorization: `Bearer ${OP}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "stdio-bot", client: "claude-code", role: "agent", scope: "all" }),
      });
      expect(create.status).toBe(201);
      const { agent, token } = (await create.json()) as { agent: any; token: string };

      const { client, transport } = await connectStdio(broker, token);
      expect(transport.pid).toBeGreaterThan(0);
      expect(client.getInstructions()).toBe(MCP_INSTRUCTIONS);
      expect(client.getServerVersion()).toEqual({ name: "ttyhub", version: "0.1.0" });
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
      for (const tool of TOOLS) {
        const remote = listed.tools.find((t) => t.name === tool.name)!;
        expect(remote.description).toBe(tool.description);
      }
      expect(listed.tools.map((t) => t.name)).toContain("get_usage");
      expect(client.getInstructions()).toContain('get_usage({"tool":"<工具名>"})');

      // 智能体主动查询用法：stdin/stdout 协议调用本地 get_usage，不访问 broker，也不产生 mcp.tool_call。
      const usage: any = await client.callTool({ name: "get_usage", arguments: { tool: "read_session" } });
      expect(usage.isError).toBeFalsy();
      const usageText = textOf(usage);
      expect(usageText).toContain("调用形式：`read_session(");
      expect(usageText).toContain("tailLines");
      expect(usageText).toContain("默认 0");
      expect(usageText).toContain("示例：");
      expect(usageText).toContain("没有默认会话");
      const overview: any = await client.callTool({ name: "get_usage", arguments: {} });
      expect(overview.isError).toBeFalsy();
      expect(textOf(overview)).toContain("## 工具速查（15 个）");
      for (const tool of TOOLS) expect(textOf(overview)).toContain(`\`${tool.name}(`);
      const usageTopic: any = await client.callTool({ name: "get_usage", arguments: { topic: "lease" } });
      expect(usageTopic.isError).toBeFalsy();
      expect(textOf(usageTopic)).toContain("LEASE_HELD");

      // 工具经 stdio → broker HTTP REST；whoami 使用 AgentConnection 身份。
      const who: any = await client.callTool({ name: "whoami", arguments: {} });
      expect(who.isError).toBeFalsy();
      const me = JSON.parse(textOf(who));
      expect(me.actor).toBe(`agent:${agent.id}`);
      expect(me.role).toBe("agent");
      expect(me.scope).toBe("all");
      expect(me.connectionId).toBe(agent.id);
      expect(me.capabilities.write).toBe(true);

      // 无 --session 时，需要 id 的工具返回旧固定文本（isError result，非协议错误）。
      const noId: any = await client.callTool({ name: "read_session", arguments: {} });
      expect(noId.isError).toBe(true);
      expect(textOf(noId)).toBe(
        "missing id：当前 MCP 没有 --session 默认会话，请显式传 id（先 list_sessions 拿会话 id）",
      );

      // 建会话并记住返回的 id；后续显式 id 操作生效。
      const created: any = await client.callTool({ name: "create_session", arguments: { kind: "shell", name: "stdio-e2e" } });
      expect(created.isError).toBeFalsy();
      const session = JSON.parse(textOf(created));
      expect(session.createdByConnectionId).toBe(agent.id);
      const listedSessions = JSON.parse(textOf(await client.callTool({ name: "list_sessions", arguments: {} })));
      expect(listedSessions.sessions.map((s: any) => s.id)).toEqual([session.id]);

      // stdio 的 ApiClient 为每次工具 REST 请求附带 x-ttyhub-mcp-tool，产生 mcp.tool_call 审计。
      const audit = readFileSync(broker.auditFile, "utf8");
      expect(audit).not.toContain(token);
      expect(audit).not.toContain("ttyhub_ag_");
      const records = audit
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const whoCall = records.find(
        (r) => r.action === "mcp.tool_call" && r.detail?.tool === "whoami" && r.actor === `agent:${agent.id}`,
      );
      expect(whoCall).toMatchObject({
        role: "agent",
        via: "bearer",
        connectionId: agent.id,
        ok: true,
        status: 200,
        path: "/api/v1/whoami",
        detail: { tool: "whoami", restAction: null, restStatus: 200 },
      });
      const createCall = records.find(
        (r) => r.action === "mcp.tool_call" && r.detail?.tool === "create_session" && r.actor === `agent:${agent.id}`,
      );
      expect(createCall).toMatchObject({
        sessionId: session.id,
        path: "/api/v1/sessions",
        status: 201,
        ok: true,
        detail: { tool: "create_session", restAction: "session.create", restStatus: 201 },
      });
      expect(records.some((r) => r.action === "session.create" && r.sessionId === session.id)).toBe(true);
      expect(records.some((r) => r.action === "mcp.tool_call" && r.detail?.tool === "get_usage")).toBe(false);

      // 第二份 stdio 进程带 --session：省略 id 的工具作用于默认会话。
      const second = await connectStdio(broker, token, ["--session", session.id]);
      const usageWithDefault: any = await second.client.callTool({ name: "get_usage", arguments: {} });
      expect(usageWithDefault.isError).toBeFalsy();
      expect(textOf(usageWithDefault)).toContain(`stdio 默认会话 \`${session.id}\``);
      const logResult: any = await second.client.callTool({ name: "read_log", arguments: {} });
      expect(logResult.isError).toBeFalsy();
      expect(JSON.parse(textOf(logResult))).toEqual({ chunks: [] });
    },
    30000,
  );
});
