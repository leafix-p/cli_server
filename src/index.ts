#!/usr/bin/env node
import { Command } from "commander";
import rootPkg from "../package.json";
import { buildApp } from "./server/app";
import { defaultConfigPath, loadConfig, saveConfig, newToken, type AppConfig } from "./config";
import { ApiClient, ApiError } from "./cli/client";
import { attach } from "./cli/attach";

/** 对外发布版本 = 三段基础版本；小版本号 versionSuffix 仅用于内部构建递增，发布时去除。 */
const PRODUCT_VERSION = rootPkg.version;

const program = new Command();
program.name("ttyhub").description("终端与串口会话共享 Broker").version(PRODUCT_VERSION);

function makeClient(cfg: AppConfig, opts: { url?: string; token?: string; role?: "operator" | "agent" } = {}): ApiClient {
  const role = opts.role ?? "operator";
  return new ApiClient({
    baseUrl: opts.url ?? `http://127.0.0.1:${cfg.port}`,
    token: opts.token ?? cfg.tokens[role],
  });
}

/** 把 create/open 的串口细参数选项合并进创建请求体；未传的选项不进入 body。 */
function withSerialOptions(body: Record<string, unknown>, opts: Record<string, unknown>): Record<string, unknown> {
  if (opts.dataBits !== undefined) body.dataBits = Number(opts.dataBits);
  if (opts.stopBits !== undefined) body.stopBits = Number(opts.stopBits);
  if (opts.parity !== undefined) body.parity = opts.parity;
  if (opts.rtscts === true) body.rtscts = true;
  return body;
}

