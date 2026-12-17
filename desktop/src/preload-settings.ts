import { contextBridge, ipcRenderer } from "electron";

/** 「设置」窗口预加载：只暴露读取、选择目录、保存与关闭的受控 IPC，不暴露 Node 或任意通道。 */
contextBridge.exposeInMainWorld("cliServerPreferences", {
  get: (): Promise<unknown> => ipcRenderer.invoke("preferences:get"),
  chooseWorkdir: (current: string): Promise<unknown> => ipcRenderer.invoke("preferences:choose-workdir", current),
  save: (input: { opacity: number; values?: Record<string, string | number | boolean>; targetKey: string | null }): Promise<unknown> => ipcRenderer.invoke("preferences:save", input),
  previewOpacity: (opacity: number): Promise<unknown> => ipcRenderer.invoke("preferences:preview-opacity", opacity),
  close: (): Promise<void> => ipcRenderer.invoke("preferences:close"),
});
