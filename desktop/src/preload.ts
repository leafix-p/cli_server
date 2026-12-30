import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { SessionMenuShortcutMap } from "../shared/session-shortcuts-core.cjs";

/**
 * 主窗口（以及加载中的错误页）的预加载脚本。
 * 只通过 contextBridge 暴露最小 API；渲染页面拿不到 Node、ipcRenderer 本身。
 */
let beforeQuitHandler: (() => Promise<void> | void) | null = null;

// 主进程退出前会先请求页面收尾（实时保存关闭文件流），无论页面是否注册处理器都要回执，避免退出被超时卡住。
ipcRenderer.on("desktop:before-quit", () => {
  const handler = beforeQuitHandler;
  void Promise.resolve()
    .then(() => handler?.())
    .catch(() => {
      /* 页面收尾失败不阻断退出 */
    })
    .finally(() => {
      ipcRenderer.send("desktop:before-quit-done");
    });
});

const api = {
  /** Web 控制台启动时向主进程取当前连接的地址、token 与展示信息（只在内存里用，不写 localStorage） */
  getBootstrap: (): Promise<unknown> => ipcRenderer.invoke("desktop:bootstrap"),
  /** 读取本机终端程序的真实图标；找不到时返回 null，由页面保留预置图标 */
  getTerminalIcon: (request: { kind: string; command?: string; distribution?: string }): Promise<string | null> =>
    ipcRenderer.invoke("desktop:terminal-icon", request),
  /** 打开「连接」管理窗口（本地引擎 / 远程服务） */
  openConnections: (): Promise<void> => ipcRenderer.invoke("desktop:open-connections"),
  /** 旧版原生应用菜单弹出（标题栏的菜单按钮；页面优先使用自绘菜单 getAppMenu/runAppMenuAction） */
  openMenu: (): Promise<void> => ipcRenderer.invoke("desktop:open-menu"),
  /** 取标题栏应用菜单的项目数据（用于页面内按 opencode 菜单规范自绘） */
  getAppMenu: (): Promise<unknown> => ipcRenderer.invoke("desktop:app-menu"),
  /** 执行自绘应用菜单项目的动作 id */
  runAppMenuAction: (id: string): Promise<void> => ipcRenderer.invoke("desktop:app-menu-action", id),
  /** 关于窗口的桌面端运行信息（运行环境、当前连接、引擎、数据目录与窗口偏好） */
  getAboutInfo: (): Promise<unknown> => ipcRenderer.invoke("desktop:about-info"),
  /** 把 Web 控制台实际使用的深浅主题告诉主进程，用来同步标题栏控制按钮与窗口底色 */
  setTheme: (theme: "dark" | "light"): void => ipcRenderer.send("desktop:page-theme", theme),
  /** 监听桌面设置窗口切换的亮暗主题；返回取消监听的函数 */
  onThemeChanged: (callback: (theme: "dark" | "light") => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, theme: unknown) => {
      if (theme === "dark" || theme === "light") callback(theme);
    };
    ipcRenderer.on("desktop:theme-changed", listener);
    return () => ipcRenderer.removeListener("desktop:theme-changed", listener);
  },
  /** 监听桌面设置窗口修改的界面/终端字体；返回取消监听的函数 */
  onFontsChanged: (callback: (fonts: { ui: string; term: string }) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, fonts: unknown) => {
      if (!fonts || typeof fonts !== "object") return;
      const value = fonts as { ui?: unknown; term?: unknown };
      callback({
        ui: typeof value.ui === "string" ? value.ui : "",
        term: typeof value.term === "string" ? value.term : "",
      });
    };
    ipcRenderer.on("desktop:fonts-changed", listener);
    return () => ipcRenderer.removeListener("desktop:fonts-changed", listener);
  },
  /** 保存会话右键菜单快捷键；主进程校验并持久化后广播给主窗口 */
  setSessionMenuShortcuts: (bindings: SessionMenuShortcutMap): Promise<unknown> =>
    ipcRenderer.invoke("desktop:set-session-menu-shortcuts", bindings),
  /** 监听独立设置窗口修改的会话菜单快捷键；返回取消监听的函数 */
  onSessionMenuShortcutsChanged: (callback: (bindings: SessionMenuShortcutMap) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, bindings: unknown) => {
      if (bindings && typeof bindings === "object") callback(bindings as SessionMenuShortcutMap);
    };
    ipcRenderer.on("desktop:session-menu-shortcuts-changed", listener);
    return () => ipcRenderer.removeListener("desktop:session-menu-shortcuts-changed", listener);
  },
  /** 同步当前活动会话的实时窗口标题（会话名称 + 终端 OSC 0/2 窗口标题），用于原生窗口标题 */
  setWindowTitle: (title: string): void => ipcRenderer.send("desktop:set-title", title),
  /**
   * 连接管理（本地引擎 / 远程服务）：供主窗口内的「连接管理」会话式窗口调用。
   * 仅本机引擎页面会启用内嵌窗口；远程服务页面与错误页由主进程回退到独立连接窗口。
   */
  connections: {
    getState: (): Promise<unknown> => ipcRenderer.invoke("connections:state"),
    save: (input: { id?: string; name: string; url: string; token: string }): Promise<unknown> => ipcRenderer.invoke("connections:save", input),
    remove: (id: string): Promise<unknown> => ipcRenderer.invoke("connections:remove", id),
    test: (input: { id?: string; url: string; token: string }): Promise<unknown> => ipcRenderer.invoke("connections:test", input),
    activate: (id: string): Promise<unknown> => ipcRenderer.invoke("connections:activate", id),
    setLan: (enabled: boolean): Promise<unknown> => ipcRenderer.invoke("connections:set-lan", enabled),
  },
  /** 桌面端退出前请求页面收尾（关闭实时保存流并提交）；返回取消监听的函数 */
  onBeforeQuit: (handler: () => Promise<void> | void): (() => void) => {
    beforeQuitHandler = handler;
    return () => {
      if (beforeQuitHandler === handler) beforeQuitHandler = null;
    };
  },
  // 以下给本地错误页使用
  retry: (): Promise<void> => ipcRenderer.invoke("desktop:retry"),
  openLogs: (): Promise<void> => ipcRenderer.invoke("desktop:open-logs"),
  /** Web 控制台登录并初始化完成：随后主进程可派发排队的 --open-path 请求 */
  appReady: (): Promise<void> => ipcRenderer.invoke("desktop:app-ready"),
  /** 监听资源管理器右键“使用 CLI Server 打开”传入的目标（目录，或文件所在目录 + 文件名） */
  onOpenPath: (callback: (target: { cwd: string; name: string; path: string }) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, target: { cwd: string; name: string; path: string }) => callback(target);
    ipcRenderer.on("desktop:open-path", listener);
    return () => ipcRenderer.removeListener("desktop:open-path", listener);
  },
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
