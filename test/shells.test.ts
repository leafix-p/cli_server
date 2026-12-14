import { describe, it, expect } from "vitest";
import { resolveShell, listShells } from "../src/core/shells";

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
