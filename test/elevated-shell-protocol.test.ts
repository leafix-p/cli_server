import { describe, expect, it } from "vitest";
import {
  ElevatedMessageDecoder,
  ELEVATED_SHELL_MAX_MESSAGE_BYTES,
  encodeElevatedMessage,
  sanitizeElevatedEnvironment,
  type ElevatedShellHostMessage,
} from "../src/adapters/elevated-shell-protocol";

describe("管理员终端本机协议", () => {
  it("支持分包与同包多消息，按换行还原完整 JSON", () => {
    const decoder = new ElevatedMessageDecoder<ElevatedShellHostMessage>();
    const seen: ElevatedShellHostMessage[] = [];
    const payload = encodeElevatedMessage({ type: "data", data: "aGVsbG8=" }) + encodeElevatedMessage({ type: "exit", code: 7 });
    decoder.push(payload.slice(0, 9), (message) => seen.push(message));
    decoder.push(payload.slice(9), (message) => seen.push(message));
    expect(seen).toEqual([
      { type: "data", data: "aGVsbG8=" },
      { type: "exit", code: 7 },
    ]);
  });

  it("拒绝畸形消息和超过上限的未分帧数据", () => {
    const malformed = new ElevatedMessageDecoder<ElevatedShellHostMessage>();
    expect(() => malformed.push("[1,2,3]\n", () => {})).toThrow("消息格式错误");
    const oversized = new ElevatedMessageDecoder<ElevatedShellHostMessage>(ELEVATED_SHELL_MAX_MESSAGE_BYTES);
    expect(() => oversized.push("x".repeat(ELEVATED_SHELL_MAX_MESSAGE_BYTES + 1), () => {})).toThrow("消息过大");
  });

  it("管理员终端环境剔除 broker 与常见凭据变量", () => {
    expect(
      sanitizeElevatedEnvironment(
        {
          PATH: "C:\\Windows",
          TTYHUB_TOKEN: "secret",
          ZENTAO_PASSWORD: "secret",
          BROWSER_USE_ACCESS_PIPE_PATH: "secret",
          NORMAL_VALUE: "visible",
        },
        { CUSTOM_PASSWORD: "secret", CUSTOM_VALUE: "ok" },
      ),
    ).toEqual({ PATH: "C:\\Windows", NORMAL_VALUE: "visible", CUSTOM_VALUE: "ok" });
  });
});
