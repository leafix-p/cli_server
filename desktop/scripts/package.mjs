// 把桌面端打成 Windows 便携目录：release/desktop/v<版本>/cli-server-desktop-v<版本>-win-x64/
// 前置：desktop/dist 已构建、desktop/build/broker 已由 scripts/assemble-broker.mjs 备齐。
import { packager } from "@electron/packager";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptsDir, "..");
const repoRoot = path.resolve(desktopDir, "..");
const pkg = JSON.parse(readFileSync(path.join(desktopDir, "package.json"), "utf8"));
const version = pkg.version;
const productExe = "cli-server-desktop";
const stage = path.join(desktopDir, "build", "broker");

function requirePath(file, hint) {
  if (!existsSync(file)) {
    console.error(`缺少打包前置：${file}\n${hint}`);
    process.exit(1);
  }
}

requirePath(path.join(desktopDir, "dist", "main.js"), "请先运行：node desktop/scripts/build.mjs");
requirePath(path.join(desktopDir, "assets", "icon.ico"), "缺少应用图标 desktop/assets/icon.ico");
requirePath(path.join(desktopDir, "static", "splash.html"), "缺少启动页 static/splash.html");
requirePath(path.join(stage, "dist", "index.js"), "请先运行：node desktop/scripts/assemble-broker.mjs（或在项目根执行 npm run build 后重新组装）");
requirePath(path.join(stage, "public", "index.html"), "broker 暂存目录缺少 public/index.html，请重新组装或传入已构建的 Web 产物");
requirePath(path.join(stage, "node_modules", "fastify", "package.json"), "broker 暂存目录缺少生产依赖，请重新组装");
if (process.platform === "win32") requirePath(path.join(stage, "runtime", "node.exe"), "broker 暂存目录缺少自带 Node 运行时 runtime/node.exe，请重新组装");
// broker 运行时可能在暂存目录留下空的临时工作区，不随发行物分发
rmSync(path.join(stage, "tmp_cli"), { recursive: true, force: true });

const releaseRoot = path.join(repoRoot, "release", "desktop", `v${version}`);
const finalDir = path.join(releaseRoot, `${productExe}-v${version}-win-x64`);
const scratchOut = path.join(desktopDir, "build", "packager-out");
rmSync(scratchOut, { recursive: true, force: true });
mkdirSync(scratchOut, { recursive: true });

console.log(`打包 cli server 桌面端 v${version} …`);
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
  ignore: [
    /^\/node_modules(\/|$)/,
    /^\/src(\/|$)/,
    /^\/scripts(\/|$)/,
    /^\/test(\/|$)/,
    /^\/build(\/|$)/,
    /^\/tsconfig\.json$/,
    /^\/package-lock\.json$/,
    /^\/.*\.map$/,
  ],
  extraResource: [stage],
  win32metadata: {
    CompanyName: "cli server",
    FileDescription: "cli server 桌面端 — 独立会话控制台",
    ProductName: "cli server",
    OriginalFilename: `${productExe}.exe`,
    InternalName: productExe,
  },
});
if (!appPaths || appPaths.length === 0) {
  console.error("打包器没有返回产物路径");
  process.exit(1);
}
const builtDir = appPaths[0];
rmSync(finalDir, { recursive: true, force: true });
mkdirSync(releaseRoot, { recursive: true });
renameSync(builtDir, finalDir);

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

const portableReadme = path.join(desktopDir, "PORTABLE-README.txt");
if (existsSync(portableReadme)) cpSync(portableReadme, path.join(finalDir, "使用说明.txt"));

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
