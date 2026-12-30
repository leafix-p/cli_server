import { describe, it, expect } from "vitest";
import { describeShell, resolveShell, listShells, wslDistributionFromArgs } from "../src/core/shells";

describe("resolveShell", () => {
  it("解析本机存在的 cmd 预设", () => {
    const spec = resolveShell("cmd");
    expect(spec.command.toLowerCase()).toContain("cmd");
  });

  it("powershell 预设指向真实可执行文件", () => {
    const spec = resolveShell("powershell");
    expect(spec.command.toLowerCase()).toContain("powershell.exe");
  });

  it("未知预设报错并给出可用项", () => {
    expect(() => resolveShell("definitely-not-a-shell")).toThrow(/unknown shell/);
  });

  it("不存在的绝对路径报错", () => {
    expect(() => resolveShell("C:\\nope\\missing.exe")).toThrow(/not found/);
  });

  it("未指定时使用 fallback", () => {
    expect(resolveShell(undefined, "cmd").command.toLowerCase()).toContain("cmd");
  });
});

describe("listShells", () => {
  it("包含 cmd 与 powershell 且标记可用", () => {
    const list = listShells();
    expect(list.find((s) => s.name === "cmd")?.available).toBe(true);
    expect(list.find((s) => s.name === "powershell")?.available).toBe(true);
  });
});

describe("终端图标身份", () => {
  it("区分 Windows PowerShell、PowerShell 7、cmd 与 Git Bash", () => {
    expect(describeShell({ command: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", args: [], preset: "powershell" }).kind).toBe("powershell");
    expect(describeShell({ command: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", args: [], preset: "pwsh" }).kind).toBe("pwsh");
    expect(describeShell({ command: "C:\\Windows\\System32\\cmd.exe", args: [], preset: "cmd" }).kind).toBe("cmd");
    expect(describeShell({ command: "C:\\Program Files\\Git\\bin\\bash.exe", args: [], preset: "bash" }).kind).toBe("bash");
  });

  it("从 WSL 参数提取发行版名称，并忽略其他启动参数", () => {
    expect(wslDistributionFromArgs(["-d", "Ubuntu"])).toBe("Ubuntu");
    expect(wslDistributionFromArgs(["--distribution", "Ubuntu-24.04"])).toBe("Ubuntu-24.04");
    expect(wslDistributionFromArgs(["--distribution=Debian"])).toBe("Debian");
    expect(wslDistributionFromArgs(["-e", "bash", "-lc", "pwd"])).toBeUndefined();
    expect(wslDistributionFromArgs(["-e", "bash", "-d", "Ubuntu"])).toBeUndefined();
    expect(describeShell({ command: "C:\\Windows\\System32\\wsl.exe", args: [], preset: "wsl" }, ["-d", "Ubuntu"])).toEqual({
      kind: "wsl",
      command: "C:\\Windows\\System32\\wsl.exe",
      distribution: "Ubuntu",
    });
  });

  it("自定义可执行文件保留 custom 以便桌面端直接提取该文件图标", () => {
    expect(describeShell({ command: "C:\\Tools\\nu.exe", args: [] })).toEqual({
      kind: "custom",
      command: "C:\\Tools\\nu.exe",
    });
  });
});
