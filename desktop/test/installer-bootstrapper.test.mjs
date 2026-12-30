import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const source = readFileSync(fileURLToPath(new URL("../launcher/InstallerBootstrapper.cs", import.meta.url)), "utf8");
const manifest = readFileSync(fileURLToPath(new URL("../launcher/InstallerBootstrapper.manifest", import.meta.url)), "utf8");
const buildScript = readFileSync(fileURLToPath(new URL("../scripts/build-installer.mjs", import.meta.url)), "utf8");

test("外层安装引导器申请管理员权限，确保能关闭提权运行的旧进程", () => {
  assert.match(manifest, /<requestedExecutionLevel\s+level="requireAdministrator"\s+uiAccess="false"\s*\/>/);
  assert.match(buildScript, /launcher["'],\s*["']InstallerBootstrapper\.manifest/);
  assert.match(buildScript, /`\/win32manifest:\$\{bootstrapManifest\}`/);
});

function methodBody(name, nextName) {
  const start = source.indexOf(`private static ${name}`);
  const end = source.indexOf(`private static ${nextName}`, start + 1);
  assert.ok(start >= 0, `missing ${name}`);
  assert.ok(end > start, `missing ${nextName} after ${name}`);
  return source.slice(start, end);
}

test("安装成功由 NSIS 完成页提示，引导器不重复弹出完成消息", () => {
  assert.ok(!source.includes("CLI Server 安装完成"));
  const successTail = source.slice(source.indexOf("if (exitCode != 0)"), source.indexOf("private static bool IsCliServerDesktopProcess"));
  assert.ok(!successTail.includes("MessageBox.Show("));
});

test("强制关闭通过 Restart Manager 处理挂起或无法读取路径的锁定进程", () => {
  assert.match(source, /RmStartSession/);
  assert.match(source, /RmRegisterResources/);
  assert.match(source, /RmShutdown/);
  assert.match(source, /RmEndSession/);
  assert.match(source, /RmForceShutdown\s*=\s*1/);
  const forceClose = methodBody("void ForceCloseDesktopApps()", "void KillProcessTree(int pid)");
  assert.match(forceClose, /ForceShutdownThroughRestartManager\(/);
});

test("退出请求直接启动 runtime，避免经过外层启动器留下请求子进程", () => {
  const sendQuit = methodBody("bool SendQuitRequests(List<RunningAppInfo> apps)", "void ForceCloseDesktopApps()");
  const runtimeIndex = sendQuit.indexOf('Path.Combine(dir, "cli-server-runtime.exe")');
  const launcherIndex = sendQuit.indexOf('Path.Combine(dir, "cli-server-desktop.exe")');
  assert.ok(runtimeIndex >= 0, "missing runtime target");
  assert.ok(launcherIndex > runtimeIndex, "runtime must be preferred before launcher");
  assert.match(sendQuit, /File\.Exists\(runtime\)/);
});
