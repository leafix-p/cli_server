// 把桌面端打成 Windows 便携目录：release/desktop/v<版本>/cli-server-desktop-v<版本>-win-x64/
// 前置：desktop/dist 已构建、desktop/build/broker 已由 scripts/assemble-broker.mjs 备齐。
import { packager } from "@electron/packager";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signFiles } from "./code-sign.mjs";
import { assertPackageInputs, htmlAssetSummary, readDesktopVersionInfo } from "./sync-check.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptsDir, "..");
const repoRoot = path.resolve(desktopDir, "..");
// 对外发布版本 = 三段基础版本（如 0.1.2），发布时去除内部小版本号；app.asar 内 package.json 写发布版本 0.1.2。
const { base: version } = readDesktopVersionInfo(desktopDir);
const productExe = "cli-server-desktop";
const stage = path.join(desktopDir, "build", "broker");

function requirePath(file, hint) {
  if (!existsSync(file)) {
    console.error(`缺少打包前置：${file}\n${hint}`);
    process.exit(1);
  }
}

requirePath(path.join(desktopDir, "dist", "main.js"), "请先运行：node desktop/scripts/build.mjs");
requirePath(path.join(desktopDir, "dist", "preload-settings.js"), "缺少设置窗口预加载脚本，请先运行：node desktop/scripts/build.mjs");
requirePath(path.join(desktopDir, "assets", "icon.ico"), "缺少应用图标 desktop/assets/icon.ico");
requirePath(path.join(desktopDir, "static", "splash.html"), "缺少启动页 static/splash.html");
requirePath(path.join(stage, "dist", "index.js"), "请先运行：node desktop/scripts/assemble-broker.mjs（或在项目根执行 npm run desktop:assets 后重新组装）");
requirePath(path.join(stage, "public", "index.html"), "broker 暂存目录缺少 public/index.html，请重新组装或传入已构建的桌面渲染器产物");
requirePath(path.join(stage, "node_modules", "fastify", "package.json"), "broker 暂存目录缺少生产依赖，请重新组装");
if (process.platform === "win32") requirePath(path.join(stage, "runtime", "node.exe"), "broker 暂存目录缺少自带 Node 运行时 runtime/node.exe，请重新组装");
// broker 运行时可能在暂存目录留下空的临时工作区，不随发行物分发
rmSync(path.join(stage, "tmp_cli"), { recursive: true, force: true });

