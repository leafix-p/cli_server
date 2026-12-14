import { describe, it, expect } from "vitest";
import { detectPrompt } from "../src/core/prompt";

describe("detectPrompt", () => {
  it("识别 cmd 与 powershell 提示符", () => {
    expect(detectPrompt("C:\\WINDOWS\\system32> ")).toBe(true);
    expect(detectPrompt("PS C:\\Users\\a> ")).toBe(true);
    expect(detectPrompt("user@host:~$ ")).toBe(true);
  });
  it("普通输出不误判", () => {
    expect(detectPrompt("hello world\n")).toBe(false);
    expect(detectPrompt("login: ")).toBe(false);
  });
  it("行中出现符号不误判", () => {
    expect(detectPrompt("value > 3\nmore text\n")).toBe(false);
  });
});
