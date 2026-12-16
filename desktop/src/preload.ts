import { contextBridge, ipcRenderer } from "electron";

/**
 * 主窗口（以及加载中的错误页）的预加载脚本。
 * 只通过 contextBridge 暴露最小 API；渲染页面拿不到 Node、ipcRenderer 本身。
 */
const api = {
  /** Web 控制台启动时向主进程取当前连接的地址、token 与展示信息（只在内存里用，不写 localStorage） */
  getBootstrap: (): Promise<unknown> => ipcRenderer.invoke("desktop:bootstrap"),
  /** 打开「连接」管理窗口（本地引擎 / 远程服务） */
  openConnections: (): Promise<void> => ipcRenderer.invoke("desktop:open-connections"),
  /** 在鼠标位置弹出桌面端应用菜单（标题栏的菜单按钮） */
  openMenu: (): Promise<void> => ipcRenderer.invoke("desktop:open-menu"),
  /** 把 Web 控制台实际使用的深浅主题告诉主进程，用来同步标题栏控制按钮与窗口底色 */
  setTheme: (theme: "dark" | "light"): void => ipcRenderer.send("desktop:page-theme", theme),
  // 以下给本地错误页使用
  retry: (): Promise<void> => ipcRenderer.invoke("desktop:retry"),
  openLogs: (): Promise<void> => ipcRenderer.invoke("desktop:open-logs"),
};

contextBridge.exposeInMainWorld("cliServerDesktop", api);

// 观察 Web 控制台 <html data-theme="..."> 的变化并同步原生窗口控件颜色。
if (location.protocol === "http:" || location.protocol === "https:") {
  window.addEventListener("DOMContentLoaded", () => {
    const sync = () => {
      const theme = document.documentElement.dataset.theme === "light" ? "light" : "dark";
      ipcRenderer.send("desktop:page-theme", theme);
    };
    sync();
    try {
      new MutationObserver(sync).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    } catch {
      /* 理论上不会失败；失败时只保留首屏同步 */
    }
  });
}
