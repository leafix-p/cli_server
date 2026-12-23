import { describe, it, expect } from "vitest";
import { consumeTouchScroll } from "../web/touch-scroll";

describe("web 终端触摸滚动换算", () => {
  it("手指向下滑（查看更早历史）返回负的 scrollLines", () => {
    expect(consumeTouchScroll(0, 15, 15)).toEqual({ lines: -1, remainder: 0 });
    expect(consumeTouchScroll(0, 36, 15)).toEqual({ lines: -2, remainder: 6 });
  });

  it("手指向上滑（查看更新内容）返回正的 scrollLines", () => {
    expect(consumeTouchScroll(0, -15, 15)).toEqual({ lines: 1, remainder: 0 });
    expect(consumeTouchScroll(0, -40, 15)).toEqual({ lines: 2, remainder: -10 });
  });

  it("不足一行时保留剩余位移并在后续移动中累积", () => {
    expect(consumeTouchScroll(0, 9, 15)).toEqual({ lines: 0, remainder: 9 });
    expect(consumeTouchScroll(9, -4, 15)).toEqual({ lines: 0, remainder: 5 });
    expect(consumeTouchScroll(9, 7, 15)).toEqual({ lines: -1, remainder: 1 });
  });

  it("反向滑动可以抵消上一次未满一行的余量", () => {
    expect(consumeTouchScroll(10, -30, 15)).toEqual({ lines: 1, remainder: -5 });
  });

  it("非法行高或非有限数值时安全返回不滚动", () => {
    for (const rowHeight of [0, -15, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(consumeTouchScroll(5, 20, rowHeight)).toEqual({ lines: 0, remainder: 0 });
    }
    expect(consumeTouchScroll(Number.NaN, Number.NaN, 15)).toEqual({ lines: 0, remainder: 0 });
  });
});
