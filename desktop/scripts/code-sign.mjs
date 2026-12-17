// Authenticode 签名（Windows）：给入口启动器、Electron 运行时与 NSIS 安装程序加数字签名与 RFC3161 时间戳。
// 私钥只保存在当前用户的证书存储（Cert:\CurrentUser\My）里，不进入仓库或发行物；随包发布的只有公钥证书 .cer。
// 默认使用本机生成的 "CN=cli server, O=cli server" 自签名发布者证书（仅当前 Windows 用户信任，并非公共受信任 CA）。
// 可用环境变量 CLI_SERVER_SIGN_CERT_SHA1 指定其他当前用户代码签名证书的 SHA1 指纹，或设 CLI_SERVER_SKIP_SIGN=1 跳过。
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptsDir, "..");
const repoRoot = path.dirname(desktopDir);
const signtool = process.env.CLI_SERVER_SIGNTOOL?.trim() || path.join(desktopDir, "node_modules", "@electron", "windows-sign", "vendor", "signtool.exe");
const timestampUrl = process.env.CLI_SERVER_SIGN_TIMESTAMP_URL || "http://timestamp.digicert.com";
const localStateFile = path.join(desktopDir, "build", "codesign-local.json");

/** 查找要用的签名证书 SHA1 指纹；只读取指纹（公开信息），不读取或导出私钥。 */
export function findSigningThumbprint() {
  const fromEnv = process.env.CLI_SERVER_SIGN_CERT_SHA1?.trim();
  if (fromEnv) return fromEnv;
  try {
    if (existsSync(localStateFile)) {
      const saved = JSON.parse(readFileSync(localStateFile, "utf8"));
      if (typeof saved.thumbprint === "string" && /^[0-9A-Fa-f]{40}$/.test(saved.thumbprint)) return saved.thumbprint.toUpperCase();
    }
  } catch {
    /* 状态文件损坏时继续尝试自动探测 */
  }
  if (process.platform !== "win32") return null;
  const probe = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "(Get-ChildItem Cert:\\CurrentUser\\My -CodeSigningCert -ErrorAction SilentlyContinue | Where-Object { $_.Subject -eq 'CN=cli server, O=cli server' -and $_.HasPrivateKey } | Sort-Object NotAfter -Descending | Select-Object -First 1).Thumbprint"], { encoding: "utf8", windowsHide: true });
  const thumbprint = String(probe.stdout || "").trim();
  return /^[0-9A-Fa-f]{40}$/.test(thumbprint) ? thumbprint.toUpperCase() : null;
}

/**
 * 依次签名文件。找不到签名工具或证书时返回 false 并给出明确告警（允许开发机打未签名包），
 * 签名命令自身失败则抛错，避免把签名失败的发布物当成已签名。
 */
export function signFiles(files, options = {}) {
  if (process.platform !== "win32") return false;
  if (process.env.CLI_SERVER_SKIP_SIGN === "1") {
    console.log("→ 已按 CLI_SERVER_SKIP_SIGN=1 跳过代码签名");
    return false;
  }
  if (!existsSync(signtool)) {
    console.warn("⚠ 未找到 signtool.exe，跳过代码签名；Windows SmartScreen 可能提示未知发布者");
    return false;
  }
  const thumbprint = options.thumbprint || findSigningThumbprint();
  if (!thumbprint) {
    console.warn("⚠ 当前用户证书存储没有可用的代码签名证书，跳过签名；Windows SmartScreen 可能提示未知发布者");
    return false;
  }
  for (const file of files) {
    if (!existsSync(file)) throw new Error(`待签名文件不存在：${file}`);
    const args = ["sign", "/fd", "SHA256", "/sha1", thumbprint, "/tr", timestampUrl, "/td", "SHA256", file];
    console.log(`→ 代码签名：${path.relative(repoRoot, file)}（证书 ${thumbprint}）`);
    const result = spawnSync(signtool, args, { stdio: "inherit", windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`signtool 签名失败（退出码 ${result.status}）：${file}`);
  }
  return true;
}
