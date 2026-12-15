import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** 默认临时工作目录名：位于项目根目录下，未选择工作目录时使用。 */
export const DEFAULT_TMP_DIR = "tmp_cli";

let cachedRoot: string | undefined;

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

/** 默认工作目录的绝对路径（`<项目根>/tmp_cli`），不保证目录已存在。 */
export function defaultWorkdir(root: string = projectRoot()): string {
  return path.join(root, DEFAULT_TMP_DIR);
}

/** 确保默认临时工作目录存在并返回其绝对路径。 */
export function ensureDefaultWorkdir(root: string = projectRoot()): string {
  const dir = defaultWorkdir(root);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  try {
    if (!statSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
  } catch (err) {
    if (err instanceof Error && /is not a directory/.test(err.message)) throw err;
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}
