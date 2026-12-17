import { existsSync, mkdirSync, readFileSync, statSync, promises as fsp } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** 默认临时工作目录名：位于项目根目录下，未选择工作目录时使用。 */
export const DEFAULT_TMP_DIR = "tmp_cli";

const ASYNC_WORKDIR_TIMEOUT_MS = 5000;
const ASYNC_FALLBACK_TIMEOUT_MS = 2000;

let cachedRoot: string | undefined;
let runtimeDefaultDir: string | undefined;
let fallbackWarned = "";
/** 记录最近一次确认可用的目录，供只读设置视图避免同步 stat（含超时回退结果）。 */
const resolvedWorkdirs = new Map<string, string>();

function stripWrappingQuotes(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().replace(/^"(.*)"$/, "$1").trim();
}

/**
 * 设置运行期默认工作目录（来自持久化配置 workspace.defaultDir）。
 * 传空/undefined 清除配置覆盖，回退到环境变量 TTYHUB_WORKDIR 或 <项目根>/tmp_cli。
 * 注意：新代码应优先使用按各自 AppConfig 传参的 *For 变体，避免多实例共享模块状态。
 */
export function setRuntimeDefaultWorkdir(dir?: string | null): void {
  const trimmed = typeof dir === "string" ? stripWrappingQuotes(dir) : "";
  runtimeDefaultDir = trimmed ? path.resolve(trimmed) : undefined;
  fallbackWarned = "";
}

function isCliServerRoot(dir: string): boolean {
  const pkgFile = path.join(dir, "package.json");
  if (!existsSync(pkgFile)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as { name?: unknown };
    return pkg.name === "cli_server";
  } catch {
    return false;
  }
}

/**
 * 从给定的起点向上查找 cli_server 的项目根目录。
 * 源码运行（vitest/tsx）从 src/core 向上，打包后从 dist 向上，都可以找到仓库根。
 */
