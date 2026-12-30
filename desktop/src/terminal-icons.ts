import { app, shell } from "electron";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

export interface TerminalIconRequest {
  kind?: unknown;
  command?: unknown;
  distribution?: unknown;
}

const KNOWN_KINDS = new Set(["powershell", "pwsh", "cmd", "bash", "wsl", "sh", "zsh", "custom"]);

function cleanString(value: unknown, max = 512): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max) : "";
}

function normalizeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function distroMatchScore(candidate: string, distribution: string): number {
  const want = normalizeName(distribution);
  const have = normalizeName(candidate);
  if (!want || !have) return -1;
  if (have === want) return 0;
  const cleanWant = want.replace(/(?:lts|preview|latest)$/g, "");
  const cleanHave = have.replace(/(?:lts|preview|latest)$/g, "");
  if (cleanHave === cleanWant) return 1;
  if (cleanWant.length >= 4 && cleanHave.startsWith(cleanWant)) return 2 + (cleanHave.length - cleanWant.length) / 1000;
  return -1;
}

function expandEnvironmentVariables(value: string): string {
  return value.replace(/%([^%]+)%/g, (whole, name: string) => process.env[name] ?? whole);
}

/** 用 Electron 的 Shell/OS 图标接口读取真实程序图标；结果按候选来源缓存在当前进程内。 */
export class TerminalIconResolver {
  private readonly cache = new Map<string, Promise<string | null>>();
  private startMenuLinks: string[] | null = null;

  resolve(raw: TerminalIconRequest, allowLocalCommand: boolean): Promise<string | null> {
    const kind = typeof raw.kind === "string" && KNOWN_KINDS.has(raw.kind) ? raw.kind : "custom";
    const command = cleanString(raw.command);
    const distribution = cleanString(raw.distribution, 120);
    const key = `${kind}|${distribution}|${allowLocalCommand ? command : ""}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    const pending = this.resolveUncached(kind, command, distribution, allowLocalCommand).catch(() => null);
    this.cache.set(key, pending);
    return pending;
  }

  private async resolveUncached(kind: string, command: string, distribution: string, allowLocalCommand: boolean): Promise<string | null> {
    if (process.platform !== "win32") return null;
    if (kind === "wsl") return this.resolveWslIcon(command, distribution, allowLocalCommand);
    if (kind === "custom") {
      if (!allowLocalCommand || !path.isAbsolute(command) || !existsSync(command)) return null;
      return this.readIcon(command);
    }
    for (const candidate of this.commandCandidates(kind, command, allowLocalCommand)) {
      if (!existsSync(candidate)) continue;
      const icon = await this.readIcon(candidate);
      if (icon) return icon;
    }
    return null;
  }

  private commandCandidates(kind: string, requested: string, allowRequested: boolean): string[] {
    const out: string[] = [];
    const add = (value: string | undefined) => {
      if (value && path.isAbsolute(value) && !out.includes(value)) out.push(value);
    };
    if (allowRequested && path.isAbsolute(requested)) add(requested);

    const win = process.env.SystemRoot ?? "C:\\Windows";
    const programFiles = [process.env.ProgramFiles, process.env.ProgramW6432, process.env["ProgramFiles(x86)"]].filter(
      (value): value is string => Boolean(value),
    );
    if (kind === "powershell") add(path.join(win, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
    if (kind === "pwsh") {
      for (const root of programFiles) {
        add(path.join(root, "PowerShell", "7", "pwsh.exe"));
        add(path.join(root, "PowerShell", "7-preview", "pwsh.exe"));
      }
    }
    if (kind === "cmd") add(process.env.ComSpec ?? path.join(win, "System32", "cmd.exe"));
    if (kind === "bash") {
      for (const root of programFiles) {
        add(path.join(root, "Git", "bin", "bash.exe"));
        add(path.join(root, "Git", "git-bash.exe"));
      }
    }
    if (kind === "wsl") add(path.join(win, "System32", "wsl.exe"));
    const executable = kind === "sh" || kind === "zsh" ? kind : "";
    if (executable) {
      for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
        add(path.join(dir, `${executable}.exe`));
        add(path.join(dir, executable));
      }
    }
    return out;
  }

  private async resolveWslIcon(command: string, distribution: string, allowLocalCommand: boolean): Promise<string | null> {
    if (distribution) {
      const candidates: Array<{ file: string; score: number; alias: boolean }> = [];
      for (const file of this.windowsApps()) {
        const score = distroMatchScore(path.basename(file, path.extname(file)), distribution);
        if (score >= 0) candidates.push({ file, score, alias: true });
      }
      for (const file of this.startMenuShortcuts()) {
        const score = distroMatchScore(path.basename(file, path.extname(file)), distribution);
        if (score >= 0) candidates.push({ file, score, alias: false });
      }
      candidates.sort((left, right) => left.score - right.score || Number(right.alias) - Number(left.alias));
      for (const candidate of candidates) {
        if (!candidate.alias && process.platform === "win32") {
          try {
            const details = shell.readShortcutLink(candidate.file);
            const iconPath = details.icon ? expandEnvironmentVariables(details.icon) : "";
            if (iconPath && existsSync(iconPath)) {
              const icon = await this.readIcon(iconPath);
              if (icon) return icon;
            }
            const linkIcon = await this.readIcon(candidate.file);
            if (linkIcon) return linkIcon;
            if (details.target && existsSync(details.target)) {
              const targetIcon = await this.readIcon(details.target);
              if (targetIcon) return targetIcon;
            }
            continue;
          } catch {
            /* 损坏或不可读的快捷方式继续尝试下一个候选 */
          }
        }
        const icon = await this.readIcon(candidate.file);
        if (icon) return icon;
      }
    }
    for (const candidate of this.commandCandidates("wsl", command, allowLocalCommand)) {
      if (!existsSync(candidate)) continue;
      const icon = await this.readIcon(candidate);
      if (icon) return icon;
    }
    return null;
  }

  private windowsApps(): string[] {
    const localAppData = process.env.LOCALAPPDATA;
    if (!localAppData) return [];
    const root = path.join(localAppData, "Microsoft", "WindowsApps");
    try {
      return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isFile() || entry.isSymbolicLink())
        .map((entry) => path.join(root, entry.name))
        .filter((file) => /\.(?:exe|com)$/i.test(file));
    } catch {
      return [];
    }
  }

  private startMenuShortcuts(): string[] {
    if (this.startMenuLinks) return this.startMenuLinks;
    const roots = [
      process.env.APPDATA ? path.join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs") : "",
      process.env.ProgramData ? path.join(process.env.ProgramData, "Microsoft", "Windows", "Start Menu", "Programs") : "",
    ].filter(Boolean);
    const out: string[] = [];
    const walk = (dir: string, depth: number): void => {
      if (depth < 0 || out.length >= 2000) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, depth - 1);
        else if (entry.isFile() && entry.name.toLowerCase().endsWith(".lnk")) out.push(full);
      }
    };
    for (const root of roots) walk(root, 5);
    this.startMenuLinks = out;
    return out;
  }

  private async readIcon(file: string): Promise<string | null> {
    try {
      const image = await app.getFileIcon(file, { size: "normal" });
      if (image.isEmpty()) return null;
      const url = image.toDataURL();
      return url.startsWith("data:image/") ? url : null;
    } catch {
      return null;
    }
  }
}
