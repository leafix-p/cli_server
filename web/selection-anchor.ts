/**
 * 终端选区锚点坐标换算（纯函数，便于单测）。
 *
 * 输入坐标相对 `.xterm-screen` 内容区（与 xterm 的 getCoordsRelativeToElement 一致，已扣除 padding），
 * 返回 1-based 的 [列, 行]，范围允许落在最后一列之后（1..cols+1），供 xterm 选区模型转换为 0-based。
 */

export interface SelectionAnchorInput {
  offsetX: number;
  offsetY: number;
  cellWidth: number;
  cellHeight: number;
  cols: number;
  rows: number;
}

/**
 * 计算框选起点所在的字符单元格。
 * 列按 `Math.floor(x / cellWidth)` 取鼠标所在字符，鼠标落在字符左/右半边都命中该字符，
 * 避免 xterm 6 选区模式的半格吸附把起点推到下一字符而漏掉第一个字符；
 * 行与边界限制沿用 xterm 的向上取整与 cols+1 / rows 上限。
 */
export function selectionAnchorCell(input: SelectionAnchorInput): [number, number] | undefined {
  const { offsetX, offsetY, cellWidth, cellHeight, cols, rows } = input;
  if (!Number.isFinite(cellWidth) || cellWidth <= 0 || !Number.isFinite(cellHeight) || cellHeight <= 0) {
    return undefined;
  }
  if (!Number.isFinite(offsetX) || !Number.isFinite(offsetY)) return undefined;
  if (!Number.isFinite(cols) || cols <= 0 || !Number.isFinite(rows) || rows <= 0) return undefined;

  const col = Math.floor(offsetX / cellWidth) + 1;
  const row = Math.ceil(offsetY / cellHeight);
  return [
    Math.min(Math.max(col, 1), Math.floor(cols) + 1),
    Math.min(Math.max(row, 1), Math.floor(rows)),
  ];
}