export function findProjectRoot(starts: string[]): string | null {
  for (const start of starts) {
    let dir = path.resolve(start);
    for (;;) {
      if (isCliServerRoot(dir)) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

/** 项目根目录：优先按源码/构建产物位置查找，找不到再回退到启动目录。 */
export function projectRoot(): string {
  if (cachedRoot) return cachedRoot;
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  cachedRoot = findProjectRoot([moduleDir, process.cwd()]) ?? path.resolve(process.cwd());
  return cachedRoot;
}

function envDefaultDir(): string | undefined {
  const raw = stripWrappingQuotes(process.env.TTYHUB_WORKDIR);
  return raw ? path.resolve(raw) : undefined;
}

function normalizeConfiguredDir(configuredDir: unknown): string | undefined {
  const raw = stripWrappingQuotes(configuredDir);
  return raw ? path.resolve(raw) : undefined;
}

function workdirCacheKey(configuredDir: unknown): string {
  return `${normalizeConfiguredDir(configuredDir) ?? ""}|${envDefaultDir() ?? ""}`;
}

function rememberResolved(configuredDir: unknown, usableDir: string): void {
  resolvedWorkdirs.set(workdirCacheKey(configuredDir), usableDir);
}

/** 保存设置时已经通过目录探测，记录为可用，避免随后只读视图误显示旧回退值。 */
export function rememberUsableDefaultWorkdir(configuredDir: unknown, usableDir: string): void {
  rememberResolved(configuredDir, path.resolve(usableDir));
}

/**
 * 默认工作目录的绝对路径（`<项目根>/tmp_cli`），不保证目录已存在。
 * 设置环境变量 TTYHUB_WORKDIR 且未显式传入 root 时使用该目录（桌面端用它把默认工作目录放到可写数据区）。
 */
export function defaultWorkdir(root?: string): string {
  if (root === undefined) {
    // 用户在系统设置里保存的目录优先于桌面端/环境变量提供的基础默认值。
    const override = runtimeDefaultDir ?? envDefaultDir();
    if (override) return path.resolve(override);
  }
  return path.join(root ?? projectRoot(), DEFAULT_TMP_DIR);
}

/** 按指定配置值解析默认工作目录（不读模块级运行期状态，供多实例安全使用）。 */
export function defaultWorkdirFor(configuredDir: unknown, root?: string): string {
  if (root === undefined) {
    const configured = normalizeConfiguredDir(configuredDir);
    if (configured) return configured;
    const env = envDefaultDir();
    if (env) return env;
  }
  return path.join(root ?? projectRoot(), DEFAULT_TMP_DIR);
}

function ensureDirectory(dir: string): string {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  try {
    if (!statSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
  } catch (err) {
    if (err instanceof Error && /is not a directory/.test(err.message)) throw err;
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`目录探测超时（${ms} ms）`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function ensureDirectoryAsync(dir: string, timeoutMs: number): Promise<string> {
  await withTimeout(
    (async () => {
      await fsp.mkdir(dir, { recursive: true });
      const info = await fsp.stat(dir);
      if (!info.isDirectory()) throw new Error(`${dir} is not a directory`);
    })(),
    timeoutMs,
  );
  return dir;
}

function fallbackWorkdirCandidates(dir: string): string[] {
  const candidates: string[] = [];
  const env = envDefaultDir();
  if (env) candidates.push(env);
  candidates.push(path.join(projectRoot(), DEFAULT_TMP_DIR));
  return candidates.filter((candidate) => path.resolve(candidate) !== path.resolve(dir));
}

function warnFallback(dir: string, usable: string, originalError: unknown): void {
  const warningKey = `${dir}->${usable}`;
  if (fallbackWarned === warningKey) return;
  fallbackWarned = warningKey;
  console.error(`[workspace] 默认工作目录不可用，已回退到 ${usable}：${dir}（${(originalError as Error).message}）`);
}

function ensureWithFallback(dir: string, candidates: string[], originalError: unknown, configuredDir: unknown): string {
  let lastError: unknown = originalError;
  for (const candidate of candidates) {
    try {
      const usable = ensureDirectory(candidate);
      warnFallback(dir, usable, originalError);
      rememberResolved(configuredDir, usable);
      return usable;
    } catch (candidateErr) {
      lastError = candidateErr;
    }
  }
  throw lastError;
}

async function ensureWithFallbackAsync(
  dir: string,
  candidates: string[],
  originalError: unknown,
  configuredDir: unknown,
): Promise<string> {
  let lastError: unknown = originalError;
  for (const candidate of candidates) {
    try {
      const usable = await ensureDirectoryAsync(candidate, ASYNC_FALLBACK_TIMEOUT_MS);
      warnFallback(dir, usable, originalError);
      rememberResolved(configuredDir, usable);
      return usable;
    } catch (candidateErr) {
      lastError = candidateErr;
    }
  }
  throw lastError;
}

/**
 * 不创建目录、不抛错地返回当前生效的默认工作目录，供只读设置视图展示。
 * 优先返回已验证/回退的真实目录；尚未探测且配置非空时按“缺失会自动创建”的语义返回配置路径。
 */
export function effectiveDefaultWorkdir(): string {
  const configured = runtimeDefaultDir;
  const cached = resolvedWorkdirs.get(workdirCacheKey(configured));
  if (cached) return cached;
  return configured ?? envDefaultDir() ?? path.join(projectRoot(), DEFAULT_TMP_DIR);
}

/** 按指定配置值计算只读视图里的生效默认工作目录（不做同步文件系统访问）。 */
export function effectiveDefaultWorkdirFor(configuredDir: unknown): string {
  const cached = resolvedWorkdirs.get(workdirCacheKey(configuredDir));
  if (cached) return cached;
  return normalizeConfiguredDir(configuredDir) ?? envDefaultDir() ?? path.join(projectRoot(), DEFAULT_TMP_DIR);
}

/**
 * 确保默认临时工作目录存在并返回其绝对路径。
 * 未显式传 root 时，若持久化配置或 TTYHUB_WORKDIR 指向的目录不可用，记录告警并回退到
 * 环境变量目录（如不同）或 <项目根>/tmp_cli，避免一个失效的用户配置阻断 broker 启动与会话创建。
 */
export function ensureDefaultWorkdir(root?: string): string {
  const dir = defaultWorkdir(root);
  try {
    return ensureDirectory(dir);
  } catch (err) {
    if (root !== undefined) throw err;
    return ensureWithFallback(dir, fallbackWorkdirCandidates(dir), err, runtimeDefaultDir);
  }
}

/** 按指定配置值确保默认工作目录存在；不可用时同样回退到环境变量目录或项目临时目录。 */
export function ensureDefaultWorkdirFor(configuredDir: unknown): string {
  const dir = defaultWorkdirFor(configuredDir);
  try {
    const usable = ensureDirectory(dir);
    rememberResolved(configuredDir, usable);
    return usable;
  } catch (err) {
    return ensureWithFallback(dir, fallbackWorkdirCandidates(dir), err, configuredDir);
  }
}

/** 异步确保默认工作目录（请求路径使用，避免离线网络盘同步 stat/mkdir 阻塞事件循环）。 */
export async function ensureDefaultWorkdirForAsync(
  configuredDir: unknown,
  timeoutMs: number = ASYNC_WORKDIR_TIMEOUT_MS,
): Promise<string> {
  const dir = defaultWorkdirFor(configuredDir);
  try {
    const usable = await ensureDirectoryAsync(dir, timeoutMs);
    rememberResolved(configuredDir, usable);
    return usable;
  } catch (err) {
    return ensureWithFallbackAsync(dir, fallbackWorkdirCandidates(dir), err, configuredDir);
  }
}
