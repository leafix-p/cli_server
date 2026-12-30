import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ElevatedMessageDecoder,
  ELEVATED_SHELL_PROTOCOL_VERSION,
  encodeElevatedMessage,
  type ElevatedShellBrokerMessage,
  type ElevatedShellHostMessage,
  type ElevatedShellStartConfig,
} from "./elevated-shell-protocol";
import { buildShellLaunchArgs, defaultShell, type ShellHooks, type ShellOptions, type ShellProcess } from "./shell";

const ELEVATION_START_TIMEOUT_MS = 5 * 60 * 1000;
const ELEVATION_CLOSE_TIMEOUT_MS = 4000;

export interface ElevatedShellAdapterDeps {
  /** 测试可注入平台/启动器，并允许普通权限测试宿主通过桥。正常调用不传。 */
  platform?: NodeJS.Platform;
  launch?: (pipe: string) => ChildProcess;
  allowMedium?: boolean;
}

function powershellLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function quoteWindowsArgument(value: string): string {
  if (value.length > 0 && !/[\s"]/.test(value)) return value;
  let quoted = '"';
  let backslashes = 0;
  for (const char of value) {
    if (char === "\\") {
      backslashes += 1;
      continue;
    }
    if (char === '"') {
      quoted += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
      continue;
    }
    quoted += "\\".repeat(backslashes) + char;
    backslashes = 0;
  }
  return `${quoted}${"\\".repeat(backslashes * 2)}"`;
}

function locateDistFile(name: string): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, name),
    path.resolve(here, "..", "..", "dist", name),
    path.resolve(process.cwd(), "dist", name),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error(`管理员终端组件 ${name} 尚未构建，请先运行 npm run desktop:assets`);
  return found;
}

/**
 * 普通 bridge 进程创建命名管道，并仅接受高完整性（UAC 提权）客户端；高权限 Node 宿主持有 ConPTY。
 * 随机管道名不是认证秘密，普通权限进程即使知道管道名也无法接入。
 */
export class ElevatedShellAdapter implements ShellProcess {
  private bridgeProcess: ChildProcess | null = null;
  private helperProcess: ChildProcess | null = null;
  private helperStderr = "";
  private hostPid = 0;
  private started = false;
  private exited = false;
  private closed = false;
  private closing: Promise<void> | null = null;
  private startResolve: (() => void) | null = null;
  private startReject: ((error: Error) => void) | null = null;
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly exitWaiters: (() => void)[] = [];

  constructor(
    private readonly opts: ShellOptions,
    private readonly hooks: ShellHooks,
    private readonly deps: ElevatedShellAdapterDeps = {},
  ) {}

