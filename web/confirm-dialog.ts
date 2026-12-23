/**
 * 确认弹窗控制器：
 * - 智能体面板的确认继续使用工作区窗口（#agentsConfirmDialog，非模态，可在标签间切换）；
 * - 关闭运行中会话的二次确认使用页面顶层模态弹窗（#closeSessionDialog，showModal 遮罩）。
 * 两者共用选项文案与默认焦点规则，但互不干扰。
 */

import { openWindowTab } from "./window-tabs";

export interface ConfirmActionOptions {
  title: string;
  text: string;
  note?: string;
  confirmLabel: string;
  danger?: boolean;
}

export interface ConfirmDialogController {
  /** 打开确认窗口；已有其它确认进行中时先取消它，避免覆盖内容。 */
  confirm(opts: ConfirmActionOptions, owner?: object): Promise<boolean>;
  /** 取消当前确认；传 owner 时只取消由该 owner 打开的确认。 */
  cancel(owner?: object): void;
}

interface ConfirmDialogIds {
  title: string;
  text: string;
  note: string;
  ok: string;
  cancel: string;
}

function bindConfirmDialog(
  dialog: HTMLDialogElement,
  ids: ConfirmDialogIds,
  present: () => void,
  options: { beforeOpen?: () => void; backdropDismiss?: boolean } = {},
): ConfirmDialogController {
  const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  let pending: { resolve: (value: boolean) => void; owner?: object } | null = null;

  function finish(value: boolean): void {
    const current = pending;
    pending = null;
    if (dialog.open) dialog.close();
    current?.resolve(value);
  }

  dialog.addEventListener("close", () => {
    if (!pending) return;
    const current = pending;
    pending = null;
    current.resolve(false);
  });
  byId<HTMLButtonElement>(ids.ok).addEventListener("click", () => finish(true));
  byId<HTMLButtonElement>(ids.cancel).addEventListener("click", () => finish(false));
  if (options.backdropDismiss) {
    dialog.addEventListener("click", (ev) => {
      // 顶层模态弹窗中点击遮罩时事件目标是 dialog 本身；点击弹窗内容不会触发。
      if (ev.target === dialog) finish(false);
    });
  }

  return {
    confirm(opts, owner) {
      return new Promise<boolean>((resolve) => {
        if (pending) finish(false);
        if (dialog.open) {
          resolve(false);
          return;
        }
        pending = { resolve, owner };
        byId(ids.title).textContent = opts.title;
        byId(ids.text).textContent = opts.text;
        const note = byId(ids.note);
        note.hidden = !opts.note;
        note.textContent = opts.note ?? "";
        const ok = byId<HTMLButtonElement>(ids.ok);
        ok.textContent = opts.confirmLabel;
        ok.className = opts.danger ? "ghost agents-danger" : "primary";
        options.beforeOpen?.();
        present();
        // 破坏性操作默认把焦点放在「取消」，避免回车误触。
        byId<HTMLButtonElement>(ids.cancel).focus({ preventScroll: true });
      });
    },
    cancel(owner) {
      if (!pending) {
        if (owner === undefined && dialog.open) dialog.close();
        return;
      }
      if (owner !== undefined && pending.owner !== owner) return;
      finish(false);
    },
  };
}

const AGENTS_CONFIRM_IDS: ConfirmDialogIds = {
  title: "agentsConfirmTitle",
  text: "agentsConfirmText",
  note: "agentsConfirmNote",
  ok: "agentsConfirmOk",
  cancel: "agentsConfirmCancel",
};

const CLOSE_SESSION_CONFIRM_IDS: ConfirmDialogIds = {
  title: "closeSessionTitle",
  text: "closeSessionText",
  note: "closeSessionNote",
  ok: "closeSessionOk",
  cancel: "closeSessionCancel",
};

/** 智能体面板等工作区窗口的确认弹窗（非模态，在 #tabs 内打开/切换）。 */
export function createConfirmDialog(
  dialog: HTMLDialogElement,
  beforeOpen?: () => void,
): ConfirmDialogController {
  return bindConfirmDialog(dialog, AGENTS_CONFIRM_IDS, () => openWindowTab(dialog), { beforeOpen });
}

/**
 * 页面顶层模态确认弹窗：原生 <dialog>.showModal() 带遮罩并限制背景交互；
 * Esc、点击遮罩均按取消处理；弹窗内的按键不冒泡到后台窗口的全局快捷键。
 */
export function createModalConfirmDialog(
  dialog: HTMLDialogElement,
  beforeOpen?: () => void,
): ConfirmDialogController {
  dialog.addEventListener("keydown", (ev) => {
    // 冒泡阶段拦截：不阻止按钮/原生 Esc 默认行为，只阻止窗口级快捷键（如工作区 Esc 关闭背景窗口）。
    ev.stopPropagation();
  });
  return bindConfirmDialog(
    dialog,
    CLOSE_SESSION_CONFIRM_IDS,
    () => {
      if (!dialog.open) dialog.showModal();
    },
    { beforeOpen, backdropDismiss: true },
  );
}
