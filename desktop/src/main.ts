import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  screen,
  shell,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from "electron";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { EmbeddedEngine, EngineError, type EngineEndpoint } from "./engine";
import { DesktopStore } from "./prefs";
import {
  APP_NAME,
  DESKTOP_VERSION,
  ensureVisibleBounds,
  isSafeExternalUrl,
  LOCAL_PROFILE_ID,
  normalizeBrokerUrl,
  tailText,
  TITLEBAR_HEIGHT,
  WINDOW_BG_DARK,
  WINDOW_BG_LIGHT,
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
// 便携版最后一级回退：程序目录旁的 portable-data（前两级都不可写时仍能直接使用，数据随文件夹走）。
const portableDataDir = path.join(path.dirname(app.getPath("exe")), "portable-data");
const candidates = userDataOverride ? [path.resolve(userDataOverride), fallbackUserDataDir] : [defaultUserDataDir, fallbackUserDataDir];
if (app.isPackaged && path.resolve(portableDataDir) !== path.resolve(userDataOverride ?? "")) candidates.push(portableDataDir);
const userDataDir = pickWritableDataDir(candidates);
const usingFallbackDataDir = userDataDir !== (userDataOverride ? path.resolve(userDataOverride) : defaultUserDataDir);
app.setPath("userData", userDataDir);

const staticDir = path.join(__dirname, "..", "static");
const iconPath = path.join(__dirname, "..", "assets", "icon.png");
const preloadPath = path.join(__dirname, "preload.js");
const connectionsPreloadPath = path.join(__dirname, "preload-connections.js");
const splashHtml = path.join(staticDir, "splash.html");
const errorHtml = path.join(staticDir, "error.html");
const connectionsHtml = path.join(staticDir, "connections.html");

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

let store: DesktopStore;
let engine: EmbeddedEngine;
let mainWindow: BrowserWindow | null = null;
let connectionsWindow: BrowserWindow | null = null;
let activeTarget: ActiveTarget | null = null;
let pageTheme: "dark" | "light" = "dark";
let splashShownAt = 0;
let windowSaveTimer: NodeJS.Timeout | null = null;
let cleanupStarted = false;
let cleanupFinished = false;
let quitting = false;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function applyNativeTheme(theme: "dark" | "light"): void {
  pageTheme = theme;
  nativeTheme.themeSource = theme;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setBackgroundColor(theme === "light" ? WINDOW_BG_LIGHT : WINDOW_BG_DARK);
    if (isWin) {
      mainWindow.setTitleBarOverlay({
        color: theme === "light" ? WINDOW_BG_LIGHT : WINDOW_BG_DARK,
        symbolColor: theme === "light" ? "#282828" : "#dcdcdc",
        height: TITLEBAR_HEIGHT,
      });
    }
  }
}

function updateWindowTitle(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const suffix = activeTarget ? (activeTarget.kind === "local" ? "本地引擎" : activeTarget.name) : "";
  mainWindow.setTitle(suffix ? `${APP_NAME} — ${suffix}` : APP_NAME);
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
  const maximized = mainWindow.isMaximized();
  const bounds = maximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
  store.prefs.window = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, maximized };
  store.save();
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
      ? { color: theme === "light" ? WINDOW_BG_LIGHT : WINDOW_BG_DARK, symbolColor: theme === "light" ? "#282828" : "#dcdcdc", height: TITLEBAR_HEIGHT }
      : undefined,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  mainWindow = win;
  win.setMenuBarVisibility(false);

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
  win.on("close", () => {
    if (windowSaveTimer) {
      clearTimeout(windowSaveTimer);
      windowSaveTimer = null;
    }
    saveWindowState();
  });
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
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
  connectionsWindow.setBackgroundColor(pageTheme === "light" ? "#f6f6f4" : "#121416");
}

function closeConnectionsWindow(): void {
  if (connectionsWindow && !connectionsWindow.isDestroyed()) connectionsWindow.close();
}

function openConnectionsWindow(): void {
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
    backgroundColor: pageTheme === "light" ? "#f6f6f4" : "#121416",
    title: "连接 · cli server",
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
  void win.loadFile(connectionsHtml, { query: { theme: pageTheme, version: DESKTOP_VERSION } });
  updateConnectionsTheme();
}

// ---------------------------------------------------------------- 引擎与连接切换

