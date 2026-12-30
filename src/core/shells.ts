import { existsSync } from "node:fs";
import path from "node:path";

export interface ShellSpec {
  /** 预设名或可执行文件路径 */
  command: string;
  args: string[];
  /** 解析到的预设名，便于回显 */
  preset?: string;
}

export interface ShellCandidate {
  name: string;
  command: string;
  args: string[];
  available: boolean;
}

export type PowerShellFamily = "powershell" | "pwsh";
export type ShellIconKind = "powershell" | "pwsh" | "cmd" | "bash" | "wsl" | "sh" | "zsh" | "custom";

/** 会话视图公开的已解析终端信息，供客户端按实际程序或 WSL 发行版选择图标。 */
export interface ShellIdentity {
  kind: ShellIconKind;
  command: string;
  distribution?: string;
}

/**
 * 判断命令是否为 Windows 上的 PowerShell（Windows PowerShell 5.1 的 powershell.exe 或 PowerShell 7 的 pwsh.exe）。
 * platform 可注入，便于在非 Windows 环境跑纯逻辑测试。
 */
export function powershellFamily(command: string, platform: NodeJS.Platform = process.platform): PowerShellFamily | null {
  if (platform !== "win32") return null;
  const base = path.win32.basename(command.trim().replace(/^"|"$/g, "")).toLowerCase();
  if (base === "powershell.exe" || base === "powershell") return "powershell";
  if (base === "pwsh.exe" || base === "pwsh") return "pwsh";
  return null;
}

/** 从 WSL 启动参数中提取明确选择的发行版；未指定时由 wsl.exe 使用系统默认发行版。 */
export function wslDistributionFromArgs(args: readonly string[] | undefined): string | undefined {
  if (!args) return undefined;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]?.trim();
    if (!token) continue;
    const lower = token.toLowerCase();
    if (lower === "--" || lower === "-e" || lower === "--exec") return undefined;
    if (lower === "-d" || lower === "--distribution" || lower === "--distro") {
      const value = args[i + 1]?.trim();
      if (value && !value.startsWith("-")) return value.replace(/^"(.*)"$/, "$1").slice(0, 120);
      continue;
    }
    for (const prefix of ["-d=", "--distribution=", "--distro=", "--distribution:"]) {
      if (!lower.startsWith(prefix)) continue;
      const value = token.slice(prefix.length).trim().replace(/^"(.*)"$/, "$1");
      if (value) return value.slice(0, 120);
    }
  }
  return undefined;
}

/** 根据已解析的可执行文件和预设名归类图标来源；未知程序保留 custom。 */
export function shellKindForCommand(command: string, preset?: string): ShellIconKind {
  const cleaned = command.trim().replace(/^"|"$/g, "");
  const base = cleaned.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
  if (base === "powershell.exe" || base === "powershell") return "powershell";
  if (base === "pwsh.exe" || base === "pwsh") return "pwsh";
  if (base === "cmd.exe" || base === "cmd") return "cmd";
  if (base === "bash.exe" || base === "bash" || base === "git-bash.exe") return "bash";
  if (base === "wsl.exe" || base === "wsl") return "wsl";
  if (base === "sh" || base === "sh.exe") return "sh";
  if (base === "zsh" || base === "zsh.exe") return "zsh";
  const normalizedPreset = preset?.trim().toLowerCase();
  if (normalizedPreset === "powershell") return "powershell";
  if (normalizedPreset === "pwsh") return "pwsh";
  if (normalizedPreset === "cmd") return "cmd";
  if (normalizedPreset === "bash") return "bash";
  if (normalizedPreset === "wsl") return "wsl";
  if (normalizedPreset === "sh") return "sh";
  if (normalizedPreset === "zsh") return "zsh";
  return "custom";
}

export function describeShell(spec: ShellSpec, args: readonly string[] = []): ShellIdentity {
  const kind = shellKindForCommand(spec.command, spec.preset);
  if (kind !== "wsl") return { kind, command: spec.command };
  const distribution = wslDistributionFromArgs(args);
  return { kind, command: spec.command, ...(distribution ? { distribution } : {}) };
}

/** 解析终端预设与参数并返回可供客户端选图标的描述；解析失败时抛出与启动阶段一致的错误。 */
export function resolveShellIdentity(input?: string, args?: readonly string[], fallback?: string): ShellIdentity {
  const spec = resolveShell(input, fallback);
  return describeShell(spec, args ?? []);
}

