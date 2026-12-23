/**
 * 关闭会话前的运行状态判定与确认文案（纯函数，便于单测）。
 *
 * 活跃状态表示终端进程/串口会话仍存活或正在恢复：
 * - starting：正在启动；
 * - running：终端运行中 / 串口已连接；
 * - reconnecting：串口断开后正在自动重连。
 * closed / failed / restored-history 已经没有运行中的终端或设备连接，无需确认。
 */

const RUNNING_STATES: ReadonlySet<string> = new Set(["starting", "running", "reconnecting"]);

export interface CloseConfirmOptions {
  title: string;
  text: string;
  note: string;
  confirmLabel: string;
  danger: boolean;
}

/** 终端是否仍在运行，需要关闭前二次确认。 */
export function needsCloseConfirm(state: string | null | undefined): boolean {
  return typeof state === "string" && RUNNING_STATES.has(state);
}

/** 运行中会话的关闭确认文案；label 直接复用侧栏的会话标识。 */
export function buildCloseConfirmOptions(label: string, kind?: string): CloseConfirmOptions {
  const action = kind === "serial" ? "断开串口并释放设备占用" : "终止终端进程";
  return {
    title: "关闭仍在运行的会话？",
    text: `${label} 仍在运行。关闭后将${action}，并删除会话记录。`,
    note: "此操作不可撤销。",
    confirmLabel: "关闭会话",
    danger: true,
  };
}