async function ensureLocalEngine(): Promise<EngineEndpoint> {
  const existing = engine.getEndpoint();
  if (existing) return existing;
  const endpoint = await engine.start({ allowLan: store.prefs.allowLan, preferredPort: store.prefs.embeddedPort });
  if (store.prefs.embeddedPort !== endpoint.port) {
    store.prefs.embeddedPort = endpoint.port;
    store.save();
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
    return { ok: false, error: "无法连接：请确认地址可达、cli server 已启动，且防火墙允许该端口" };
  }
  if (!healthRes.ok) return { ok: false, error: `服务返回 HTTP ${healthRes.status}，不像是可用的 cli server` };
  const health = (await healthRes.json().catch(() => null)) as { app?: string } | null;
  if (health?.app !== "ttyhub") return { ok: false, error: "该地址有响应，但不是 cli server 服务" };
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
  let desiredId = id;
  if (desiredId !== LOCAL_PROFILE_ID && !store.getRemote(desiredId)) desiredId = LOCAL_PROFILE_ID;
  if (store.prefs.activeProfileId !== desiredId) {
    store.prefs.activeProfileId = desiredId;
    store.save();
  }
  const displayName = desiredId === LOCAL_PROFILE_ID ? "本地引擎" : store.getRemote(desiredId)?.name ?? "远程服务";
  if (opts.showSplash !== false) await showSplashPage(displayName);

  let target: ActiveTarget;
  if (desiredId === LOCAL_PROFILE_ID) {
    try {
      const endpoint = await ensureLocalEngine();
      target = { kind: "local", id: LOCAL_PROFILE_ID, name: "本地引擎", url: endpoint.url, mode: endpoint.mode };
    } catch (err) {
      activeTarget = { kind: "local", id: LOCAL_PROFILE_ID, name: "本地引擎", url: "" };
      const message = err instanceof EngineError ? err.message : (err as Error).message;
      const detail = err instanceof EngineError ? err.tail : engine.getRecentLog(30);
      showErrorPage({ title: "本地引擎启动失败", message, detail });
      return { ok: false, error: message };
    }
  } else {
    const profile = store.getRemote(desiredId)!;
    target = { kind: "remote", id: profile.id, name: profile.name, url: profile.url };
    activeTarget = target;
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

async function bootstrapPayload(): Promise<{
  token: string;
  profile: { id: string; name: string; kind: "local" | "remote"; subtitle: string };
  version: string;
  platform: string;
}> {
  const target = activeTarget;
  if (!target) throw new Error("桌面端尚未选择连接");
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
    };
  }
  token = store.remoteToken(target.id);
  return {
    token,
    profile: { id: target.id, name: target.name, kind: "remote", subtitle: target.url },
    version: DESKTOP_VERSION,
    platform: process.platform,
  };
}

// ---------------------------------------------------------------- 应用菜单

function isMainSender(event: IpcMainInvokeEvent): boolean {
  return !!mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents;
}

