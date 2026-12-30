import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { SessionMenuShortcutMap } from "../shared/session-shortcuts-core.cjs";

/** 「设置」窗口预加载：只暴露读取、选择目录、保存、主题切换与关闭的受控 IPC，不暴露 Node 或任意通道。 */
contextBridge.exposeInMainWorld("cliServerPreferences", {
  get: (): Promise<unknown> => ipcRenderer.invoke("preferences:get"),
  chooseWorkdir: (current: string): Promise<unknown> => ipcRenderer.invoke("preferences:choose-workdir", current),
  save: (input: { opacity: number; values?: Record<string, string | number | boolean>; targetKey: string | null }): Promise<unknown> => ipcRenderer.invoke("preferences:save", input),
  previewOpacity: (opacity: number): Promise<unknown> => ipcRenderer.invoke("preferences:preview-opacity", opacity),
  setTheme: (theme: "light" | "dark"): Promise<unknown> => ipcRenderer.invoke("preferences:set-theme", theme),
  setFonts: (fonts: { ui?: string; term?: string }): Promise<unknown> => ipcRenderer.invoke("preferences:set-fonts", fonts),
  setSessionMenuShortcuts: (bindings: SessionMenuShortcutMap): Promise<unknown> =>
    ipcRenderer.invoke("preferences:set-session-menu-shortcuts", bindings),
  openUsage: (): Promise<void> => ipcRenderer.invoke("preferences:open-usage"),
  onShowSection: (callback: (section: string) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, section: unknown) => {
      if (typeof section === "string") callback(section);
    };
    ipcRenderer.on("preferences:show-section", listener);
    return () => ipcRenderer.removeListener("preferences:show-section", listener);
  },
  close: (): Promise<void> => ipcRenderer.invoke("preferences:close"),
});
