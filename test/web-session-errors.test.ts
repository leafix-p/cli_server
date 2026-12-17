import { describe, it, expect } from "vitest";
import { isSessionNotFoundError } from "../web/session-errors";

describe("web closeSession 错误分类", () => {
  it("识别 API 错误码与带前缀消息为 SESSION_NOT_FOUND", () => {
    expect(isSessionNotFoundError({ code: "SESSION_NOT_FOUND", message: "anything" })).toBe(true);
    expect(isSessionNotFoundError(new Error("SESSION_NOT_FOUND: s1"))).toBe(true);
    expect(isSessionNotFoundError({ message: "SESSION_NOT_FOUND" })).toBe(true);
  });

  it("其他错误与空值不误判为已关闭", () => {
    expect(isSessionNotFoundError(new Error("关闭失败: 网络错误"))).toBe(false);
    expect(isSessionNotFoundError({ code: "FORBIDDEN", message: "FORBIDDEN: nope" })).toBe(false);
    expect(isSessionNotFoundError({ code: "BAD_REQUEST", message: "prefix SESSION_NOT_FOUND" })).toBe(false);
    expect(isSessionNotFoundError(null)).toBe(false);
    expect(isSessionNotFoundError(undefined)).toBe(false);
    expect(isSessionNotFoundError("SESSION_NOT_FOUND")).toBe(false);
  });
});
