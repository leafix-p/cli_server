/**
 * 终端触摸滚动位移换算（纯函数，便于单测）。
 *
 * xterm 6 的自定义滚动容器只响应鼠标滚轮，触摸设备上的单指上下滑动不会滚动终端；
 * 这里把手指的垂直像素位移累积换算为 `Terminal.scrollLines` 的行数。
 * 方向遵循直接操纵直觉：手指向下滑（deltaY > 0）表示把内容往下拉、查看更早历史，
 * 对应传给 scrollLines 的负行数；手指向上滑（deltaY < 0）对应正行数。
 */

export interface TouchScrollStep {
  /** 本次应传给 Terminal.scrollLines 的整数行数；0 表示未凑满一行。 */
  lines: number;
  /** 尚未凑满一行的剩余像素位移，留给下一次 move 继续累积。 */
  remainder: number;
}

/** 累积一段垂直位移，返回应滚动的整数行数与剩余像素。 */
export function consumeTouchScroll(remainder: number, deltaY: number, rowHeight: number): TouchScrollStep {
  if (!Number.isFinite(rowHeight) || rowHeight <= 0) return { lines: 0, remainder: 0 };
  const safeRemainder = Number.isFinite(remainder) ? remainder : 0;
  const safeDelta = Number.isFinite(deltaY) ? deltaY : 0;
  const total = safeRemainder + safeDelta;
  const rows = Math.trunc(total / rowHeight);
  if (rows === 0) return { lines: 0, remainder: total };
  return { lines: -rows, remainder: total - rows * rowHeight };
}
