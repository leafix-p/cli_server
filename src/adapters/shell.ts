import * as pty from "node-pty";

export interface ShellOptions {
  shell?: string;
  args?: string[];
  cwd?: string;
  cols: number;
  rows: number;
  env?: Record<string, string>;
}

export interface ShellHooks {
  onData(bytes: Uint8Array): void;
  onSys(event: string, detail?: unknown): void;
  onExit(code: number): void;
}

export function defaultShell(): string {
  if (process.platform === "win32") return process.env.ComSpec ?? "cmd.exe";
  return process.env.SHELL ?? "/bin/bash";
}

export class ShellAdapter {
  private proc: pty.IPty | null = null;
  private closed = false;

  constructor(
    private readonly opts: ShellOptions,
    private readonly hooks: ShellHooks,
  ) {}

  async start(): Promise<void> {
    const { shell, args, cwd, cols, rows, env } = this.opts;
    this.proc = pty.spawn(shell ?? defaultShell(), args ?? [], {
      name: "xterm-256color",
      cols,
      rows,
      cwd: cwd ?? process.cwd(),
      env: { ...process.env, ...env } as Record<string, string>,
    });
    this.proc.onData((d: string) => this.hooks.onData(Buffer.from(d, "utf8")));
    this.proc.onExit(({ exitCode }) => {
      this.hooks.onExit(exitCode);
      this.hooks.onSys("exited", { exitCode });
      this.proc = null;
    });
    this.hooks.onSys("started", { shell: shell ?? defaultShell(), pid: this.proc.pid });
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (!this.proc) return;
    this.proc.write(Buffer.from(bytes).toString("utf8"));
  }

  resize(cols: number, rows: number): void {
    this.proc?.resize(cols, rows);
  }

  async close(): Promise<void> {
    this.closed = true;
    const proc = this.proc;
    this.proc = null;
    if (proc) proc.kill();
  }

  get isClosed(): boolean {
    return this.closed;
  }
}