program
  .command("serve")
  .description("启动 broker")
  .option("-c, --config <path>", "配置文件路径")
  .option("-p, --port <port>", "监听端口")
  .option("-b, --bind <addr>", "监听地址")
  .option("--restore", "启动时恢复会话元数据")
  .action(async (opts) => {
    const configFile = opts.config ?? defaultConfigPath();
    const cfg = loadConfig(configFile);
    if (opts.port) cfg.port = Number(opts.port);
    if (opts.bind) cfg.bind = opts.bind;
    try {
      const res = await fetch(`http://127.0.0.1:${cfg.port}/api/v1/health`);
      const json = (await res.json()) as { app?: string };
      if (json?.app === "ttyhub") {
        console.error(`已有 CLI Server 实例监听 ${cfg.port}，请先停止它或换端口`);
        process.exit(1);
      }
    } catch {
      /* 无实例，正常启动 */
    }
    const app = buildApp({ config: cfg, configFile, restore: Boolean(opts.restore) });
    await app.listen({ port: cfg.port, host: cfg.bind });
    console.log(`CLI Server 已启动: http://${cfg.bind}:${cfg.port}`);
    console.log(`  operator token: ${cfg.tokens.operator}`);
    console.log(`  agent    token: ${cfg.tokens.agent}`);
    console.log(`  viewer   token: ${cfg.tokens.viewer}`);
    console.log(`  Web UI: http://${cfg.bind}:${cfg.port}/`);
    console.log("按 Ctrl+C 停止");
    const shutdown = async () => {
      await app.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });

program
  .command("create")
  .description("创建会话：create serial COM11 -b 115200 | create shell")
  .argument("<kind>", "serial 或 shell")
  .argument("[port]", "串口名（serial 时必填）")
  .option("-b, --baud <n>", "波特率", "115200")
  .option("--data-bits <n>", "串口数据位：5/6/7/8（默认 8）")
  .option("--stop-bits <n>", "串口停止位：1/2（默认 1）")
  .option("--parity <mode>", "串口校验：none/even/odd/mark/space（默认 none）")
  .option("--rtscts", "启用串口硬件流控 RTS/CTS")
  .option("--name <name>", "会话别名")
  .option("--cwd <dir>", "shell 工作目录")
  .option("--shell <name>", "终端预设：powershell/pwsh/cmd/bash/wsl，或可执行路径")
  .option("-a, --arg <value>", "传给 shell 的参数，可重复", (v: string, prev: string[]) => [...prev, v], [] as string[])
  .option("--url <url>", "服务地址")
  .action(async (kind: string, port: string | undefined, opts) => {
    const cfg = loadConfig();
    const client = makeClient(cfg, { url: opts.url });
    const body =
      kind === "serial"
        ? withSerialOptions({ kind, path: port, baudRate: Number(opts.baud), name: opts.name }, opts)
        : { kind, name: opts.name, cwd: opts.cwd, shell: opts.shell, args: opts.arg };
    const s = await client.createSession(body);
    console.log(JSON.stringify(s));
  });

program
  .command("ls")
  .description("列出会话")
  .option("--url <url>", "服务地址")
  .option("--json", "输出 JSON")
  .action(async (opts) => {
    const cfg = loadConfig();
    const client = makeClient(cfg, { url: opts.url });
    const { sessions } = await client.listSessions();
    if (opts.json) return console.log(JSON.stringify(sessions, null, 2));
    if (sessions.length === 0) return console.log("(没有会话)");
    for (const s of sessions) {
      console.log(`${s.id}  ${s.kind.padEnd(6)} ${String(s.state).padEnd(12)} next=${s.next}  ${s.name ?? ""}`);
    }
  });

program
  .command("shells")
  .description("列出可用的终端（powershell / pwsh / cmd / bash / wsl）")
  .action(async () => {
    const { listShells } = await import("./core/shells");
    for (const s of listShells()) {
      console.log(`${s.available ? "✓" : "·"} ${s.name.padEnd(12)} ${s.command || "(未安装)"}`);
    }
  });

program
  .command("ports")
  .description("列出本机串口及占用它们的会话")
  .option("--json", "输出 JSON")
  .option("--url <url>", "服务地址")
  .action(async (opts) => {
    const cfg = loadConfig();
    const client = makeClient(cfg, { url: opts.url });
    const { ports } = await client.listPorts();
    if (opts.json) return console.log(JSON.stringify(ports, null, 2));
    if (ports.length === 0) return console.log("(没有检测到串口)");
    for (const p of ports) {
      const mark = p.busy ? "●" : "○";
      const held = p.busy ? `  [会话 ${p.sessionId}]` : "";
      console.log(`${mark} ${String(p.path).padEnd(10)} ${p.label}${held}`);
    }
  });

program
  .command("open")
  .description("打开串口并接入终端：open COM11 -b 115200")
  .argument("<port>", "串口名，如 COM11 或 /dev/ttyUSB0")
  .option("-b, --baud <n>", "波特率", "115200")
  .option("--data-bits <n>", "串口数据位：5/6/7/8（默认 8）")
  .option("--stop-bits <n>", "串口停止位：1/2（默认 1）")
  .option("--parity <mode>", "串口校验：none/even/odd/mark/space（默认 none）")
  .option("--rtscts", "启用串口硬件流控 RTS/CTS")
  .option("--name <name>", "会话别名")
  .option("--no-attach", "只创建会话，不进入终端")
  .option("--url <url>", "服务地址")
  .action(async (port: string, opts) => {
    const cfg = loadConfig();
    const client = makeClient(cfg, { url: opts.url });
    const session = await client.createSession(
      withSerialOptions({ kind: "serial", path: port, baudRate: Number(opts.baud), name: opts.name }, opts),
      { reuse: true },
    );
    console.log(`会话 ${session.id} 已打开 ${port} @ ${opts.baud}`);
    if (opts.attach === false) return;
    const code = await attach({
      wsUrl: client.wsUrl(session.id),
      onQuit: () => {
        makeClient(cfg, { url: opts.url }).deleteSession(session.id).catch(() => undefined);
      },
    });
    process.exit(code);
  });

program
  .command("rm")
  .argument("<id>")
  .option("--url <url>")
  .action(async (id: string, opts) => {
    const cfg = loadConfig();
    await makeClient(cfg, { url: opts.url }).deleteSession(id);
    console.log("已删除", id);
  });

program
  .command("read")
  .argument("<id>")
  .option("--cursor <n>", "游标")
  .option("--follow", "持续读取")
  .option("--timeout <ms>", "等待超时", "25000")
  .option("--since <seq>", "从某个 seq 开始")
  .option("--url <url>")
  .action(async (id: string, opts) => {
    const cfg = loadConfig();
    const client = makeClient(cfg, { url: opts.url });
    let cursor: number | string = opts.cursor ? Number(opts.cursor) : Number(opts.since ?? 0);
    do {
      const page = await client.read(id, {
        cursor,
        until: { silence: 800 },
        timeout: Number(opts.timeout),
      });
      for (const c of page.chunks) {
        if (c.dir === "out") process.stdout.write(c.text ?? "");
      }
      cursor = page.cursor;
      if (!opts.follow) break;
    } while (true);
  });

program
  .command("send")
  .argument("<id>")
  .argument("<data>")
  .option("--raw", "不做行结束符处理")
  .option("--wait-prompt", "等待提示符")
  .option("--timeout <ms>", "等待超时", "10000")
  .option("--url <url>")
  .action(async (id: string, data: string, opts) => {
    const cfg = loadConfig();
    const client = makeClient(cfg, { url: opts.url, role: "agent" });
    const res = await client.write(id, {
      data,
      mode: opts.raw ? "raw" : "line",
      waitFor: opts.waitPrompt ? { prompt: true } : { silence: 600 },
      timeoutMs: Number(opts.timeout),
      stripAnsi: true,
    });
    for (const c of res.chunks ?? []) if (c.dir === "out") process.stdout.write(c.text ?? "");
    if (res.timedOut) process.stderr.write("\n[timed out]\n");
  });

program
  .command("signal")
  .argument("<id>")
  .argument("<kind>", "int 或 break")
  .option("--url <url>")
  .action(async (id: string, kind: string, opts) => {
    const cfg = loadConfig();
    await makeClient(cfg, { url: opts.url }).signal(id, kind);
    console.log("已发送", kind);
  });

program
  .command("attach")
  .argument("<id>")
  .option("--url <url>")
  .action(async (id: string, opts) => {
    const cfg = loadConfig();
    const url = opts.url ?? `http://127.0.0.1:${cfg.port}`;
    const client = makeClient(cfg, { url });
    const code = await attach({
      wsUrl: client.wsUrl(id),
      onQuit: () => {
        makeClient(cfg, { url }).deleteSession(id).catch(() => undefined);
      },
    });
    process.exit(code);
  });

program
  .command("token")
  .description("查看或轮换 token")
  .argument("[action]", "list 或 rotate", "list")
  .argument("[role]", "operator / agent / viewer")
  .action((action: string, role?: string) => {
    const cfg = loadConfig();
    if (action === "rotate") {
      const target = (role ?? "operator") as "operator" | "agent" | "viewer";
      cfg.tokens[target] = newToken();
      saveConfig(cfg);
      console.log(`${target} token 已轮换: ${cfg.tokens[target]}`);
      return;
    }
    console.log(`operator: ${cfg.tokens.operator}`);
    console.log(`agent:    ${cfg.tokens.agent}`);
    console.log(`viewer:   ${cfg.tokens.viewer}`);
  });

program
  .command("doctor")
  .option("--url <url>")
  .action(async (opts) => {
    const cfg = loadConfig();
    const client = makeClient(cfg, { url: opts.url });
    const { SerialPort } = await import("serialport");
    const ports = await SerialPort.list();
    console.log("串口:");
    for (const p of ports) console.log(`  ${p.path}  vid=${p.vendorId ?? "?"} pid=${p.productId ?? "?"}`);
    try {
      const h = await client.health();
      const { sessions } = await client.listSessions();
      console.log(`服务: ok (会话 ${h.sessions})`);
      for (const s of sessions) {
        console.log(`  ${s.id} ${s.kind} ${s.state} ${s.params?.path ?? ""}`);
      }
    } catch (err) {
      console.log("服务: 未运行（先执行 ttyhub serve）");
    }
    console.log(`配置: ${(await import("node:path")).join((await import("node:os")).homedir(), ".ttyhub", "config.json")}`);
  });

program
  .command("mcp")
  .description("以 MCP stdio 方式提供服务（需先 ttyhub serve）")
  .option("--url <url>")
  .option("--token <token>")
  .option("--session <id>", "默认会话：read/write 等工具可以省略 id")
  .option("--ensure-server", "服务未启动时尝试拉起")
  .action(async (opts) => {
    const { startMcpServer } = await import("./mcp/server");
    await startMcpServer({
      url: opts.url,
      token: opts.token,
      ensureServer: opts.ensureServer,
      session: opts.session,
    });
  });

program.parseAsync().catch((err) => {
  if (err instanceof ApiError) {
    console.error(`${err.code}: ${err.message}`);
    process.exit(2);
  }
  console.error(err);
  process.exit(1);
});
