/**
 * 桌面端内嵌 broker 数据目录兜底。
 *
 * 配置里的 dataDir 若是相对路径，broker 会按 cwd（安装版是 resources\broker）解析；
 * 升级覆盖安装会替换 resources\broker，从而清掉其中的 sessions.json 与 journal。
 * 启动内嵌引擎前把相对路径或位于安装目录内的 dataDir 迁到安装目录外（配置同目录的 data\ 或应用数据目录），
 * 并通过 TTYHUB_DATA_DIR 传给 broker（loadConfig 会写回绝对路径）。
 * 同时兼容安装引导器升级前写入 migration-backup\broker-data 的旧数据备份。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface DesktopDataDirOptions {
  configPath: string;
  /** 内嵌 broker 根目录：安装版是 $INSTDIR\resources\broker，开发态是 desktop\build\broker。 */
  brokerRoot: string;
  /** 应用用户数据目录（%APPDATA%\cli-server-desktop 或回退目录），用于备份查找与最终兜底。 */
  fallbackRoot: string;
  /** 显式指定备份根列表（每个根下查找 migration-backup/broker-data）；省略时使用安装目录兄弟数据目录、应用数据目录与环境变量目录。 */
  backupRoots?: string[];
}

export interface DesktopDataDirPlan {
  /** 传给内嵌引擎的绝对数据目录；null 表示配置未提供或迁移失败，本轮保持配置原样。 */
  dataDir: string | null;
  relocated: boolean;
  migrated: boolean;
  message?: string;
}

