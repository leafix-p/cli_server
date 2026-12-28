#!/usr/bin/env node
// 一键同步构建并发布桌面端：
//   桌面渲染器（public/）→ 内嵌引擎（dist/）→ 桌面端（desktop/dist）→ broker 暂存目录
//   → 便携目录 → 安装版 Setup.exe → 便携 zip → 公钥证书 → SHA256SUMS.txt
// 与分别手跑各脚本相比，它固定顺序并在失败时立即停止，避免“只 assembly 了 broker、没重新打包/生成安装版”。
// 默认拒绝覆盖已存在的同版本安装程序，防止再次出现“版本号相同、内容却变了”；确需重打同版本时传 --force。
// 可选：--with-tests（先跑类型检查与测试）、--keep-intermediate（保留 installer-out / nsis-temp 便于排查）。
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertSameTree, assertVersionConsistency, htmlAssetSummary, readDesktopVersionInfo, sha256OfBuffer, sha256OfFile } from "./sync-check.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptsDir, "..");
const repoRoot = path.resolve(desktopDir, "..");
const pkg = JSON.parse(readFileSync(path.join(desktopDir, "package.json"), "utf8"));
// 对外发布版本 = 三段基础版本（如 0.1.2），发布时去除内部小版本号；pkg.version 即发布版本。
const version = readDesktopVersionInfo(desktopDir).base;
const releaseDir = path.join(repoRoot, "release", "desktop", `v${version}`);
const portableName = `cli-server-desktop-v${version}-win-x64`;
const portableDir = path.join(releaseDir, portableName);
const setupName = `cli-server-desktop-setup-${version}-x64.exe`;
const setupFile = path.join(releaseDir, setupName);
const zipName = `${portableName}.zip`;
const zipFile = path.join(releaseDir, zipName);
const certName = "cli-server-local-codesign.cer";
const force = process.argv.includes("--force");
const withTests = process.argv.includes("--with-tests");
const keepIntermediate = process.argv.includes("--keep-intermediate");
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";

function fail(message) {
  console.error(`\n桌面端发布失败：${message}`);
  process.exit(1);
}

