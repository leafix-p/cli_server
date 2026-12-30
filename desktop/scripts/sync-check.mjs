// 构建同步校验：确保桌面渲染器、内嵌引擎与桌面端的构建产物都来自最新源码，
// 并阻止把旧 Web / 旧引擎打进桌面便携目录、安装版或同版本产物。
// 任一检查失败都会抛出 Error，由调用脚本打印并以非零退出码结束。
// 特殊场景（例如显式用 --web/--dist 指向临时构建目录）可设 CLI_SERVER_DESKTOP_SKIP_SYNC_CHECK=1 跳过。
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export function syncCheckDisabled() {
  return process.env.CLI_SERVER_DESKTOP_SKIP_SYNC_CHECK === "1";
}

/** 递归找出目录（或单个文件）中修改时间最新的文件。 */
export function newestFileMtime(target) {
  if (!existsSync(target)) return { file: target, mtimeMs: -Infinity };
  const st = statSync(target);
  if (st.isFile()) return { file: target, mtimeMs: st.mtimeMs };
  let best = { file: target, mtimeMs: -Infinity };
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const full = path.join(target, entry.name);
    let found;
    if (entry.isDirectory()) found = newestFileMtime(full);
    else if (entry.isFile()) found = { file: full, mtimeMs: statSync(full).mtimeMs };
    else continue;
    if (found.mtimeMs > best.mtimeMs) best = found;
  }
  return best;
}

/** 构建产物必须不早于其任何源码（含构建配置），否则说明忘记重新构建。 */
export function assertFresh({ label, sources, buildFile, hint }) {
  if (!existsSync(buildFile)) {
    throw new Error(`${label}：找不到构建产物 ${buildFile}。\n${hint}`);
  }
  let newest = { file: null, mtimeMs: -Infinity };
  for (const source of sources) {
    const found = newestFileMtime(source);
    if (found.mtimeMs > newest.mtimeMs) newest = found;
  }
  const builtAt = statSync(buildFile).mtimeMs;
  if (newest.mtimeMs > builtAt) {
    const rel = (p) => path.relative(process.cwd(), p) || p;
    throw new Error(
      `${label}：构建产物已落后于源码。\n` +
        `  产物：${rel(buildFile)}（${new Date(builtAt).toLocaleString("zh-CN")}）\n` +
        `  源码：${rel(newest.file)}（${new Date(newest.mtimeMs).toLocaleString("zh-CN")}）\n` +
        hint,
    );
  }
}

