import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  screen,
  shell,
  Tray,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from "electron";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { EmbeddedEngine, EngineError, type EngineEndpoint } from "./engine";
import { DesktopStore } from "./prefs";
import { TerminalIconResolver, type TerminalIconRequest } from "./terminal-icons";
import shortcutsCore, { type SessionMenuShortcutMap } from "../shared/session-shortcuts-core.cjs";
import {
  APP_NAME,
  buildExplorerContextMenuEntries,
  DEFAULT_OPACITY,
  DESKTOP_VERSION,
  ensureVisibleBounds,
  isSafeExternalUrl,
  LOCAL_PROFILE_ID,
  parseOpenPathArgs,
  MAX_OPACITY,
  MIN_OPACITY,
  normalizeCloseAction,
  normalizeBrokerUrl,
  normalizeFontInput,
  normalizeFontPrefs,
  normalizeOpacity,
  QUIT_REQUEST_FLAG,
  isQuitRequestArg,
  tailText,
  TITLEBAR_HEIGHT,
  WINDOW_BG_DARK,
  WINDOW_BG_LIGHT,
  type CloseAction,
} from "./shared";

const isWin = process.platform === "win32";
const DEFAULT_WINDOW = { width: 1440, height: 900 };
const MIN_WINDOW = { width: 1024, height: 680 };
const SPLASH_MIN_MS = (() => {
  const n = Number(process.env.CLI_SERVER_DESKTOP_SPLASH_MIN_MS);
  return Number.isFinite(n) && n >= 0 ? n : 500;
})();

const DEBUG_PORT = process.env.CLI_SERVER_DESKTOP_DEBUG_PORT;
if (DEBUG_PORT && /^\d+$/.test(DEBUG_PORT)) app.commandLine.appendSwitch("remote-debugging-port", DEBUG_PORT);

// 部分 Windows 远程桌面 / 虚拟显示驱动下 Chromium 的软件光栅化器初始化会让进程直接退出；
// 禁用 SwiftShader 回退后 2D 界面照常由 Skia 软件绘制，不影响终端与会话引擎。正常硬件 GPU 仍可用。
if (process.platform === "win32") app.commandLine.appendSwitch("disable-software-rasterizer");

// 用户数据固定落在 %APPDATA%/cli-server-desktop（可用环境变量重定向，便于自动化验收使用隔离配置）。
// 远程桌面/受限账户里 %APPDATA% 有时不可写：依次回退到系统临时目录，保证界面仍能启动而不是弹 JS 异常框。
function pickWritableDataDir(candidates: string[]): string {
  const failures: string[] = [];
  for (const dir of candidates) {
    try {
      mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, `.write-probe-${process.pid}`);
      writeFileSync(probe, "ok", "utf8");
      unlinkSync(probe);
      return dir;
    } catch (err) {
      failures.push(`${dir}：${(err as Error).message}`);
    }
  }
  throw new Error(`找不到可写的数据目录：\n${failures.join("\n")}`);
}
const userDataOverride = process.env.CLI_SERVER_DESKTOP_USER_DATA;
const defaultUserDataDir = path.join(app.getPath("appData"), "cli-server-desktop");
const fallbackUserDataDir = path.join(app.getPath("temp"), "cli-server-desktop");
const exeDir = path.dirname(app.getPath("exe"));
// 便携版最后一级回退：程序目录旁的 portable-data（前两级都不可写时仍能直接使用，数据随文件夹走）。
const portableDataDir = path.join(exeDir, "portable-data");
// 安装版由 installer 写入 resources/install-mode.json：优先使用固定的用户数据目录，其次 LocalAppData，
// 再退到安装目录同级的独立数据目录（在 $INSTDIR 之外，卸载/升级不会递归删除），最后才是临时目录。
const installedBuild = existsSync(path.join(process.resourcesPath, "install-mode.json"));
const localAppDataRoot = process.env.LOCALAPPDATA?.trim() || path.join(app.getPath("appData"), "..", "Local");
const localUserDataDir = path.join(localAppDataRoot, "cli-server-desktop");
const exeSiblingDataDir = path.join(path.dirname(exeDir), "cli-server-desktop-data");
const candidates: string[] = userDataOverride
  ? [path.resolve(userDataOverride), fallbackUserDataDir]
  : installedBuild
    ? [defaultUserDataDir, localUserDataDir, exeSiblingDataDir, fallbackUserDataDir]
    : [defaultUserDataDir, fallbackUserDataDir];
if (!installedBuild && !userDataOverride && app.isPackaged) candidates.push(portableDataDir);

// 安装/升级程序会以 --quit-request 启动第二个实例请求正在运行的桌面端优雅退出。
// 退出请求必须早于数据目录探测和窗口/引擎初始化：即使当前会话里数据目录不可写，也要能通知主实例并安静退出，
// 不能再弹出“找不到可写数据目录”的 JS 异常框，也不能在没有主实例时反而拉起一个新窗口。
const quitRequested = isQuitRequestArg(process.argv);
if (quitRequested) {
  let quitUserDataDir: string;
  try {
    quitUserDataDir = pickWritableDataDir(candidates);
  } catch {
    // 受限会话中写探测可能失败，但主实例可能已经在使用默认/已有数据目录；尽力用同一目录请求单实例锁。
    quitUserDataDir = candidates.find((dir) => existsSync(dir)) ?? defaultUserDataDir;
  }
  try {
    app.setPath("userData", quitUserDataDir);
  } catch {
    /* userData 设置失败也继续请求主实例退出 */
  }
  // 已有主实例时，requestSingleInstanceLock 会把带 --quit-request 的 argv 转发给它并触发 second-instance；
  // 没有主实例时本次进程拿到锁后同样立即退出。
  app.requestSingleInstanceLock();
  app.quit();
} else {
const userDataDir = pickWritableDataDir(candidates);
// 首次启动的 --open-path 先解析为绝对路径；second-instance 会把同一组路径放进 additionalData 转发给主实例。
const initialOpenPaths = parseOpenPathArgs(process.argv).map((item) => path.resolve(item));
const usingFallbackDataDir = userDataDir !== (userDataOverride ? path.resolve(userDataOverride) : defaultUserDataDir);
app.setPath("userData", userDataDir);

const staticDir = path.join(__dirname, "..", "static");
const iconPath = path.join(__dirname, "..", "assets", "icon.png");
const preloadPath = path.join(__dirname, "preload.js");
const connectionsPreloadPath = path.join(__dirname, "preload-connections.js");
const preferencesPreloadPath = path.join(__dirname, "preload-settings.js");
const splashHtml = path.join(staticDir, "splash.html");
const errorHtml = path.join(staticDir, "error.html");
const connectionsHtml = path.join(staticDir, "connections.html");
const preferencesHtml = path.join(staticDir, "settings.html");

interface ActiveTarget {
  kind: "local" | "remote";
  id: string;
  name: string;
  url: string;
  mode?: EngineEndpoint["mode"];
}

interface ActivationResult {
  ok: boolean;
  error?: string;
}

/** 资源管理器右键“使用 CLI Server 打开”解析后的目标：目录直接作 cwd，文件取其所在目录。 */
interface OpenPathTarget {
  cwd: string;
  name: string;
  path: string;
}

let store: DesktopStore;
let engine: EmbeddedEngine;
const terminalIconResolver = new TerminalIconResolver();
let mainWindow: BrowserWindow | null = null;
let connectionsWindow: BrowserWindow | null = null;
let preferencesWindow: BrowserWindow | null = null;
let activeTarget: ActiveTarget | null = null;
/** 页面主界面已登录并完成初始化（收到 desktop:app-ready 后置 true，导航时重置）。 */
let webAppReady = false;
/** 渲染层同步的活动会话名称 + 终端实时窗口标题（追加到原生窗口标题）。 */
let pageSessionTitle = "";
/** 等待页面就绪后转发的打开路径请求（启动参数或 second-instance 传入）。 */
const pendingOpenPaths: OpenPathTarget[] = [];
let pageTheme: "dark" | "light" = "dark";
let splashShownAt = 0;
let windowSaveTimer: NodeJS.Timeout | null = null;
let cleanupStarted = false;
let cleanupFinished = false;
let quitting = false;
let tray: Tray | null = null;
let isHiddenToTray = false;
let closePromptOpen = false;
let trayHintShown = false;
let isSessionEnding = false;
let sessionEndResetTimer: NodeJS.Timeout | null = null;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- 托盘与关闭行为

function closeActionLabel(action: CloseAction): string {
  if (action === "tray") return "最小化到托盘（保持 AI 连接）";
  if (action === "quit") return "直接退出（停止桌面端）";
  return "每次关闭时询问";
}

function buildCloseActionSubmenu(): MenuItemConstructorOptions[] {
  return [
    { label: "每次关闭时询问", type: "radio", checked: store.prefs.closeAction === "ask", click: () => setCloseAction("ask") },
    { label: "最小化到托盘（保持 AI 连接）", type: "radio", checked: store.prefs.closeAction === "tray", click: () => setCloseAction("tray") },
    { label: "直接退出（停止桌面端）", type: "radio", checked: store.prefs.closeAction === "quit", click: () => setCloseAction("quit") },
  ];
}

function setCloseAction(action: CloseAction): boolean {
  if (store.prefs.closeAction === action) return true;
  const previous = store.prefs.closeAction;
  store.prefs.closeAction = action;
  try {
    store.save();
  } catch (err) {
    store.prefs.closeAction = previous;
    console.error(`保存关闭行为偏好失败：${(err as Error).message}`);
    return false;
  }
  // 让应用菜单、汉堡菜单与托盘菜单的勾选状态立即同步。
  Menu.setApplicationMenu(buildApplicationMenu());
  refreshTrayPresentation();
  return true;
}

function trayStatusLine(): string {
  if (activeTarget?.kind === "remote") return `远程控制台：${activeTarget.name}`;
  const endpoint = engine?.getEndpoint();
  if (endpoint?.mode === "spawned") return `内嵌引擎运行中 · ${endpoint.url}`;
  if (endpoint?.mode === "reused") return `已连接本机引擎 · ${endpoint.url}`;
  return "引擎未运行";
}

function buildTrayMenu(): Menu {
  return Menu.buildFromTemplate([
    { label: "显示主窗口", click: () => showMainWindow() },
    {
      label: "新建会话",
      click: () => {
        showMainWindow();
        triggerNewSession();
      },
    },
    {
      label: "设置…",
      click: () => {
        showMainWindow();
        openPreferencesWindow();
      },
    },
    { type: "separator" },
    { label: trayStatusLine(), enabled: false },
    { type: "separator" },
    { label: "关闭窗口时", submenu: buildCloseActionSubmenu() },
    { type: "separator" },
    { label: "退出 CLI Server（结束内嵌引擎）", click: () => app.quit() },
  ]);
}

function refreshTrayPresentation(): void {
  if (!tray) return;
  try {
    const hidden = isHiddenToTray || !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible();
    const target = activeTarget ? (activeTarget.kind === "local" ? "本地引擎" : activeTarget.name) : "正在启动";
    tray.setToolTip(hidden ? `${APP_NAME} — 后台运行中（AI 连接保持）` : `${APP_NAME} — ${target}`);
    tray.setContextMenu(buildTrayMenu());
  } catch {
    /* 托盘被系统回收时不影响主窗口与引擎 */
  }
}

function createTray(): void {
  if (tray) return;
  try {
    const icoPath = path.join(__dirname, "..", "assets", "icon.ico");
    let image = nativeImage.createFromPath(existsSync(icoPath) ? icoPath : iconPath);
    if (image.isEmpty()) image = nativeImage.createFromPath(iconPath);
    if (image.isEmpty()) return;
    tray = new Tray(isWin ? image : image.resize({ width: 16, height: 16 }));
    tray.on("click", () => showMainWindow());
    tray.on("double-click", () => showMainWindow());
    tray.on("balloon-click", () => showMainWindow());
    refreshTrayPresentation();
  } catch {
    tray = null;
  }
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  isHiddenToTray = false;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  refreshTrayPresentation();
}

function hideToTray(): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  if (!tray) {
    // 极端情况下系统托盘不可用：退化为最小化到任务栏，至少不中断服务。
    win.minimize();
    return;
  }
  if (connectionsWindow && !connectionsWindow.isDestroyed()) closeConnectionsWindow();
  if (preferencesWindow && !preferencesWindow.isDestroyed()) closePreferencesWindow();
  saveWindowState();
  isHiddenToTray = true;
  win.hide();
  refreshTrayPresentation();
  if (!trayHintShown && isWin) {
    trayHintShown = true;
    try {
      tray.displayBalloon({
        iconType: "info",
        title: "CLI Server 正在后台运行",
        content: "窗口已最小化到托盘，AI / MCP 连接保持不断。双击托盘图标恢复窗口；右键托盘图标并选择「退出 CLI Server」才会停止服务。",
      });
    } catch {
      /* 通知被系统专注助手/策略屏蔽时忽略 */
    }
  }
}

