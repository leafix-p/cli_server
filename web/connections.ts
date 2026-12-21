/**
 * 连接管理（桌面端应用内窗口）：共享控制器位于 desktop/shared/connections-core.js，
 * 与桌面独立连接窗口（desktop/static/connections.js）共用同一套渲染模板和交互状态机；
 * 本文件只负责把应用内 dialog 元素与桌面端 preload 桥接起来。
 */

import "../desktop/shared/connections-core.js";
import { openWindowTab } from "./window-tabs";

export interface ConnectionsDialogDeps {
  dialog: HTMLDialogElement;
  api: DesktopConnectionsBridge;
}

export interface ConnectionsDialogController {
  open(): Promise<void>;
}

export function mountConnectionsDialog(deps: ConnectionsDialogDeps): ConnectionsDialogController {
  const { dialog, api } = deps;
  const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const els = {
    notice: byId("connectionsNotice"),
    localCard: byId("connectionsLocalCard"),
    profiles: byId("connectionsProfiles"),
    addBtn: byId<HTMLButtonElement>("connectionsAddBtn"),
    form: byId<HTMLFormElement>("connectionsProfileForm"),
    formTitle: byId("connectionsFormTitle"),
    formSub: byId("connectionsFormSub"),
    nameInput: byId<HTMLInputElement>("connectionsProfileName"),
    urlInput: byId<HTMLInputElement>("connectionsProfileUrl"),
    tokenInput: byId<HTMLInputElement>("connectionsProfileToken"),
    tokenHint: byId("connectionsTokenHint"),
    tokenToggle: byId<HTMLButtonElement>("connectionsTokenToggle"),
    formMsg: byId("connectionsFormMsg"),
    saveConnectBtn: byId<HTMLButtonElement>("connectionsSaveConnectBtn"),
    saveOnlyBtn: byId<HTMLButtonElement>("connectionsSaveOnlyBtn"),
    testBtn: byId<HTMLButtonElement>("connectionsTestBtn"),
    cancelFormBtn: byId<HTMLButtonElement>("connectionsCancelFormBtn"),
  };
  if (Object.values(els).some((el) => !el)) {
    return { open: async () => openWindowTab(dialog) };
  }
  const core = (globalThis as { CliServerConnectionsCore?: typeof CliServerConnectionsCore }).CliServerConnectionsCore;
  if (!core) {
    return { open: async () => openWindowTab(dialog) };
  }

  const controller = core.createConnectionsController({
    api,
    variant: "inline",
    els,
    hooks: {
      isOpen: () => dialog.open,
      canFocus: () => dialog.open,
    },
  });

  dialog.addEventListener("cancel", (event) => {
    if (controller.handleEscape() !== "close") event.preventDefault();
  });
  dialog.addEventListener("close", () => controller.reset());

  return {
    async open(): Promise<void> {
      openWindowTab(dialog);
      await controller.refreshOnOpen();
    },
  };
}
