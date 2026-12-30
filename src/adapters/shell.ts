import * as pty from "node-pty";
import { ensureDefaultWorkdir } from "../core/workspace";
import { powershellFamily, psReadLineInitScript } from "../core/shells";

export interface ShellOptions {
  shell?: string;
  args?: string[];
  cwd?: string;
  cols: number;
  rows: number;
  env?: Record<string, string>;
  /**
   * Windows PowerShell / pwsh 专用：PSReadLine 历史文件路径。
   * 字符串 = 重定向到该可写文件；null = 本次进程禁用历史保存；undefined = 不干预（兼容自定义参数/非 PowerShell）。
   */
  psReadLineHistory?: string | null;
}

export interface ShellHooks {
  onData(bytes: Uint8Array): void;
  onSys(event: string, detail?: unknown): void;
  onExit(code: number): void;
}

/** 等待旧 PTY 真正退出的默认上限：超时后放弃等待并断开其回调，避免重启被挂起的进程拖死。 */
export const SHELL_CLOSE_TIMEOUT_MS = 2000;

export interface ShellAdapterDeps {
  /** 测试可注入假的 spawn；默认走 node-pty */
  spawn?: typeof pty.spawn;
  /** 测试可缩短关闭等待上限 */
  closeTimeoutMs?: number;
}

/** 普通终端与管理员终端对会话服务暴露的同一组能力。 */
export interface ShellProcess {
  start(): Promise<void>;
  write(bytes: Uint8Array): Promise<void>;
  resize(cols: number, rows: number): void;
  close(): Promise<void>;
  readonly isClosed: boolean;
}

/** 根据交互启动方式补齐 PowerShell 历史隔离参数；普通与管理员终端共用同一规则。 */
export function buildShellLaunchArgs(
  command: string,
  args: string[] = [],
  psReadLineHistory?: string | null,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform === "win32" && psReadLineHistory !== undefined && args.length === 0 && powershellFamily(command)) {
    return ["-NoLogo", "-NoExit", "-Command", psReadLineInitScript(psReadLineHistory)];
  }
  return [...args];
}

export function defaultShell(): string {
  if (process.platform === "win32") return process.env.ComSpec ?? "cmd.exe";
  return process.env.SHELL ?? "/bin/bash";
}

export class ShellAdapter implements ShellProcess {
  private proc: pty.IPty | null = null;
  private closed = false;
  private closing: Promise<void> | null = null;
  private readonly exitWaiters: (() => void)[] = [];

  constructor(
    private readonly opts: ShellOptions,
    private readonly hooks: ShellHooks,
    private readonly deps: ShellAdapterDeps = {},
  ) {}

  async start(): Promise<void> {
    const { shell, args, cwd, cols, rows, env } = this.opts;
    const spawn = this.deps.spawn ?? pty.spawn;
    const command = shell ?? defaultShell();
    // 仅在默认交互启动（未传自定义参数）时注入初始化：先设置 PSReadLine 再进入交互循环，
    // 避免它先尝试读写不可写的全局历史文件；用户自带 -Command/-File 等参数原样保留。
    const spawnArgs = buildShellLaunchArgs(command, args ?? [], this.opts.psReadLineHistory);
    const proc = spawn(command, spawnArgs, {
      name: "xterm-256color",
      cols,
      rows,
      cwd: cwd || ensureDefaultWorkdir(),
      env: { ...process.env, ...env } as Record<string, string>,
    });
    this.proc = proc;
    this.closed = false;
    this.closing = null;
    // 回调只认当前这一次 start 的 proc：旧 PTY 迟到的 data/exit 既不能写进新会话，也不能改新会话状态。
    proc.onData((d: string) => {
      if (this.proc !== proc) return;
      this.hooks.onData(Buffer.from(d, "utf8"));
    });
    proc.onExit(({ exitCode }) => {
      if (this.proc !== proc) return;
      this.proc = null;
      try {
        this.hooks.onExit(exitCode);
        this.hooks.onSys("exited", { exitCode });
      } finally {
        for (const notify of this.exitWaiters.splice(0)) notify();
      }
    });
    this.hooks.onSys("started", { shell: command, pid: proc.pid });
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (!this.proc || this.closed) return;
    this.proc.write(Buffer.from(bytes).toString("utf8"));
  }

  resize(cols: number, rows: number): void {
    if (this.closed) return;
    this.proc?.resize(cols, rows);
  }

  /**
   * 终止当前 PTY 并等待它真正退出（onExit 触发）后再返回；超过 closeTimeoutMs 仍未退出则放弃等待。
   * 无论正常退出还是超时，close() 返回后旧 proc 的任何迟到回调都会被忽略；重复调用共享同一次关闭。
   */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    const proc = this.proc;
    if (!proc) {
      this.closing = Promise.resolve();
      return this.closing;
    }
    this.closing = this.closeAndWait(proc);
    return this.closing;
  }

  private async closeAndWait(proc: pty.IPty): Promise<void> {
    const exited = new Promise<void>((resolve) => {
      this.exitWaiters.push(resolve);
    });
    try {
      proc.kill();
    } catch {
      /* 进程可能已在退出途中：继续等 onExit，或由下面的超时兜底 */
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.deps.closeTimeoutMs ?? SHELL_CLOSE_TIMEOUT_MS);
    });
    await Promise.race([exited, timeout]);
    if (timer !== undefined) clearTimeout(timer);
    // 超时情形下旧 PTY 之后仍可能触发 onExit/data：这里先摘掉引用，让上面的 proc 身份校验拦掉。
    if (this.proc === proc) this.proc = null;
    for (const notify of this.exitWaiters.splice(0)) notify();
  }

  get isClosed(): boolean {
    return this.closed;
  }
}