async function promptCloseAction(win: BrowserWindow): Promise<void> {
  let result: Awaited<ReturnType<typeof dialog.showMessageBox>>;
  try {
    result = await dialog.showMessageBox(win, {
      type: "question",
      title: "关闭 CLI Server 窗口",
      message: "关闭窗口后要如何处理？",
      detail: [
        "最小化到托盘：只隐藏窗口，桌面端与内嵌引擎继续运行；已连接的 AI / MCP 客户端和终端会话不会中断。",
        "退出 CLI Server：结束桌面端和由它启动的内嵌引擎，当前终端会话会断开。若桌面端复用的是本机已有 broker，该外部实例不受影响。",
        "之后可随时在托盘图标（或应用菜单）的「关闭窗口时」里更改。",
      ].join("\n\n"),
      buttons: ["最小化到托盘", "退出 CLI Server", "取消"],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
      checkboxLabel: "记住我的选择，下次不再询问",
      checkboxChecked: false,
    });
  } catch {
    closePromptOpen = false;
    return;
  }
  closePromptOpen = false;
  if (win.isDestroyed()) return;
  if (result.response === 0) {
    if (result.checkboxChecked) setCloseAction("tray");
    hideToTray();
  } else if (result.response === 1) {
    if (result.checkboxChecked) setCloseAction("quit");
    app.quit();
  }
}

/** 退出前请主窗口把实时保存流收尾提交；页面无响应时超时继续，避免卡住退出。 */
function flushRendererLiveSaves(timeoutMs = 5000): Promise<void> {
  const win = mainWindow;
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      ipcMain.removeListener("desktop:before-quit-done", onDone);
      resolve();
    };
    const onDone = (event: IpcMainEvent) => {
      if (event.sender === win.webContents) finish();
    };
    ipcMain.on("desktop:before-quit-done", onDone);
    timer = setTimeout(finish, timeoutMs);
    try {
      win.webContents.send("desktop:before-quit");
    } catch {
      finish();
    }
  });
}

function applyNativeTheme(theme: "dark" | "light"): void {
  pageTheme = theme;
  nativeTheme.themeSource = theme;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setBackgroundColor(theme === "light" ? WINDOW_BG_LIGHT : WINDOW_BG_DARK);
    if (isWin) {
      mainWindow.setTitleBarOverlay({
        color: theme === "light" ? WINDOW_BG_LIGHT : WINDOW_BG_DARK,
        symbolColor: theme === "light" ? "#3a3a3a" : "#dbdbdb",
        height: TITLEBAR_HEIGHT,
      });
    }
  }
  if (connectionsWindow && !connectionsWindow.isDestroyed()) {
    connectionsWindow.setBackgroundColor(theme === "light" ? "#ffffff" : "#161616");
  }
  if (preferencesWindow && !preferencesWindow.isDestroyed()) {
    preferencesWindow.setBackgroundColor(theme === "light" ? "#ffffff" : "#161616");
    if (isWin) {
      preferencesWindow.setTitleBarOverlay({
        color: theme === "light" ? WINDOW_BG_LIGHT : WINDOW_BG_DARK,
        symbolColor: theme === "light" ? "#3a3a3a" : "#dbdbdb",
        height: TITLEBAR_HEIGHT,
      });
    }
  }
}

/** 主窗口不透明度：偏好存整数百分比，Electron 接收 0–1；仅主窗口受影响，对话框/设置窗保持不透明便于阅读。 */
function applyWindowOpacity(opacity: number = store.prefs.opacity): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!isWin && process.platform !== "darwin") return;
  try {
    mainWindow.setOpacity(Math.max(MIN_OPACITY, Math.min(MAX_OPACITY, normalizeOpacity(opacity))) / 100);
  } catch {
    /* 个别窗口管理器不支持设置透明度时保持系统默认不透明 */
  }
}

function updateWindowTitle(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const parts = [APP_NAME, pageSessionTitle].filter((part) => !!part);
  mainWindow.setTitle(parts.join(" — "));
  refreshTrayPresentation();
}

function scheduleSaveWindowState(): void {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
  if (windowSaveTimer) clearTimeout(windowSaveTimer);
  windowSaveTimer = setTimeout(() => {
    windowSaveTimer = null;
    saveWindowState();
  }, 320);
}

function saveWindowState(): void {
  if (!store) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const maximized = mainWindow.isMaximized();
    const bounds = maximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
    store.prefs.window = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, maximized };
    store.save();
  } catch (err) {
    // 窗口状态保存失败不应阻断关闭、隐藏到托盘或退出流程。
    console.error(`保存窗口状态失败：${(err as Error).message}`);
  }
}