function listRelativeFiles(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listRelativeFiles(full, base, out);
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/** 两个目录的“相对路径 + 内容哈希”必须完全相同，否则说明中间某一环没有同步重跑。 */
export function assertSameTree(leftDir, rightDir, { label, leftName, rightName, hint }) {
  if (!existsSync(leftDir)) throw new Error(`${label}：目录不存在：${leftDir}`);
  if (!existsSync(rightDir)) throw new Error(`${label}：目录不存在：${rightDir}`);
  const leftFiles = listRelativeFiles(leftDir).sort();
  const rightFiles = listRelativeFiles(rightDir).sort();
  const leftSet = new Set(leftFiles);
  const rightSet = new Set(rightFiles);
  const diffs = [];
  for (const file of leftFiles) if (!rightSet.has(file)) diffs.push(`仅在 ${leftName}：${file}`);
  for (const file of rightFiles) if (!leftSet.has(file)) diffs.push(`仅在 ${rightName}：${file}`);
  for (const file of leftFiles) {
    if (!rightSet.has(file)) continue;
    if (sha256File(path.join(leftDir, file)) !== sha256File(path.join(rightDir, file))) diffs.push(`内容不同：${file}`);
  }
  if (diffs.length > 0) {
    throw new Error(
      `${label}：${leftName} 与 ${rightName} 不一致（共 ${diffs.length} 处）。\n  ${diffs.slice(0, 10).join("\n  ")}\n${hint}`,
    );
  }
}

/**
 * 读取桌面端版本信息：
 * - version（base）：三段基础版本，也是对外发布版本（如 0.1.2），用于界面、内嵌引擎、发布目录、安装包/便携包文件名与文件版本；
 * - versionSuffix：正整数内部小版本号，每次重新打包递增（如 1、2、3…）；
 * - full：内部构建版本（基础版本 + "." + 后缀小版本，如 0.1.2.2），仅用于内部标识；
 * 发布时去除小版本号，对外一律使用基础版本。
 */
export function readDesktopVersionInfo(desktopDir) {
  const pkg = JSON.parse(readFileSync(path.join(desktopDir, "package.json"), "utf8"));
  const base = String(pkg.version ?? "");
  const suffix = pkg.versionSuffix;
  const hasSuffix = typeof suffix === "number" && Number.isInteger(suffix) && suffix > 0;
  return { base, suffix: hasSuffix ? suffix : null, full: hasSuffix ? `${base}.${suffix}` : base };
}

export function readDesktopVersion(desktopDir) {
  return readDesktopVersionInfo(desktopDir).base;
}

/**
 * desktop/package.json、根 package.json、shared.ts、两个启动器源码、测试断言与 lock 必须版本一致。
 * 公开发布版本去除内部小版本号，返回三段基础版本（例如 0.1.2）。
 */
export function assertVersionConsistency({ desktopDir }) {
  const { base: version, suffix, full } = readDesktopVersionInfo(desktopDir);
  if (!suffix) {
    throw new Error(`desktop/package.json 缺少正整数 versionSuffix（当前 version=${version}），内部构建版本格式应为“基础版本.小版本号”（如 0.1.2.2）`);
  }
  const read = (rel) => readFileSync(path.join(desktopDir, rel), "utf8");
  const shared = read("src/shared.ts").match(/DESKTOP_VERSION\s*=\s*"([^"]+)"/);
  const launcher = read("launcher/Launcher.cs").match(/AssemblyVersion\("([^"]+)"\)/);
  const bootstrapper = read("launcher/InstallerBootstrapper.cs").match(/AssemblyVersion\("([^"]+)"\)/);
  const test = read("test/shared.test.mjs").match(/DESKTOP_VERSION,\s*"([^"]+)"/);
  const lock = JSON.parse(read("package-lock.json"));
  let rootPkg = {};
  try {
    rootPkg = JSON.parse(readFileSync(path.join(desktopDir, "..", "package.json"), "utf8"));
  } catch {
    /* 下面的检查会报告缺失 */
  }
  const checks = [
    ["desktop/src/shared.ts DESKTOP_VERSION", shared?.[1], version],
    ["desktop/launcher/Launcher.cs AssemblyVersion", launcher?.[1], version],
    ["desktop/launcher/InstallerBootstrapper.cs AssemblyVersion", bootstrapper?.[1], version],
    ["desktop/test/shared.test.mjs 版本断言", test?.[1], version],
    ["desktop/package-lock.json 顶层 version", lock.version, version],
    ['desktop/package-lock.json packages[""].version', lock.packages?.[""]?.version, version],
    ["package.json version（根项目）", rootPkg.version, version],
    ["package.json versionSuffix（根项目）", rootPkg.versionSuffix, suffix],
  ];
  const bad = checks.filter(([, got, want]) => got !== want);
  if (bad.length > 0) {
    throw new Error(
      `版本号不一致（发布版本 ${version}，内部小版本号 ${suffix}，内部构建版本 ${full}）：\n  ` +
        bad.map(([name, got, want]) => `${name} = ${got ?? "未找到"}，应为 ${want}`).join("\n  "),
    );
  }
  return version;
}

/** 读取 app.asar 内根目录 package.json（用于确认便携目录确实来自当前版本）。 */
export function readAsarPackageJson(asarPath) {
  const buf = readFileSync(asarPath);
  const headerSize = buf.readUInt32LE(4);
  const jsonSize = buf.readUInt32LE(12);
  const header = JSON.parse(buf.slice(16, 16 + jsonSize).toString("utf8"));
  const entry = header.files && header.files["package.json"];
  if (!entry || entry.unpacked) return null;
  const base = 8 + headerSize;
  const offset = Number(entry.offset);
  return JSON.parse(buf.slice(base + offset, base + offset + entry.size).toString("utf8"));
}

/** 从 Web 入口 HTML 中取出 assets 文件名，方便在构建日志中核对用的是哪一版界面。 */
export function htmlAssetSummary(indexHtmlPath) {
  const html = readFileSync(indexHtmlPath, "utf8");
  const refs = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  return refs.length > 0 ? refs.join(", ") : "（未找到 /assets/ 引用）";
}

export function sha256OfFile(file) {
  return sha256File(file);
}

export function sha256OfBuffer(buffer) {
  return sha256Buffer(buffer);
}

