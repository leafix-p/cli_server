import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Dirent } from "node:fs";
import { access, constants, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { AppError } from "../../core/errors";
import { ensureDefaultWorkdirForAsync } from "../../core/workspace";
import type { AppConfig } from "../../config";
import type { Auth } from "../auth";

export interface FsDirEntry {
  name: string;
  /** 可直接再次传给 GET /fs/dirs?path= 的本机绝对路径 */
  path: string;
}

export interface FsRoot {
  /** Windows 盘符如 "C:"；POSIX 为 "/" */
  name: string;
  path: string;
}

export interface FsDirsView {
  path: string;
  parent: string | null;
  roots: FsRoot[];
  directories: FsDirEntry[];
}

export interface FsRouteCtx {
  auth: Auth;
  config: AppConfig;
}

/** 探测盘符的时限：断开的网络盘/空光驱可能长时间不返回，超时按不可访问处理。 */
export const ROOT_PROBE_TIMEOUT_MS = 1000;
/** 单个请求内同时进行的盘符探测上限，避免冷启动一次占满 libuv 线程池。 */
export const ROOT_PROBE_CONCURRENCY = 6;
/** 默认真实探测结果的短 TTL 缓存时长（成功与失败都缓存）。 */
export const ROOT_CACHE_TTL_MS = 5_000;

/**
 * 目录名排序：大小写不敏感、数字按自然序（dir2 在 dir10 前）。
 * 主序相同时按码点兜底，保证大小写不同的同名目录也有确定的全序。
 */
export function compareDirNames(a: string, b: string): number {
  const primary = a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
  if (primary !== 0) return primary;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 把查询参数解析成本机绝对路径：
 * 仅省略/undefined/null/空串 "" 回退到 cwd；任何非空路径（包括纯空白、前导/尾随空格）
 * 都按原始字符保留，相对路径按 cwd 解析；Windows 下仅单独的 "C:" 视作该盘根目录。
 */
export function resolveRequestedDir(input: string | undefined | null, cwd: string = process.cwd()): string {
  if (typeof input !== "string" || input === "") return path.resolve(cwd);
  if (input.includes("\0")) throw new AppError("BAD_REQUEST", "路径不合法");
  if (process.platform === "win32" && /^[A-Za-z]:$/.test(input)) return path.resolve(`${input}\\`);
  return path.resolve(cwd, input);
}

/** 把文件系统错误翻译成可读的 AppError，不透出原始错误消息/堆栈。 */
function fsErrorFor(err: unknown, dir: string): AppError {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  switch (code) {
    case "ENOENT":
      return new AppError("BAD_REQUEST", `目录不存在：${dir}`);
    case "ENOTDIR":
      return new AppError("BAD_REQUEST", `路径不是目录：${dir}`);
    case "EACCES":
    case "EPERM":
      return new AppError("BAD_REQUEST", `没有权限访问目录：${dir}`);
    case "ENAMETOOLONG":
      return new AppError("BAD_REQUEST", `路径过长：${dir}`);
    case "ELOOP":
      return new AppError("BAD_REQUEST", `路径无法访问（符号链接层级过多）：${dir}`);
    case "EINVAL":
    case "ERR_INVALID_ARG_VALUE":
      return new AppError("BAD_REQUEST", "路径不合法");
    default:
      return new AppError("BAD_REQUEST", `无法读取目录：${dir}`);
  }
}

/**
 * 子项是否为目录：普通文件直接排除；符号链接/目录联接以及文件系统未给出类型的条目
 * 跟随到目标用 stat 判断。坏条目（如断开的链接）只跳过自身，不拖垮整次枚举。
 */
async function entryIsDirectory(parent: string, entry: Dirent): Promise<boolean> {
  if (entry.isDirectory()) return true;
  if (entry.isFile()) return false;
  try {
    return (await stat(path.resolve(parent, entry.name))).isDirectory();
  } catch {
    return false;
  }
}

/** 列出 dir 的直接子目录（含隐藏目录、不列文件），返回排好序的绝对路径条目。 */
export async function enumerateDirectories(dir: string): Promise<FsDirEntry[]> {
  try {
    const info = await stat(dir);
    if (!info.isDirectory()) throw new AppError("BAD_REQUEST", `路径不是目录：${dir}`);
    const entries = await readdir(dir, { withFileTypes: true });
    // 每个条目独立判定：某个条目 stat 失败只会被跳过，不影响整次枚举
    const names = await Promise.all(entries.map(async (entry) => ((await entryIsDirectory(dir, entry)) ? entry.name : null)));
    const directories: FsDirEntry[] = [];
    for (const name of names) {
      if (name !== null) directories.push({ name, path: path.resolve(dir, name) });
    }
    directories.sort((a, b) => compareDirNames(a.name, b.name));
    return directories;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw fsErrorFor(err, dir);
  }
}

/** 根入口候选：Windows 为 A:–Z:，POSIX 固定为 "/"。 */
export function candidateRoots(platform: NodeJS.Platform = process.platform): FsRoot[] {
  if (platform !== "win32") return [{ name: "/", path: "/" }];
  return Array.from({ length: 26 }, (_, index) => {
    const letter = String.fromCharCode(65 + index);
    return { name: `${letter}:`, path: `${letter}:\\` };
  });
}

async function isAccessibleDirectory(dir: string): Promise<boolean> {
  try {
    const info = await stat(dir);
    if (!info.isDirectory()) return false;
    await access(dir, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function settleWithin<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export interface ListRootsOptions {
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  probe?: (root: string) => Promise<boolean>;
  /** 单次调用内同时探测的盘符数，默认 ROOT_PROBE_CONCURRENCY */
  concurrency?: number;
  /** 探测结果缓存时长；注入 probe 时默认为 0（不缓存），默认真实探测为 ROOT_CACHE_TTL_MS */
  ttlMs?: number;
  /** 时钟，测试可注入假时钟检查 TTL */
  now?: () => number;
  /** 缓存实例；传 null 绕过缓存。注入 probe 时默认不触碰进程级缓存，避免测试互相污染 */
  cache?: RootProbeCache | null;
}

export interface RootProbeCacheEntry {
  reachable: boolean;
  /** 过期时间戳（与 now() 同一时钟）；到点等于当前时间即视为过期 */
  expiresAt: number;
}

export type RootProbeCache = Map<string, RootProbeCacheEntry>;

/** 默认真实探测使用的进程级短 TTL 缓存：记录每个盘符的探测结果（含失败/超时）。 */
const defaultRootProbeCache: RootProbeCache = new Map();

/** 新建独立缓存（测试或调用方隔离用）。 */
export function createRootProbeCache(): RootProbeCache {
  return new Map();
}

/** 清空默认真实探测缓存（测试隔离/诊断用）。 */
export function clearRootProbeCache(): void {
  defaultRootProbeCache.clear();
}

function normalizeConcurrency(value: number | undefined, fallback: number): number {
  const n = Math.floor(value ?? fallback);
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

/** 以最多 limit 个并发执行 task，结果按输入顺序返回；单个 task 的异常由调用方自行吞掉。 */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      const item = items[index];
      if (item === undefined) continue;
      results[index] = await task(item, index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * 可枚举的根入口。Windows 分批复探各盘符并吞掉任何错误；不存在的盘符、
 * 探测抛错或超过时限的盘符都不会出现在结果里，也不会拖住接口。
 * 默认真实探测按盘符缓存成功/失败结果 ROOT_CACHE_TTL_MS，并在单次调用内限制并发数。
 */
export async function listRoots(options: ListRootsOptions = {}): Promise<FsRoot[]> {
  const platform = options.platform ?? process.platform;
  const candidates = candidateRoots(platform);
  if (platform !== "win32") return candidates;
  const timeoutMs = options.timeoutMs ?? ROOT_PROBE_TIMEOUT_MS;
  const probe = options.probe ?? isAccessibleDirectory;
  const customProbe = options.probe !== undefined;
  const ttlMs = options.ttlMs ?? (customProbe ? 0 : ROOT_CACHE_TTL_MS);
  const cache = options.cache === undefined ? (customProbe ? null : defaultRootProbeCache) : options.cache;
  const effectiveCache = ttlMs > 0 ? cache : null;
  const now = options.now ?? Date.now;
  const concurrency = normalizeConcurrency(options.concurrency, ROOT_PROBE_CONCURRENCY);

  const reachable = await mapBounded(candidates, concurrency, async (root) => {
    const checkedAt = now();
    const cached = effectiveCache?.get(root.path);
    if (cached !== undefined && cached.expiresAt > checkedAt) return cached.reachable;
    let ok = false;
    try {
      ok = await settleWithin(
        Promise.resolve().then(() => probe(root.path)),
        timeoutMs,
        false,
      );
    } catch {
      ok = false;
    }
    // 成功、失败、抛错与超时都写入缓存；底层探测无法取消，TTL 内不再重复发起
    if (effectiveCache) effectiveCache.set(root.path, { reachable: ok, expiresAt: now() + ttlMs });
    return ok;
  });
  return candidates.filter((_, index) => reachable[index] === true);
}

/** 目录浏览接口的完整响应；path 无法读取时抛出可读的 AppError。 */
export async function browseDirectories(input?: string | null, cwd: string = process.cwd()): Promise<FsDirsView> {
  const resolved = resolveRequestedDir(input, cwd);
  const [directories, roots] = await Promise.all([enumerateDirectories(resolved), listRoots()]);
  const parentDir = path.dirname(resolved);
  return {
    path: resolved,
    parent: parentDir === resolved ? null : parentDir,
    roots,
    directories,
  };
}

export function registerFsRoutes(app: FastifyInstance, ctx: FsRouteCtx): void {
  const { auth, config } = ctx;

  app.get("/fs/dirs", async (req: FastifyRequest) => {
    // 目录枚举只对能创建/修改会话的写角色开放：operator/agent 可读，viewer 403，匿名 401；GET 不需要 CSRF。
    auth.requireWrite(req);
    const query = (req.query ?? {}) as Record<string, unknown>;
    const requested = query.path;
    if (requested !== undefined && typeof requested !== "string") {
      throw new AppError("BAD_REQUEST", "path must be a single string");
    }
    return browseDirectories(requested, await ensureDefaultWorkdirForAsync(config.workspace?.defaultDir));
  });
}