async function createMainWindow(): Promise<BrowserWindow> {
  const displays = screen.getAllDisplays().map((d) => d.workArea);
  const bounds = ensureVisibleBounds(store.prefs.window, displays, DEFAULT_WINDOW, MIN_WINDOW);
  const theme = pageTheme;
  const win = new BrowserWindow({
    ...bounds,
    minWidth: MIN_WINDOW.width,
    minHeight: MIN_WINDOW.height,
    show: false,
    backgroundColor: theme === "light" ? WINDOW_BG_LIGHT : WINDOW_BG_DARK,
    title: APP_NAME,
    icon: existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    titleBarStyle: isWin ? "hidden" : "default",
    titleBarOverlay: isWin
      ? { color: theme === "light" ? WINDOW_BG_LIGHT : WINDOW_BG_DARK, symbolColor: theme === "light" ? "#3a3a3a" : "#dbdbdb", height: TITLEBAR_HEIGHT }
      : undefined,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  mainWindow = win;
  win.setMenuBarVisibility(false);
  applyWindowOpacity(store.prefs.opacity);
  // 页面开始导航（切换连接、显示启动页/错误页、刷新）时，先视为未就绪；页面重新登录完成后再发 app-ready。
  win.webContents.on("did-start-navigation", (_event, _url, _isInPlace, isMainFrame) => {
    if (isMainFrame) {
      webAppReady = false;
      pageSessionTitle = "";
    }
  });

  win.once("ready-to-show", () => {
    if (!win.isDestroyed() && !win.isVisible()) win.show();
  });
  win.on("maximize", () => {
    scheduleSaveWindowState();
  });
  win.on("unmaximize", () => {
    scheduleSaveWindowState();
  });
  win.on("resize", scheduleSaveWindowState);
  win.on("move", scheduleSaveWindowState);
  win.on("query-session-end", () => {
    // Windows 关机/注销不会触发 before-quit；标记会话结束并保存状态，让关闭事件直接放行。
    isSessionEnding = true;
    saveWindowState();
    // 关机/注销可能被其他程序或用户取消；超时或窗口重新获得焦点后恢复正常关闭行为。
    if (sessionEndResetTimer) clearTimeout(sessionEndResetTimer);
    sessionEndResetTimer = setTimeout(() => {
      sessionEndResetTimer = null;
      if (!quitting && !cleanupFinished) isSessionEnding = false;
    }, 15000);
    sessionEndResetTimer.unref?.();
  });
  win.on("focus", () => {
    if (isSessionEnding && !quitting && !cleanupFinished) isSessionEnding = false;
  });
  win.on("session-end", () => {
    isSessionEnding = true;
    if (sessionEndResetTimer) {
      clearTimeout(sessionEndResetTimer);
      sessionEndResetTimer = null;
    }
  });
  win.on("close", (event) => {
    if (windowSaveTimer) {
      clearTimeout(windowSaveTimer);
      windowSaveTimer = null;
    }
    // 程序化退出（菜单退出、托盘退出）或系统关机/注销直接放行；用户点窗口关闭按钮则按偏好处理。
    if (quitting || cleanupFinished || isSessionEnding) {
      saveWindowState();
      return;
    }
    event.preventDefault();
    saveWindowState();
    const action = store.prefs.closeAction;
    if (action === "tray") {
      hideToTray();
      return;
    }
    if (action === "quit") {
      app.quit();
      return;
    }
    if (closePromptOpen) return;
    closePromptOpen = true;
    void promptCloseAction(win);
  });
  win.on("closed", () => {
    if (mainWindow === win) {
      mainWindow = null;
      isHiddenToTray = false;
    }
  });
  win.webContents.on("page-title-updated", (event) => {
    event.preventDefault();
    updateWindowTitle();
  });
  // 外部链接交给系统浏览器；页面自身只能停留在当前连接的服务 origin。
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    const target = activeTarget;
    if (target && target.url && (url === target.url || url.startsWith(`${target.url}/`))) return;
    if (url.startsWith("file://")) return;
    event.preventDefault();
    if (isSafeExternalUrl(url)) void shell.openExternal(url);
  });

  const label = store.prefs.activeProfileId === LOCAL_PROFILE_ID ? "本地引擎" : store.getRemote(store.prefs.activeProfileId)?.name ?? "本地引擎";
  await showSplashPage(label);
  if (!win.isDestroyed()) win.show();
  return win;
}

async function showSplashPage(label: string): Promise<void> {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  const message = store.prefs.activeProfileId === LOCAL_PROFILE_ID || label === "本地引擎" ? "正在启动本地引擎…" : `正在连接「${label}」…`;
  try {
    await win.loadFile(splashHtml, {
      query: { theme: pageTheme, label: message, version: DESKTOP_VERSION, target: label },
    });
    splashShownAt = Date.now();
  } catch {
    /* 加载本地占位页失败时继续后续导航，不让启动卡死在透明窗口 */
  }
}

function showErrorPage(info: { title: string; message: string; detail?: string }): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  pageSessionTitle = "";
  const label = activeTarget?.kind === "remote" ? activeTarget.name : activeTarget?.kind === "local" ? "本地引擎" : "";
  updateWindowTitle();
  void win
    .loadFile(errorHtml, {
      query: {
        theme: pageTheme,
        title: info.title,
        message: info.message,
        detail: tailText(info.detail ?? "", 28, 6000),
        target: label,
        version: DESKTOP_VERSION,
      },
    })
    .catch(() => {
      /* 本地错误页不可用时保持上一页，不递归加载 */
    });
}

function updateConnectionsTheme(): void {
  if (!connectionsWindow || connectionsWindow.isDestroyed()) return;
  connectionsWindow.setBackgroundColor(pageTheme === "light" ? "#ffffff" : "#161616");
}

function closeConnectionsWindow(): void {
  if (connectionsWindow && !connectionsWindow.isDestroyed()) connectionsWindow.close();
}

