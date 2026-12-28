// 备齐桌面端内嵌的 cli_server 引擎到 desktop/build/broker（不放进仓库、不进 asar）：
//   dist/ + public/ + 生产依赖 node_modules/ + 自带 Node 运行时 runtime/node.exe + licenses/
// 常规用法（在项目根目录）：
//   1) npm run desktop:assets                # 生成 dist/ 与 public/
//   2) node desktop/scripts/assemble-broker.mjs
// 若当前环境的 npm 不能写入仓库内已有目录，可先把 Web 产物构到别处，再传 --web <目录>；
// 引擎 dist 默认取仓库 dist/，也可传 --dist <目录>。
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptsDir, "..");
const repoRoot = path.resolve(desktopDir, "..");
const stage = path.join(desktopDir, "build", "broker");

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const webSource = path.resolve(arg("--web") || path.join(repoRoot, "public"));
const distSource = path.resolve(arg("--dist") || path.join(repoRoot, "dist"));
const runtimeOverride = arg("--runtime");
const skipInstall = process.argv.includes("--skip-install");

function must(file, message) {
  if (!existsSync(file)) {
    console.error(`缺少 ${file}\n${message}`);
    process.exit(1);
  }
}

must(path.join(distSource, "index.js"), "请先在项目根执行 npm run desktop:assets（或传 --dist 指向已构建的引擎产物）。");
must(path.join(webSource, "index.html"), "请先在项目根执行 npm run desktop:assets（或传 --web 指向已构建的桌面渲染器产物）。");

mkdirSync(stage, { recursive: true });
mkdirSync(path.join(desktopDir, "build"), { recursive: true });

console.log("→ 复制内嵌引擎 dist/ 与桌面渲染器 public/");
rmSync(path.join(stage, "dist"), { recursive: true, force: true });
rmSync(path.join(stage, "public"), { recursive: true, force: true });
cpSync(distSource, path.join(stage, "dist"), { recursive: true });
cpSync(webSource, path.join(stage, "public"), { recursive: true });

for (const name of ["package.json", "package-lock.json"]) {
  cpSync(path.join(repoRoot, name), path.join(stage, name));
}

const installedFastify = path.join(stage, "node_modules", "fastify", "package.json");
if (!skipInstall && !existsSync(installedFastify)) {
  console.log("→ 安装生产依赖（npm ci --omit=dev --ignore-scripts，原生模块使用预编译包）");
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(npm, ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", stage], { stdio: "inherit", shell: process.platform === "win32" });
  if (result.status !== 0) {
    console.error("npm ci 失败；请检查网络/缓存，或手动在 desktop/build/broker 安装生产依赖后重试。");
    process.exit(result.status ?? 1);
  }
} else {
  console.log(existsSync(installedFastify) ? "→ 复用已安装的生产依赖 node_modules" : "→ 跳过依赖安装（--skip-install）");
}

if (process.platform === "win32") {
  const runtimeDest = path.join(stage, "runtime", "node.exe");
  const candidates = [
    runtimeOverride,
    path.join(stage, "runtime", "node.exe"),
    process.env.CLI_SERVER_DESKTOP_NODE_RUNTIME,
    // 已有发布包里自带的 Node 运行时
    ...safeReaddir(path.join(repoRoot, "release", "v0.1.0"))
      .filter((n) => n.startsWith("cli-server-") && n.endsWith("win-x64"))
      .map((n) => path.join(repoRoot, "release", "v0.1.0", n, "runtime", "node.exe")),
  ].filter(Boolean);
  const source = candidates.find((p) => existsSync(p));
  if (source) {
    mkdirSync(path.join(stage, "runtime"), { recursive: true });
    if (path.resolve(source) !== path.resolve(runtimeDest)) cpSync(source, runtimeDest);
    console.log("→ 自带 Node 运行时：", source === runtimeOverride || source === process.env.CLI_SERVER_DESKTOP_NODE_RUNTIME ? source : "desktop/build/broker/runtime/node.exe 或已有发布包");
  } else {
    console.error("找不到可打包的 node.exe。请用 --runtime <node.exe 路径> 指定（需要 Node 24 x64）。");
    process.exit(1);
  }
}

// 第三方许可：Node 运行时许可等随包保留
mkdirSync(path.join(stage, "licenses"), { recursive: true });
for (const lic of ["Node.js-LICENSE.txt"]) {
  const candidates = [
    path.join(stage, "licenses", lic),
    path.join(desktopDir, "licenses", lic),
    path.join(repoRoot, "release", "v0.1.0", "cli-server-v0.1.0-win-x64", "licenses", lic),
  ];
  const found = candidates.find((p) => existsSync(p));
  if (found && found !== path.join(stage, "licenses", lic)) cpSync(found, path.join(stage, "licenses", lic));
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function totalSize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += totalSize(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}
console.log(`broker 暂存目录就绪：${stage}（${(totalSize(stage) / (1024 * 1024)).toFixed(1)} MB）`);
