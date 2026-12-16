// 启动已构建的桌面端：node scripts/start.mjs [额外的 Electron 参数]
// 某些托管环境会全局设置 ELECTRON_RUN_AS_NODE=1（让 Electron 以纯 Node 运行），启动 GUI 前必须移除。
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mainBundle = path.join(root, "dist/main.js");
if (!existsSync(mainBundle)) {
  console.error("尚未构建桌面端，请先运行：node desktop/scripts/build.mjs");
  process.exit(1);
}
const electronDir = path.join(root, "node_modules/electron/dist");
let exe = path.join(electronDir, process.platform === "win32" ? "electron.exe" : "electron");
if (!existsSync(exe)) {
  try {
    const rel = readFileSync(path.join(root, "node_modules/electron/path.txt"), "utf8").trim();
    exe = path.join(electronDir, rel);
  } catch {
    /* 使用默认路径报错 */
  }
}
if (!existsSync(exe)) {
  console.error(`找不到 Electron 可执行文件：${exe}\n请在 desktop/ 目录执行 npm install，并确认 Electron 二进制已下载。`);
  process.exit(1);
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

// 若通过环境变量重定向了用户数据目录，提前建好，Electron 启动更稳定。
if (env.CLI_SERVER_DESKTOP_USER_DATA) mkdirSync(path.resolve(env.CLI_SERVER_DESKTOP_USER_DATA), { recursive: true });

const child = spawn(exe, [root, ...process.argv.slice(2)], { cwd: root, env, stdio: "inherit", windowsHide: false });
child.on("error", (err) => {
  console.error("启动 Electron 失败：", err.message);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (!child.killed) child.kill(sig);
  });
}
