import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { candidatePorts, DEFAULT_ENGINE_PORT, ENGINE_PORT_SPAN, redactSecrets } from "./shared";
import { ensureSafeDesktopDataDir } from "./data-dir";

export interface EngineEndpoint {
  /** 形如 http://127.0.0.1:8848，不带结尾斜杠 */
  url: string;
  port: number;
  /** spawned = 桌面端自己拉起并负责退出时关闭；reused = 复用本机已在运行的 broker */
  mode: "spawned" | "reused";
  pid: number | null;
  bind: string;
  logPath: string;
}

export interface EngineStartOptions {
  /** 按配置文件的 bind 以外的方式启动内嵌引擎：false 固定回环，true 固定 0.0.0.0 */
  allowLan: boolean;
  preferredPort?: number;
}

export class EngineError extends Error {
  readonly tail: string;
  constructor(message: string, tail = "") {
    super(message);
    this.name = "EngineError";
    this.tail = tail;
  }
}

interface BrokerConfigShape {
  port?: number;
  tokens?: Partial<Record<"operator" | "agent" | "viewer", string>>;
}

const START_TIMEOUT_MS = 25_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function defaultConfigPath(): string {
  return path.join(os.homedir(), ".ttyhub", "config.json");
}

function readBrokerConfig(file: string): BrokerConfigShape | null {
  try {
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, "utf8")) as BrokerConfigShape;
  } catch {
    return null;
  }
}

function operatorTokenFrom(cfg: BrokerConfigShape | null): string {
  return process.env.TTYHUB_TOKEN_OPERATOR ?? cfg?.tokens?.operator ?? "";
}

async function fetchHealth(port: number, timeoutMs: number): Promise<"ttyhub" | "other" | "down"> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return "other";
    const json = (await res.json().catch(() => null)) as { app?: string } | null;
    return json?.app === "ttyhub" ? "ttyhub" : "other";
  } catch (err) {
    const code = (err as { cause?: { code?: string }; code?: string }).cause?.code ?? (err as { code?: string }).code;
    if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "UND_ERR_SOCKET") return "down";
    return "down";
  }
}