/** 在独立窗口中显示连接管理（错误页、启动页、远程服务页面或旧版控制台的兜底）。 */
function openStandaloneConnectionsWindow(): void {
  if (connectionsWindow && !connectionsWindow.isDestroyed()) {
    if (connectionsWindow.isMinimized()) connectionsWindow.restore();
    connectionsWindow.show();
    connectionsWindow.focus();
    return;
  }
  const win = new BrowserWindow({
    width: 640,
    height: 740,
    minWidth: 540,
    minHeight: 560,
    parent: mainWindow ?? undefined,
    modal: isWin && !!mainWindow,
    show: false,
    backgroundColor: pageTheme === "light" ? "#ffffff" : "#161616",
    title: "连接 · CLI Server",
    icon: existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    minimizable: false,
    maximizable: false,
    webPreferences: {
      preload: connectionsPreloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  connectionsWindow = win;
  win.setMenuBarVisibility(false);
  win.once("ready-to-show", () => {
    if (!win.isDestroyed()) win.show();
  });
  win.on("closed", () => {
    if (connectionsWindow === win) connectionsWindow = null;
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  void win.loadFile(connectionsHtml, {
    query: { theme: pageTheme, version: DESKTOP_VERSION, uiFont: store.prefs.uiFont ?? "" },
  });
  updateConnectionsTheme();
}

/**
 * 打开连接管理：
 * - 主窗口显示本机引擎控制台且页面支持内嵌连接窗口时，在会话卡片中以应用内窗口打开；
 * - 错误页/启动页、远程服务页面或旧版控制台回退到独立窗口，避免远程页面访问本机连接凭据。
 */
async function openConnectionsWindow(): Promise<void> {
  const win = mainWindow;
  if (win && !win.isDestroyed() && activeTarget?.kind === "local") {
    try {
      const handled = await win.webContents.executeJavaScript(
        "(() => { if (document.documentElement.dataset.connectionsInline !== '1') return false; window.dispatchEvent(new CustomEvent('cli-server:open-connections')); return true; })()",
        true,
      );
      if (handled) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        return;
      }
    } catch {
      /* 页面尚未就绪或为旧版控制台：退回独立窗口 */
    }
  }
  openStandaloneConnectionsWindow();
}

// ---------------------------------------------------------------- 设置窗口（系统设置 + 桌面外观）

interface PreferencesWorkdirView {
  editable: boolean;
  value: string;
  effective: string;
  browsable: boolean;
  reason?: string;
}

interface PreferencesConnectionView {
  kind: "local" | "remote";
  name: string;
  canEdit: boolean;
}

interface SettingsConnection {
  url: string;
  token: string;
  kind: "local" | "remote";
  name: string;
}

interface DesktopAboutInfo {
  runtime: string;
  connection: string;
  engine: string;
  dataDir: string;
  closeAction: string;
  opacity: string;
}

interface DesktopPreferencesPayload {
  theme: "dark" | "light";
  version: string;
  fonts: { ui: string; term: string };
  shortcuts: { bindings: SessionMenuShortcutMap };
  about: DesktopAboutInfo;
  /** 设置窗口加载时的活动连接目标标识；保存时回传，用于拒绝向已切换的连接写入旧表单。 */
  targetKey: string | null;
  opacity: { value: number; min: number; max: number; default: number };
  workdir: PreferencesWorkdirView;
  groups: Array<Record<string, any>>;
  runtime: Record<string, any> | null;
  connection: PreferencesConnectionView | null;
  roleError?: string;
}

function activeTargetKey(): string | null {
  if (!activeTarget) return null;
  return `${activeTarget.kind}:${activeTarget.id}:${activeTarget.url}`;
}

function closePreferencesIfTargetChanged(previousKey: string | null): void {
  if (!preferencesWindow || preferencesWindow.isDestroyed()) return;
  if (activeTargetKey() !== previousKey) closePreferencesWindow();
}

/** 当前设置窗口对应的活动服务及内存凭据（本地内嵌/复用 broker，或已保存的远程连接）。 */
function settingsConnection(): SettingsConnection | null {
  const target = activeTarget;
  if (!target || !target.url) return null;
  if (target.kind === "local") {
    const token = engine.operatorToken();
    if (!token) return null;
    return { url: target.url, token, kind: "local", name: "本地引擎" };
  }
  try {
    return { url: target.url, token: store.remoteToken(target.id), kind: "remote", name: target.name };
  } catch {
    return null;
  }
}

/** 通过指定连接（默认当前活动连接）的 /api/v1/settings 读写系统设置；凭据只在主进程内使用。 */
async function settingsRequest(method: "GET" | "PATCH", body?: unknown, connectionOverride?: SettingsConnection): Promise<Record<string, any>> {
  const connection = connectionOverride ?? settingsConnection();
  if (!connection) throw new Error("当前连接尚未就绪或凭据不可用，请重新连接后再打开设置");
  let response: Response;
  try {
    response = await fetch(`${connection.url}/api/v1/settings`, {
      method,
      headers: { authorization: `Bearer ${connection.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      // 服务端保存工作目录最多执行 5 秒目录探测；PATCH 留出更宽裕的超时，避免客户端先超时而服务端已提交。
      signal: AbortSignal.timeout(method === "PATCH" ? 12000 : 6000),
    });
  } catch (err) {
    throw new Error(`无法连接${connection.kind === "local" ? "本地引擎" : `远程服务「${connection.name}」`}：${(err as Error).message}`);
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, any>;
  if (!response.ok) {
    const message = String(data.message ?? `服务返回 HTTP ${response.status}`).replace(/^[A-Z][A-Z_]+:\s*/, "");
    throw new Error(message);
  }
  return data;
}

/** 读取当前会话角色；决定设置项能否编辑。查询失败必须抛错，不能伪装成 viewer 只读角色。 */
async function settingsRole(connectionOverride?: SettingsConnection): Promise<"operator" | "agent" | "viewer"> {
  const connection = connectionOverride ?? settingsConnection();
  if (!connection) throw new Error("当前连接尚未就绪或凭据不可用");
  // 本地引擎使用主进程持有的 operator token，角色恒为 operator，不受 whoami 瞬时抖动影响。
  if (connection.kind === "local") return "operator";
  let response: Response;
  try {
    response = await fetch(`${connection.url}/api/v1/whoami`, {
      headers: { authorization: `Bearer ${connection.token}` },
      signal: AbortSignal.timeout(4000),
    });
  } catch (err) {
    throw new Error(`无法确认当前会话角色：${(err as Error).message}`);
  }
  if (!response.ok) throw new Error(`无法确认当前会话角色：服务返回 HTTP ${response.status}`);
  const data = (await response.json().catch(() => ({}))) as { role?: unknown };
  if (data.role === "operator" || data.role === "agent" || data.role === "viewer") return data.role;
  throw new Error("无法确认当前会话角色：服务返回了未知角色");
}

function buildPreferencesPayload(
  data: Record<string, any> | null,
  connection: SettingsConnection | null,
  options: { canEdit: boolean; targetKey: string | null; roleError?: string; error?: string },
): DesktopPreferencesPayload {
  const base = {
    theme: pageTheme,
    version: DESKTOP_VERSION,
    fonts: normalizeFontPrefs({ ui: store.prefs.uiFont, term: store.prefs.termFont }),
    shortcuts: { bindings: shortcutsCore.resolveBindings(store.prefs.sessionMenuShortcuts, process.platform === "darwin") },
    about: buildDesktopAboutInfo(),
    targetKey: options.targetKey,
    opacity: { value: store.prefs.opacity, min: MIN_OPACITY, max: MAX_OPACITY, default: DEFAULT_OPACITY },
  };
  const view: PreferencesConnectionView | null = connection ? { kind: connection.kind, name: connection.name, canEdit: options.canEdit } : null;
  if (!data) {
    return {
      ...base,
      workdir: {
        editable: false,
        value: "",
        effective: "",
        browsable: false,
        reason: options.error ?? options.roleError ?? "当前连接尚未就绪或凭据不可用",
      },
      groups: [],
      runtime: null,
      connection: view,
      roleError: options.roleError,
    };
  }
  const effective = String(data.runtime?.defaultWorkdir ?? data.values?.["workspace.defaultDir"] ?? "");
  const configured = String(data.values?.["workspace.defaultDir"] ?? effective);
  return {
    ...base,
    workdir: {
      editable: options.canEdit,
      value: configured,
      effective,
      browsable: !!connection && connection.kind === "local",
      reason: options.canEdit
        ? undefined
        : options.roleError
          ? `无法确认会话权限：${options.roleError}`
          : "当前会话为只读角色，不能修改服务设置",
    },
    groups: Array.isArray(data.groups) ? data.groups : [],
    runtime: data.runtime && typeof data.runtime === "object" ? data.runtime : null,
    connection: view,
    roleError: options.roleError,
  };
}

async function desktopPreferencesPayload(connectionOverride?: SettingsConnection): Promise<DesktopPreferencesPayload> {
  const connection = connectionOverride ?? settingsConnection();
  const targetKey = activeTargetKey();
  try {
    const data = await settingsRequest("GET", undefined, connection ?? undefined);
    let canEdit = false;
    let roleError: string | undefined;
    try {
      const role = await settingsRole(connection ?? undefined);
      canEdit = role === "operator";
    } catch (err) {
      roleError = (err as Error).message;
    }
    return buildPreferencesPayload(data, connection, { canEdit, targetKey, roleError });
  } catch (err) {
    return buildPreferencesPayload(null, connection, { canEdit: false, targetKey, error: (err as Error).message });
  }
}

function closePreferencesWindow(): void {
  if (preferencesWindow && !preferencesWindow.isDestroyed()) preferencesWindow.close();
}

function openPreferencesWindow(section?: "about"): void {
  if (preferencesWindow && !preferencesWindow.isDestroyed()) {
    if (preferencesWindow.isMinimized()) preferencesWindow.restore();
    preferencesWindow.show();
    preferencesWindow.focus();
    if (section) {
      const target = preferencesWindow;
      if (target.webContents.isLoading()) {
        target.webContents.once("did-finish-load", () => {
          if (!target.isDestroyed()) target.webContents.send("preferences:show-section", section);
        });
      } else {
        target.webContents.send("preferences:show-section", section);
      }
    }
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const win = new BrowserWindow({
    width: 920,
    height: 820,
    minWidth: 800,
    minHeight: 600,
    parent: mainWindow,
    modal: isWin,
    show: false,
    backgroundColor: pageTheme === "light" ? "#ffffff" : "#161616",
    title: "设置 · CLI Server",
    icon: existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    titleBarStyle: isWin ? "hidden" : "default",
    titleBarOverlay: isWin
      ? {
          color: pageTheme === "light" ? WINDOW_BG_LIGHT : WINDOW_BG_DARK,
          symbolColor: pageTheme === "light" ? "#3a3a3a" : "#dbdbdb",
          height: TITLEBAR_HEIGHT,
        }
      : undefined,
    minimizable: false,
    maximizable: false,
    webPreferences: {
      preload: preferencesPreloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  preferencesWindow = win;
  win.setMenuBarVisibility(false);
  win.once("ready-to-show", () => {
    if (!win.isDestroyed()) win.show();
  });
  win.on("closed", () => {
    if (preferencesWindow === win) preferencesWindow = null;
    // 关闭设置窗口时丢弃未保存的透明度预览，恢复为已保存值。
    applyWindowOpacity();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  void win.loadFile(preferencesHtml, {
    query: { theme: pageTheme, version: DESKTOP_VERSION, section: section ?? "", customTitlebar: isWin ? "1" : "0" },
  });
}

// ---------------------------------------------------------------- 引擎与连接切换

async function ensureLocalEngine(): Promise<EngineEndpoint> {
  // 交给 engine.start：已自启的引擎直接返回，复用外部 broker 会先做健康检查，失效时重新探测/拉起。
  const endpoint = await engine.start({ allowLan: store.prefs.allowLan, preferredPort: store.prefs.embeddedPort });
  if (store.prefs.embeddedPort !== endpoint.port) {
    store.prefs.embeddedPort = endpoint.port;
    try {
      store.save();
    } catch (err) {
      // 端口偏好落盘失败不能把已经成功启动的引擎误报成启动失败。
      console.error(`保存内嵌引擎端口偏好失败：${(err as Error).message}`);
    }
  }
  return endpoint;
}

type ProbeResult = { ok: true; role: string } | { ok: false; error: string };

/** 测试远程服务可达性与 token 是否有效；不读取/不保存任何资料。 */
async function probeRemoteService(url: string, token: string): Promise<ProbeResult> {
  let healthRes: Response;
  try {
    healthRes = await fetch(`${url}/api/v1/health`, { signal: AbortSignal.timeout(4500) });
  } catch (err) {
    const cause = (err as { cause?: { code?: string }; name?: string }).cause?.code ?? (err as Error).name;
    if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(String(cause))) {
      return { ok: false, error: "HTTPS 证书未通过系统校验；请使用受信任证书，或局域网内改用 http:// 地址" };
    }
    return { ok: false, error: "无法连接：请确认地址可达、CLI Server 已启动，且防火墙允许该端口" };
  }
  if (!healthRes.ok) return { ok: false, error: `服务返回 HTTP ${healthRes.status}，不像是可用的 CLI Server` };
  const health = (await healthRes.json().catch(() => null)) as { app?: string } | null;
  if (health?.app !== "ttyhub") return { ok: false, error: "该地址有响应，但不是 CLI Server 服务" };
  let whoRes: Response;
  try {
    whoRes = await fetch(`${url}/api/v1/whoami`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(4500),
    });
  } catch {
    return { ok: false, error: "服务健康检查通过，但校验 token 时连接中断" };
  }
  if (whoRes.status === 401 || whoRes.status === 403) return { ok: false, error: "服务可达，但访问 token 无效或已失效" };
  if (!whoRes.ok) return { ok: false, error: `token 校验失败（HTTP ${whoRes.status}）` };
  const who = (await whoRes.json().catch(() => ({}))) as { role?: string };
  return { ok: true, role: who.role ?? "unknown" };
}

/**
 * 激活一个连接（local 或远程资料 id）并让主窗口显示它。
 * 本地引擎启动失败或远程不可达时显示本机错误页，返回 ok:false。
 */
async function activateProfile(id: string, opts: { showSplash?: boolean } = {}): Promise<ActivationResult> {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return { ok: false, error: "主窗口不可用" };
  const previousTargetKey = activeTargetKey();
  pageSessionTitle = "";
  let desiredId = id;
  if (desiredId !== LOCAL_PROFILE_ID && !store.getRemote(desiredId)) desiredId = LOCAL_PROFILE_ID;
  if (store.prefs.activeProfileId !== desiredId) {
    store.prefs.activeProfileId = desiredId;
    try {
      store.save();
    } catch (err) {
      console.error(`保存上次连接偏好失败：${(err as Error).message}`);
    }
  }
  const displayName = desiredId === LOCAL_PROFILE_ID ? "本地引擎" : store.getRemote(desiredId)?.name ?? "远程服务";
  if (opts.showSplash !== false) await showSplashPage(displayName);

  let target: ActiveTarget;
  if (desiredId === LOCAL_PROFILE_ID) {
    try {
      const endpoint = await ensureLocalEngine();
      target = { kind: "local", id: LOCAL_PROFILE_ID, name: "本地引擎", url: endpoint.url, mode: endpoint.mode };
    } catch (err) {
      if (quitting || cleanupFinished) return { ok: false, error: "应用正在退出" };
      activeTarget = { kind: "local", id: LOCAL_PROFILE_ID, name: "本地引擎", url: "" };
      closePreferencesIfTargetChanged(previousTargetKey);
      const message = err instanceof EngineError ? err.message : (err as Error).message;
      const detail = err instanceof EngineError ? err.tail : engine.getRecentLog(30);
      showErrorPage({ title: "本地引擎启动失败", message, detail });
      return { ok: false, error: message };
    }
  } else {
    const profile = store.getRemote(desiredId)!;
    target = { kind: "remote", id: profile.id, name: profile.name, url: profile.url };
    activeTarget = target;
    closePreferencesIfTargetChanged(previousTargetKey);
    let token: string;
    try {
      token = store.remoteToken(profile.id);
    } catch (err) {
      const message = (err as Error).message;
      showErrorPage({ title: `无法连接到「${profile.name}」`, message, detail: `地址：${profile.url}` });
      return { ok: false, error: message };
    }
    const probe = await probeRemoteService(profile.url, token);
    if (!probe.ok) {
      showErrorPage({ title: `无法连接到「${profile.name}」`, message: probe.error, detail: `地址：${profile.url}` });
      return { ok: false, error: probe.error };
    }
  }

  activeTarget = target;
  updateWindowTitle();
  closePreferencesIfTargetChanged(previousTargetKey);
  const elapsed = Date.now() - splashShownAt;
  if (splashShownAt > 0 && elapsed < SPLASH_MIN_MS) await sleep(SPLASH_MIN_MS - elapsed);
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: "主窗口已关闭" };
  try {
    await win.loadURL(target.url);
    if (activeTarget === target) updateWindowTitle();
    return { ok: true };
  } catch (err) {
    const e = err as { code?: string; errno?: number; message?: string };
    if (activeTarget !== target) return { ok: false, error: "连接切换已被新的操作取代" };
    if (e.code === "ERR_ABORTED" || e.errno === -3) return { ok: false, error: "加载被中断" };
    const message = target.kind === "local" ? `本地引擎已启动，但控制台页面加载失败（${e.code ?? "未知错误"}）` : `已通过健康检查，但控制台页面加载失败（${e.code ?? "未知错误"}）`;
    showErrorPage({
      title: target.kind === "local" ? "本地引擎页面加载失败" : `无法连接到「${target.name}」`,
      message,
      detail: `地址：${target.url}`,
    });
    return { ok: false, error: message };
  }
}

// ---------------------------------------------------------------- 资源管理器“使用 CLI Server 打开”

function resolveOpenPathTarget(input: string): OpenPathTarget | null {
  const cleaned = input.trim().replace(/^"(.*)"$/, "$1").trim();
  if (!cleaned) return null;
  try {
    const resolved = path.resolve(cleaned);
    const info = statSync(resolved);
    if (info.isDirectory()) {
      const base = path.basename(resolved);
      return { cwd: resolved, name: (base || resolved).slice(0, 80), path: resolved };
    }
    if (info.isFile()) {
      // 文件没有可用的终端工作目录：在它所在目录打开终端，会话名使用文件名。
      return { cwd: path.dirname(resolved), name: path.basename(resolved).slice(0, 80), path: resolved };
    }
    return null;
  } catch {
    return null;
  }
}

/** 主界面已登录就绪且当前为本地引擎时，把排队中的打开路径请求转发给渲染层。 */
function flushPendingOpenPaths(): void {
  if (!webAppReady) return;
  const win = mainWindow;
  if (!win || win.isDestroyed() || activeTarget?.kind !== "local") return;
  while (pendingOpenPaths.length > 0) {
    const target = pendingOpenPaths.shift()!;
    try {
      win.webContents.send("desktop:open-path", target);
    } catch {
      pendingOpenPaths.unshift(target);
      break;
    }
  }
}

/** 处理资源管理器 / second-instance / 启动参数传入的本地路径打开请求。 */
async function handleOpenPathRequest(rawPaths: string[]): Promise<void> {
  const targets = rawPaths
    .map(resolveOpenPathTarget)
    .filter((item): item is OpenPathTarget => item !== null);
  if (targets.length === 0) return;
  pendingOpenPaths.push(...targets);
  // 资源管理器传入的是本机路径：当前若在远程服务页面，先切回本地引擎再打开终端。
  if (activeTarget && activeTarget.kind !== "local") {
    await activateProfile(LOCAL_PROFILE_ID, { showSplash: false });
  }
  const win = mainWindow;
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  flushPendingOpenPaths();
}

function runReg(args: string[]): boolean {
  try {
    const regExe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
    const result = spawnSync(regExe, args, { windowsHide: true, stdio: "ignore" });
    return result.status === 0;
  } catch {
    return false;
  }
}

/**
 * 在 HKCU 注册资源管理器右键菜单（当前用户，无需管理员）：
 * 文件夹、文件夹空白处、盘符与任意文件 →「使用 CLI Server 打开」→ `--open-path <路径>`。
 * 每次启动按当前启动器路径刷新（便携版移动目录后也能指向新位置）；NSIS 卸载脚本会清理这些键。
 */
function registerExplorerContextMenu(): void {
  if (process.platform !== "win32" || !app.isPackaged) return;
  if (process.env.CLI_SERVER_DESKTOP_SKIP_CONTEXT_MENU === "1") return;
  const launcher = path.join(exeDir, "cli-server-desktop.exe");
  const launcherExe = existsSync(launcher) ? launcher : process.execPath;
  try {
    for (const entry of buildExplorerContextMenuEntries(launcherExe)) {
      const base = `HKCU\\Software\\Classes\\${entry.key}`;
      runReg(["add", base, "/ve", "/d", entry.label, "/f"]);
      runReg(["add", base, "/v", "MUIVerb", "/d", entry.label, "/f"]);
      runReg(["add", base, "/v", "Icon", "/d", entry.icon, "/f"]);
      runReg(["add", `${base}\\command`, "/ve", "/d", entry.command, "/f"]);
    }
  } catch (err) {
    // 注册表不可写不应影响桌面端启动。
    console.error(`注册资源管理器右键菜单失败：${(err as Error).message}`);
  }
}

async function bootstrapPayload(): Promise<{
  token: string;
  profile: { id: string; name: string; kind: "local" | "remote"; subtitle: string };
  version: string;
  platform: string;
  fonts: { ui: string; term: string };
  sessionMenuShortcuts: SessionMenuShortcutMap;
}> {
  const target = activeTarget;
  if (!target) throw new Error("桌面端尚未选择连接");
  const fonts = normalizeFontPrefs({ ui: store.prefs.uiFont, term: store.prefs.termFont });
  const sessionMenuShortcuts = shortcutsCore.resolveBindings(store.prefs.sessionMenuShortcuts, process.platform === "darwin");
  let token: string;
  if (target.kind === "local") {
    const endpoint = engine.getEndpoint();
    if (!endpoint) throw new Error("本地引擎当前未运行");
    target.url = endpoint.url;
    target.mode = endpoint.mode;
    token = engine.operatorToken();
    if (!token) throw new Error("读取 operator token 失败");
    return {
      token,
      profile: { id: target.id, name: target.name, kind: "local", subtitle: endpoint.mode === "reused" ? `复用本机已在运行的服务 · ${endpoint.url}` : `内嵌引擎 · ${endpoint.url}` },
      version: DESKTOP_VERSION,
      platform: process.platform,
      fonts,
      sessionMenuShortcuts,
    };
  }
  token = store.remoteToken(target.id);
  return {
    token,
    profile: { id: target.id, name: target.name, kind: "remote", subtitle: target.url },
    version: DESKTOP_VERSION,
    platform: process.platform,
    fonts,
    sessionMenuShortcuts,
  };
}

// ---------------------------------------------------------------- 应用菜单

function isMainSender(event: IpcMainInvokeEvent): boolean {
  return !!mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents;
}

function isConnectionsSender(event: IpcMainInvokeEvent): boolean {
  return !!connectionsWindow && !connectionsWindow.isDestroyed() && event.sender === connectionsWindow.webContents;
}

/**
 * 连接管理 IPC 允许来源：独立连接窗口（本地文件页），或主窗口内嵌的本机引擎控制台页面。
 * 远程服务页面（不可信内容）与其他页面一律拒绝，防止读取连接资料或借用已保存 token。
 */
function isConnectionsRequestAllowed(event: IpcMainInvokeEvent): boolean {
  if (isConnectionsSender(event)) return true;
  if (!isMainSender(event)) return false;
  if (activeTarget?.kind !== "local") return false;
  const endpoint = engine?.getEndpoint();
  const url = mainWindow?.webContents.getURL() ?? "";
  if (!endpoint || !url) return false;
  return url === endpoint.url || url.startsWith(`${endpoint.url}/`);
}

function isPreferencesSender(event: IpcMainInvokeEvent): boolean {
  return !!preferencesWindow && !preferencesWindow.isDestroyed() && event.sender === preferencesWindow.webContents;
}

function triggerNewSession(): void {
  if (!mainWindow || mainWindow.isDestroyed() || !activeTarget?.url || mainWindow.webContents.getURL().startsWith("file:")) return;
  void mainWindow.webContents
    .executeJavaScript(
      "(() => { const b = document.getElementById('addSession'); if (b && !b.disabled) { b.click(); return true; } return false; })()",
      true,
    )
    .catch(() => false);
}

async function openLogsFolder(): Promise<void> {
  const dir = engine.getLogDir();
  mkdirSync(dir, { recursive: true });
  const err = await shell.openPath(dir);
  if (!err) return;
  const options = { type: "warning" as const, title: "无法打开日志文件夹", message: "系统未能打开日志文件夹", detail: `${dir}\n${err}`, buttons: ["好"], noLink: true };
  if (mainWindow && !mainWindow.isDestroyed()) await dialog.showMessageBox(mainWindow, options);
  else await dialog.showMessageBox(options);
}

function buildDesktopAboutInfo(): DesktopAboutInfo {
  const endpoint = engine.getEndpoint();
  return {
    runtime: `Electron ${process.versions.electron} / Chromium ${process.versions.chrome} / Node ${process.versions.node}`,
    connection: activeTarget
      ? `${activeTarget.kind === "local" ? "本地引擎" : activeTarget.name}${activeTarget.url ? `（${activeTarget.url}）` : ""}`
      : "尚未就绪",
    engine: endpoint
      ? `${endpoint.mode === "reused" ? "复用本机已有服务" : "由桌面端启动"}，日志在 ${engine.getLogDir()}`
      : `未运行，日志在 ${engine.getLogDir()}`,
    dataDir: `${userDataDir}${usingFallbackDataDir ? "（回退位置）" : ""}`,
    closeAction: closeActionLabel(store.prefs.closeAction),
    opacity: `${store.prefs.opacity}%`,
  };
}

async function showNativeAbout(): Promise<void> {
  const info = buildDesktopAboutInfo();
  const detail = [
    `版本 ${DESKTOP_VERSION}`,
    `运行环境：${info.runtime}`,
    `当前连接：${info.connection}`,
    `内嵌引擎：${info.engine}`,
    `数据目录：${info.dataDir}`,
    `关闭窗口时：${info.closeAction}`,
    `窗口透明度：${info.opacity}`,
  ].join("\n");
  const options = { type: "info" as const, title: "关于 CLI Server", message: "CLI Server", detail, buttons: ["好"], noLink: true };
  if (mainWindow && !mainWindow.isDestroyed()) await dialog.showMessageBox(mainWindow, options);
  else await dialog.showMessageBox(options);
}

/** 应用菜单「关于 CLI Server」统一打开设置窗口的关于分区；主窗口不可用时回退原生对话框。 */
function showAbout(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    openPreferencesWindow("about");
    return;
  }
  void showNativeAbout();
}

function buildApplicationMenu(): Menu {
  const isMac = process.platform === "darwin";
  const template: MenuItemConstructorOptions[] = [];
  if (isMac) {
    template.push({
      label: APP_NAME,
      submenu: [{ label: "关于 CLI Server", click: () => showAbout() }, { type: "separator" }, { role: "hide", label: "隐藏" }, { role: "hideOthers", label: "隐藏其他" }, { role: "unhide", label: "全部显示" }, { type: "separator" }, { role: "quit", label: "退出 CLI Server" }],
    });
  }
  template.push(
    {
      label: "文件",
      submenu: [
        { label: "新建会话", accelerator: "CmdOrCtrl+N", click: triggerNewSession },
        { label: "连接管理…", accelerator: "CmdOrCtrl+Shift+O", click: openConnectionsWindow },
        { label: "设置…", accelerator: "CmdOrCtrl+,", click: () => openPreferencesWindow() },
        { label: "关闭窗口时", submenu: buildCloseActionSubmenu() },
        { type: "separator" },
        { label: "打开日志文件夹", click: () => void openLogsFolder() },
        ...(isMac ? [] : [{ type: "separator" as const }, { label: "退出 CLI Server", role: "quit" as const }]),
      ],
    },
    {
      label: "编辑",
      submenu: [
        { label: "撤销", role: "undo" },
        { label: "重做", role: "redo" },
        { type: "separator" },
        { label: "剪切", role: "cut" },
        { label: "复制", role: "copy" },
        { label: "粘贴", role: "paste" },
        { label: "全选", role: "selectAll" },
      ],
    },
    {
      label: "视图",
      submenu: [
        { label: "重新加载", role: "reload" },
        { label: "强制重新加载", role: "forceReload" },
        { type: "separator" },
        { label: "放大", role: "zoomIn" },
        { label: "缩小", role: "zoomOut" },
        { label: "实际大小", role: "resetZoom" },
        { type: "separator" },
        { label: "切换全屏", role: "togglefullscreen" },
        { label: "开发者工具", role: "toggleDevTools" },
      ],
    },
    {
      label: "窗口",
      submenu: [
        { label: "最小化到托盘（保持 AI 连接）", click: hideToTray },
        { label: "最小化", role: "minimize" },
        { label: "关闭窗口", role: "close" },
      ],
    },
    {
      label: "帮助",
      submenu: [
        { label: "关于 CLI Server", click: () => void showAbout() },
        { label: "打开日志文件夹", click: () => void openLogsFolder() },
      ],
    },
  );
  return Menu.buildFromTemplate(template);
}

function popupAppMenu(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const menu = Menu.buildFromTemplate([
    { label: "新建会话", accelerator: "CmdOrCtrl+N", click: triggerNewSession },
    { label: "连接管理…", accelerator: "CmdOrCtrl+Shift+O", click: openConnectionsWindow },
    { label: "设置…", accelerator: "CmdOrCtrl+,", click: () => openPreferencesWindow() },
    { type: "separator" },
    { label: "重新加载页面", role: "reload" },
    { label: "切换全屏", role: "togglefullscreen" },
    { type: "separator" },
    { label: "打开日志文件夹", click: () => void openLogsFolder() },
    { label: "关于 CLI Server", click: () => void showAbout() },
    { type: "separator" },
    { label: "关闭窗口时", submenu: buildCloseActionSubmenu() },
    { type: "separator" },
    { label: "退出 CLI Server", role: "quit" },
  ]);
  menu.popup({ window: mainWindow });
}

type AppMenuEntry =
  | { kind: "separator" }
  | { kind: "group"; label: string }
  | {
      id: string;
      label: string;
      kind?: "item" | "radio";
      shortcut?: string;
      checked?: boolean;
      danger?: boolean;
    };

/** 标题栏自绘应用菜单的项目数据：动作与快捷键和原生菜单栏保持一致。 */
function buildAppMenuPayload(): { items: AppMenuEntry[] } {
  const mod = process.platform === "darwin" ? "⌘" : "Ctrl+";
  const closeAction = store.prefs.closeAction;
  return {
    items: [
      { id: "new-session", label: "新建会话", shortcut: `${mod}N` },
      { id: "open-connections", label: "连接管理…", shortcut: `${mod}Shift+O` },
      { id: "open-preferences", label: "设置…", shortcut: `${mod},` },
      { kind: "separator" },
      { id: "reload", label: "重新加载页面" },
      { id: "toggle-fullscreen", label: "切换全屏" },
      { kind: "separator" },
      { id: "open-logs", label: "打开日志文件夹" },
      { id: "about", label: "关于 CLI Server" },
      { kind: "separator" },
      { kind: "group", label: "关闭窗口时" },
      { id: "close-action:ask", kind: "radio", label: "每次关闭时询问", checked: closeAction === "ask" },
      { id: "close-action:tray", kind: "radio", label: "最小化到托盘（服务继续运行）", checked: closeAction === "tray" },
      { id: "close-action:quit", kind: "radio", label: "直接退出（停止服务）", checked: closeAction === "quit" },
      { kind: "separator" },
      { id: "quit", label: "退出 CLI Server", danger: true },
    ],
  };
}

async function runAppMenuAction(id: string): Promise<void> {
  switch (id) {
    case "new-session":
      triggerNewSession();
      return;
    case "open-connections":
      await openConnectionsWindow();
      return;
    case "open-preferences":
      openPreferencesWindow();
      return;
    case "reload":
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload();
      return;
    case "toggle-fullscreen":
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setFullScreen(!mainWindow.isFullScreen());
      return;
    case "open-logs":
      await openLogsFolder();
      return;
    case "about":
      showAbout();
      return;
    case "close-action:ask":
      setCloseAction("ask");
      return;
    case "close-action:tray":
      setCloseAction("tray");
      return;
    case "close-action:quit":
      setCloseAction("quit");
      return;
    case "quit":
      app.quit();
      return;
    default:
      return;
  }
}

/** 校验并保存当前设备的菜单快捷键；失败回滚内存，成功后立即通知主窗口。 */
function saveSessionMenuShortcuts(raw: unknown): { ok: true; bindings: SessionMenuShortcutMap } | { ok: false; error: string } {
  const validated = shortcutsCore.validateBindings(raw);
  if (!validated.ok) return { ok: false, error: validated.error };
  const isMac = process.platform === "darwin";
  const nextOverrides = shortcutsCore.overridesFromBindings(validated.bindings, isMac);
  const previous = store.prefs.sessionMenuShortcuts;
  store.prefs.sessionMenuShortcuts = Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined;
  try {
    store.save();
  } catch (err) {
    store.prefs.sessionMenuShortcuts = previous;
    return { ok: false, error: `保存快捷键偏好失败：${(err as Error).message}` };
  }
  const bindings = shortcutsCore.resolveBindings(store.prefs.sessionMenuShortcuts, isMac);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("desktop:session-menu-shortcuts-changed", bindings);
  }
  return { ok: true, bindings };
}

// ---------------------------------------------------------------- IPC

function registerIpc(): void {
  ipcMain.handle("desktop:bootstrap", async (event) => {
    if (!isMainSender(event)) throw new Error("unauthorized");
    return bootstrapPayload();
  });
  ipcMain.handle("desktop:set-session-menu-shortcuts", async (event, bindings: unknown) => {
    if (!isMainSender(event)) throw new Error("unauthorized");
    return saveSessionMenuShortcuts(bindings);
  });
  ipcMain.handle("desktop:terminal-icon", async (event, request: unknown) => {
    if (!isMainSender(event)) throw new Error("unauthorized");
    if (!request || typeof request !== "object" || Array.isArray(request)) return null;
    return terminalIconResolver.resolve(request as TerminalIconRequest, activeTarget?.kind === "local");
  });
  ipcMain.handle("desktop:open-connections", async (event) => {
    if (!isMainSender(event)) throw new Error("unauthorized");
    await openConnectionsWindow();
  });
  ipcMain.handle("desktop:open-menu", async (event) => {
    if (!isMainSender(event)) throw new Error("unauthorized");
    popupAppMenu();
  });
  ipcMain.handle("desktop:app-menu", async (event) => {
    if (!isMainSender(event)) throw new Error("unauthorized");
    return buildAppMenuPayload();
  });
  ipcMain.handle("desktop:app-menu-action", async (event, id: unknown) => {
    if (!isMainSender(event)) throw new Error("unauthorized");
    if (typeof id !== "string") return;
    await runAppMenuAction(id);
  });
  ipcMain.handle("desktop:about-info", async (event) => {
    if (!isMainSender(event)) throw new Error("unauthorized");
    return buildDesktopAboutInfo();
  });
  ipcMain.handle("desktop:retry", async (event) => {
    if (!isMainSender(event)) throw new Error("unauthorized");
    const result = await activateProfile(store.prefs.activeProfileId, { showSplash: true });
    if (!result.ok) throw new Error(result.error ?? "重新连接失败");
    return result;
  });
  ipcMain.handle("desktop:open-logs", async (event) => {
    if (!isMainSender(event)) throw new Error("unauthorized");
    await openLogsFolder();
  });
  // 主界面登录并完成初始化后调用：转发启动参数/second-instance 中排队的本地路径打开请求。
  ipcMain.handle("desktop:app-ready", async (event) => {
    if (!isMainSender(event)) throw new Error("unauthorized");
    webAppReady = true;
    flushPendingOpenPaths();
  });
  ipcMain.on("desktop:set-title", (event, title: unknown) => {
    if (!isMainSender(event)) return;
    pageSessionTitle =
      typeof title === "string"
        ? title
            .replace(/[\u0000-\u001f\u007f]/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 200)
        : "";
    updateWindowTitle();
  });
  ipcMain.on("desktop:page-theme", (event, theme: unknown) => {
    if (!isMainSender(event)) return;
    if (theme !== "light" && theme !== "dark") return;
    if (pageTheme === theme && store.prefs.theme === theme) return;
    if (store.prefs.theme !== theme) {
      const previousTheme = store.prefs.theme;
      store.prefs.theme = theme;
      try {
        store.save();
      } catch (err) {
        store.prefs.theme = previousTheme;
        console.error(`保存主题偏好失败：${(err as Error).message}`);
      }
    }
    applyNativeTheme(theme);
  });

  ipcMain.handle("connections:state", async (event) => {
    if (!isConnectionsRequestAllowed(event)) throw new Error("unauthorized");
    const endpoint = engine.getEndpoint();
    return {
      theme: pageTheme,
      version: DESKTOP_VERSION,
      activeProfileId: store.prefs.activeProfileId,
      local: {
        active: store.prefs.activeProfileId === LOCAL_PROFILE_ID,
        allowLan: store.prefs.allowLan,
        running: !!endpoint,
        mode: endpoint?.mode ?? null,
        port: endpoint?.port ?? null,
        url: endpoint?.url ?? null,
        error: store.prefs.activeProfileId === LOCAL_PROFILE_ID && !endpoint ? engine.getRecentLog(4) : null,
      },
      profiles: store.views().map((p) => ({ ...p, active: p.id === store.prefs.activeProfileId })),
    };
  });

  ipcMain.handle("connections:save", async (event, input: unknown) => {
    if (!isConnectionsRequestAllowed(event)) throw new Error("unauthorized");
    try {
      const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
      const result = store.saveRemote(raw);
      return { ok: true, profile: { ...result.profile, active: result.profile.id === store.prefs.activeProfileId }, created: result.created };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("connections:remove", async (event, id: unknown) => {
    if (!isConnectionsRequestAllowed(event)) throw new Error("unauthorized");
    if (typeof id !== "string" || !id || id === LOCAL_PROFILE_ID) return { ok: false, error: "无效的连接" };
    if (!store.getRemote(id)) return { ok: false, error: "连接不存在或已被删除" };
    const wasActive = store.prefs.activeProfileId === id;
    store.removeRemote(id);
    if (wasActive) await activateProfile(LOCAL_PROFILE_ID, { showSplash: true });
    return { ok: true, activeChanged: wasActive };
  });

  ipcMain.handle("connections:test", async (event, input: unknown) => {
    if (!isConnectionsRequestAllowed(event)) throw new Error("unauthorized");
    try {
      const raw = (input && typeof input === "object" ? input : {}) as { id?: unknown; url?: unknown; token?: unknown };
      const normalized = normalizeBrokerUrl(typeof raw.url === "string" ? raw.url : "");
      if (!normalized.ok) return { ok: false, error: normalized.error };
      let token = typeof raw.token === "string" ? raw.token.trim() : "";
      if (!token && typeof raw.id === "string" && raw.id) token = store.remoteToken(raw.id);
      if (!token) return { ok: false, error: "请填写访问 token" };
      if (/\s/.test(token)) return { ok: false, error: "token 不能包含空白字符" };
      const probe = await probeRemoteService(normalized.url, token);
      if (!probe.ok) return probe;
      return { ok: true, role: probe.role, url: normalized.url };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("connections:activate", async (event, id: unknown) => {
    if (!isConnectionsRequestAllowed(event)) throw new Error("unauthorized");
    if (typeof id !== "string" || !id) return { ok: false, error: "无效的连接" };
    if (id !== LOCAL_PROFILE_ID && !store.getRemote(id)) return { ok: false, error: "连接不存在或已被删除" };
    const result = await activateProfile(id, { showSplash: true });
    if (result.ok) setTimeout(() => closeConnectionsWindow(), 60);
    return result;
  });

  ipcMain.handle("connections:set-lan", async (event, enabled: unknown) => {
    if (!isConnectionsRequestAllowed(event)) throw new Error("unauthorized");
    if (typeof enabled !== "boolean") return { ok: false, error: "参数无效" };
    if (store.prefs.allowLan === enabled) return { ok: true, restarted: false, note: "" };
    const endpoint = engine.getEndpoint();
    const owned = endpoint?.mode === "spawned";
    const previousAllowLan = store.prefs.allowLan;
    store.prefs.allowLan = enabled;
    try {
      store.save();
    } catch (err) {
      store.prefs.allowLan = previousAllowLan;
      return { ok: false, error: `保存局域网访问设置失败：${(err as Error).message}` };
    }
    if (!owned) {
      return {
        ok: true,
        restarted: false,
        note: endpoint?.mode === "reused" ? "当前复用的是本机已有服务，新设置将在下次由桌面端启动内嵌引擎时生效" : "已保存；下次启动内嵌引擎时生效",
      };
    }
    await engine.stop();
    if (store.prefs.activeProfileId === LOCAL_PROFILE_ID) {
      const result = await activateProfile(LOCAL_PROFILE_ID, { showSplash: true });
      return { ok: result.ok, restarted: true, note: result.ok ? "内嵌引擎已按新设置重启" : result.error ?? "重启失败" };
    }
    return { ok: true, restarted: false, note: "内嵌引擎已停止；下次切换到本地引擎时按新设置启动" };
  });

  ipcMain.handle("connections:close", async (event) => {
    if (!isConnectionsRequestAllowed(event)) throw new Error("unauthorized");
    closeConnectionsWindow();
  });

  ipcMain.handle("preferences:get", async (event) => {
    if (!isPreferencesSender(event)) throw new Error("unauthorized");
    return desktopPreferencesPayload();
  });

  ipcMain.handle("preferences:set-theme", async (event, theme: unknown) => {
    if (!isPreferencesSender(event)) throw new Error("unauthorized");
    if (theme !== "light" && theme !== "dark") return { ok: false, error: "主题设置不正确" };
    const previousTheme = store.prefs.theme;
    if (store.prefs.theme !== theme) {
      store.prefs.theme = theme;
      try {
        store.save();
      } catch (err) {
        store.prefs.theme = previousTheme;
        return { ok: false, error: `保存主题偏好失败：${(err as Error).message}` };
      }
    }
    applyNativeTheme(theme);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("desktop:theme-changed", theme);
    }
    return { ok: true, theme };
  });

  ipcMain.handle("preferences:set-session-menu-shortcuts", async (event, bindings: unknown) => {
    if (!isPreferencesSender(event)) throw new Error("unauthorized");
    return saveSessionMenuShortcuts(bindings);
  });

  ipcMain.handle("preferences:set-fonts", async (event, input: unknown) => {
    if (!isPreferencesSender(event)) throw new Error("unauthorized");
    if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "字体设置格式不正确" };
    const raw = input as { ui?: unknown; term?: unknown };
    if (raw.ui !== undefined && typeof raw.ui !== "string") return { ok: false, error: "界面字体必须是文本" };
    if (raw.term !== undefined && typeof raw.term !== "string") return { ok: false, error: "终端字体必须是文本" };
    const next = normalizeFontPrefs({
      ui: raw.ui !== undefined ? raw.ui : store.prefs.uiFont,
      term: raw.term !== undefined ? raw.term : store.prefs.termFont,
    });
    const previous = { ui: store.prefs.uiFont, term: store.prefs.termFont };
    store.prefs.uiFont = next.ui || undefined;
    store.prefs.termFont = next.term || undefined;
    try {
      store.save();
    } catch (err) {
      store.prefs.uiFont = previous.ui;
      store.prefs.termFont = previous.term;
      return { ok: false, error: `保存字体偏好失败：${(err as Error).message}` };
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("desktop:fonts-changed", next);
    }
    if (connectionsWindow && !connectionsWindow.isDestroyed()) {
      connectionsWindow.webContents.send("connections:fonts-changed", next);
    }
    return { ok: true, fonts: next };
  });

  ipcMain.handle("preferences:open-usage", async (event) => {
    if (!isPreferencesSender(event)) throw new Error("unauthorized");
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    const openUsage = () => {
      if (win.isDestroyed()) return;
      void win.webContents
        .executeJavaScript(
          "(() => { const b = document.getElementById('settingsAboutOpenUsage'); if (b) { b.click(); return true; } return false; })()",
          true,
        )
        .catch(() => false);
    };
    const prefWin = preferencesWindow;
    if (prefWin && !prefWin.isDestroyed()) {
      prefWin.once("closed", openUsage);
      prefWin.close();
    } else {
      openUsage();
    }
  });

  ipcMain.handle("preferences:preview-opacity", async (event, opacity: unknown) => {
    if (!isPreferencesSender(event)) throw new Error("unauthorized");
    if (typeof opacity !== "number" || !Number.isInteger(opacity) || opacity < MIN_OPACITY || opacity > MAX_OPACITY) {
      return { ok: false, error: `窗口透明度必须是 ${MIN_OPACITY}–${MAX_OPACITY} 之间的整数百分比` };
    }
    // 只实时应用到主窗口，不写偏好；点击「保存并应用」才持久化，取消/关闭时恢复。
    applyWindowOpacity(opacity);
    return { ok: true };
  });

  ipcMain.handle("preferences:choose-workdir", async (event, current: unknown) => {
    if (!isPreferencesSender(event)) throw new Error("unauthorized");
    const win = preferencesWindow;
    if (!win || win.isDestroyed()) return { canceled: true };
    const defaultPath = typeof current === "string" && current.trim() ? current.trim() : undefined;
    const result = await dialog.showOpenDialog(win, {
      title: "选择默认终端工作目录",
      defaultPath,
      properties: ["openDirectory", "createDirectory"],
      buttonLabel: "选择此文件夹",
    });
    if (result.canceled || result.filePaths.length === 0) return { canceled: true };
    return { canceled: false, path: result.filePaths[0] };
  });

  ipcMain.handle("preferences:save", async (event, input: unknown) => {
    if (!isPreferencesSender(event)) throw new Error("unauthorized");
    try {
      const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
      const opacity = raw.opacity;
      if (typeof opacity !== "number" || !Number.isInteger(opacity) || opacity < MIN_OPACITY || opacity > MAX_OPACITY) {
        return { ok: false, error: `窗口透明度必须是 ${MIN_OPACITY}–${MAX_OPACITY} 之间的整数百分比` };
      }
      const values: Record<string, string | number | boolean> = {};
      if (raw.values !== undefined) {
        if (!raw.values || typeof raw.values !== "object" || Array.isArray(raw.values)) return { ok: false, error: "设置内容格式不正确" };
        for (const [key, value] of Object.entries(raw.values as Record<string, unknown>)) {
          if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
            return { ok: false, error: `设置项 ${key} 的值格式不正确` };
          }
          values[key] = value;
        }
      }
      if (raw.defaultWorkdir !== undefined) {
        if (typeof raw.defaultWorkdir !== "string") return { ok: false, error: "默认临时工作目录必须是文本路径" };
        values["workspace.defaultDir"] = raw.defaultWorkdir;
      }
      // 设置窗读取时的连接目标快照：切换连接后必须拒绝，不能把旧表单值写到新服务。
      const connection = settingsConnection();
      const targetKey = activeTargetKey();
      if (raw.targetKey !== targetKey) {
        return { ok: false, error: "当前连接已切换，请重新打开设置后再保存" };
      }
      if (Object.keys(values).length > 0 && !connection) {
        return { ok: false, error: "当前连接尚未就绪或凭据不可用，请重新连接后再保存" };
      }
      // 先写本地透明度（失败时不触碰服务端），再提交服务端设置；服务端失败时回滚本地偏好。
      const previousOpacity = store.prefs.opacity;
      const opacityChanged = opacity !== previousOpacity;
      if (opacityChanged) {
        try {
          store.prefs.opacity = opacity;
          store.save();
        } catch (err) {
          store.prefs.opacity = previousOpacity;
          return { ok: false, error: `保存窗口透明度失败：${(err as Error).message}` };
        }
      }
      let patchView: Record<string, any> | null = null;
      if (Object.keys(values).length > 0) {
        try {
          patchView = await settingsRequest("PATCH", { values }, connection ?? undefined);
        } catch (err) {
          if (opacityChanged) {
            store.prefs.opacity = previousOpacity;
            try {
              store.save();
            } catch (rollbackErr) {
              console.error(`回滚窗口透明度偏好失败：${(rollbackErr as Error).message}`);
            }
            applyWindowOpacity(previousOpacity);
          }
          return { ok: false, error: (err as Error).message };
        }
      }
      if (opacityChanged) applyWindowOpacity(opacity);
      if (patchView) {
        // 直接使用 PATCH 返回的最新设置视图，避免保存成功后再次 GET 失败把降级模型当作成功结果覆盖界面。
        return { ok: true, settings: buildPreferencesPayload(patchView, connection, { canEdit: true, targetKey }) };
      }
      return { ok: true, opacity, opacityOnly: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    } finally {
      // 拖动滑块时可能已实时预览透明度：保存成功时 store 已是新值，失败时恢复为已保存值。
      applyWindowOpacity();
    }
  });

  ipcMain.handle("preferences:close", async (event) => {
    if (!isPreferencesSender(event)) throw new Error("unauthorized");
    closePreferencesWindow();
  });
}

// ---------------------------------------------------------------- 生命周期

async function boot(): Promise<void> {
  store = new DesktopStore(userDataDir);
  registerExplorerContextMenu();
  pageTheme = store.prefs.theme ?? "dark";
  nativeTheme.themeSource = pageTheme;
  let brokerConfig = process.env.CLI_SERVER_DESKTOP_BROKER_CONFIG || undefined;
  if (!brokerConfig && usingFallbackDataDir) {
    // 回退数据目录时不要再去读写用户主目录下的 .ttyhub：在可写目录里生成独立配置，会话数据也放这里。
    brokerConfig = path.join(userDataDir, "ttyhub", "config.json");
    if (!existsSync(brokerConfig)) {
      mkdirSync(path.dirname(brokerConfig), { recursive: true });
      writeFileSync(brokerConfig, JSON.stringify({ dataDir: path.join(userDataDir, "data") }, null, 2), "utf8");
    }
  }
  engine = new EmbeddedEngine({ configPath: brokerConfig, logDir: path.join(userDataDir, "logs"), workDir: path.join(userDataDir, "workspace"), userDataDir });
  registerIpc();
  createTray();
  Menu.setApplicationMenu(buildApplicationMenu());
  engine.on("exit", (info: { code: number | null; signal: NodeJS.Signals | null }) => {
    if (quitting) return;
    if (activeTarget?.kind === "local") {
      showErrorPage({
        title: "本地引擎已意外退出",
        message: `内嵌引擎进程已退出（code=${info.code ?? "未知"}${info.signal ? `，signal=${info.signal}` : ""}）。已创建的会话随引擎停止而结束。`,
        detail: engine.getRecentLog(30),
      });
    }
  });
  const launchTargets = initialOpenPaths
    .map(resolveOpenPathTarget)
    .filter((item): item is OpenPathTarget => item !== null);
  if (launchTargets.length > 0) pendingOpenPaths.push(...launchTargets);
  await createMainWindow();
  // 通过“使用 CLI Server 打开”启动时优先进入本地引擎；否则沿用上次活动连接。
  await activateProfile(launchTargets.length > 0 ? LOCAL_PROFILE_ID : store.prefs.activeProfileId, { showSplash: false });
  if (pendingOpenPaths.length > 0 && activeTarget?.kind !== "local") {
    await activateProfile(LOCAL_PROFILE_ID, { showSplash: false });
  }
  flushPendingOpenPaths();
}

// 正常启动路径：--quit-request 已在前面单独处理，这里只处理真正的应用实例。
// Electron 在 Windows 的 second-instance 中会重排 argv，因此把打开路径放进 additionalData 精确转发。
const gotLock = app.requestSingleInstanceLock({ openPaths: initialOpenPaths });
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv, _workingDirectory, additionalData) => {
    if (isQuitRequestArg(argv)) {
      // 走正常 app.quit()/before-quit：停止内嵌引擎、保存窗口状态、销毁托盘后再退出，供安装器等待完成。
      app.quit();
      return;
    }
    showMainWindow();
    // second-instance：资源管理器右键“使用 CLI Server 打开”会把 --open-path 转发到这里。
    const extra = additionalData && typeof additionalData === "object" ? (additionalData as { openPaths?: unknown }).openPaths : undefined;
    const openPaths = Array.isArray(extra)
      ? extra.filter((item): item is string => typeof item === "string")
      : parseOpenPathArgs(argv);
    if (openPaths.length > 0) void handleOpenPathRequest(openPaths);
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("activate", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      showMainWindow();
      return;
    }
    if (!mainWindow) {
      void (async () => {
        await createMainWindow();
        await activateProfile(store.prefs.activeProfileId, { showSplash: false });
      })();
    }
  });

  app.on("before-quit", (event) => {
    if (cleanupFinished) return;
    event.preventDefault();
    if (cleanupStarted) return;
    cleanupStarted = true;
    quitting = true;
    saveWindowState();
    void (async () => {
      try {
        await flushRendererLiveSaves();
        if (engine) await engine.stop();
      } finally {
        cleanupFinished = true;
        if (tray) {
          tray.destroy();
          tray = null;
        }
        app.quit();
      }
    })();
  });

  void app.whenReady().then(boot).catch((err) => {
    quitting = true;
    void dialog.showMessageBoxSync({ type: "error", title: "CLI Server 启动失败", message: "CLI Server 启动失败", detail: String((err as Error)?.stack ?? err), buttons: ["退出"], noLink: true });
    cleanupFinished = true;
    app.quit();
  });
}
}