// 打包前确认 Web、引擎与桌面端产物都来自最新源码，且 broker 暂存目录已同步到最新构建，
// 避免静默把旧界面打进便携目录 / 安装版（见 docs/desktop.md「重新打包」）。
try {
  assertPackageInputs({ repoRoot, desktopDir, stage });
} catch (err) {
  console.error(`构建同步校验失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
console.log(`→ 打包使用的桌面渲染器资源：${htmlAssetSummary(path.join(stage, "public", "index.html"))}`);

// 清理历史中断遗留的临时打包目录（仅匹配本脚本前缀，保留 broker 暂存与缓存）。
const buildRoot = path.join(desktopDir, "build");
mkdirSync(buildRoot, { recursive: true });
for (const entry of readdirSync(buildRoot, { withFileTypes: true })) {
  if (entry.isDirectory() && /^packager-out(?:-\d+)?$/.test(entry.name)) {
    try {
      rmSync(path.join(buildRoot, entry.name), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      console.warn(`清理旧打包临时目录失败（忽略）：${entry.name}：${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

const releaseRoot = process.env.CLI_SERVER_DESKTOP_PACKAGE_DIR
  ? path.dirname(path.resolve(process.env.CLI_SERVER_DESKTOP_PACKAGE_DIR))
  : path.join(repoRoot, "release", "desktop", `v${version}`);
const finalDir = process.env.CLI_SERVER_DESKTOP_PACKAGE_DIR
  ? path.resolve(process.env.CLI_SERVER_DESKTOP_PACKAGE_DIR)
  : path.join(releaseRoot, `${productExe}-v${version}-win-x64`);
let finalDirTouched = false;
// 打包开始写入 release 后若失败，清理未签名/不完整产物；此前失败不得误删上一次的完整产物。
process.on("exit", (code) => {
  if (code !== 0 && finalDirTouched) {
    try {
      rmSync(finalDir, { recursive: true, force: true });
    } catch {
      /* 清理失败不覆盖原始错误 */
    }
  }
});
// 每次使用独立暂存目录，避免 Windows 上旧目录被杀软/索引服务短暂占用时阻塞整次打包。
const scratchOut = path.join(desktopDir, "build", `packager-out-${process.pid}`);
rmSync(scratchOut, { recursive: true, force: true });
mkdirSync(scratchOut, { recursive: true });
// 无论成功、失败还是中途被中断，都尽力清理本次的临时打包目录，避免在 build/ 下累积大目录。
process.on("exit", () => {
  try {
    rmSync(scratchOut, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* 临时目录清理失败不影响已经生成的产物 */
  }
});

function findElectronZipDir() {
  if (process.env.CLI_SERVER_ELECTRON_ZIP_DIR && existsSync(process.env.CLI_SERVER_ELECTRON_ZIP_DIR)) return process.env.CLI_SERVER_ELECTRON_ZIP_DIR;
  let electronVersion = "";
  try {
    electronVersion = JSON.parse(readFileSync(path.join(desktopDir, "node_modules", "electron", "package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
  const roots = [
    process.env.ELECTRON_CACHE,
    path.join(process.env.LOCALAPPDATA || "", "electron", "Cache"),
    path.join(process.env.APPDATA || "", "electron", "Cache"),
  ].filter(Boolean);
  for (const root of roots) {
    if (!existsSync(root)) continue;
    let entries = [];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const dir = path.join(root, entry);
      if (existsSync(path.join(dir, `electron-v${electronVersion}-win32-x64.zip`))) return dir;
    }
  }
  return undefined;
}

const electronZipDir = findElectronZipDir();
if (electronZipDir) console.log(`→ 使用本机 Electron 缓存：${electronZipDir}`);

console.log(`打包 CLI Server 桌面端 v${version} …`);
const started = Date.now();
const appPaths = await packager({
  dir: desktopDir,
  out: scratchOut,
  name: productExe,
  executableName: productExe,
  appVersion: version,
  platform: "win32",
  arch: "x64",
  icon: path.join(desktopDir, "assets", "icon.ico"),
  asar: true,
  prune: false,
  overwrite: true,
  derefSymlinks: false,
  quiet: false,
  ...(electronZipDir ? { electronZipDir } : {}),
  ignore: [
    /^\/node_modules(\/|$)/,
    /^\/src(\/|$)/,
    /^\/scripts(\/|$)/,
    /^\/test(\/|$)/,
    /^\/build(\/|$)/,
    /^\/tsconfig\.json$/,
    /^\/package-lock\.json$/,
    /^\/.*\.map$/,
    /^\/electron-builder\.yml$/,
    /^\/INSTALLED-README\.txt$/,
  ],
  extraResource: [stage],
  win32metadata: {
    CompanyName: "CLI Server",
    FileDescription: "CLI Server 桌面端 — 独立会话控制台",
    ProductName: "CLI Server",
    OriginalFilename: `${productExe}.exe`,
    InternalName: productExe,
  },
});
if (!appPaths || appPaths.length === 0) {
  console.error("打包器没有返回产物路径");
  process.exit(1);
}
const builtDir = appPaths[0];
finalDirTouched = true;
mkdirSync(releaseRoot, { recursive: true });
// Windows 上刚生成的目录可能被杀毒/索引服务短暂占用导致 rename EPERM；退化为复制后删除源目录。
rmSync(finalDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
try {
  renameSync(builtDir, finalDir);
} catch (err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code !== "EPERM" && code !== "EACCES" && code !== "EXDEV") throw err;
  console.warn(`rename 打包目录失败（${code}），改为复制到 release 目录…`);
  cpSync(builtDir, finalDir, { recursive: true, verbatimSymlinks: true });
  try {
    rmSync(builtDir, { recursive: true, force: true });
  } catch {
    /* 源目录占用可忽略，packager-out 不进入发布物 */
  }
}

// 用原生小启动器替换入口 exe：真实 Electron 运行时改名为 cli-server-runtime.exe。
// 启动器会把程序在兼容环境（远程桌面/受限终端）里需要的参数补齐，普通环境仍保留沙箱；详见 launcher/Launcher.cs。
const runtimeExe = path.join(finalDir, "cli-server-runtime.exe");
const launcherExe = path.join(finalDir, `${productExe}.exe`);
if (process.platform === "win32") {
  const launcherSource = path.join(desktopDir, "launcher", "Launcher.cs");
  requirePath(launcherSource, "缺少启动器源码 desktop/launcher/Launcher.cs");
  const csc = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  requirePath(csc, "打包入口启动器需要 Windows 自带的 .NET Framework 4.x C# 编译器（csc.exe）");
  renameSync(launcherExe, runtimeExe);
  const compiled = spawnSync(csc, ["/nologo", "/target:winexe", "/platform:anycpu", "/optimize+", `/out:${launcherExe}`, `/win32icon:${path.join(desktopDir, "assets", "icon.ico")}`, "/reference:System.Windows.Forms.dll", launcherSource], { stdio: "inherit", windowsHide: true });
  if (compiled.status !== 0 || !existsSync(launcherExe)) {
    console.error("启动器编译失败；真实 Electron 运行时已重命名为", runtimeExe);
    process.exit(1);
  }
  console.log("→ 已生成入口启动器 cli-server-desktop.exe，运行时为 cli-server-runtime.exe");
}

// 有可用代码签名证书时给入口启动器和 Electron 运行时签名；没有则给出告警并继续打未签名开发包。
try {
  signFiles([launcherExe, runtimeExe]);
} catch (err) {
  console.error(`代码签名失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const portableReadme = path.join(desktopDir, "PORTABLE-README.txt");
if (existsSync(portableReadme)) cpSync(portableReadme, path.join(finalDir, "使用说明.txt"));
// 把第三方许可复制到 resources/licenses，安装版使用说明中的路径才真实可访问。
const licensesDir = path.join(desktopDir, "licenses");
if (existsSync(licensesDir)) {
  const targetLicenses = path.join(finalDir, "resources", "licenses");
  rmSync(targetLicenses, { recursive: true, force: true });
  cpSync(licensesDir, targetLicenses, { recursive: true });
}

// 体积与关键产物核对
function sizeOf(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += sizeOf(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}
const exe = path.join(finalDir, `${productExe}.exe`);
requirePath(exe, "打包结果缺少可执行文件");
if (process.platform === "win32") requirePath(runtimeExe, "打包结果缺少真实 Electron 运行时 cli-server-runtime.exe");
requirePath(path.join(finalDir, "resources", "app.asar"), "打包结果缺少 app.asar");
requirePath(path.join(finalDir, "resources", "broker", "runtime", "node.exe"), "打包结果缺少 resources/broker/runtime/node.exe，请检查 extraResource 结构");
const megabytes = (sizeOf(finalDir) / (1024 * 1024)).toFixed(1);
console.log(`打包完成，用时 ${((Date.now() - started) / 1000).toFixed(1)} 秒`);
console.log(`产物目录：${finalDir}`);
console.log(`目录大小：${megabytes} MB`);