/** 启动 desktop:package 前：源码→产物、仓库产物→broker 暂存目录都必须已同步。 */
export function assertPackageInputs({ repoRoot, desktopDir, stage }) {
  if (syncCheckDisabled()) {
    console.warn("⚠ 已按 CLI_SERVER_DESKTOP_SKIP_SYNC_CHECK=1 跳过构建同步校验");
    return;
  }
  assertVersionConsistency({ desktopDir });
  assertFresh({
    label: "桌面渲染器产物",
    sources: [
      path.join(repoRoot, "web"),
      path.join(repoRoot, "vite.config.ts"),
      path.join(desktopDir, "shared", "connections-core.js"),
      path.join(desktopDir, "shared", "session-shortcuts-core.cjs"),
    ],
    buildFile: path.join(repoRoot, "public", "index.html"),
    hint: "请先运行 npm run desktop:assets，或直接运行 npm run desktop:release 完成整条同步链路。",
  });
  assertFresh({
    label: "引擎产物",
    sources: [path.join(repoRoot, "src")],
    buildFile: path.join(repoRoot, "dist", "index.js"),
    hint: "请先运行 npm run desktop:assets，或直接运行 npm run desktop:release 完成整条同步链路。",
  });
  assertFresh({
    label: "桌面端产物",
    sources: [path.join(desktopDir, "src"), path.join(desktopDir, "shared", "session-shortcuts-core.cjs")],
    buildFile: path.join(desktopDir, "dist", "main.js"),
    hint: "请先运行 npm run desktop:build，或直接运行 npm run desktop:release。",
  });
  assertSameTree(path.join(stage, "public"), path.join(repoRoot, "public"), {
    label: "broker 暂存目录的桌面渲染器产物不是最新构建",
    leftName: "desktop/build/broker/public",
    rightName: "public",
    hint: "请先运行 npm run desktop:assemble，或直接运行 npm run desktop:release。",
  });
  assertSameTree(path.join(stage, "dist"), path.join(repoRoot, "dist"), {
    label: "broker 暂存目录的引擎产物不是最新构建",
    leftName: "desktop/build/broker/dist",
    rightName: "dist",
    hint: "请先运行 npm run desktop:assemble，或直接运行 npm run desktop:release。",
  });
}

/** 启动 desktop:installer 前：源码→仓库产物、便携目录→仓库 public/dist、app.asar 版本都要对得上。 */
export function assertInstallerInputs({ repoRoot, desktopDir, prepackagedDir }) {
  if (syncCheckDisabled()) {
    console.warn("⚠ 已按 CLI_SERVER_DESKTOP_SKIP_SYNC_CHECK=1 跳过构建同步校验");
    return;
  }
  const { base: baseVersion } = readDesktopVersionInfo(desktopDir);
  assertVersionConsistency({ desktopDir });
  assertFresh({
    label: "桌面渲染器产物",
    sources: [
      path.join(repoRoot, "web"),
      path.join(repoRoot, "vite.config.ts"),
      path.join(desktopDir, "shared", "connections-core.js"),
      path.join(desktopDir, "shared", "session-shortcuts-core.cjs"),
    ],
    buildFile: path.join(repoRoot, "public", "index.html"),
    hint: "请先运行 npm run desktop:assets，或直接运行 npm run desktop:release 完成整条同步链路。",
  });
  assertFresh({
    label: "引擎产物",
    sources: [path.join(repoRoot, "src")],
    buildFile: path.join(repoRoot, "dist", "index.js"),
    hint: "请先运行 npm run desktop:assets，或直接运行 npm run desktop:release 完成整条同步链路。",
  });
  assertSameTree(path.join(prepackagedDir, "resources", "broker", "public"), path.join(repoRoot, "public"), {
    label: "待生成安装版的便携目录未包含最新桌面渲染器产物",
    leftName: "release 便携目录/resources/broker/public",
    rightName: "public",
    hint: "请先运行 npm run desktop:assemble && npm run desktop:package 重新生成便携目录，或直接运行 npm run desktop:release。",
  });
  assertSameTree(path.join(prepackagedDir, "resources", "broker", "dist"), path.join(repoRoot, "dist"), {
    label: "待生成安装版的便携目录未包含最新引擎产物",
    leftName: "release 便携目录/resources/broker/dist",
    rightName: "dist",
    hint: "请先运行 npm run desktop:assemble && npm run desktop:package 重新生成便携目录，或直接运行 npm run desktop:release。",
  });
  const asar = path.join(prepackagedDir, "resources", "app.asar");
  let pkg = null;
  try {
    pkg = readAsarPackageJson(asar);
  } catch {
    /* 下面的版本核对会给出明确错误 */
  }
  if (!pkg || pkg.version !== baseVersion) {
    throw new Error(
      `待生成安装版的 app.asar 版本（${pkg?.version ?? "无法读取"}）与 desktop/package.json 发布版本（${baseVersion}）不一致。\n` +
        "请先重新运行 npm run desktop:package，或直接运行 npm run desktop:release。",
    );
  }
}