  start(): Promise<void> {
    if ((this.deps.platform ?? process.platform) !== "win32") return Promise.reject(new Error("管理员终端仅支持 Windows"));
    if (this.closed) return Promise.reject(new Error("管理员终端已关闭"));
    const command = this.opts.shell ?? defaultShell();
    const args = buildShellLaunchArgs(command, this.opts.args ?? [], this.opts.psReadLineHistory);
    const env: Record<string, string> = { ...(this.opts.env ?? {}) };
    const config: ElevatedShellStartConfig = {
      command,
      args,
      cwd: this.opts.cwd || process.cwd(),
      cols: this.opts.cols,
      rows: this.opts.rows,
      env,
    };
    const pipeName = `ttyhub-elevated-${process.pid}-${randomUUID()}`;
    const pipePath = `\\\\.\\pipe\\${pipeName}`;

    return new Promise<void>((resolve, reject) => {
      this.startResolve = resolve;
      this.startReject = reject;
      this.startTimer = setTimeout(() => this.failStart("等待 Windows 管理员授权超时"), ELEVATION_START_TIMEOUT_MS);
      let bridge: ChildProcess;
      try {
        const bridgeExe = locateDistFile("elevated-pipe-bridge.exe");
        bridge = spawn(bridgeExe, ["--pipe", pipeName, ...(this.deps.allowMedium ? ["--allow-medium"] : [])], {
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (error) {
        this.failStart(error instanceof Error ? error.message : String(error));
        return;
      }
      this.bridgeProcess = bridge;
      this.trackBridge(bridge, pipePath, config);
    });
  }

  write(bytes: Uint8Array): Promise<void> {
    if (this.closed || !this.started || !this.bridgeProcess?.stdin?.writable) return Promise.resolve();
    this.send({ type: "input", data: Buffer.from(bytes).toString("base64") });
    return Promise.resolve();
  }

  resize(cols: number, rows: number): void {
    if (this.closed || !this.started) return;
    this.send({ type: "resize", cols, rows });
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const wasStarted = this.started;
    this.closed = true;
    if (this.exited || (!wasStarted && !this.helperProcess)) {
      this.closing = Promise.resolve();
      return this.closing;
    }
    this.send({ type: "kill" });
    this.closing = new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      this.exitWaiters.push(finish);
      const timer = setTimeout(() => {
        this.bridgeProcess?.kill();
        try {
          this.helperProcess?.kill();
        } catch {
          /* 高权限辅助进程可能已经退出 */
        }
        this.finishExit(-1, true);
        finish();
      }, ELEVATION_CLOSE_TIMEOUT_MS);
    });
    return this.closing;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private trackBridge(bridge: ChildProcess, pipePath: string, config: ElevatedShellStartConfig): void {
    const decoder = new ElevatedMessageDecoder<ElevatedShellHostMessage>();
    let preface = "";
    let ready = false;
    bridge.stdout?.setEncoding("utf8");
    bridge.stdout?.on("data", (chunk: string) => {
      try {
        if (!ready) {
          preface += chunk;
          const newline = preface.indexOf("\n");
          if (newline < 0) return;
          if (preface.slice(0, newline).trim() !== "READY") throw new Error("管理员终端管道桥握手失败");
          ready = true;
          const rest = preface.slice(newline + 1);
          preface = "";
          this.launchElevatedHelper(pipePath);
          if (rest) decoder.push(rest, (message) => this.handleHostMessage(message, config));
          return;
        }
        decoder.push(chunk, (message) => this.handleHostMessage(message, config));
      } catch (error) {
        this.failStart(error instanceof Error ? error.message : String(error));
      }
    });
    let bridgeError = "";
    bridge.stderr?.setEncoding("utf8");
    bridge.stderr?.on("data", (chunk: string) => {
      if (bridgeError.length < 4096) bridgeError += chunk;
    });
    bridge.once("error", (error) => {
      if (!this.started) this.failStart(`无法启动管理员终端管道桥：${error.message}`);
    });
    bridge.once("exit", (code) => {
      if (this.exited) return;
      if (!this.started) this.failStart(`管理员终端管道桥提前退出（代码 ${code ?? "未知"}）${bridgeError.trim() ? `：${bridgeError.trim()}` : ""}`);
      else this.finishExit(-1, false);
    });
  }

  private handleHostMessage(message: ElevatedShellHostMessage, config: ElevatedShellStartConfig): void {
    if (message.type === "hello") {
      if (message.version !== ELEVATED_SHELL_PROTOCOL_VERSION) {
        this.failStart(`管理员终端宿主协议版本不兼容：${message.version}`);
        return;
      }
      this.send({ type: "start", config });
      return;
    }
    if (message.type === "started") {
      if (this.started) return;
      this.started = true;
      this.hostPid = message.pid;
      if (this.startTimer) clearTimeout(this.startTimer);
      this.startTimer = null;
      this.hooks.onSys("started", {
        shell: this.opts.shell ?? defaultShell(),
        pid: this.helperProcess?.pid ?? message.pid,
        childPid: message.pid,
        elevated: true,
      });
      const resolve = this.startResolve;
      this.startResolve = null;
      this.startReject = null;
      resolve?.();
      return;
    }
    if (message.type === "data") {
      if (this.started && !this.closed) this.hooks.onData(Buffer.from(message.data, "base64"));
      return;
    }
    if (message.type === "error") {
      if (!this.started) this.failStart(message.message);
      else this.hooks.onSys("elevated_helper_error", { message: message.message });
      return;
    }
    if (message.type === "exit") this.finishExit(message.code, false);
  }

  private launchElevatedHelper(pipePath: string): void {
    if (this.deps.launch) {
      this.trackHelper(this.deps.launch(pipePath));
      return;
    }
    const hostScript = locateDistFile("elevated-shell-host.js");
    const helperArgs = [hostScript, "--pipe", pipePath].map(quoteWindowsArgument).join(" ");
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "try {",
      `  $p = Start-Process -FilePath ${powershellLiteral(process.execPath)} -ArgumentList ${powershellLiteral(helperArgs)} -Verb RunAs -WindowStyle Hidden -PassThru -Wait`,
      "  exit $p.ExitCode",
      "} catch {",
      "  [Console]::Error.WriteLine($_.Exception.Message)",
      "  exit 1223",
      "}",
    ].join("\n");
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const powershell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const helper = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    this.trackHelper(helper);
  }

  private trackHelper(helper: ChildProcess): void {
    this.helperProcess = helper;
    helper.stderr?.setEncoding("utf8");
    helper.stderr?.on("data", (chunk: string) => {
      if (this.helperStderr.length < 16_384) this.helperStderr += chunk;
    });
    helper.once("error", (error) => {
      if (!this.started) this.failStart(`无法启动 Windows 管理员授权：${error.message}`);
    });
    helper.once("exit", (code) => {
      if (this.started || this.exited) return;
      const detail = this.helperStderr.trim();
      this.failStart(
        code === 1223
          ? `已取消或未获得 Windows 管理员授权${detail ? `：${detail}` : ""}`
          : `Windows 管理员授权进程提前退出（代码 ${code ?? "未知"}）${detail ? `：${detail}` : ""}`,
      );
    });
  }

  private send(message: ElevatedShellBrokerMessage): void {
    try {
      if (this.bridgeProcess?.stdin?.writable) this.bridgeProcess.stdin.write(encodeElevatedMessage(message));
    } catch {
      /* close/exit 流程会处理断开的桥 */
    }
  }

  private failStart(message: string): void {
    if (!this.startReject) return;
    const reject = this.startReject;
    this.startReject = null;
    this.startResolve = null;
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = null;
    this.closed = true;
    this.bridgeProcess?.kill();
    try {
      this.helperProcess?.kill();
    } catch {
      /* ignore */
    }
    reject(new Error(message));
  }

  private finishExit(code: number, suppressHooks: boolean): void {
    if (this.exited) return;
    const wasStarted = this.started;
    this.exited = true;
    this.started = false;
    if (this.startReject) this.failStart("管理员终端辅助进程在启动前退出");
    this.bridgeProcess?.kill();
    if (wasStarted && !suppressHooks) {
      this.hooks.onExit(code);
      this.hooks.onSys("exited", { exitCode: code, elevated: true, pid: this.hostPid || undefined });
    }
    for (const notify of this.exitWaiters.splice(0)) notify();
  }
}
