import { describe, it, expect } from "vitest";
import { selectionAnchorCell } from "../web/selection-anchor";

const base = {
  offsetX: 0,
  offsetY: 0,
  cellWidth: 10,
  cellHeight: 20,
  cols: 80,
  rows: 24,
};

describe("web 终端选区锚点坐标换算", () => {
  it("鼠标落在字符左/中/右半任意位置都命中该字符（1-based）", () => {
    for (const frac of [0, 0.1, 0.5, 0.75, 0.999]) {
      expect(selectionAnchorCell({ ...base, offsetX: 50 + 10 * frac })).toEqual([6, 1]);
    }
  });

  it("字符右半边不会像 xterm 6 半格吸附那样跳到下一字符", () => {
    // xterm 6 旧公式 ceil((7 + 5) / 10) = 2，转 0-based 后跳过了列 0；新公式应包含列 0（1-based 为 1）。
    expect(selectionAnchorCell({ ...base, offsetX: 7 })).toEqual([1, 1]);
    expect(selectionAnchorCell({ ...base, offsetX: 75 })).toEqual([8, 1]);
  });

  it("行坐标保持向上取整并限制在终端行数内", () => {
    expect(selectionAnchorCell({ ...base, offsetX: 1, offsetY: 0.1 })).toEqual([1, 1]);
    expect(selectionAnchorCell({ ...base, offsetX: 1, offsetY: 20.1 })).toEqual([1, 2]);
    expect(selectionAnchorCell({ ...base, offsetX: 1, offsetY: 9999 })).toEqual([1, 24]);
    expect(selectionAnchorCell({ ...base, offsetX: 1, offsetY: -10 })).toEqual([1, 1]);
  });

  it("列坐标限制在行首与最后一列之后（允许拖到行尾外）", () => {
    expect(selectionAnchorCell({ ...base, offsetX: -50 })).toEqual([1, 1]);
    expect(selectionAnchorCell({ ...base, offsetX: 800 })).toEqual([81, 1]);
    expect(selectionAnchorCell({ ...base, offsetX: 9999 })).toEqual([81, 1]);
  });

  it("尺寸或坐标非法时返回 undefined", () => {
    for (const bad of [
      { ...base, cellWidth: 0 },
      { ...base, cellWidth: -10 },
      { ...base, cellHeight: 0 },
      { ...base, cellWidth: Number.NaN },
      { ...base, cols: 0 },
      { ...base, rows: -1 },
      { ...base, offsetX: Number.NaN },
      { ...base, offsetY: Number.POSITIVE_INFINITY },
    ]) {
      expect(selectionAnchorCell(bad)).toBeUndefined();
    }
  });
});
