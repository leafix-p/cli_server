import type { Terminal } from "@xterm/xterm";
import { selectionAnchorCell } from "./selection-anchor";

type XtermCellDimensions = { width?: number; height?: number };
type XtermBufferLineLike = { length?: number; hasWidth?: (index: number) => number };
type XtermMouseServiceLike = {
  getCoords?: (
    event: MouseEvent,
    element: HTMLElement,
    cols: number,
    rows: number,
    allowColumnsBeyondCols?: boolean,
  ) => [number, number] | undefined;
  _charSizeService?: { hasValidSize?: boolean };
  _renderService?: { dimensions?: { css?: { cell?: XtermCellDimensions } } };
};
type XtermCoreLike = {
  _mouseService?: XtermMouseServiceLike;
  _bufferService?: {
    buffer?: {
      ydisp?: number;
      lines?: { get?: (row: number) => XtermBufferLineLike | undefined };
    };
  };
};

const PATCH_FLAG = "__cliServerSelectionAnchorPatched";

/**
 * 修正 xterm 6 选区锚点坐标。
 *
 * xterm 6 的 MouseService.getCoords 在选区模式（allowColumnsBeyondCols=true）下会先给列加上
 * 半格宽度再向上取整：鼠标落在字符右半边时，选区起点会吸附到下一字符，导致框选/双击/Shift
 * 点击漏掉鼠标所在的首个字符；中文宽字符落在尾格时还会被 _handleSingleClick 再推后一格。
 * 这里只改 mousedown 锚点，改为鼠标所在字符列，并把宽字符尾格回退到首格；拖动终点的最近边界
 * 吸附、鼠标滚轮、鼠标上报（getMouseReportCoords）与链接检测不受影响。
 *
 * 依赖当前锁定的 @xterm/xterm 6.0.0 内部字段；若未来升级后内部字段改名，补丁会静默跳过，
 * 终端仍可正常运行，届时可随 xterm 版本重新评估是否移除本补丁。
 */
export function patchXtermSelectionAnchor(term: Terminal): void {
  const core = (term as unknown as { _core?: XtermCoreLike })._core;
  const mouseService = core?._mouseService;
  if (!mouseService || typeof mouseService.getCoords !== "function") return;
  const internal = mouseService as unknown as Record<string, unknown>;
  if (internal[PATCH_FLAG]) return;
  const original = mouseService.getCoords.bind(mouseService);

  mouseService.getCoords = function getCoords(
    this: XtermMouseServiceLike,
    event: MouseEvent,
    element: HTMLElement,
    cols: number,
    rows: number,
    allowColumnsBeyondCols?: boolean,
  ): [number, number] | undefined {
    if (allowColumnsBeyondCols === true && event.type === "mousedown") {
      const cell = this._renderService?.dimensions?.css?.cell;
      const cellWidth = cell?.width;
      const cellHeight = cell?.height;
      if (this._charSizeService?.hasValidSize && cellWidth && cellHeight && element) {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        const paddingLeft = parseInt(style.getPropertyValue("padding-left"), 10) || 0;
        const paddingTop = parseInt(style.getPropertyValue("padding-top"), 10) || 0;
        const coords = selectionAnchorCell({
          offsetX: event.clientX - rect.left - paddingLeft,
          offsetY: event.clientY - rect.top - paddingTop,
          cellWidth,
          cellHeight,
          cols,
          rows,
        });
        if (coords) {
          let [col, row] = coords;
          const buffer = core?._bufferService?.buffer;
          const line = buffer?.lines?.get?.((row - 1) + (buffer?.ydisp ?? 0));
          if (line?.hasWidth && col > 1) {
            let index = col - 1;
            const lineLength = typeof line.length === "number" ? line.length : undefined;
            const insideLine = lineLength === undefined || index < lineLength;
            if (insideLine && line.hasWidth(index) === 0) index -= 1;
            col = Math.max(1, index + 1);
          }
          return [col, row];
        }
      }
    }
    return original(event, element, cols, rows, allowColumnsBeyondCols);
  };
  internal[PATCH_FLAG] = true;
}