function isConnectionsSender(event: IpcMainInvokeEvent): boolean {
  return !!connectionsWindow && !connectionsWindow.isDestroyed() && event.sender === connectionsWindow.webContents;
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

async function showAbout(): Promise<void> {
  const endpoint = engine.getEndpoint();
  const detail = [
    `版本 ${DESKTOP_VERSION} · 独立桌面控制台`,
    `运行环境：Electron ${process.versions.electron} / Chromium ${process.versions.chrome} / Node ${process.versions.node}`,
    activeTarget ? `当前连接：${activeTarget.kind === "local" ? "本地引擎" : activeTarget.name}${activeTarget.url ? `（${activeTarget.url}）` : ""}` : "当前连接：尚未就绪",
    endpoint ? `内嵌引擎：${endpoint.mode === "reused" ? "复用本机已有服务" : "由桌面端启动"}，日志在 ${engine.getLogDir()}` : `内嵌引擎：未运行，日志在 ${engine.getLogDir()}`,
    "",
    "桌面外壳的架构与交互参照了开源项目 Tabby（MIT License）：Electron 主进程托管窗口与后端生命周期、原生标题栏拖拽区、先显示启动占位页再由应用接管。",
  ].join("\n");
  const options = { type: "info" as const, title: "关于 cli server", message: "cli server 桌面端", detail, buttons: ["好"], noLink: true };
  if (mainWindow && !mainWindow.isDestroyed()) await dialog.showMessageBox(mainWindow, options);
  else await dialog.showMessageBox(options);
}

function buildApplicationMenu(): Menu {
  const isMac = process.platform === "darwin";
  const template: MenuItemConstructorOptions[] = [];
  if (isMac) {
    template.push({
      label: APP_NAME,
      submenu: [{ role: "about", label: "关于 cli server" }, { type: "separator" }, { role: "hide", label: "隐藏" }, { role: "hideOthers", label: "隐藏其他" }, { role: "unhide", label: "全部显示" }, { type: "separator" }, { role: "quit", label: "退出 cli server" }],
    });
  }
  template.push(
    {
      label: "文件",
      submenu: [
        { label: "新建会话", accelerator: "CmdOrCtrl+N", click: triggerNewSession },
        { label: "连接管理…", accelerator: "CmdOrCtrl+Shift+O", click: openConnectionsWindow },
        { type: "separator" },
        { label: "打开日志文件夹", click: () => void openLogsFolder() },
        ...(isMac ? [] : [{ type: "separator" as const }, { label: "退出 cli server", role: "quit" as const }]),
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
        { label: "最小化", role: "minimize" },
        { label: "关闭窗口", role: "close" },
      ],
    },
    {
      label: "帮助",
      submenu: [
        { label: "关于 cli server", click: () => void showAbout() },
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
    { type: "separator" },
    { label: "重新加载页面", role: "reload" },
    { label: "切换全屏", role: "togglefullscreen" },
    { type: "separator" },
    { label: "打开日志文件夹", click: () => void openLogsFolder() },
    { label: "关于 cli server", click: () => void showAbout() },
    { type: "separator" },
    { label: "退出 cli server", role: "quit" },
  ]);
  menu.popup({ window: mainWindow });
}

// ---------------------------------------------------------------- IPC

function registerIpc(): void {
  ipcMain.handle("desktop:bootstrap", async (event) => {
    if (!isMainSender(event)) throw new Error("unauthorized");
    return bootstrapPayload();
  });
  ipcMain.handle("desktop:open-connections", async (event) => {
    if (!isMainSender(event)) throw new Error("unauthorized");
    openConnectionsWindow();
  });
  ipcMain.handle("desktop:open-menu", async (event) => {
    if (!isMainSender(event)) throw new Error("unauthorized");
    popupAppMenu();
  });
  ipcMain.handle("desktop:retry", async (event) => {
    if (!isMainSender(event)) throw new Error("unauthorized");
    void activateProfile(store.prefs.activeProfileId, { showSplash: true });
  });
  ipcMain.handle("desktop:open-logs", async (event) => {
    if (!isMainSender(event)) throw new Error("unauthorized");
    await openLogsFolder();
  });
  ipcMain.on("desktop:page-theme", (event, theme: unknown) => {
    if (!isMainSender(event)) return;
    if (theme !== "light" && theme !== "dark") return;
    if (pageTheme === theme && store.prefs.theme === theme) return;
    if (store.prefs.theme !== theme) {
      store.prefs.theme = theme;
      store.save();
    }
    applyNativeTheme(theme);
  });

  ipcMain.handle("connections:state", async (event) => {
    if (!isConnectionsSender(event)) throw new Error("unauthorized");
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
    if (!isConnectionsSender(event)) throw new Error("unauthorized");
    try {
      const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
      const result = store.saveRemote(raw);
      return { ok: true, profile: { ...result.profile, active: result.profile.id === store.prefs.activeProfileId }, created: result.created };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("connections:remove", async (event, id: unknown) => {
    if (!isConnectionsSender(event)) throw new Error("unauthorized");
    if (typeof id !== "string" || !id || id === LOCAL_PROFILE_ID) return { ok: false, error: "无效的连接" };
    if (!store.getRemote(id)) return { ok: false, error: "连接不存在或已被删除" };
    const wasActive = store.prefs.activeProfileId === id;
    store.removeRemote(id);
    if (wasActive) await activateProfile(LOCAL_PROFILE_ID, { showSplash: true });
    return { ok: true, activeChanged: wasActive };
  });

  ipcMain.handle("connections:test", async (event, input: unknown) => {
    if (!isConnectionsSender(event)) throw new Error("unauthorized");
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
    if (!isConnectionsSender(event)) throw new Error("unauthorized");
    if (typeof id !== "string" || !id) return { ok: false, error: "无效的连接" };
    if (id !== LOCAL_PROFILE_ID && !store.getRemote(id)) return { ok: false, error: "连接不存在或已被删除" };
    const result = await activateProfile(id, { showSplash: true });
    if (result.ok) setTimeout(() => closeConnectionsWindow(), 60);
    return result;
  });

  ipcMain.handle("connections:set-lan", async (event, enabled: unknown) => {
    if (!isConnectionsSender(event)) throw new Error("unauthorized");
    if (typeof enabled !== "boolean") return { ok: false, error: "参数无效" };
    if (store.prefs.allowLan === enabled) return { ok: true, restarted: false, note: "" };
    const endpoint = engine.getEndpoint();
    const owned = endpoint?.mode === "spawned";
    store.prefs.allowLan = enabled;
    store.save();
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
    if (!isConnectionsSender(event)) throw new Error("unauthorized");
    closeConnectionsWindow();
  });
}

// ---------------------------------------------------------------- 生命周期

async function boot(): Promise<void> {
  store = new DesktopStore(userDataDir);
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
  engine = new EmbeddedEngine({ configPath: brokerConfig, logDir: path.join(userDataDir, "logs") });
  registerIpc();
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
  await createMainWindow();
  await activateProfile(store.prefs.activeProfileId, { showSplash: false });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("activate", () => {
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
        if (engine) await engine.stop();
      } finally {
        cleanupFinished = true;
        app.quit();
      }
    })();
  });

  void app.whenReady().then(boot).catch((err) => {
    quitting = true;
    void dialog.showMessageBoxSync({ type: "error", title: "cli server 启动失败", message: "桌面端启动失败", detail: String((err as Error)?.stack ?? err), buttons: ["退出"], noLink: true });
    cleanupFinished = true;
    app.quit();
  });
}