async function verifyToken(port: number, token: string): Promise<boolean> {
  if (!token) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/whoami`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function canListen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

/**
 * 内嵌 CLI Server 引擎的生命周期管理。
 *
 * 渲染层只负责显示，引擎由主进程拉起、探测、记录日志并在桌面端退出时关闭。引擎本身是独立的 CLI Server
 * broker 进程，因此 CLI、MCP、其他浏览器页面仍然能像连接普通 serve 一样接入它。
 */
export class EmbeddedEngine extends EventEmitter {
  private child: ChildProcess | null = null;
  private endpoint: EngineEndpoint | null = null;
  private stopping = false;
  private starting: Promise<EngineEndpoint> | null = null;
  private startToken = 0;
  private recentLog: string[] = [];
  private secrets: string[] = [];
  private exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private readonly rootDir: string;
  private readonly configPath: string;
  private readonly workDir: string | undefined;
  private readonly logPath: string;
  private readonly logFile: string;
  private readonly userDataDir: string | undefined;

  constructor(options: { rootDir?: string; configPath?: string; logDir: string; workDir?: string; userDataDir?: string }) {
    super();
    this.rootDir = options.rootDir ?? EmbeddedEngine.resolveRootDir();
    this.configPath = options.configPath ?? defaultConfigPath();
    this.workDir = options.workDir;
    this.userDataDir = options.userDataDir;
    this.logPath = path.join(options.logDir, "engine.log");
    this.logFile = this.logPath;
    mkdirSync(options.logDir, { recursive: true });
  }

  /** 开发态是仓库根目录；打包后是 resources/broker（broker 位于 asar 之外，便于独立 Node 运行时执行原生模块）。 */
  static resolveRootDir(): string {
    const fromEnv = process.env.CLI_SERVER_DESKTOP_BROKER_ROOT;
    if (fromEnv && existsSync(fromEnv)) return fromEnv;
    const packaged = path.join(process.resourcesPath ?? "", "broker");
    if (process.resourcesPath && existsSync(path.join(packaged, "dist", "index.js"))) return packaged;
    // 开发模式优先用 desktop/scripts/assemble-broker.mjs 备好的自包含暂存目录（自带 Web 产物与生产依赖）
    const staged = path.resolve(__dirname, "..", "build", "broker");
    if (existsSync(path.join(staged, "dist", "index.js"))) return staged;
    // 否则回退仓库根（需要根目录 dist/ 与 public/ 已构建）
    return path.resolve(__dirname, "..", "..");
  }

  getEndpoint(): EngineEndpoint | null {
    return this.endpoint;
  }

  getChildPid(): number | null {
    return this.child?.pid ?? null;
  }

  /** 当前配置（含环境变量覆盖）里的 operator token；只在主进程内部使用，不写日志。 */
  operatorToken(): string {
    return operatorTokenFrom(readBrokerConfig(this.configPath));
  }

  getLogDir(): string {
    return path.dirname(this.logFile);
  }

  getRecentLog(lines = 40): string {
    return this.recentLog.slice(-lines).join("\n");
  }

  private appendLog(stream: "out" | "err" | "sys", text: string): void {
    for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
      if (!rawLine) continue;
      const line = redactSecrets(rawLine, this.secrets);
      this.recentLog.push(`[${stream}] ${line}`);
      if (this.recentLog.length > 500) this.recentLog.splice(0, this.recentLog.length - 500);
      try {
        appendFileSync(this.logFile, `${new Date().toISOString()} [${stream}] ${line}\n`, "utf8");
      } catch {
        /* 日志文件写失败不影响引擎本身 */
      }
    }
  }

  private resolveRuntime(): { node: string; entry: string } {
    const isWin = process.platform === "win32";
    const runtime = isWin ? path.join(this.rootDir, "runtime", "node.exe") : path.join(this.rootDir, "runtime", "node");
    const node = existsSync(runtime) ? runtime : process.env.CLI_SERVER_DESKTOP_NODE || "node";
    const entry = path.join(this.rootDir, "dist", "index.js");
    if (!existsSync(entry)) {
      throw new EngineError(`未找到内嵌引擎入口：${entry}`, "开发环境请先在项目根目录运行 npm run build；打包版本请重新安装桌面端。");
    }
    if (!existsSync(path.join(this.rootDir, "public", "index.html"))) {
      throw new EngineError(`未找到内嵌控制台资源：${path.join(this.rootDir, "public", "index.html")}`, "请先构建 Web 控制台（npm run build）。");
    }
    return { node, entry };
  }

  /** 复用模式缓存前重新确认本机已有 broker 仍存活且 operator token 仍有效。 */
  private async reusedEndpointHealthy(endpoint: EngineEndpoint): Promise<boolean> {
    const token = operatorTokenFrom(readBrokerConfig(this.configPath));
    if (token) this.secrets = [token];
    if (!token) return false;
    if ((await fetchHealth(endpoint.port, 900)) !== "ttyhub") return false;
    return verifyToken(endpoint.port, token);
  }

  /** 启动或复用内嵌引擎。并发调用共享同一次启动。 */
  async start(options: EngineStartOptions): Promise<EngineEndpoint> {
    if (this.starting) return this.starting;
    this.stopping = false;
    if (this.endpoint) {
      const existing = this.endpoint;
      if (existing.mode === "spawned") return existing;
      const checkToken = this.startToken;
      const healthy = await this.reusedEndpointHealthy(existing);
      if (this.stopping || this.startToken !== checkToken) throw new EngineError("本地引擎启动已取消");
      if (healthy) return existing;
      if (this.endpoint === existing) {
        this.endpoint = null;
        this.appendLog("sys", `复用的本机服务 ${existing.url} 已不可用，重新探测或启动内嵌引擎`);
      }
      if (this.starting) return this.starting;
    }
    const token = ++this.startToken;
    const run = this.doStart(options, token).finally(() => {
      if (this.starting === run) this.starting = null;
    });
    this.starting = run;
    return run;
  }

  private assertStartActive(token: number): void {
    if (this.stopping || token !== this.startToken) throw new EngineError("本地引擎启动已取消");
  }

  private async doStart(options: EngineStartOptions, token: number): Promise<EngineEndpoint> {
    this.exited = null;
    this.recentLog = [];
    const cfgBefore = readBrokerConfig(this.configPath);
    const secretToken = operatorTokenFrom(cfgBefore);
    if (secretToken) this.secrets = [secretToken];

    const ports = candidatePorts([options.preferredPort, cfgBefore?.port ?? DEFAULT_ENGINE_PORT], DEFAULT_ENGINE_PORT, ENGINE_PORT_SPAN);
    const bind = options.allowLan ? "0.0.0.0" : "127.0.0.1";

    for (const port of ports) {
      this.assertStartActive(token);
      const health = await fetchHealth(port, 900);
      this.assertStartActive(token);
      if (health === "ttyhub") {
        // 本机已有同款 broker（例如用户先跑了 serve）：token 对得上就直接复用，不重复拉起。
        const tokenOk = await verifyToken(port, secretToken);
        this.assertStartActive(token);
        if (tokenOk) {
          this.endpoint = { url: `http://127.0.0.1:${port}`, port, mode: "reused", pid: null, bind: "（由已有实例决定）", logPath: this.logPath };
          this.appendLog("sys", `复用本机已在运行的 CLI Server：127.0.0.1:${port}`);
          return this.endpoint;
        }
        continue;
      }
      const canBind = await canListen(port);
      this.assertStartActive(token);
      if (!canBind) continue;
      return this.spawnOn(port, bind, token);
    }
    throw new EngineError(
      "本机没有可用的端口来启动内嵌引擎",
      `已尝试端口：${ports.join("、")}。请关闭占用这些端口的程序，或在桌面端连接一台已运行的远程服务。`,
    );
  }

  private async spawnOn(port: number, bind: string, startToken: number): Promise<EngineEndpoint> {
    this.assertStartActive(startToken);
    const { node, entry } = this.resolveRuntime();
    this.appendLog("sys", `启动内嵌引擎：${bind}:${port}`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    if (this.workDir) {
      // 桌面端托管时把默认终端工作目录放到应用可写数据区，而不是安装目录下的 resources/broker/tmp_cli。
      try {
        mkdirSync(this.workDir, { recursive: true });
        env.TTYHUB_WORKDIR = this.workDir;
      } catch (err) {
        throw new EngineError(`无法创建终端默认工作目录：${this.workDir}（${(err as Error).message}）`, this.getRecentLog());
      }
    }
    // 相对或位于安装目录内的 dataDir 会随覆盖安装被清空：启动前迁到安装目录外并交给 broker 写回绝对路径。
    if (!env.TTYHUB_DATA_DIR) {
      const dataDirPlan = ensureSafeDesktopDataDir({
        configPath: this.configPath,
        brokerRoot: this.rootDir,
        fallbackRoot: this.userDataDir ?? path.dirname(this.configPath),
      });
      if (dataDirPlan.message) this.appendLog("sys", dataDirPlan.message);
      if (dataDirPlan.dataDir) env.TTYHUB_DATA_DIR = dataDirPlan.dataDir;
    }
    let child: ChildProcess;
    try {
      // 桌面端退出会结束内嵌引擎；启动时用 --restore 恢复上次仍活跃的会话（同 id 重建、续接历史）。
      child = spawn(node, [entry, "serve", "-c", this.configPath, "--port", String(port), "--bind", bind, "--restore"], {
        cwd: this.rootDir,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      throw new EngineError(`无法启动内嵌引擎进程：${(err as Error).message}`, this.getRecentLog());
    }
    this.child = child;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.appendLog("out", chunk));
    child.stderr?.on("data", (chunk: string) => this.appendLog("err", chunk));
    child.once("error", (err) => {
      this.appendLog("sys", `引擎进程错误：${err.message}`);
      this.exited = { code: null, signal: null };
    });
    child.once("exit", (code, signal) => {
      this.exited = { code, signal };
      this.appendLog("sys", `引擎进程退出（code=${code ?? "null"}, signal=${signal ?? "null"}）`);
      if (!this.stopping) {
        const wasOwned = this.endpoint?.mode === "spawned" && this.endpoint.pid === child.pid;
        this.child = null;
        this.endpoint = null;
        if (wasOwned) this.emit("exit", { code, signal });
      }
    });

    const deadline = Date.now() + START_TIMEOUT_MS;
    let healthy = false;
    while (Date.now() < deadline) {
      this.assertStartActive(startToken);
      if (this.exited) break;
      if ((await fetchHealth(port, 700)) === "ttyhub") {
        healthy = true;
        break;
      }
      await sleep(140);
    }
    this.assertStartActive(startToken);
    if (!healthy) {
      const exitInfo = this.exited as { code: number | null; signal: NodeJS.Signals | null } | null;
      await this.stop();
      const why = exitInfo ? `引擎进程提前退出（code=${exitInfo.code ?? "null"}）` : `等待引擎就绪超时（${START_TIMEOUT_MS / 1000} 秒）`;
      throw new EngineError(`本地引擎启动失败：${why}`, this.getRecentLog());
    }

    // 引擎就绪后读取它写入配置的 operator token（首次运行会新生成）。
    let token = "";
    const cfgAfter = readBrokerConfig(this.configPath);
    token = operatorTokenFrom(cfgAfter);
    if (token) this.secrets = [token];
    if (!token || !(await verifyToken(port, token))) {
      await this.stop();
      throw new EngineError("本地引擎已启动，但无法用 operator token 登录", this.getRecentLog(20));
    }
    this.assertStartActive(startToken);

    this.exited = null;
    this.endpoint = { url: `http://127.0.0.1:${port}`, port, mode: "spawned", pid: child.pid ?? null, bind, logPath: this.logFile };
    // 再走一遍已输出行，把后拿到的 token 从内存日志里也擦掉。
    this.recentLog = this.recentLog.map((line) => redactSecrets(line, this.secrets));
    this.appendLog("sys", `内嵌引擎就绪：${this.endpoint.url}（pid=${this.endpoint.pid}）`);
    return this.endpoint;
  }

  /** 关闭自己拉起的引擎；复用的已有实例不动。quit 时调用，可重复调用。 */
  async stop(): Promise<void> {
    this.stopping = true;
    this.startToken += 1;
    this.endpoint = null;
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || !child.pid) return;
    const pid = child.pid;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(forceTimer);
        clearTimeout(giveUpTimer);
        resolve();
      };
      child.once("exit", finish);
      const forceTimer = setTimeout(() => {
        if (process.platform === "win32") {
          try {
            spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          } catch {
            /* 进程可能刚好退出 */
          }
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }
      }, 600);
      const giveUpTimer = setTimeout(finish, 2600);
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
      }
    });
    // Windows 上 broker 被终止时可能留下它拉起的 shell/串口辅助进程，按进程树再清一次。
    if (process.platform === "win32") {
      await new Promise<void>((resolve) => {
        try {
          const k = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          k.once("exit", () => resolve());
          k.once("error", () => resolve());
          setTimeout(resolve, 1500);
        } catch {
          resolve();
        }
      });
    }
  }
}