function quoteShellArg(arg) {
  return /[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

function run(label, command, args, options = {}) {
  console.log(`\n▶ ${label}`);
  let cmd = command;
  let cmdArgs = args;
  if (process.platform === "win32" && /\.cmd$/i.test(command)) {
    // 通过 ComSpec 执行 .cmd，避免 shell:true 传 args 的弃用告警与转义差异。
    cmd = process.env.ComSpec || "cmd.exe";
    cmdArgs = ["/d", "/s", "/c", `${command} ${args.map(quoteShellArg).join(" ")}`];
  }
  const result = spawnSync(cmd, cmdArgs, {
    cwd: repoRoot,
    stdio: "inherit",
    windowsHide: true,
    env: buildEnv(),
    ...options,
  });
  if (result.error) fail(`${label}：无法启动 ${command}：${result.error.message}`);
  if (result.status !== 0) fail(`${label}：退出码 ${result.status}`);
}

function buildEnv() {
  const env = { ...process.env };
  // 防止在 Electron 进程里执行 release 脚本时，子进程被当成 Node 模式运行。
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  return env;
}

function findCerSource() {
  const root = path.join(repoRoot, "release", "desktop");
  if (!existsSync(root)) return null;
  let latest = null;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(root, entry.name, certName);
    if (!existsSync(candidate)) continue;
    const mtime = statSync(candidate).mtimeMs;
    if (!latest || mtime > latest.mtimeMs) latest = { file: candidate, mtimeMs: mtime };
  }
  return latest?.file ?? null;
}

function createZip() {
  const tar = path.join(process.env.WINDIR || "C:\\Windows", "System32", "tar.exe");
  if (!existsSync(tar)) fail(`找不到 Windows 自带 tar.exe（${tar}），无法生成便携 zip`);
  if (existsSync(zipFile)) rmSync(zipFile, { force: true });
  run("生成便携 zip（tar.exe）", tar, ["-a", "-c", "-f", zipFile, "-C", releaseDir, portableName]);
  const listing = spawnSync(tar, ["-tf", zipFile], { encoding: "utf8", windowsHide: true });
  if (listing.status !== 0) fail("无法读取刚生成的便携 zip 文件列表");
  const expectedEntries = [
    `${portableName}/resources/broker/public/index.html`,
    `${portableName}/cli-server-desktop.exe`,
    `${portableName}/resources/app.asar`,
  ];
  for (const entry of expectedEntries) {
    if (!listing.stdout.split(/\r?\n/).includes(entry)) fail(`便携 zip 缺少预期条目：${entry}`);
  }
  // 核对 zip 内的 Web 入口与仓库当前构建产物完全一致。
  const extracted = spawnSync(tar, ["-xOf", zipFile, `${portableName}/resources/broker/public/index.html`], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (extracted.status !== 0) fail("无法从便携 zip 中读取 Web 入口 index.html");
  const repoIndex = readFileSync(path.join(repoRoot, "public", "index.html"));
  if (sha256OfBuffer(extracted.stdout) !== sha256OfBuffer(repoIndex)) {
    fail("便携 zip 内的 resources/broker/public/index.html 与仓库当前 public/index.html 不一致");
  }
}

function writeChecksums() {
  const entries = [
    setupName,
    zipName,
    `${portableName}/cli-server-desktop.exe`,
    `${portableName}/cli-server-runtime.exe`,
  ];
  if (existsSync(path.join(releaseDir, certName))) entries.splice(2, 0, certName);
  const lines = entries.map((rel) => `${sha256OfFile(path.join(releaseDir, rel))} *${rel}`);
  const file = path.join(releaseDir, "SHA256SUMS.txt");
  writeFileSync(file, lines.join("\n") + "\n", "utf8");
  console.log(`→ 已生成 ${path.relative(repoRoot, file)}（${entries.length} 项）`);
}

// ---------- 开始 ----------
if (process.platform !== "win32") fail("当前发布脚本仅支持在 Windows 上生成桌面端安装版");
try {
  const consistentVersion = assertVersionConsistency({ desktopDir });
  if (consistentVersion !== version) throw new Error(`版本号读取不一致：${consistentVersion} != ${version}`);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
if (!force && existsSync(setupFile)) {
  fail(
    `已存在同版本安装程序：${path.relative(repoRoot, setupFile)}\n` +
      "如果确认要覆盖同版本产物，请追加 --force 重新执行（通常应升级 desktop/package.json 的版本号）。",
  );
}

const start = Date.now();
console.log(`桌面端 v${version} 同步发布：桌面渲染器与内嵌引擎 → 桌面端 → 便携目录 → 安装版`);
run("1/6 构建桌面渲染器与内嵌引擎（desktop:assets）", npmCmd, ["run", "desktop:assets"]);
run("2/6 编译桌面端（desktop:build）", process.execPath, [path.join(desktopDir, "scripts", "build.mjs")]);
if (withTests) {
  run("类型检查：根项目", npmCmd, ["run", "typecheck"]);
  run("测试：根项目（npm test）", npmCmd, ["test"]);
  run("类型检查：桌面端", npmCmd, ["run", "desktop:typecheck"]);
  run("测试：桌面端（desktop:test）", npmCmd, ["run", "desktop:test"]);
}
run("3/6 组装内嵌引擎（desktop:assemble）", process.execPath, [path.join(desktopDir, "scripts", "assemble-broker.mjs")]);
run("4/6 打包便携目录（desktop:package）", process.execPath, [path.join(desktopDir, "scripts", "package.mjs")]);
run("5/6 生成安装版（desktop:installer）", process.execPath, [path.join(desktopDir, "scripts", "build-installer.mjs")]);

// ---------- 产物核对 ----------
console.log("\n▶ 6/6 核对发布产物并生成校验和");
if (!existsSync(portableDir)) fail(`缺少便携目录：${portableDir}`);
if (!existsSync(setupFile)) fail(`缺少安装程序：${setupFile}`);
try {
  assertSameTree(path.join(portableDir, "resources", "broker", "public"), path.join(repoRoot, "public"), {
    label: "发布便携目录的 Web 产物与仓库 public/ 不同步",
    leftName: "release 便携目录/resources/broker/public",
    rightName: "public",
    hint: "请重新执行 npm run desktop:release（若跳过同步校验，请确认 assemble/package/installer 顺序）。",
  });
  assertSameTree(path.join(portableDir, "resources", "broker", "dist"), path.join(repoRoot, "dist"), {
    label: "发布便携目录的引擎产物与仓库 dist/ 不同步",
    leftName: "release 便携目录/resources/broker/dist",
    rightName: "dist",
    hint: "请重新执行 npm run desktop:release。",
  });
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
console.log(`→ 发布便携目录 Web 资源：${htmlAssetSummary(path.join(portableDir, "resources", "broker", "public", "index.html"))}`);

const certDest = path.join(releaseDir, certName);
if (!existsSync(certDest)) {
  const certSource = findCerSource();
  if (certSource) {
    mkdirSync(releaseDir, { recursive: true });
    copyFileSync(certSource, certDest);
    console.log(`→ 已复制公钥证书：${path.relative(repoRoot, certDest)}`);
  } else {
    console.warn(`⚠ 未找到 ${certName}，发布目录将缺少公钥证书`);
  }
}

createZip();
writeChecksums();

if (!keepIntermediate) {
  for (const name of ["installer-out", "nsis-temp"]) {
    rmSync(path.join(desktopDir, "build", name), { recursive: true, force: true });
  }
}

const setupMiB = (statSync(setupFile).size / 1024 / 1024).toFixed(1);
const zipMiB = (statSync(zipFile).size / 1024 / 1024).toFixed(1);
console.log(`\n桌面端 v${version} 同步发布完成（用时 ${((Date.now() - start) / 1000).toFixed(1)} 秒）`);
console.log(`  安装程序：${path.relative(repoRoot, setupFile)}（${setupMiB} MiB）`);
console.log(`  便携 zip：${path.relative(repoRoot, zipFile)}（${zipMiB} MiB）`);
console.log(`  便携目录：${path.relative(repoRoot, portableDir)}`);
console.log(`  校验和：  ${path.relative(repoRoot, path.join(releaseDir, "SHA256SUMS.txt"))}`);
console.log("  安装新版本前请先退出正在运行的 CLI Server（安装器也会检测并请求优雅退出）。");
