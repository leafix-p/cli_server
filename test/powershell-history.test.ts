import { describe, it, expect, afterEach } from "vitest";
import { existsSync as exists, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { powershellFamily, psReadLineInitScript } from "../src/core/shells";
import {
  DEFAULT_TMP_DIR,
  defaultWorkdir,
  defaultWorkdirFor,
  effectiveDefaultWorkdirFor,
  ensureDefaultWorkdir,
  ensureDefaultWorkdirForAsync,
  projectRoot,
  setRuntimeDefaultWorkdir,
} from "../src/core/workspace";
import { ShellAdapter, type ShellAdapterDeps } from "../src/adapters/shell";

let tempDir = "";
const originalWorkdir = process.env.TTYHUB_WORKDIR;

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = "";
  setRuntimeDefaultWorkdir(undefined);
  if (originalWorkdir === undefined) delete process.env.TTYHUB_WORKDIR;
  else process.env.TTYHUB_WORKDIR = originalWorkdir;
});

describe("Windows PowerShell 历史隔离", () => {
  it("只识别 PowerShell 家族的可执行文件", () => {
    expect(powershellFamily("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "win32")).toBe("powershell");
    expect(powershellFamily('"C:\\Program Files\\PowerShell\\7\\pwsh.exe"', "win32")).toBe("pwsh");
    expect(powershellFamily("C:/Windows/System32/WindowsPowerShell/v1.0/PowerShell.EXE", "win32")).toBe("powershell");
    expect(powershellFamily("C:\\Windows\\System32\\cmd.exe", "win32")).toBeNull();
    expect(powershellFamily("C:\\Program Files\\Git\\bin\\bash.exe", "win32")).toBeNull();
    expect(powershellFamily("/usr/bin/pwsh", "linux")).toBeNull();
    expect(powershellFamily("powershell.exe", "linux")).toBeNull();
  });

  it("初始化语句把历史定向到可写路径，并转义单引号", () => {
    const script = psReadLineInitScript("C:\\Users\\O'Brien\\cli server\\data\\psreadline\\ConsoleHost_history.txt");
    expect(script.startsWith("try { Set-PSReadLineOption -HistorySavePath '")).toBe(true);
    expect(script).toContain("Set-PSReadLineOption -HistorySavePath 'C:\\Users\\O''Brien\\cli server\\data\\psreadline\\ConsoleHost_history.txt'");
    expect(script).toContain("Set-PSReadLineOption -HistorySaveStyle SaveNothing");
  });

  it("同时转义 PowerShell 视为单引号定界符的 U+2018–U+201B 弯曲引号", () => {
    const script = psReadLineInitScript("C:\\Users\\O\u2019Brien\\data\\ConsoleHost_history.txt");
    expect(script).toContain("O\u2019\u2019Brien");
    for (const ch of ["\u2018", "\u2019", "\u201A", "\u201B"]) {
      expect(psReadLineInitScript(`C:\\x\\${ch}y.txt`)).toContain(`${ch}${ch}y.txt`);
    }
  });

  it("无法准备历史目录时退化为只在本次进程禁用保存", () => {
    const script = psReadLineInitScript(null);
    expect(script.startsWith("try { Set-PSReadLineOption -HistorySaveStyle SaveNothing } catch")).toBe(true);
    expect(script).not.toContain("HistorySavePath");
    expect(script).not.toContain("ConsoleHost_history");
  });

  it("环境变量 TTYHUB_WORKDIR 仅在未显式指定根目录时生效", () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "ttyhub-workdir-"));
    const override = path.join(tempDir, "app-data", "workspace");
    process.env.TTYHUB_WORKDIR = override;
    expect(defaultWorkdir()).toBe(path.resolve(override));
    expect(ensureDefaultWorkdir()).toBe(path.resolve(override));
    // 显式传 root 的既有调用（测试/工具）不受环境变量影响
    expect(defaultWorkdir(tempDir)).toBe(path.join(tempDir, "tmp_cli"));
    expect(ensureDefaultWorkdir(tempDir)).toBe(path.join(tempDir, "tmp_cli"));
  });

  it("TTYHUB_WORKDIR 剥离 Windows 环境变量常见的首尾引号", () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "ttyhub-workdir-"));
    const override = path.join(tempDir, "quoted workspace");
    process.env.TTYHUB_WORKDIR = `"${override}"`;
    expect(defaultWorkdir()).toBe(path.resolve(override));
    expect(ensureDefaultWorkdir()).toBe(path.resolve(override));
  });

  it("持久化默认目录不可用时回退到可用目录，显式 root 仍严格报错", () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "ttyhub-workdir-"));
    const blocker = path.join(tempDir, "not-a-dir");
    writeFileSync(blocker, "x", "utf8");
    delete process.env.TTYHUB_WORKDIR;
    setRuntimeDefaultWorkdir(path.join(blocker, "child"));
    expect(defaultWorkdir()).toBe(path.join(blocker, "child"));
    expect(ensureDefaultWorkdir()).toBe(path.join(projectRoot(), DEFAULT_TMP_DIR));
    expect(() => ensureDefaultWorkdir(blocker)).toThrow();
  });

  it("非字符串配置值安全回退；已缓存目录被删除后 effective 与 ensure 重建语义一致", async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "ttyhub-workdir-"));
    delete process.env.TTYHUB_WORKDIR;
    expect(defaultWorkdirFor(123 as any)).toBe(path.join(projectRoot(), DEFAULT_TMP_DIR));
    expect(() => effectiveDefaultWorkdirFor({ bad: true } as any)).not.toThrow();
    const custom = path.join(tempDir, "custom-dir");
    expect(await ensureDefaultWorkdirForAsync(custom)).toBe(custom);
    expect(effectiveDefaultWorkdirFor(custom)).toBe(custom);
    rmSync(custom, { recursive: true, force: true });
    expect(exists(custom)).toBe(false);
    expect(effectiveDefaultWorkdirFor(custom)).toBe(custom);
    expect(await ensureDefaultWorkdirForAsync(custom)).toBe(custom);
    expect(exists(custom)).toBe(true);
  });

  it.skipIf(process.platform !== "win32")("ShellAdapter 默认交互启动时先注入 PSReadLine 初始化参数", async () => {
    let captured: { file: string; args: string[]; env: Record<string, unknown> } | null = null;
    const fakeSpawn = ((file: string, args: string[], options: { env: Record<string, unknown> }) => {
      captured = { file, args, env: options.env };
      return { pid: 4321, onData() {}, onExit() {}, write() {}, resize() {}, kill() {} };
    }) as unknown as NonNullable<ShellAdapterDeps["spawn"]>;
    const adapter = new ShellAdapter(
      {
        shell: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        args: [],
        cols: 100,
        rows: 30,
        psReadLineHistory: "C:\\Users\\tester\\AppData\\Roaming\\cli-server-desktop\\data\\psreadline\\ConsoleHost_history.txt",
      },
      { onData() {}, onSys() {}, onExit() {} },
      { spawn: fakeSpawn },
    );
    await adapter.start();
    expect(captured).not.toBeNull();
    expect(captured!.args).toEqual([
      "-NoLogo",
      "-NoExit",
      "-Command",
      psReadLineInitScript("C:\\Users\\tester\\AppData\\Roaming\\cli-server-desktop\\data\\psreadline\\ConsoleHost_history.txt"),
    ]);
  });

  it.skipIf(process.platform !== "win32")("用户自带 PowerShell 参数或非 PowerShell 命令时不改写启动参数", async () => {
    const launches: string[][] = [];
    const fakeSpawn = ((_file: string, args: string[]) => {
      launches.push([...args]);
      return { pid: 4322, onData() {}, onExit() {}, write() {}, resize() {}, kill() {} };
    }) as unknown as NonNullable<ShellAdapterDeps["spawn"]>;
    const hooks = { onData() {}, onSys() {}, onExit() {} };
    const custom = new ShellAdapter(
      { shell: "pwsh.exe", args: ["-NoLogo", "-File", "script.ps1"], cols: 80, rows: 24, psReadLineHistory: "C:\\data\\history.txt" },
      hooks,
      { spawn: fakeSpawn },
    );
    await custom.start();
    const cmd = new ShellAdapter(
      { shell: "C:\\Windows\\System32\\cmd.exe", args: [], cols: 80, rows: 24, psReadLineHistory: "C:\\data\\history.txt" },
      hooks,
      { spawn: fakeSpawn },
    );
    await cmd.start();
    expect(launches).toEqual([
      ["-NoLogo", "-File", "script.ps1"],
      [],
    ]);
  });
});
