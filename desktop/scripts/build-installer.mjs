#!/usr/bin/env node
// 在 scripts/package.mjs 产出的完整桌面目录之上生成 Windows 安装版（NSIS Setup.exe）。
// 不改动便携目录：另建带 install-mode.json 的暂存副本，让安装后的应用优先使用固定的用户数据目录。
import { cpSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { signFiles } from "./code-sign.mjs";
import { assertInstallerInputs, readDesktopVersionInfo } from "./sync-check.mjs";

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.dirname(desktopDir);
// 对外发布版本 = 三段基础版本（如 0.1.2），发布时去除内部小版本号；electron-builder 读取 app.asar 的版本 0.1.2，
// 不注入构建号，安装器/Windows 文件版本即发布版本 0.1.2，产物按发布版本命名。
const { base: version } = readDesktopVersionInfo(desktopDir);
const releaseDir = process.env.CLI_SERVER_DESKTOP_RELEASE_DIR
  ? path.resolve(process.env.CLI_SERVER_DESKTOP_RELEASE_DIR)
  : path.join(repoRoot, "release", "desktop", `v${version}`);
const prepackagedDir = process.env.CLI_SERVER_DESKTOP_PREPACKAGED_DIR
  ? path.resolve(process.env.CLI_SERVER_DESKTOP_PREPACKAGED_DIR)
  : path.join(releaseDir, `cli-server-desktop-v${version}-win-x64`);
const stageDir = path.join(desktopDir, "build", `installer-stage-${process.pid}`);
const outDir = path.join(desktopDir, "build", "installer-out");
const artifactName = `cli-server-desktop-setup-${version}-x64.exe`;
const finalInstaller = path.join(releaseDir, artifactName);
const builderCli = path.join(desktopDir, "node_modules", "electron-builder", "cli.js");
const builderConfig = path.join(desktopDir, "electron-builder.yml");

function fail(message) {
  console.error(`安装版构建失败：${message}`);
  process.exit(1);
}

if (process.platform !== "win32") fail("当前脚本仅支持在 Windows 上生成 x64 安装版");
for (const required of [builderCli, builderConfig, path.join(prepackagedDir, "cli-server-desktop.exe"), path.join(prepackagedDir, "resources", "app.asar"), path.join(prepackagedDir, "resources", "broker", "runtime", "node.exe")]) {
  if (!existsSync(required)) fail(`缺少 ${required}；请先执行 npm run desktop:package 生成 v${version} 桌面目录`);
}
// 防止把运行过的用户数据误打进安装包。
for (const forbidden of ["portable-data", path.join("resources", "broker", "tmp_cli"), path.join("resources", "install-mode.json")]) {
  if (existsSync(path.join(prepackagedDir, forbidden))) fail(`打包目录含有不应发布的内容：${forbidden}；请重新执行 desktop:package`);
}

// 安装版必须基于最新 Web / 引擎产物；便携目录落后时拒绝生成安装包，避免把旧界面装给用户。
try {
  assertInstallerInputs({ repoRoot, desktopDir, prepackagedDir });
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}

// 清理历史中断遗留的暂存目录（只匹配本脚本的 installer-stage* 前缀，保留 broker 暂存与缓存）。
const buildRoot = path.join(desktopDir, "build");
mkdirSync(buildRoot, { recursive: true });
for (const entry of readdirSync(buildRoot, { withFileTypes: true })) {
  if (entry.isDirectory() && /^installer-stage(?:-\d+)?$/.test(entry.name) && entry.name !== path.basename(stageDir)) {
    try {
      rmSync(path.join(buildRoot, entry.name), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      console.warn(`清理旧安装暂存目录失败（忽略）：${entry.name}：${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

console.log(`→ 准备安装版暂存目录（v${version}，附安装标记与安装版使用说明）…`);
mkdirSync(releaseDir, { recursive: true });
rmSync(finalInstaller, { force: true });
rmSync(stageDir, { recursive: true, force: true });
try {
  cpSync(prepackagedDir, stageDir, { recursive: true, verbatimSymlinks: true });
  writeFileSync(path.join(stageDir, "resources", "install-mode.json"), JSON.stringify({ mode: "installed", version, appId: "com.cliserver.desktop" }, null, 2) + "\n", "utf8");
  const installedReadme = path.join(desktopDir, "INSTALLED-README.txt");
  if (existsSync(installedReadme)) copyFileSync(installedReadme, path.join(stageDir, "使用说明.txt"));

  rmSync(outDir, { recursive: true, force: true });
  const builderCache = path.join(desktopDir, "build", "eb-cache");
  const electronCache = path.join(desktopDir, "build", "electron-cache");
  const nsisTemp = path.join(desktopDir, "build", "nsis-temp");
  for (const dir of [builderCache, electronCache, nsisTemp]) mkdirSync(dir, { recursive: true });
  // NSIS 的 !tempfile 跟随 TEMP；受限环境里系统 TEMP 可能不可写，这里指向项目内的临时目录。
  const childEnv = { ...process.env, ELECTRON_BUILDER_CACHE: builderCache, electron_config_cache: electronCache, TEMP: nsisTemp, TMP: nsisTemp };
  // 发布时去除内部小版本号：清除构建号环境变量，避免 electron-builder 把 0.1.2.x 写入 NSIS/文件版本。
  for (const key of ["BUILD_NUMBER", "TRAVIS_BUILD_NUMBER", "APPVEYOR_BUILD_NUMBER", "CIRCLE_BUILD_NUM", "BUILD_BUILDNUMBER", "CI_PIPELINE_IID"]) delete childEnv[key];
  delete childEnv.ELECTRON_RUN_AS_NODE;
  // 签名只由 code-sign.mjs 控制；移除 electron-builder 标准签名环境，避免对 NSIS/卸载器二次签名。
  for (const key of ["CSC_LINK", "CSC_KEY_PASSWORD", "WIN_CSC_LINK", "WIN_CSC_KEY_PASSWORD"]) delete childEnv[key];
  console.log("→ 调用 electron-builder 生成 NSIS 安装向导（首次需要下载 NSIS/7zip 工具到 desktop/build/eb-cache）…");
  const result = spawnSync(process.execPath, [builderCli, "--prepackaged", path.relative(desktopDir, stageDir), "--win", "nsis", "--x64", "--config", builderConfig, "--publish", "never"], {
    cwd: desktopDir,
    env: childEnv,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`electron-builder 退出码 ${result.status}`);

  const builtInstaller = path.join(outDir, `cli-server-desktop-setup-${version}-x64.exe`);
  if (!existsSync(builtInstaller)) throw new Error(`未找到生成的安装程序 ${builtInstaller}`);
  // 先签名内嵌的 NSIS 安装程序，再把它作为托管资源嵌入自举启动器。
  // 启动器负责在 TEMP/TMP 或默认 LocalAppData 不可写的受限会话里选择可写目录，避免直接运行 NSIS 时报临时文件错误。
  signFiles([builtInstaller]);
  const csc = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const bootstrapSource = path.join(desktopDir, "launcher", "InstallerBootstrapper.cs");
  const bootstrapManifest = path.join(desktopDir, "launcher", "InstallerBootstrapper.manifest");
  const bootstrapIcon = path.join(desktopDir, "assets", "icon.ico");
  const bootstrapExe = path.join(outDir, `cli-server-desktop-bootstrap-${version}-x64.exe`);
  if (!existsSync(csc)) throw new Error(`缺少 .NET Framework 4.x 编译器：${csc}`);
  if (!existsSync(bootstrapSource)) throw new Error(`缺少安装引导源文件：${bootstrapSource}`);
  if (!existsSync(bootstrapManifest)) throw new Error(`缺少安装引导权限清单：${bootstrapManifest}`);
  console.log("→ 编译安装引导启动器并嵌入已签名的 NSIS 载荷…");
  const compiled = spawnSync(csc, ["/nologo", "/target:winexe", "/platform:anycpu", "/optimize+", `/out:${bootstrapExe}`, `/win32icon:${bootstrapIcon}`, `/win32manifest:${bootstrapManifest}`, `/resource:${builtInstaller},cli-server-inner.bin`, "/reference:System.Windows.Forms.dll", bootstrapSource], { stdio: "inherit", windowsHide: true });
  if (compiled.error) throw compiled.error;
  if (compiled.status !== 0 || !existsSync(bootstrapExe)) throw new Error(`安装引导启动器编译失败（退出码 ${compiled.status}）`);
  copyFileSync(bootstrapExe, finalInstaller);
  let signed = false;
  try {
    signed = signFiles([finalInstaller]);
  } catch (err) {
    rmSync(finalInstaller, { force: true });
    throw new Error(`安装程序签名失败，已移除未签名产物：${err instanceof Error ? err.message : String(err)}`);
  }
  console.log(`安装程序已生成：${finalInstaller}`);
  console.log(signed ? "→ 已完成 Authenticode 签名并写入 RFC3161 时间戳" : "⚠ 未签名：Windows SmartScreen 可能提示未知发布者");
  console.log(`大小：${(statSync(finalInstaller).size / 1024 / 1024).toFixed(1)} MB`);
} catch (err) {
  rmSync(finalInstaller, { force: true });
  console.error(`安装版构建失败：${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  // 暂存副本只用于打进安装包，成功后立即清理；Windows 上杀软/索引器可能短暂占用目录，清理失败不影响已生成产物。
  try {
    rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (err) {
    console.warn(`清理暂存目录失败（不影响安装程序产物）：${err instanceof Error ? err.message : String(err)}`);
  }
}
