import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

/** 「连接」管理窗口的预加载脚本：只转发受控的 IPC，不暴露 Node。 */
contextBridge.exposeInMainWorld("cliServerConnections", {
  getState: (): Promise<unknown> => ipcRenderer.invoke("connections:state"),
  save: (input: { id?: string; name: string; url: string; token: string }): Promise<unknown> => ipcRenderer.invoke("connections:save", input),
  remove: (id: string): Promise<unknown> => ipcRenderer.invoke("connections:remove", id),
  test: (input: { id?: string; url: string; token: string }): Promise<unknown> => ipcRenderer.invoke("connections:test", input),
  activate: (id: string): Promise<unknown> => ipcRenderer.invoke("connections:activate", id),
  setLan: (enabled: boolean): Promise<unknown> => ipcRenderer.invoke("connections:set-lan", enabled),
  onFontsChanged: (callback: (fonts: { ui: string; term: string }) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, fonts: unknown) => {
      if (!fonts || typeof fonts !== "object") return;
      const value = fonts as { ui?: unknown; term?: unknown };
      callback({
        ui: typeof value.ui === "string" ? value.ui : "",
        term: typeof value.term === "string" ? value.term : "",
      });
    };
    ipcRenderer.on("connections:fonts-changed", listener);
    return () => ipcRenderer.removeListener("connections:fonts-changed", listener);
  },
  close: (): Promise<void> => ipcRenderer.invoke("connections:close"),
});