/**
 * 生成 PowerShell 交互启动时先执行的 PSReadLine 初始化语句：
 * 把历史文件定向到调用方准备的可写路径；若传 null 表示无法准备目录，则只在本次进程内禁用历史落盘。
 * 这样终端历史不会读写用户全局的 ConsoleHost_history.txt，受限账户与便携版也不会在启动时刷出访问被拒绝。
 */
export function psReadLineInitScript(historyPath: string | null): string {
  if (historyPath === null) {
    return "try { Set-PSReadLineOption -HistorySaveStyle SaveNothing } catch { }";
  }
  // PowerShell 词法器同时把 U+2018–U+201B 当作单引号定界符，必须和 ASCII 单引号一起双写。
  const escaped = historyPath.replace(/['‘’‚‛]/g, (ch) => ch + ch);
  return `try { Set-PSReadLineOption -HistorySavePath '${escaped}' } catch { try { Set-PSReadLineOption -HistorySaveStyle SaveNothing } catch { } }`;
}

function findOnPath(exe: string): string | null {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, exe);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function firstExisting(paths: string[]): string | null {
  for (const p of paths) if (p && existsSync(p)) return p;
  return null;
}

/** Windows 上的常见终端预设；命令可能不在 PATH，所以给出候选绝对路径。 */
function windowsPresets(): Record<string, () => string | null> {
  const win = process.env.SystemRoot ?? "C:\\Windows";
  const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
  return {
    powershell: () =>
      firstExisting([
        path.join(win, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ]) ?? findOnPath("powershell.exe"),
    pwsh: () =>
      firstExisting([
        path.join(programFiles, "PowerShell", "7", "pwsh.exe"),
        path.join(programFiles, "PowerShell", "7-preview", "pwsh.exe"),
      ]) ?? findOnPath("pwsh.exe"),
    cmd: () => process.env.ComSpec ?? findOnPath("cmd.exe"),
    bash: () =>
      firstExisting([
        path.join(programFiles, "Git", "bin", "bash.exe"),
        path.join(programFiles, "Git", "usr", "bin", "bash.exe"),
      ]) ?? findOnPath("bash.exe"),
    wsl: () =>
      firstExisting([path.join(win, "System32", "wsl.exe")]) ?? findOnPath("wsl.exe"),
  };
}

function linuxPresets(): Record<string, () => string | null> {
  return {
    bash: () => findOnPath("bash") ?? (existsSync("/bin/bash") ? "/bin/bash" : null),
    sh: () => (existsSync("/bin/sh") ? "/bin/sh" : null),
    zsh: () => findOnPath("zsh"),
    powershell: () => findOnPath("pwsh"),
    pwsh: () => findOnPath("pwsh"),
    cmd: () => null,
    wsl: () => null,
  };
}

function presets(): Record<string, () => string | null> {
  return process.platform === "win32" ? windowsPresets() : linuxPresets();
}

export function listShells(): ShellCandidate[] {
  const table = presets();
  return Object.entries(table).map(([name, probe]) => {
    const command = probe();
    return { name, command: command ?? "", args: [], available: command !== null };
  });
}

/** 解析一个 shell 预设名或可执行路径；无法解析时抛出可读错误。 */
export function resolveShell(input?: string, fallback?: string): ShellSpec {
  const wanted = (input ?? fallback ?? (process.platform === "win32" ? "powershell" : "bash")).trim();
  if (!wanted) throw new Error("empty shell name");

  // 已经是一个存在的可执行路径：直接用
  if (wanted.includes(path.sep) || (process.platform === "win32" && wanted.includes("/"))) {
    if (!existsSync(wanted)) throw new Error(`shell executable not found: ${wanted}`);
    return { command: wanted, args: [] };
  }

  const table = presets();
  const probe = table[wanted.toLowerCase()];
  if (probe === undefined) {
    // 不是预设名，当作 PATH 中的可执行文件名
    const found = findOnPath(process.platform === "win32" ? `${wanted}.exe` : wanted) ?? findOnPath(wanted);
    if (found) return { command: found, args: [] };
    throw new Error(
      `unknown shell "${wanted}". 可用预设: ${Object.keys(table).join(", ")}`,
    );
  }

  const command = probe();
  if (!command) {
    throw new Error(`shell "${wanted}" 未安装或不在预期位置`);
  }
  return { command, args: [], preset: wanted.toLowerCase() };
}
