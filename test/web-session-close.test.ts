import { describe, it, expect } from "vitest";
import { buildCloseConfirmOptions, needsCloseConfirm } from "../web/session-close";

describe("web 关闭会话运行状态判定", () => {
  it("启动中、运行中、重连中的会话需要二次确认", () => {
    expect(needsCloseConfirm("starting")).toBe(true);
    expect(needsCloseConfirm("running")).toBe(true);
    expect(needsCloseConfirm("reconnecting")).toBe(true);
  });

  it("已关闭、失败、恢复历史及未知状态不弹确认", () => {
    for (const state of ["closed", "failed", "restored-history", "", "unknown", null, undefined]) {
      expect(needsCloseConfirm(state)).toBe(false);
    }
  });

  it("运行中会话的确认文案区分串口与终端并标记为危险操作", () => {
    const terminal = buildCloseConfirmOptions("终端 powershell", "shell");
    expect(terminal.title).toContain("运行");
    expect(terminal.text).toContain("终端 powershell");
    expect(terminal.text).toContain("终止终端进程");
    expect(terminal.confirmLabel).toBe("关闭会话");
    expect(terminal.danger).toBe(true);

    const serial = buildCloseConfirmOptions("串口 COM3 @115200", "serial");
    expect(serial.text).toContain("串口 COM3 @115200");
    expect(serial.text).toContain("断开串口并释放设备占用");
  });
});
