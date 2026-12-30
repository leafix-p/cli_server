import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = path.join(root, "dist");
const output = path.join(outDir, "elevated-pipe-bridge.exe");
if (process.platform !== "win32") {
  console.log("非 Windows 环境跳过 elevated-pipe-bridge.exe 构建");
  process.exit(0);
}
const csc = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
const source = path.join(root, "src", "adapters", "elevated-pipe-bridge.cs");
if (!existsSync(csc)) {
  console.error(`缺少 .NET Framework 4.x 编译器：${csc}`);
  process.exit(1);
}
if (!existsSync(source)) {
  console.error(`缺少管理员终端管道桥源码：${source}`);
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
const result = spawnSync(csc, ["/nologo", "/target:exe", "/platform:anycpu", "/optimize+", `/out:${output}`, source], {
  stdio: "inherit",
  windowsHide: true,
});
if (result.error) throw result.error;
if (result.status !== 0 || !existsSync(output)) process.exit(result.status || 1);
console.log(`管理员终端管道桥已生成：${output}`);