function normalizedPath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** candidate 是否等于 parent 或位于其内部（Windows 路径大小写不敏感）。 */
export function isPathInsideOrSame(candidate: string, parent: string): boolean {
  const rel = path.relative(normalizedPath(parent), normalizedPath(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function readConfiguredDataDir(configPath: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { dataDir?: unknown };
    return typeof parsed.dataDir === "string" && parsed.dataDir.trim() !== "" ? parsed.dataDir.trim() : null;
  } catch {
    return null;
  }
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function safeMtime(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** 安装目录旁的兄弟数据目录：<installDir>/../cli-server-desktop-data（与桌面端回退候选一致）。 */
function siblingDataDirFromBrokerRoot(brokerRoot: string): string | null {
  const installDir = path.resolve(brokerRoot, "..", "..");
  if (!isPathInsideOrSame(brokerRoot, installDir)) return null;
  return path.resolve(installDir, "..", "cli-server-desktop-data");
}

function backupDirectoryCandidates(options: DesktopDataDirOptions): string[] {
  const roots: string[] = [];
  const add = (root: string | null | undefined) => {
    if (!root) return;
    const key = normalizedPath(root);
    if (!roots.some((existing) => normalizedPath(existing) === key)) roots.push(path.resolve(root));
  };
  if (options.backupRoots) {
    for (const root of options.backupRoots) add(root);
  } else {
    add(siblingDataDirFromBrokerRoot(options.brokerRoot));
    add(options.fallbackRoot);
    if (process.env.APPDATA) add(path.join(process.env.APPDATA, "cli-server-desktop"));
    if (process.env.LOCALAPPDATA) add(path.join(process.env.LOCALAPPDATA, "cli-server-desktop"));
  }
  return roots.map((root) => path.join(root, "migration-backup", "broker-data"));
}

function pickSafeTarget(configPath: string, brokerRoot: string, fallbackRoot: string, oldDir: string): string {
  const candidates = [
    path.resolve(path.dirname(path.resolve(configPath)), "data"),
    path.resolve(fallbackRoot, "data"),
    path.resolve(os.homedir(), ".ttyhub", "data"),
  ];
  for (const candidate of candidates) {
    if (!isPathInsideOrSame(candidate, brokerRoot) && normalizedPath(candidate) !== normalizedPath(oldDir)) {
      return candidate;
    }
  }
  return candidates[0]!;
}

function markBackupImported(backupDir: string): void {
  try {
    const parent = path.dirname(backupDir);
    const base = path.basename(backupDir);
    let target = path.join(parent, `${base}.imported`);
    if (existsSync(target)) target = path.join(parent, `${base}.imported-${Date.now()}`);
    renameSync(backupDir, target);
  } catch {
    /* 标记失败不影响已导入的数据 */
  }
}

/**
 * 计算并把桌面端会话数据固定到安装目录外。
 * 迁移失败时返回 dataDir:null（调用方应保持原配置，避免切到空目录导致会话“消失”）。
 */
export function ensureSafeDesktopDataDir(options: DesktopDataDirOptions): DesktopDataDirPlan {
  const configured = readConfiguredDataDir(options.configPath);
  if (!configured) return { dataDir: null, relocated: false, migrated: false };
  const oldDir = path.isAbsolute(configured)
    ? path.normalize(configured)
    : path.resolve(options.brokerRoot, configured);
  const safe = path.isAbsolute(configured) && !isPathInsideOrSame(oldDir, options.brokerRoot);
  if (safe) return { dataDir: oldDir, relocated: false, migrated: false };

  const target = pickSafeTarget(options.configPath, options.brokerRoot, options.fallbackRoot, oldDir);
  const targetMeta = path.join(target, "sessions.json");
  const messages: string[] = [];

  if (!existsSync(targetMeta)) {
    const backups = backupDirectoryCandidates(options).filter(
      (dir) => isDirectory(dir) && normalizedPath(dir) !== normalizedPath(target),
    );
    const sources: Array<{ dir: string; backup: boolean; mtime: number }> = [];
    if (isDirectory(oldDir) && normalizedPath(oldDir) !== normalizedPath(target)) {
      const meta = path.join(oldDir, "sessions.json");
      sources.push({ dir: oldDir, backup: false, mtime: existsSync(meta) ? safeMtime(meta) : 0 });
    }
    for (const dir of backups) {
      const meta = path.join(dir, "sessions.json");
      if (existsSync(meta)) sources.push({ dir, backup: true, mtime: safeMtime(meta) });
    }
    // 有元数据来源时优先保留最新的 sessions.json；同时间优先旧目录（本次运行前的现场）。
    sources.sort((a, b) => b.mtime - a.mtime || (a.backup ? 1 : -1));

    const withMeta = sources.filter((source) => existsSync(path.join(source.dir, "sessions.json")));
    let migrated = false;
    for (const source of withMeta) {
      try {
        mkdirSync(target, { recursive: true });
        cpSync(source.dir, target, { recursive: true, force: false, errorOnExist: false });
        if (!existsSync(targetMeta)) throw new Error("复制后未找到 sessions.json");
        migrated = true;
        if (source.backup) markBackupImported(source.dir);
        messages.push(`已将会话数据从 ${source.dir} 迁移到 ${target}`);
        break;
      } catch (err) {
        messages.push(`迁移会话数据失败（${source.dir}）：${(err as Error).message}`);
      }
    }

    if (!migrated) {
      if (withMeta.length > 0) {
        // 有旧元数据但复制失败：不要切到空目录，让 broker 继续使用原目录并保留重试机会。
        return { dataDir: null, relocated: false, migrated: false, message: messages.join("；") };
      }
      if (isDirectory(oldDir) && normalizedPath(oldDir) !== normalizedPath(target)) {
        // 没有 sessions.json 但保留旧 journal/历史日志目录，一并迁走以便继续查询。
        try {
          mkdirSync(target, { recursive: true });
          cpSync(oldDir, target, { recursive: true, force: false, errorOnExist: false });
          migrated = true;
          messages.push(`已迁移旧会话数据目录到 ${target}`);
        } catch (err) {
          messages.push(`迁移旧数据目录失败：${(err as Error).message}`);
          return { dataDir: null, relocated: false, migrated: false, message: messages.join("；") };
        }
      }
    }

    if (migrated) {
      return { dataDir: target, relocated: true, migrated: true, message: messages.join("；") };
    }
  }

  try {
    mkdirSync(target, { recursive: true });
  } catch (err) {
    return {
      dataDir: null,
      relocated: false,
      migrated: false,
      message: `无法创建安全数据目录 ${target}：${(err as Error).message}`,
    };
  }
  return {
    dataDir: target,
    relocated: true,
    migrated: false,
    message: `数据目录已固定到安装目录外：${target}`,
  };
}
