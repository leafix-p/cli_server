import "@xterm/xterm/css/xterm.css";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { mountSettingsDialog, type SettingValue, type SettingsView } from "./settings";
import { mountAgentsPanel } from "./agents";
import { mountConnectionsDialog } from "./connections";
import { isSessionNotFoundError } from "./session-errors";
import { createConfirmDialog, createModalConfirmDialog } from "./confirm-dialog";
import { buildCloseConfirmOptions, needsCloseConfirm } from "./session-close";
import { consumeTouchScroll } from "./touch-scroll";
import { patchXtermSelectionAnchor } from "./xterm-selection-anchor";
import { initDesktopAppMenu } from "./app-menu";
import { LiveSaveSession } from "./live-save";
import { applySessionOrder, parseSessionOrder } from "./session-order";
import shortcutsCore, {
  type SessionMenuAction,
  type SessionMenuShortcutMap,
  type SessionMenuShortcutOverrides,
  type ShortcutEditorController,
  type ShortcutEditorResult,
} from "../desktop/shared/session-shortcuts-core.cjs";
import {
  attachDialogAsWindow,
  detachDialogAsModal,
  forgetTerminal,
  hasActiveWindow,
  initWindowTabs,
  noteTerminalActivated,
  openWindowTab,
  refreshWindowSidebar,
} from "./window-tabs";

interface PortInfo {
  path: string;
  label: string;
  busy: boolean;
  sessionId: string | null;
}

interface SessionInfo {
  id: string;
  kind: string;
  name: string | null;
  state: string;
  head: number;
  next: number;
  /** 服务端解析后的终端程序身份；仅终端会话有值，供桌面端读取真实程序图标。 */
  shell?: {
    kind: string;
    command: string;
    distribution?: string;
  } | null;
  params?: {
    path?: string;
    baudRate?: number;
    dataBits?: number;
    stopBits?: number;
    parity?: string;
    rtscts?: boolean;
    shell?: string;
    cwd?: string;
    args?: string[];
    elevated?: boolean;
  };
}

interface ShellInfo {
  name: string;
  command: string;
  available: boolean;
}

interface FsDirEntry {
  name: string;
  path: string;
}

interface FsRoot {
  name: string;
  path: string;
}

interface FsDirsView {
  path: string;
  parent: string | null;
  roots: FsRoot[];
  directories: FsDirEntry[];
}

const BAUD_RATES = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1500000];
const DEFAULT_BAUD = 115200;
/** 下拉里的「自定义」哨兵值：永远不作为设备节点或波特率提交 */
const PORT_MANUAL_VALUE = "__ttyhub_manual_port__";
/** 没有检测到设备时下拉里的禁用占位项（不是真实设备节点） */
const PORT_PLACEHOLDER_VALUE = "__ttyhub_no_port__";
const BAUD_CUSTOM_VALUE = "__ttyhub_custom_baud__";
const SHELL_CUSTOM_VALUE = "__ttyhub_custom_shell__";
const TARGET_SERIAL_PREFIX = "serial:";
const TARGET_SHELL_PREFIX = "shell:";
const TARGET_SERIAL_NONE_VALUE = "__ttyhub_no_serial_target__";
const TARGET_SERIAL_MANUAL_VALUE = "__ttyhub_manual_serial_target__";
const TARGET_SHELL_CUSTOM_VALUE = "__ttyhub_custom_shell_target__";
type SerialParity = "none" | "even" | "odd" | "mark" | "space";
const DEFAULT_DATA_BITS = 8;
const DEFAULT_STOP_BITS = 1;
const DEFAULT_PARITY: SerialParity = "none";
const STORAGE_PORT = "ttyhub.lastPort";
const STORAGE_BAUD = "ttyhub.lastBaud";
const STORAGE_DATA_BITS = "ttyhub.lastDataBits";
const STORAGE_STOP_BITS = "ttyhub.lastStopBits";
const STORAGE_PARITY = "ttyhub.lastParity";
const STORAGE_RTSCTS = "ttyhub.lastRtscts";
const STORAGE_SHELL = "ttyhub.lastShell";
const STORAGE_SHELL_ARGS = "ttyhub.lastShellArgs";
const STORAGE_KIND = "ttyhub.lastKind";
const STORAGE_THEME = "ttyhub.theme";
const STORAGE_UI_FONT = "ttyhub.uiFont";
const STORAGE_TERM_FONT = "ttyhub.termFont";
/** 「记住 token」存在这里；只有用户主动勾选并登录成功才写入 */
const STORAGE_TOKEN = "ttyhub.token";
/** 上次打开的终端标签与活动标签：桌面端退出/页面刷新后恢复现场 */
const STORAGE_OPEN_TABS = "ttyhub.openTabs";
const STORAGE_ACTIVE_TAB = "ttyhub.activeTab";
/** 左侧会话卡片拖拽后的顺序（本机浏览器偏好） */
const STORAGE_SESSION_ORDER = "ttyhub.sessionOrder";
const STORAGE_SESSION_MENU_SHORTCUTS = "ttyhub.sessionMenuShortcuts";
const STORAGE_SIDEBAR_WIDTH = "ttyhub.sidebarWidth";
const STORAGE_SIDEBAR_COLLAPSED = "ttyhub.sidebarCollapsed";
const SIDEBAR_DEFAULT_WIDTH = 272;
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 440;

/** 仅在 CLI Server 桌面端存在：预加载脚本通过 contextBridge 注入，未注入桌面桥接时为 undefined。 */
const desktopBridge = window.cliServerDesktop;
const isMacPlatform = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
function loadStoredSessionMenuShortcuts(): SessionMenuShortcutMap {
  try {
    return shortcutsCore.resolveBindingsFromRaw(localStorage.getItem(STORAGE_SESSION_MENU_SHORTCUTS), isMacPlatform);
  } catch {
    return shortcutsCore.resolveBindings({}, isMacPlatform);
  }
}
let sessionMenuShortcuts = loadStoredSessionMenuShortcuts();
let sessionMenuShortcutEditor: ShortcutEditorController | null = null;
/** 桌面端主进程 bootstrap 返回的应用版本；未注入桌面桥接时为空，关于界面回退为构建注入的版本。 */
let desktopAppVersion = "";
let desktopPlatform = "";
if (desktopBridge) {
  document.documentElement.classList.add("desktop-shell");
  // 桌面端只做后台自动认证：从可访问性树与 DOM 状态上同样移除 Web 手动登录/退出入口（CSS 已在首帧前隐藏）。
  const webLoginBox = document.getElementById("loginBox");
  const webLogoutButton = document.getElementById("logout");
  if (webLoginBox) webLoginBox.hidden = true;
  if (webLogoutButton) webLogoutButton.hidden = true;
}

/** xterm 主题：深色/浅色各一套，颜色值和 style.css 的令牌保持一致。 */
const TERM_THEME_DARK: ITheme = {
  background: "#1c1c1c",
  foreground: "#fafafa",
  cursor: "#ededed",
  cursorAccent: "#1c1c1c",
  selectionBackground: "rgba(118, 152, 253, 0.32)",
  black: "#5c5c5c",
  red: "#f17471",
  green: "#6bd586",
  yellow: "#f2cf76",
  blue: "#7698fd",
  magenta: "#f799c6",
  cyan: "#65d9eb",
  white: "#dbdbdb",
  brightBlack: "#808080",
  brightRed: "#f29b96",
  brightGreen: "#96e3a6",
  brightYellow: "#f3da9b",
  brightBlue: "#a2bcff",
  brightMagenta: "#9e99f7",
  brightCyan: "#a3e4ef",
  brightWhite: "#ffffff",
};

const TERM_THEME_LIGHT: ITheme = {
  background: "#fafafa",
  foreground: "#161616",
  cursor: "#171717",
  cursorAccent: "#fafafa",
  selectionBackground: "rgba(59, 92, 246, 0.2)",
  black: "#242424",
  red: "#b82d35",
  green: "#198b43",
  yellow: "#8e7231",
  blue: "#3250df",
  magenta: "#c83d8b",
  cyan: "#007d9b",
  // 亮底上 ANSI white / brightWhite 必须反向压暗，保证在 #fafafa 上可读。
  white: "#5c5c5c",
  brightBlack: "#808080",
  brightRed: "#d92e3c",
  brightGreen: "#2eaf5a",
  brightYellow: "#ac8833",
  brightBlue: "#3b5cf6",
  brightMagenta: "#e4429e",
  brightCyan: "#0096b8",
  brightWhite: "#242424",
};

const lightScheme = window.matchMedia("(prefers-color-scheme: light)");

/** 当前生效的外观以 <html data-theme> 为准，首屏由 index.html 的内联脚本写好。 */
function currentTheme(): "light" | "dark" {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function termTheme(): ITheme {
  return currentTheme() === "light" ? TERM_THEME_LIGHT : TERM_THEME_DARK;
}

/** 换外观：改属性 → 浏览器图标色 → 按钮提示 → 已经开着的终端。 */
function applyTheme(mode: "light" | "dark"): void {
  document.documentElement.dataset.theme = mode;
  const meta = document.getElementById("themeColor");
  if (meta) meta.setAttribute("content", mode === "light" ? "#ffffff" : "#161616");
  const toggle = document.getElementById("themeToggle");
  if (toggle) {
    const label = mode === "light" ? "切换到深色模式" : "切换到浅色模式";
    toggle.title = label;
    toggle.setAttribute("aria-label", label);
  }
  const desktopToggle = document.getElementById("desktopTheme");
  if (desktopToggle) {
    const label = mode === "light" ? "切换到深色模式" : "切换到浅色模式";
    desktopToggle.title = label;
    desktopToggle.setAttribute("aria-label", label);
  }
  const settingsThemeSwitch = document.getElementById("settingsThemeSwitch");
  if (settingsThemeSwitch) {
    settingsThemeSwitch.setAttribute("aria-checked", String(mode === "light"));
    const settingsThemeValue = document.getElementById("settingsThemeValue");
    if (settingsThemeValue) settingsThemeValue.textContent = mode === "light" ? "亮色" : "暗色";
  }
  for (const rec of terminals.values()) rec.term.options.theme = termTheme();
}

const DEFAULT_UI_FONT =
  '"Inter", "Segoe UI Variable Text", "Segoe UI", ui-sans-serif, system-ui, "PingFang SC", "Microsoft YaHei UI", "Noto Sans SC", sans-serif';
const DEFAULT_TERM_FONT =
  '"SF Mono", SFMono-Regular, ui-monospace, "Cascadia Mono", Menlo, Consolas, "Liberation Mono", "Microsoft YaHei UI", monospace';
const GENERIC_FONT_FAMILIES = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
  "emoji",
  "math",
  "fangsong",
]);

function normalizeFontInput(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120).trim();
}

function buildFontStack(value: string, fallback: string): string {
  const normalized = normalizeFontInput(value);
  if (!normalized) return "";
  const parts = normalized
    .split(",")
    .map((part) => {
      let name = part.trim();
      if (!name) return "";
      if (/^".*"$/.test(name) || /^'.*'$/.test(name)) name = name.slice(1, -1).trim();
      if (!name) return "";
      if (GENERIC_FONT_FAMILIES.has(name.toLowerCase())) return name;
      return `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    })
    .filter(Boolean);
  return parts.length ? `${parts.join(", ")}, ${fallback}` : "";
}

function readStoredFont(key: string): string {
  try {
    return normalizeFontInput(localStorage.getItem(key) ?? "");
  } catch {
    return "";
  }
}

let uiFontSetting = readStoredFont(STORAGE_UI_FONT);
let termFontSetting = readStoredFont(STORAGE_TERM_FONT);

function persistFontStorage(ui: string, term: string): void {
  try {
    if (ui) localStorage.setItem(STORAGE_UI_FONT, ui);
    else localStorage.removeItem(STORAGE_UI_FONT);
    if (term) localStorage.setItem(STORAGE_TERM_FONT, term);
    else localStorage.removeItem(STORAGE_TERM_FONT);
  } catch {
    /* 存不住也不影响本次应用 */
  }
}

/** 终端字体：用户自定义名称/字体栈优先，后面追加默认终端字体栈兜底。 */
function terminalFontFamily(): string {
  return buildFontStack(termFontSetting, DEFAULT_TERM_FONT) || DEFAULT_TERM_FONT;
}

function applyUiFont(): void {
  const stack = buildFontStack(uiFontSetting, DEFAULT_UI_FONT);
  if (stack) document.documentElement.style.setProperty("--font-ui", stack);
  else document.documentElement.style.removeProperty("--font-ui");
}

function applyTerminalFont(): void {
  const family = terminalFontFamily();
  for (const rec of terminals.values()) {
    if (!terminalAlive(rec)) continue;
    if (rec.term.options.fontFamily !== family) rec.term.options.fontFamily = family;
    if (rec.tab.classList.contains("active")) {
      requestAnimationFrame(() => {
        if (terminalAlive(rec) && rec.tab.classList.contains("active")) rec.fit.fit();
      });
    }
  }
}

/** 侧栏宽度与折叠状态是本机界面偏好；窄窗口自动压低最大可用宽度，保证终端仍可操作。 */
function initSidebarLayout(): void {
  const root = document.documentElement;
  const resizer = document.getElementById("sidebarResizer");
  const toggle = document.getElementById("desktopSidebarToggle") as HTMLButtonElement | null;
  if (!resizer) return;
  let preferredWidth = SIDEBAR_DEFAULT_WIDTH;
  try {
    const saved = Number(localStorage.getItem(STORAGE_SIDEBAR_WIDTH));
    if (Number.isFinite(saved) && saved >= SIDEBAR_MIN_WIDTH && saved <= SIDEBAR_MAX_WIDTH) preferredWidth = saved;
  } catch {
    /* 存储不可用时使用默认宽度 */
  }
  let collapsed = Boolean(desktopBridge && root.classList.contains("sidebar-collapsed"));

  const widthLimit = (): number => Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, window.innerWidth - 520));
  const effectiveWidth = (): number => Math.min(widthLimit(), Math.max(SIDEBAR_MIN_WIDTH, preferredWidth));
  const persist = (key: string, value: string | null): void => {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      /* 存不住时仅在本次窗口内生效 */
    }
  };
  const refit = (): void => {
    requestAnimationFrame(() => {
      for (const rec of terminals.values()) {
        if (terminalAlive(rec) && rec.tab.classList.contains("active")) rec.fit.fit();
      }
    });
  };
  const applyWidth = (persistWidth: boolean): void => {
    const value = effectiveWidth();
    root.style.setProperty("--auth-rail-w", `${value}px`);
    resizer.setAttribute("aria-valuenow", String(value));
    resizer.setAttribute("aria-valuemax", String(widthLimit()));
    if (persistWidth) persist(STORAGE_SIDEBAR_WIDTH, String(value));
  };
  const applyCollapsed = (next: boolean, persistState: boolean): void => {
    collapsed = next;
    root.classList.toggle("sidebar-collapsed", collapsed);
    resizer.hidden = collapsed;
    if (toggle) {
      const label = collapsed ? "展开侧边栏" : "收起侧边栏";
      toggle.title = label;
      toggle.setAttribute("aria-label", label);
      toggle.setAttribute("aria-expanded", String(!collapsed));
    }
    if (persistState) persist(STORAGE_SIDEBAR_COLLAPSED, collapsed ? "1" : null);
    refit();
  };

  applyWidth(false);
  applyCollapsed(collapsed, false);
  toggle?.addEventListener("click", () => applyCollapsed(!collapsed, true));

  let drag: { pointerId: number; startX: number; startWidth: number } | null = null;
  resizer.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || collapsed) return;
    event.preventDefault();
    drag = { pointerId: event.pointerId, startX: event.clientX, startWidth: effectiveWidth() };
    resizer.setPointerCapture(event.pointerId);
    document.body.classList.add("sidebar-resizing");
  });
  resizer.addEventListener("pointermove", (event) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    preferredWidth = Math.min(widthLimit(), Math.max(SIDEBAR_MIN_WIDTH, drag.startWidth + event.clientX - drag.startX));
    applyWidth(false);
    refit();
  });
  const finishDrag = (event: PointerEvent): void => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    drag = null;
    document.body.classList.remove("sidebar-resizing");
    try {
      resizer.releasePointerCapture(event.pointerId);
    } catch {
      /* 指针捕获可能已由浏览器释放 */
    }
    preferredWidth = effectiveWidth();
    applyWidth(true);
    refit();
  };
  resizer.addEventListener("pointerup", finishDrag);
  resizer.addEventListener("pointercancel", finishDrag);
  resizer.addEventListener("dblclick", () => {
    preferredWidth = SIDEBAR_DEFAULT_WIDTH;
    applyWidth(true);
    refit();
  });
  resizer.addEventListener("keydown", (event) => {
    if (collapsed) return;
    let next: number | null = null;
    if (event.key === "ArrowLeft") next = effectiveWidth() - (event.shiftKey ? 32 : 16);
    else if (event.key === "ArrowRight") next = effectiveWidth() + (event.shiftKey ? 32 : 16);
    else if (event.key === "Home") next = SIDEBAR_MIN_WIDTH;
    else if (event.key === "End") next = widthLimit();
    if (next === null) return;
    event.preventDefault();
    preferredWidth = Math.min(widthLimit(), Math.max(SIDEBAR_MIN_WIDTH, next));
    applyWidth(true);
    refit();
  });
  window.addEventListener("resize", () => {
    applyWidth(false);
    refit();
  });
}

function syncFontInputs(): void {
  const uiInput = document.getElementById("settingsUiFont") as HTMLInputElement | null;
  if (uiInput && document.activeElement !== uiInput) uiInput.value = uiFontSetting;
  const termInput = document.getElementById("settingsTermFont") as HTMLInputElement | null;
  if (termInput && document.activeElement !== termInput) termInput.value = termFontSetting;
}

function applyFontSettings(ui: string, term: string): void {
  uiFontSetting = normalizeFontInput(ui);
  termFontSetting = normalizeFontInput(term);
  applyUiFont();
  applyTerminalFont();
  syncFontInputs();
}

let csrf = "";
let role = "";
let activeId: string | null = null;
let lastSessions: SessionInfo[] = [];
let portCache: PortInfo[] = [];
type PortSelectionMode = "none" | "detected" | "manual";
/** 端口下拉当前的选择状态：检测到的设备 / 手动输入 / 尚未选择 */
let portSelectionMode: PortSelectionMode = "none";
/** 手动输入框里的草稿：切到下拉设备再切回来时不丢用户输入 */
let portManualDraft = "";
/** 当前选中的检测设备路径（手动模式下保留上一次检测选择，方便预填输入框） */
let portDetectedValue = "";
/** 上次真正写入 DOM 的端口列表签名；轮询结果一样就不碰 DOM，打开中的下拉不会被关掉 */
let portRenderSig: string | null = null;
/** 是否至少成功拿到过一次检测结果（成功返回 0 个设备也算），用来区分「真的没有设备」和「检测失败」 */
let portHasSnapshot = false;
/** 最近一次检测是否失败；失败不清缓存/不重建控件，仅更新提示并在下次成功后自动恢复 */
let portDetectionFailed = false;
let portFetchSeq = 0;
let baudCustomOption: HTMLOptionElement | null = null;
let shellCache: ShellInfo[] = [];
let sheet: { mode: "create" | "edit"; session: SessionInfo | null } = { mode: "create", session: null };
let sheetKind: "serial" | "shell" = "serial";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

async function api(path: string, init: RequestInit = {}): Promise<any> {
  // 只有真的带 body 时才声明 content-type；DELETE 被加上 application/json 会被 Fastify 拒
  const headers: Record<string, string> = { "x-csrf-token": csrf };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, {
    ...init,
    headers: { ...headers, ...((init.headers as Record<string, string>) ?? {}) },
  });
  if (!res.ok) {
    const payload = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
    const error = new Error(payload.message ?? String(res.status)) as Error & { code?: string };
    error.code = payload.code;
    throw error;
  }
  return res.json();
}

async function login(token: string, remember: boolean): Promise<void> {
  const res = await fetch("/api/v1/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, remember }),
  });
  if (!res.ok) throw new Error("token 无效");
  const json = await res.json();
  csrf = json.csrfToken;
  role = json.role;
  rememberToken(token, remember);
  document.body.classList.add("authed");
  $("loginBox").hidden = true;
  $("desktopAuthError").hidden = true;
  $("appBox").hidden = false;
  if (desktopBridge) {
    // 桌面端不展示登录状态，左下角不再保留系统设置入口；所有设置统一在主进程的原生「设置」窗口。
    // 实际角色仍由服务端会话决定，并继续用于页面内的写权限控制。
    $("logout").hidden = true;
    const desktopStatus = $("status");
    desktopStatus.hidden = true;
    desktopStatus.textContent = "";
    for (const attr of ["data-authed", "role", "tabindex", "title", "aria-label", "aria-haspopup", "aria-controls"]) desktopStatus.removeAttribute(attr);
  } else {
    const statusChip = $("status");
    $("logout").hidden = false;
    statusChip.textContent = role === "viewer" ? "已登录: viewer（只读）" : `已登录: ${role}`;
    statusChip.dataset.authed = "1";
    statusChip.setAttribute("role", "button");
    statusChip.tabIndex = 0;
    statusChip.title = "打开系统设置";
    statusChip.setAttribute("aria-haspopup", "dialog");
    statusChip.setAttribute("aria-controls", "settingsDialog");
  }
  applyRole();
  await refreshSessions();
  updateAsideFades();
  restoreOpenTabs();
}

function rememberToken(token: string, remember: boolean): void {
  try {
    if (remember) localStorage.setItem(STORAGE_TOKEN, token);
    else localStorage.removeItem(STORAGE_TOKEN);
  } catch {
    /* 隐私模式存不了就只在本次页面会话里生效 */
  }
}

function storedToken(): string {
  try {
    return localStorage.getItem(STORAGE_TOKEN) ?? "";
  } catch {
    return "";
  }
}

/** viewer 只能看，按钮直接禁用，避免点了才报 403。 */
function applyRole(): void {
  const readOnly = role === "viewer";
  ($("addSession") as HTMLButtonElement).disabled = readOnly;
  const emptyAdd = document.getElementById("emptyAddSession");
  if (emptyAdd instanceof HTMLButtonElement) emptyAdd.disabled = readOnly;
  for (const button of document.querySelectorAll<HTMLButtonElement>(".term-btn[data-act='reconnect'], aside li .gear")) {
    button.disabled = readOnly;
  }
  refreshWindowSidebar();
}

/** 管理员终端只由本机 Windows 桌面端 operator 发起；远程控制台不会在服务器主机上弹 UAC。 */
function canUseElevatedShell(): boolean {
  return Boolean(desktopBridge && desktopPlatform === "win32" && role === "operator");
}

/** 串口设备：自动枚举当前连接着的设备；弹窗开着时每 2 秒再刷一次 */
async function refreshPortList(): Promise<void> {
  const seq = ++portFetchSeq;
  let next: PortInfo[];
  try {
    const data = (await api("/api/v1/ports")) as { ports?: PortInfo[] };
    next = Array.isArray(data.ports) ? data.ports : [];
  } catch {
    // 并发刷新只认最后发出的请求；过期请求的失败不能标记当前检测状态
    if (seq !== portFetchSeq) return;
    portDetectionFailed = true;
    if (portHasSnapshot) {
      // 已有成功结果：保留上一份列表、当前选择和打开中的下拉，只把提示区改成非破坏性的失败状态
      updatePortHint();
      return;
    }
    // 从未成功过：没有可用缓存，但也不能冒充「真的 0 个设备」；渲染一次空列表 + 明确失败提示
    portCache = [];
    const failedSig = portSignature(portCache);
    if (failedSig !== portRenderSig) {
      portRenderSig = failedSig;
      renderPortDevices();
    } else {
      updatePortHint();
    }
    return;
  }
  // 晚到的旧成功响应不能覆盖新结果或用户当前选择
  if (seq !== portFetchSeq) return;
  portHasSnapshot = true;
  portDetectionFailed = false;
  portCache = next;
  const sig = portSignature(next);
  if (sig !== portRenderSig) {
    portRenderSig = sig;
    renderPortDevices();
  } else {
    // 数据没变（包括「首次失败 → 成功返回 0 个」或「缓存失败 → 恢复」）：不重建控件，只恢复提示
    updatePortHint();
  }
}

function portSignature(ports: PortInfo[]): string {
  return JSON.stringify(ports.map((p) => [p.path, p.label, p.busy, p.sessionId]));
}

function formatPortOption(p: PortInfo): string {
  const parts = [p.path];
  // 占用状态紧跟路径，窄屏截断友好名时也能看清「已打开」
  if (p.busy) parts.push("已打开");
  if (p.label && p.label !== p.path) parts.push(p.label);
  return parts.join(" · ");
}

/** 只更新提示区文案；轮询失败/恢复时不重建列表、不关闭下拉、不动当前选择 */
function updatePortHint(): void {
  const hint = $("sheetPortHint");
  const count = portCache.length;
  let text: string;
  if (portSelectionMode === "manual") {
    text =
      portDetectionFailed && !portHasSnapshot
        ? "串口检测失败，仍可手动填写完整设备节点"
        : "正在手动输入端口：请填写完整设备节点（如 COM11 或 /dev/ttyUSB0）";
  } else if (portDetectionFailed) {
    text = portHasSnapshot
      ? "检测失败，当前显示上次检测结果"
      : "串口检测失败，请在下拉中选择「手动输入其他设备节点」，或点「重新检测」重试";
  } else if (count === 0) {
    text = "没有检测到串口设备；下拉选择「手动输入其他设备节点」后可填写完整设备节点";
  } else {
    text = `检测到 ${count} 个设备，可下拉选择；其他节点请选「手动输入其他设备节点」`;
  }
  if (hint.textContent !== text) hint.textContent = text;
}

/**
 * 端口始终只有一个下拉框（增强为自定义下拉）：
 * - 检测到的设备按顺序列出；
 * - 末尾固定是「手动输入其他设备节点…」操作项；
 * - 0 个设备时最前面是禁用的占位项，仍然可以从下拉选择手动输入。
 * 手动输入框只有在已经选了「手动输入其他设备节点」时才显示并获得焦点；
 * 选择任一检测设备时隐藏输入框并直接使用该设备节点提交。
 */
function renderPortDevices(): void {
  const select = $("sheetPortSelect") as HTMLSelectElement;
  const input = $("sheetPort") as HTMLInputElement;
  const options = document.createDocumentFragment();
  if (portCache.length === 0) {
    const placeholder = document.createElement("option");
    placeholder.value = PORT_PLACEHOLDER_VALUE;
    placeholder.textContent = "未检测到串口设备";
    placeholder.disabled = true;
    options.appendChild(placeholder);
  }
  for (const p of portCache) {
    const opt = document.createElement("option");
    opt.value = p.path;
    opt.textContent = formatPortOption(p);
    options.appendChild(opt);
  }
  const manual = document.createElement("option");
  manual.value = PORT_MANUAL_VALUE;
  manual.textContent = "手动输入其他设备节点…";
  options.appendChild(manual);
  select.replaceChildren(options);

  if (portSelectionMode === "manual") {
    select.value = PORT_MANUAL_VALUE;
    input.value = portManualDraft;
  } else if (portSelectionMode === "detected") {
    if (portDetectedValue && portCache.some((p) => p.path === portDetectedValue)) {
      select.value = portDetectedValue;
      input.value = portDetectedValue;
    } else if (portDetectedValue) {
      // 选中的设备在轮询中消失：切到手动输入并保留旧节点，避免悄无声息换成别的设备
      portSelectionMode = "manual";
      portManualDraft = portDetectedValue;
      select.value = PORT_MANUAL_VALUE;
      input.value = portManualDraft;
    } else {
      portSelectionMode = "none";
      select.value = PORT_PLACEHOLDER_VALUE;
      input.value = "";
    }
  } else {
    // 尚未选择时：有设备就自动首选空闲设备（没有空闲取第一个）并显示在下拉里
    const preferred = portCache.find((p) => !p.busy) ?? portCache[0];
    if (preferred) {
      portSelectionMode = "detected";
      portDetectedValue = preferred.path;
      select.value = preferred.path;
      input.value = preferred.path;
    } else {
      select.value = PORT_PLACEHOLDER_VALUE;
      input.value = "";
    }
  }

  syncPortSelection();
  if (document.getElementById("sheetTargetSelect") instanceof HTMLSelectElement) renderSessionTargetOptions();
}

/** 把当前选择状态同步到下拉、手动输入框显隐与提示。 */
function syncPortSelection(): void {
  const input = $("sheetPort") as HTMLInputElement;
  const select = $("sheetPortSelect") as HTMLSelectElement;
  const manual = portSelectionMode === "manual";
  input.hidden = !manual || sheetKind !== "serial";
  if (manual) {
    select.value = PORT_MANUAL_VALUE;
  } else if (portSelectionMode === "detected") {
    select.value = portDetectedValue;
    input.value = portDetectedValue;
  } else {
    select.value = PORT_PLACEHOLDER_VALUE;
    input.value = "";
  }
  updatePortHint();
  select.title = select.selectedOptions[0]?.textContent ?? "";
  syncEnhancedSelect(select);
  const targetSelect = document.getElementById("sheetTargetSelect");
  if (targetSelect instanceof HTMLSelectElement && customSelects.has(targetSelect)) syncEnhancedSelect(targetSelect);
}

/** 打开/切换会话时根据已有参数或上次记忆决定端口选择状态。 */
function initializePortSelection(desired: string): void {
  const input = $("sheetPort") as HTMLInputElement;
  if (desired && portCache.some((p) => p.path === desired)) {
    portSelectionMode = "detected";
    portDetectedValue = desired;
    portManualDraft = "";
    input.value = desired;
  } else if (desired) {
    // 已有会话的自定义节点或上次手输的节点不在检测列表里：直接进入手动模式并回填
    portSelectionMode = "manual";
    portDetectedValue = "";
    portManualDraft = desired;
    input.value = desired;
  } else {
    const preferred = portCache.find((p) => !p.busy) ?? portCache[0];
    if (preferred) {
      portSelectionMode = "detected";
      portDetectedValue = preferred.path;
      portManualDraft = "";
      input.value = preferred.path;
    } else {
      portSelectionMode = "none";
      portDetectedValue = "";
      portManualDraft = "";
      input.value = "";
    }
  }
  syncPortSelection();
}

/** 用户在下拉里选择了检测到的设备：隐藏手动输入框，直接用该节点。 */
function chooseDetectedPort(path: string): void {
  const input = $("sheetPort") as HTMLInputElement;
  portSelectionMode = "detected";
  portDetectedValue = path;
  input.value = path;
  syncPortSelection();
}

/** 用户在下拉里点击了「手动输入其他设备节点」：这时才显示输入框并聚焦。 */
function enterManualPortMode(): void {
  const input = $("sheetPort") as HTMLInputElement;
  portSelectionMode = "manual";
  if (!portManualDraft) portManualDraft = portDetectedValue;
  input.value = portManualDraft;
  syncPortSelection();
  input.focus();
  input.select();
}

let portPollTimer: number | null = null;

function startPortPolling(): void {
  stopPortPolling();
  portPollTimer = window.setInterval(() => {
    if (!dialogEl().open) {
      stopPortPolling();
      return;
    }
    void refreshPortList();
  }, 2000);
}

function stopPortPolling(): void {
  if (portPollTimer !== null) {
    clearInterval(portPollTimer);
    portPollTimer = null;
  }
}

async function refreshShellList(): Promise<void> {
  if (shellCache.length === 0) {
    try {
      shellCache = ((await api("/api/v1/shells")) as { shells: ShellInfo[] }).shells.filter((s) => s.available);
    } catch {
      shellCache = [];
    }
  }
  const select = $("sheetShell") as HTMLSelectElement;
  const current = select.value;
  select.innerHTML = "";
  for (const s of shellCache) {
    const opt = document.createElement("option");
    opt.value = s.name;
    opt.textContent = s.name;
    attachShellOptionIcon(opt, s);
    select.appendChild(opt);
  }
  const custom = document.createElement("option");
  custom.value = SHELL_CUSTOM_VALUE;
  custom.textContent = "自定义可执行路径…";
  custom.dataset.iconKind = "plus";
  select.appendChild(custom);
  if (current) select.value = current;
  syncEnhancedSelect(select);
  if (document.getElementById("sheetTargetSelect") instanceof HTMLSelectElement) renderSessionTargetOptions();
}

/** 只在选择「自定义…」时显示可执行路径与参数输入框。 */
function syncShellCustomFields(): void {
  const select = $("sheetShell") as HTMLSelectElement;
  $("shellCustomFields").hidden = select.value !== SHELL_CUSTOM_VALUE;
}

/** 统一会话目标下拉：串口、终端预设与两个自定义入口共用同一列表，并保留程序真实图标。 */
function renderSessionTargetOptions(): void {
  const select = $("sheetTargetSelect") as HTMLSelectElement;
  if (!select) return;
  const editingKind = sheet.mode === "edit" ? sheet.session?.kind ?? null : null;
  const fragment = document.createDocumentFragment();

  if (!editingKind || editingKind === "serial") {
    if (portCache.length === 0) {
      const placeholder = document.createElement("option");
      placeholder.value = TARGET_SERIAL_NONE_VALUE;
      placeholder.textContent = "未检测到串口设备";
      placeholder.disabled = true;
      placeholder.dataset.iconKind = "serial";
      fragment.appendChild(placeholder);
    }
    for (const port of portCache) {
      const option = document.createElement("option");
      option.value = `${TARGET_SERIAL_PREFIX}${encodeURIComponent(port.path)}`;
      option.textContent = formatPortOption(port);
      option.dataset.iconKind = "serial";
      fragment.appendChild(option);
    }
  }

  if (!editingKind || editingKind === "shell") {
    for (const shell of shellCache) {
      const option = document.createElement("option");
      option.value = `${TARGET_SHELL_PREFIX}${encodeURIComponent(shell.name)}`;
      option.textContent = shell.name;
      attachShellOptionIcon(option, shell);
      fragment.appendChild(option);
    }
  }

  if (!editingKind || editingKind === "serial") {
    const manual = document.createElement("option");
    manual.value = TARGET_SERIAL_MANUAL_VALUE;
    manual.textContent = "手动输入串口设备节点…";
    manual.dataset.iconKind = "plus";
    fragment.appendChild(manual);
  }
  if (!editingKind || editingKind === "shell") {
    const custom = document.createElement("option");
    custom.value = TARGET_SHELL_CUSTOM_VALUE;
    custom.textContent = "自定义终端可执行路径…";
    custom.dataset.iconKind = "plus";
    fragment.appendChild(custom);
  }
  select.replaceChildren(fragment);

  if (sheetKind === "serial") {
    if (portSelectionMode === "manual") select.value = TARGET_SERIAL_MANUAL_VALUE;
    else if (portSelectionMode === "detected" && portDetectedValue) {
      const value = `${TARGET_SERIAL_PREFIX}${encodeURIComponent(portDetectedValue)}`;
      select.value = Array.from(select.options).some((option) => option.value === value) ? value : TARGET_SERIAL_MANUAL_VALUE;
    } else select.value = TARGET_SERIAL_NONE_VALUE;
  } else {
    const shell = $("sheetShell") as HTMLSelectElement;
    select.value = shell.value === SHELL_CUSTOM_VALUE
      ? TARGET_SHELL_CUSTOM_VALUE
      : `${TARGET_SHELL_PREFIX}${encodeURIComponent(shell.value)}`;
  }
  syncEnhancedSelect(select);
}

function applySessionTargetSelection(value: string): void {
  if (value === TARGET_SERIAL_NONE_VALUE) return;
  if (value.startsWith(TARGET_SERIAL_PREFIX)) {
    sheetKind = "serial";
    syncSheetKind();
    chooseDetectedPort(decodeURIComponent(value.slice(TARGET_SERIAL_PREFIX.length)));
  } else if (value === TARGET_SERIAL_MANUAL_VALUE) {
    sheetKind = "serial";
    syncSheetKind();
    enterManualPortMode();
  } else if (value.startsWith(TARGET_SHELL_PREFIX)) {
    sheetKind = "shell";
    const shell = $("sheetShell") as HTMLSelectElement;
    shell.value = decodeURIComponent(value.slice(TARGET_SHELL_PREFIX.length));
    syncSheetKind();
    syncShellCustomFields();
    syncEnhancedSelect(shell);
  } else if (value === TARGET_SHELL_CUSTOM_VALUE) {
    sheetKind = "shell";
    const shell = $("sheetShell") as HTMLSelectElement;
    shell.value = SHELL_CUSTOM_VALUE;
    syncSheetKind();
    syncShellCustomFields();
    syncEnhancedSelect(shell);
    const input = $("sheetShellCustom") as HTMLInputElement;
    if (!input.value.trim()) {
      input.focus();
      input.select();
    }
  }
  syncEnhancedSelect($("sheetTargetSelect") as HTMLSelectElement);
}

function normalizeDataBits(raw: unknown): 5 | 6 | 7 | 8 {
  const n = typeof raw === "number" ? raw : Number(raw);
  return n === 5 || n === 6 || n === 7 || n === 8 ? n : DEFAULT_DATA_BITS;
}

function normalizeStopBits(raw: unknown): 1 | 2 {
  const n = typeof raw === "number" ? raw : Number(raw);
  return n === 2 ? 2 : DEFAULT_STOP_BITS;
}

function normalizeParity(raw: unknown): SerialParity {
  return raw === "even" || raw === "odd" || raw === "mark" || raw === "space" ? raw : DEFAULT_PARITY;
}

function readSerialParams(): { dataBits: 5 | 6 | 7 | 8; stopBits: 1 | 2; parity: SerialParity; rtscts: boolean } {
  return {
    dataBits: normalizeDataBits(($("sheetDataBits") as HTMLSelectElement).value),
    stopBits: normalizeStopBits(($("sheetStopBits") as HTMLSelectElement).value),
    parity: normalizeParity(($("sheetParity") as HTMLSelectElement).value),
    rtscts: ($("sheetRtscts") as HTMLSelectElement).value === "true",
  };
}

/** 拆分自定义终端参数输入：支持空白分隔、单/双引号包住含空格参数（Windows 反斜杠按字面保留）。 */
function parseShellArgs(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let token = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      token = true;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && (text[i + 1] === '"' || text[i + 1] === "\\")) {
        cur += text[i + 1];
        i += 1;
      } else cur += ch;
      token = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      token = true;
    } else if (/\s/.test(ch)) {
      if (token) {
        out.push(cur);
        cur = "";
        token = false;
      }
    } else {
      cur += ch;
      token = true;
    }
  }
  if (quote) throw new Error("启动参数引号未闭合");
  if (token) out.push(cur);
  return out;
}

/** 回填已保存的参数数组；含空格/引号时加引号，保证再次解析得到同一数组。 */
function formatShellArgs(args: string[]): string {
  return args
    .map((arg) => {
      if (arg === "") return '""';
      if (!/[\s"']/.test(arg)) return arg;
      if (!/"/.test(arg)) {
        const escaped = arg.replace(/\\+$/, (m) => m + m);
        return `"${escaped}"`;
      }
      const escaped = arg.replace(/"/g, '\\"').replace(/\\+$/, (m) => m + m);
      return `"${escaped}"`;
    })
    .join(" ");
}

const SESSION_ICON_TERMINAL =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="m8 9.5 3 2.5-3 2.5M13.5 14.5h3"/></svg>';
const SESSION_ICON_SERIAL =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3.5v4M16 3.5v4M6.5 7.5h11v3.5a5.5 5.5 0 0 1-11 0V7.5ZM12 16.5v4"/></svg>';

/** 终端程序通过 OSC 0/2 设置的实时窗口标题（按会话 id 保存）。 */
const terminalTitles = new Map<string, string>();
/** 同一终端程序的真实图标只向桌面主进程请求一次；null 也缓存，避免失败项反复读取磁盘。 */
const terminalIconRequests = new Map<string, Promise<string | null>>();

function shellDisplayLabel(shell: NonNullable<SessionInfo["shell"]>): string {
  if (shell.kind === "powershell") return "Windows PowerShell";
  if (shell.kind === "pwsh") return "PowerShell 7";
  if (shell.kind === "cmd") return "命令提示符";
  if (shell.kind === "bash") return "Bash";
  if (shell.kind === "wsl") return shell.distribution ? `WSL · ${shell.distribution}` : "WSL";
  if (shell.kind === "sh") return "sh";
  if (shell.kind === "zsh") return "zsh";
  const base = shell.command.replace(/\\/g, "/").split("/").pop()?.replace(/\.exe$/i, "") ?? "";
  return base || "终端";
}

/** 侧栏主标题优先显示自定义名称；未命名终端使用更易读的程序名，完整启动标识仍保留在工具提示中。 */
function sessionRowLabel(s: SessionInfo): string {
  const custom = s.name?.trim();
  if (custom) return custom;
  if (s.kind === "shell" && s.shell) return shellDisplayLabel(s.shell);
  return sessionLabel(s);
}

/** 清理终端程序通过 OSC 0/2 设置的窗口标题：去掉控制字符、压缩空白并限制长度。 */
function cleanTerminalTitle(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

/** 终端卡片标题：终端程序返回的窗口标题优先显示，会话自定义名称与类型排在其后。 */
function tabTitleFor(s: SessionInfo): string {
  const winTitle = terminalTitles.get(s.id);
  const base = sessionLabel(s);
  return winTitle ? `${winTitle} · ${base}` : base;
}

/** 组合窗口标题同样以前置的会话返回标题为准；侧栏视觉仍保持第一行自定义名称、第二行返回标题。 */
function sessionRowTitleFor(s: SessionInfo): string {
  const winTitle = terminalTitles.get(s.id);
  const base = sessionRowLabel(s);
  return winTitle ? `${winTitle} · ${base}` : base;
}

/** 侧栏第一行始终是自定义名称（未命名时回退会话标识），第二行单独承载终端返回的实时窗口标题。 */
function syncSessionRowText(row: HTMLElement, s: SessionInfo): void {
  const name = row.querySelector<HTMLElement>(".session-name");
  if (name) name.textContent = sessionRowLabel(s);
  const windowTitle = terminalTitles.get(s.id) ?? "";
  const subtitle = row.querySelector<HTMLElement>(".session-window-title");
  if (subtitle) {
    subtitle.textContent = windowTitle;
    subtitle.hidden = !windowTitle;
  }
  row.classList.toggle("has-window-title", Boolean(windowTitle));
  row.title = `${sessionRowTitleFor(s)} · ${sessionStateLabel(s.state, s.kind)}${s.params?.elevated === true ? " · 管理员" : ""}`;
}

function requestSessionProgramIcon(shell: NonNullable<SessionInfo["shell"]>): Promise<string | null> {
  const bridge = desktopBridge?.getTerminalIcon;
  if (!bridge) return Promise.resolve(null);
  const key = `${shell.kind}|${shell.distribution ?? ""}|${shell.command}`;
  const cached = terminalIconRequests.get(key);
  if (cached) return cached;
  const pending = bridge.call(desktopBridge, {
    kind: shell.kind,
    command: shell.command,
    ...(shell.distribution ? { distribution: shell.distribution } : {}),
  }).catch(() => null);
  terminalIconRequests.set(key, pending);
  return pending;
}

function shellCandidateIdentity(s: ShellInfo): NonNullable<SessionInfo["shell"]> {
  const name = s.name.toLowerCase();
  const base = s.command.replace(/\\/g, "/").split("/").pop()?.toLowerCase().replace(/\.exe$/, "") ?? "";
  const known = new Set(["powershell", "pwsh", "cmd", "bash", "wsl", "sh", "zsh"]);
  const kind = known.has(name) ? name : known.has(base) ? base : "custom";
  return { kind, command: s.command };
}

/** 给会话目标下拉的终端选项异步补真实程序图标；读取失败时保留内置终端图标。 */
function attachShellOptionIcon(option: HTMLOptionElement, shell: ShellInfo): void {
  option.dataset.iconKind = "terminal";
  void requestSessionProgramIcon(shellCandidateIdentity(shell)).then((url) => {
    if (!url || !option.isConnected) return;
    option.dataset.icon = url;
    const select = option.parentElement;
    if (select instanceof HTMLSelectElement && customSelects.has(select)) syncEnhancedSelect(select);
  });
}

/** 有本机真实图标时替换预置 SVG；程序无法识别、读取失败或浏览器模式都保留预置图标。 */
function applySessionProgramIcon(row: HTMLElement, icon: HTMLElement, s: SessionInfo): void {
  icon.innerHTML = s.kind === "serial" ? SESSION_ICON_SERIAL : SESSION_ICON_TERMINAL;
  icon.dataset.iconSource = "preset";
  icon.dataset.shellKind = s.kind === "serial" ? "serial" : s.shell?.kind ?? "terminal";
  if (s.kind !== "shell" || !s.shell) return;
  void requestSessionProgramIcon(s.shell).then((url) => {
    if (!row.isConnected || !url || !url.startsWith("data:image/")) return;
    const image = document.createElement("img");
    image.src = url;
    image.alt = "";
    image.draggable = false;
    icon.replaceChildren(image);
    icon.dataset.iconSource = "program";
  });
}

/** 当前活动会话的名称 + 实时窗口标题，用于浏览器标签与桌面原生窗口标题。 */
function activeWindowTitleSuffix(): string {
  if (!activeId) return "";
  const session = lastSessions.find((item) => item.id === activeId);
  if (session) return sessionRowTitleFor(session);
  return terminalTitles.get(activeId) ?? "";
}

function syncWindowTitle(): void {
  const suffix = activeWindowTitleSuffix();
  if (desktopBridge?.setWindowTitle) {
    desktopBridge.setWindowTitle(suffix);
    return;
  }
  document.title = suffix ? `CLI Server · ${suffix}` : "CLI Server";
}

/** 更新一个会话的实时窗口标题，并同步终端卡片标题、侧栏行标题与窗口标题。 */
function applyTerminalTitle(rec: TabRecord, rawTitle: string): void {
  const title = cleanTerminalTitle(rawTitle);
  const previous = terminalTitles.get(rec.id) ?? "";
  if (title === previous) return;
  if (title) terminalTitles.set(rec.id, title);
  else terminalTitles.delete(rec.id);
  const session =
    lastSessions.find((item) => item.id === rec.id) ??
    ({ id: rec.id, kind: rec.kind, name: null, state: "running", head: 0, next: 0 } as SessionInfo);
  const titleEl = rec.tab.querySelector<HTMLElement>(".term-title");
  if (titleEl) {
    const text = tabTitleFor(session);
    titleEl.textContent = text;
    titleEl.title = text;
  }
  const row = Array.from(document.querySelectorAll<HTMLLIElement>("#sessionList li")).find((li) => li.dataset.id === rec.id);
  if (row) syncSessionRowText(row, session);
  if (activeId === rec.id) syncWindowTitle();
}

/** 读取本机保存的会话卡片顺序；存储不可用或数据损坏时回退后端顺序。 */
function loadSessionOrder(): string[] {
  try {
    return parseSessionOrder(localStorage.getItem(STORAGE_SESSION_ORDER));
  } catch {
    return [];
  }
}

/** 保存当前会话卡片顺序；存储不可用时仅本次页面生效。 */
function persistSessionOrder(ids: string[]): void {
  try {
    localStorage.setItem(STORAGE_SESSION_ORDER, JSON.stringify(ids));
  } catch {
    /* 存不住时只在本次页面会话内生效 */
  }
}

async function refreshSessions(): Promise<void> {
  const { sessions: storedSessions } = (await api("/api/v1/sessions")) as { sessions: SessionInfo[] };
  const sessions = applySessionOrder(storedSessions, loadSessionOrder());
  lastSessions = sessions;
  const ul = $("sessionList");
  ul.innerHTML = "";
  for (const s of sessions) {
    const li = document.createElement("li");
    li.dataset.id = s.id;
    if (s.params?.elevated === true) li.dataset.elevated = "true";
    if (outputBlinkTimers.has(s.id)) li.dataset.output = "1";
    if (s.id === activeId && !hasActiveWindow()) li.classList.add("active");

    const icon = document.createElement("span");
    icon.className = "session-icon";
    icon.setAttribute("aria-hidden", "true");

    const label = document.createElement("span");
    label.className = "session-label";
    const name = document.createElement("span");
    name.className = "session-name";
    name.textContent = sessionRowLabel(s);
    const windowTitle = document.createElement("span");
    windowTitle.className = "session-window-title";
    windowTitle.hidden = true;
    label.append(name, windowTitle);

    const state = document.createElement("span");
    state.className = "state";
    state.textContent = sessionStateLabel(s.state, s.kind);
    li.dataset.state = s.state;

    const gear = document.createElement("button");
    gear.type = "button";
    gear.className = "gear";
    gear.title = "会话设置";
    gear.setAttribute("aria-label", `设置会话 ${sessionLabel(s)}`);
    gear.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h9M17 17h3"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="15" cy="17" r="2"/></svg>';
    gear.disabled = role === "viewer";
    gear.onclick = (ev) => {
      ev.stopPropagation();
      void openSheet("edit", s);
    };

    const close = document.createElement("button");
    close.type = "button";
    close.className = "close";
    // 用线宽统一的 SVG 而非字体里的 ×，避免不同系统字体下字形重心偏移
    close.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    close.title = "关闭会话并释放设备";
    close.setAttribute("aria-label", `关闭会话 ${sessionLabel(s)}`);
    close.onclick = (ev) => {
      ev.stopPropagation();
      void closeSession(s.id);
    };

    li.append(icon, label, state, gear, close);
    li.onclick = () => openTab(s);
    // 行本身可聚焦：Tab 进列表，上下键在会话间移动，回车打开
    li.tabIndex = 0;
    li.onkeydown = (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        openTab(s);
        return;
      }
      if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
      ev.preventDefault();
      const items = Array.from(ul.querySelectorAll<HTMLLIElement>("li"));
      items[items.indexOf(li) + (ev.key === "ArrowDown" ? 1 : -1)]?.focus();
    };
    ul.appendChild(li);
    syncSessionRowText(li, s);
    applySessionProgramIcon(li, icon, s);
  }
  if (mcpSessionId) setMcpDialogTitle(mcpSessionId);
  refreshWindowSidebar();
  updateAsideFades();
  syncWindowTitle();
}

/**
 * 左侧会话卡片拖拽排序：鼠标/触控笔按住卡片上下拖动调整顺序，松手后保存到 localStorage。
 * 拖动中的卡片浮起跟随指针，其余卡片通过 transform 过渡平滑让位，松手后全部平滑落位。
 * 触摸设备不接管 pointerdown，保留侧栏列表的原生上下滚动。
 */
function initSessionDragSorting(): void {
  const ul = $("sessionList");
  interface SessionDrag {
    li: HTMLLIElement;
    pointerId: number;
    startX: number;
    startY: number;
    active: boolean;
    items: HTMLLIElement[];
    originalIndex: number;
    targetIndex: number;
    grabOffsetY: number;
    offsets: Map<HTMLLIElement, number>;
  }
  let drag: SessionDrag | null = null;
  let suppressClick = false;
  const reducedMotion = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;

  /** 会话行的静态布局顶部（不受让位 transform 影响）。 */
  function layoutTop(item: HTMLElement): number {
    return ul.getBoundingClientRect().top + item.offsetTop;
  }

  /** 按目标槽位给其它会话行设置让位位移，由 CSS transition 平滑过渡。 */
  function applyLiftOffsets(state: SessionDrag): void {
    const { li, items, originalIndex, targetIndex, offsets } = state;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || item === li) continue;
      let offset = 0;
      if (targetIndex > originalIndex && i > originalIndex && i <= targetIndex) {
        const prev = items[i - 1];
        if (prev) offset = prev.offsetTop - item.offsetTop;
      } else if (targetIndex < originalIndex && i >= targetIndex && i < originalIndex) {
        const next = items[i + 1];
        if (next) offset = next.offsetTop - item.offsetTop;
      }
      if (offsets.get(item) === offset) continue;
      offsets.set(item, offset);
      item.style.transform = offset === 0 ? "" : `translate3d(0, ${offset}px, 0)`;
    }
  }

  function activateDrag(state: SessionDrag): void {
    const { li } = state;
    const items = Array.from(ul.querySelectorAll<HTMLLIElement>("li[data-id]"));
    state.items = items;
    state.originalIndex = items.indexOf(li);
    state.targetIndex = state.originalIndex;
    state.grabOffsetY = state.startY - layoutTop(li);
    state.offsets = new Map();
    li.classList.add("dragging");
    document.body.classList.add("session-sort-dragging");
  }

  function updateDrag(ev: PointerEvent): void {
    if (!drag) return;
    const state = drag;
    const { li, items } = state;
    if (!ul.contains(li)) return;
    // 卡片跟随指针移动；使用静态布局位置计算，避免其它卡片的让位动画互相干扰
    const translateY = ev.clientY - state.grabOffsetY - layoutTop(li);
    li.style.transform = `translate3d(0, ${translateY}px, 0)`;
    const ulTop = ul.getBoundingClientRect().top;
    let target = 0;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || item === li) continue;
      const mid = ulTop + item.offsetTop + item.offsetHeight / 2;
      if (ev.clientY > mid) target += 1;
      else break;
    }
    state.targetIndex = Math.max(0, Math.min(target, items.length - 1));
    applyLiftOffsets(state);
  }

  function onPointerMove(ev: PointerEvent): void {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    if (!drag.active) {
      if (Math.hypot(ev.clientX - drag.startX, ev.clientY - drag.startY) < 6) return;
      drag.active = true;
      activateDrag(drag);
    }
    ev.preventDefault();
    updateDrag(ev);
  }

  function finishDrag(): void {
    if (!drag) return;
    const current = drag;
    drag = null;
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerUp);
    window.removeEventListener("blur", finishDrag);
    if (!current.active) return;
    document.body.classList.remove("session-sort-dragging");
    const li = current.li;
    const items = current.items;
    const wasInList = li.parentElement === ul && items.length > 0 && ul.contains(li);
    if (!wasInList) {
      li.classList.remove("dragging");
      li.style.transform = "";
      for (const el of items) el.style.transform = "";
      return;
    }
    // 记录松手瞬间所有卡片的视觉位置（其它卡片可能正处在让位过渡中），用于统一 FLIP 落位
    const fromRects = new Map<HTMLLIElement, DOMRect>();
    for (const el of items) fromRects.set(el, el.getBoundingClientRect());
    li.classList.remove("dragging");
    const ordered = items.filter((el) => el !== li);
    const target = Math.max(0, Math.min(current.targetIndex, ordered.length));
    const before = ordered[target] ?? null;
    // 落位瞬间禁用过渡：DOM 重排与清除内联 transform 在同一帧完成，避免交接时二次滑动
    ul.classList.add("session-sort-settle");
    if (before) ul.insertBefore(li, before);
    else ul.appendChild(li);
    for (const el of items) el.style.transform = "";
    void ul.offsetHeight;
    ul.classList.remove("session-sort-settle");
    if (!reducedMotion?.matches) {
      for (const el of items) {
        const from = fromRects.get(el);
        if (!from || typeof el.animate !== "function") continue;
        const to = el.getBoundingClientRect();
        const dx = from.left - to.left;
        const dy = from.top - to.top;
        if (Math.abs(dx) <= 0.5 && Math.abs(dy) <= 0.5) continue;
        el.animate(
          [
            { transform: `translate3d(${dx}px, ${dy}px, 0)` },
            { transform: "translate3d(0, 0, 0)" },
          ],
          { duration: 180, easing: "cubic-bezier(0.2, 0, 0, 1)" },
        );
      }
    }
    suppressClick = true;
    window.setTimeout(() => {
      suppressClick = false;
    }, 0);
    const ids = Array.from(ul.querySelectorAll<HTMLLIElement>("li[data-id]"))
      .map((el) => el.dataset.id)
      .filter((id): id is string => Boolean(id));
    persistSessionOrder(ids);
    lastSessions = applySessionOrder(lastSessions, ids);
  }

  function onPointerUp(ev: PointerEvent): void {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    finishDrag();
  }

  ul.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 || ev.isPrimary === false) return;
    // 触摸设备保留列表原生上下滚动；仅鼠标/触控笔拖动卡片排序。
    if (ev.pointerType === "touch") return;
    const target = ev.target instanceof Element ? ev.target : null;
    if (!target || target.closest("button")) return;
    const li = target.closest<HTMLLIElement>("li[data-id]");
    if (!li || !ul.contains(li)) return;
    if (drag) finishDrag();
    drag = {
      li,
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      active: false,
      items: [],
      originalIndex: -1,
      targetIndex: -1,
      grabOffsetY: 0,
      offsets: new Map(),
    };
    window.addEventListener("pointermove", onPointerMove, { passive: false });
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    window.addEventListener("blur", finishDrag);
  });

  ul.addEventListener(
    "click",
    (ev) => {
      if (!suppressClick) return;
      suppressClick = false;
      ev.preventDefault();
      ev.stopPropagation();
    },
    true,
  );
}

/**
 * 侧栏能滚的那一端才渐隐：用滚动边缘效果替代硬分隔线。
 * 列表刷新、窗口缩放、登录后各调一次即可，不需要观察器。
 */
function updateAsideFades(): void {
  const el = document.querySelector("aside");
  if (!el) return;
  const scrollable = el.scrollHeight - el.clientHeight;
  el.classList.toggle("fade-top", el.scrollTop > 2);
  el.classList.toggle("fade-bottom", scrollable - el.scrollTop > 2);
}

interface TabRecord {
  id: string;
  kind: SessionInfo["kind"];
  term: Terminal;
  fit: FitAddon;
  /** 终端可用区域（.term-body）尺寸变化观察器；销毁标签时必须 disconnect */
  resizeObserver: ResizeObserver | null;
  ws: WebSocket | null;
  reconnectTimer: number | null;
  reconnectAttempt: number;
  resetOnNextInit: boolean;
  tab: HTMLElement;
  status: HTMLElement;
  /** 会话连接状态徽标及断线/重连详情（顶部标题栏，由服务端 state/sys 消息实时更新） */
  connState: string;
  connBadge: HTMLElement;
  connDetail: HTMLElement;
  linkReason: string;
  linkAttempt: number;
  linkDelayMs: number;
  buttons: {
    reconnect: HTMLButtonElement;
    export: HTMLButtonElement;
    save: HTMLButtonElement;
    mcp: HTMLButtonElement;
  };
  saving: LiveSaveSession | null;
  statusTimer: number | null;
  search: TerminalSearchState;
  /** 释放这个终端选区菜单的 DOM/xterm 监听；销毁标签时必须调用 */
  disposeSelectionUi: () => void;
  /** 释放终端窗口标题（OSC 0/2）监听；销毁标签时必须调用 */
  disposeTitleUi: () => void;
  /** 释放终端触摸滑动滚动监听；销毁标签时必须调用 */
  disposeTouchScroll: () => void;
  /** 剪贴板兜底临时移走焦点时，屏蔽 xterm 的焦点上报（ESC[O / ESC[I），复制不向 PTY 发数据 */
  suppressFocusReports: boolean;
  /** 不可见时先把输出攒在这里，切回来再一次性写进终端（按需渲染） */
  pending: Uint8Array[];
  pendingBytes: number;
}

const terminals = new Map<string, TabRecord>();
const utf8 = new TextEncoder();
/** 单标签缓冲上限：攒满先刷给终端（终端自己按 5000 行滚动窗口裁剪），内存有界 */
const PENDING_FLUSH_BYTES = 512 * 1024;

/** 记住当前打开的终端标签与活动标签，桌面端/浏览器刷新或重启后自动恢复。 */
function saveOpenTabs(): void {
  try {
    const ids = Array.from(terminals.keys());
    if (ids.length === 0) {
      localStorage.removeItem(STORAGE_OPEN_TABS);
      localStorage.removeItem(STORAGE_ACTIVE_TAB);
      return;
    }
    localStorage.setItem(STORAGE_OPEN_TABS, JSON.stringify(ids));
    if (activeId && terminals.has(activeId)) localStorage.setItem(STORAGE_ACTIVE_TAB, activeId);
    else localStorage.removeItem(STORAGE_ACTIVE_TAB);
  } catch {
    /* 存不住时仅在本次页面会话内生效 */
  }
}

let openTabsRestored = false;

/** 登录并拿到会话列表后恢复上次打开的终端标签；已不存在/已关闭的会话自动忽略。 */
function restoreOpenTabs(): void {
  if (openTabsRestored) return;
  openTabsRestored = true;
  let ids: string[] = [];
  let active: string | null = null;
  try {
    const raw = localStorage.getItem(STORAGE_OPEN_TABS);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) ids = parsed.filter((value): value is string => typeof value === "string");
    }
    active = localStorage.getItem(STORAGE_ACTIVE_TAB);
  } catch {
    ids = [];
    active = null;
  }
  if (ids.length === 0) return;
  const existing = ids.filter((id) => lastSessions.some((session) => session.id === id));
  if (existing.length === 0) {
    saveOpenTabs();
    return;
  }
  const wanted = active && existing.includes(active) ? active : existing[0];
  for (const id of existing) {
    const session = lastSessions.find((item) => item.id === id);
    if (session) openTab(session);
  }
  const focusSession = lastSessions.find((item) => item.id === wanted);
  if (focusSession) openTab(focusSession);
  saveOpenTabs();
}

// 没手动选过外观时继续跟随系统；选过就以用户为准
lightScheme.addEventListener("change", () => {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(STORAGE_THEME);
  } catch {
    /* 拿不到存储时按「未选择」处理 */
  }
  if (!stored) applyTheme(lightScheme.matches ? "light" : "dark");
});

// 只调整当前可见的那个终端，隐藏的标签页量出来是 0
window.addEventListener("resize", () => {
  for (const rec of terminals.values()) if (rec.tab.classList.contains("active")) rec.fit.fit();
});

function sessionLabel(s: SessionInfo): string {
  const kind = s.kind === "serial" ? "串口" : "终端";
  const target = s.params?.path ?? s.id;
  const baud = s.kind === "serial" && s.params?.baudRate ? ` @${s.params.baudRate}` : "";
  return `${kind} ${target}${baud}${s.name ? ` · ${s.name}` : ""}`;
}

function sessionStateLabel(state: string, kind: string): string {
  switch (state) {
    case "running":
      return kind === "serial" ? "已连接" : "运行中";
    case "starting":
      return "启动中";
    case "reconnecting":
      return kind === "serial" ? "已断开 · 重连中" : "重连中";
    case "failed":
      return kind === "serial" ? "已断开" : "启动失败";
    case "closed":
      return "已关闭";
    default:
      return state || "未知";
  }
}

function renderTabConnectionState(rec: TabRecord): void {
  const label = sessionStateLabel(rec.connState, rec.kind);
  rec.connBadge.textContent = label;
  rec.connBadge.dataset.state = rec.connState;
  const parts: string[] = [];
  if (rec.connState !== "running" && rec.connState !== "closed" && rec.linkReason) parts.push(rec.linkReason);
  if (rec.connState === "reconnecting" && rec.linkAttempt > 0) {
    const delay = rec.linkDelayMs >= 1000 ? `${(rec.linkDelayMs / 1000).toFixed(1)} 秒` : `${rec.linkDelayMs} ms`;
    parts.push(`第 ${rec.linkAttempt} 次重试${rec.linkDelayMs > 0 ? `，${delay} 后` : ""}`);
  }
  const detail = parts.join(" · ");
  rec.connDetail.textContent = detail;
  rec.connDetail.title = detail;
  rec.connBadge.title = detail ? `${label}：${detail}` : label;
}

function updateSidebarSessionState(id: string, state: string, kind: string): void {
  const row = Array.from(document.querySelectorAll<HTMLLIElement>("#sessionList li")).find((li) => li.dataset.id === id);
  if (!row) return;
  const label = sessionStateLabel(state, kind);
  row.dataset.state = state;
  const stateEl = row.querySelector<HTMLElement>(".state");
  if (stateEl) stateEl.textContent = label;
  const session = lastSessions.find((item) => item.id === id);
  if (session) syncSessionRowText(row, session);
}

function applyTabConnectionState(rec: TabRecord, state: string): void {
  if (!state) return;
  if (rec.connState !== state) {
    rec.connState = state;
    if (state === "running" || state === "closed") {
      rec.linkReason = "";
      rec.linkAttempt = 0;
      rec.linkDelayMs = 0;
    }
    const known = lastSessions.find((item) => item.id === rec.id);
    if (known) known.state = state;
    updateSidebarSessionState(rec.id, state, rec.kind);
  }
  renderTabConnectionState(rec);
}

function handleLinkSysEvent(rec: TabRecord, dataB64: string): void {
  let parsed: { event?: unknown; detail?: { message?: unknown; attempt?: unknown; delayMs?: unknown } };
  try {
    parsed = JSON.parse(new TextDecoder().decode(b64ToBytes(dataB64))) as typeof parsed;
  } catch {
    return;
  }
  if (!parsed || typeof parsed.event !== "string") return;
  if (parsed.event === "disconnected") {
    rec.linkReason = typeof parsed.detail?.message === "string" ? parsed.detail.message : "";
    rec.linkAttempt = 0;
    rec.linkDelayMs = 0;
  } else if (parsed.event === "reconnecting") {
    rec.linkAttempt = typeof parsed.detail?.attempt === "number" ? parsed.detail.attempt : 0;
    rec.linkDelayMs = typeof parsed.detail?.delayMs === "number" ? parsed.detail.delayMs : 0;
  } else if (parsed.event === "connected" || parsed.event === "reconnect") {
    rec.linkReason = "";
    rec.linkAttempt = 0;
    rec.linkDelayMs = 0;
  } else if (parsed.event === "restore_failed") {
    rec.linkReason = typeof parsed.detail?.message === "string" ? parsed.detail.message : "";
  } else {
    return;
  }
  renderTabConnectionState(rec);
}

function logFileName(id: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `ttyhub-${id}-${stamp}.log`;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function savePickerOptions(id: string): SaveFilePickerOptions {
  return {
    suggestedName: logFileName(id),
    types: [{ description: "文本日志", accept: { "text/plain": [".log", ".txt"] } }],
  };
}

/** 只有 localhost / HTTPS 才允许「选路径并持续写文件」 */
function canPickFile(): boolean {
  return typeof window.showSaveFilePicker === "function";
}

function setBarStatus(rec: TabRecord, text: string, kind: "info" | "ok" | "err" = "info", clearMs = 0): void {
  if (rec.statusTimer !== null) {
    clearTimeout(rec.statusTimer);
    rec.statusTimer = null;
  }
  rec.status.textContent = text;
  if (kind === "info") delete rec.status.dataset.kind;
  else rec.status.dataset.kind = kind;
  if (clearMs > 0) {
    rec.statusTimer = window.setTimeout(() => {
      rec.statusTimer = null;
      rec.status.textContent = "";
      delete rec.status.dataset.kind;
    }, clearMs);
  }
}

function sendWs(rec: TabRecord, message: unknown): void {
  if ((message as { type?: string } | null)?.type === "resize" && !canWriteTerminal()) return;
  if (rec.ws && rec.ws.readyState === WebSocket.OPEN) rec.ws.send(JSON.stringify(message));
}

/* ---------------------------------------------------------------- 终端选区浮动菜单 */

type TerminalMenuAction = "copy" | "paste" | "cut" | "select-all" | "search";

interface TerminalSearchMatch {
  row: number;
  col: number;
  length: number;
}

interface TerminalSearchState {
  bar: HTMLDivElement;
  input: HTMLInputElement;
  count: HTMLSpanElement;
  prev: HTMLButtonElement;
  next: HTMLButtonElement;
  close: HTMLButtonElement;
  matches: TerminalSearchMatch[];
  index: number;
  query: string;
}

/** 当前菜单归属的终端；null 表示菜单未打开。动作只认这份引用，不读 activeId */
let selectionMenuOwner: TabRecord | null = null;
/** 弹出菜单时的选区原文（含纯空格/制表符）；选区被清空或内容变化即视为失效 */
let selectionMenuText = "";
/** 这些按键在 xterm 中会滚动视口或移动选区；用户按下时收起菜单，不把输出自动滚动混进来 */
const TERMINAL_SCROLL_KEYS = new Set(["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

function terminalAlive(rec: TabRecord): boolean {
  return terminals.get(rec.id) === rec;
}

/** 只有 operator / agent 可写；viewer（以及任何未知角色）只能复制 */
function canWriteTerminal(): boolean {
  return role === "operator" || role === "agent";
}

function hideSelectionMenu(): void {
  const menu = document.getElementById("termSelectionMenu") as HTMLDivElement | null;
  if (menu) {
    menu.hidden = true;
    menu.removeAttribute("data-session");
    menu.style.left = "";
    menu.style.top = "";
  }
  selectionMenuOwner = null;
  selectionMenuText = "";
}

/** fixed 菜单按视口夹紧：默认在指针右下，放不下就翻到左侧/上方，最后再兜底夹进视口 */
function positionSelectionMenu(menu: HTMLElement, clientX: number, clientY: number): void {
  const margin = 4;
  const offsetX = 4;
  const offsetY = 6;
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let x = clientX + offsetX;
  let y = clientY + offsetY;
  if (x + width > vw - margin) x = clientX - width - offsetX;
  if (y + height > vh - margin) y = clientY - height - offsetY;
  const maxX = Math.max(margin, vw - width - margin);
  const maxY = Math.max(margin, vh - height - margin);
  x = Math.min(Math.max(margin, x), maxX);
  y = Math.min(Math.max(margin, y), maxY);
  menu.style.left = `${Math.round(x)}px`;
  menu.style.top = `${Math.round(y)}px`;
}

function showSelectionMenu(rec: TabRecord, clientX: number, clientY: number): void {
  if (!terminalAlive(rec) || !rec.tab.classList.contains("active")) return;
  const menu = $("termSelectionMenu");
  const copy = $("termMenuCopy") as HTMLButtonElement;
  const paste = $("termMenuPaste") as HTMLButtonElement;
  const cut = $("termMenuCut") as HTMLButtonElement;
  const writable = canWriteTerminal();
  const selectionText = rec.term.getSelection();
  const hasSelection = selectionText.length > 0;

  // 左键拖选后弹出时必有选区；右键可直接打开，此时没有选区就把复制/剪切置灰，仍可粘贴或全选。
  copy.disabled = !hasSelection;
  copy.setAttribute("aria-disabled", String(!hasSelection));
  copy.title = hasSelection ? "复制选中的文本" : "没有选中的文本，可先全选或拖选";
  paste.disabled = !writable;
  paste.setAttribute("aria-disabled", String(!writable));
  paste.title = writable ? "粘贴剪贴板内容到这个终端（等同 Ctrl+V）" : "只读会话不能粘贴";
  cut.disabled = !writable || !hasSelection;
  cut.setAttribute("aria-disabled", String(!writable || !hasSelection));
  cut.title = !writable ? "只读会话不能剪切" : hasSelection ? "复制并清除选区（不会删除终端里的内容）" : "没有选中的文本";

  selectionMenuOwner = rec;
  selectionMenuText = selectionText;
  menu.dataset.session = rec.id;
  menu.hidden = false;
  // 先放到左上角量尺寸，再同步定到指针附近，浏览器不会画出中间位置
  menu.style.left = "0px";
  menu.style.top = "0px";
  positionSelectionMenu(menu, clientX, clientY);
}

/** 仅当会话仍是当前可见标签时归还焦点，避免异步剪贴板操作把焦点抢回旧标签 */
function refocusTerminal(rec: TabRecord): void {
  if (terminalAlive(rec) && rec.tab.classList.contains("active")) rec.term.focus();
}

async function copySelectionFor(rec: TabRecord, cut: boolean): Promise<void> {
  if (!terminalAlive(rec)) return;
  const text = rec.term.getSelection();
  if (!text) {
    setBarStatus(rec, cut ? "剪切失败：没有选中的文本" : "没有可复制的选中文本", "err", 3200);
    refocusTerminal(rec);
    return;
  }
  // 只有走隐藏 textarea 兜底时才需要临时屏蔽焦点上报；优先 Clipboard API 时完全不碰焦点
  const ok = await copyText(text, {
    onFallbackStart: () => {
      rec.suppressFocusReports = true;
    },
    onFallbackEnd: () => {
      rec.suppressFocusReports = false;
    },
  });
  if (!terminalAlive(rec)) return;
  if (ok) {
    if (cut) {
      // 终端输出历史是 PTY 的只读镜像：剪切 = 复制成功后只清本地选区，不向 PTY 发任何字节
      rec.term.clearSelection();
      setBarStatus(rec, "已复制并清除选区", "ok", 2600);
    } else {
      setBarStatus(rec, "已复制选中文本", "ok", 2200);
    }
  } else {
    // 复制失败：保留选区（剪切也不清），给出明确错误反馈
    setBarStatus(rec, cut ? "剪切失败：无法写入剪贴板，选区已保留" : "复制失败：无法写入剪贴板", "err", 5000);
  }
  refocusTerminal(rec);
}

async function pasteClipboardInto(rec: TabRecord): Promise<void> {
  if (!terminalAlive(rec)) return;
  if (!canWriteTerminal()) {
    setBarStatus(rec, "只读会话不能粘贴", "err", 4000);
    refocusTerminal(rec);
    return;
  }
  const feedback = (text: string, kind: "info" | "ok" | "err", clearMs: number) => {
    if (terminalAlive(rec)) setBarStatus(rec, text, kind, clearMs);
  };
  let clipboard: Clipboard | undefined;
  try {
    clipboard = navigator.clipboard as Clipboard | undefined;
  } catch {
    clipboard = undefined;
  }
  if (!clipboard || typeof clipboard.readText !== "function") {
    feedback("当前页面无法读取剪贴板，请用 Ctrl+V 粘贴", "err", 5200);
    refocusTerminal(rec);
    return;
  }
  let text: string;
  try {
    text = await clipboard.readText();
  } catch {
    // 读取被拒绝/失败：不写入任何内容，更不能把旧剪贴板或旧选区当成成功
    feedback("读取剪贴板被拒绝，请用 Ctrl+V 粘贴", "err", 5200);
    refocusTerminal(rec);
    return;
  }
  if (!terminalAlive(rec)) return;
  if (typeof text !== "string" || text.length === 0) {
    feedback("剪贴板为空，没有可粘贴的内容", "err", 4200);
    refocusTerminal(rec);
    return;
  }
  // 没有可用输入通道时不要假装粘贴成功：xterm onData -> sendWs 需要 OPEN 的连接
  if (!rec.ws || rec.ws.readyState !== WebSocket.OPEN) {
    feedback("终端连接已断开，无法粘贴", "err", 4500);
    refocusTerminal(rec);
    return;
  }
  // 走 xterm 的 paste 流程：保留换行归一化、bracketed paste 与 onData -> 服务端权限校验
  rec.term.paste(text);
  feedback("已粘贴剪贴板内容", "ok", 2200);
  refocusTerminal(rec);
}
async function runSelectionMenuAction(action: TerminalMenuAction, owner: TabRecord): Promise<void> {
  if (!terminalAlive(owner)) return;
  if (action === "copy") return copySelectionFor(owner, false);
  if (action === "cut") return copySelectionFor(owner, true);
  if (action === "paste") return pasteClipboardInto(owner);
  if (action === "search") {
    openTerminalSearch(owner, owner.term.getSelection());
    return;
  }
  // 全选只改本地终端选区，不向 PTY 发送任何内容，也不受只读角色限制。
  owner.term.selectAll();
  refocusTerminal(owner);
}

/** 把当前本机快捷键同步到右键菜单的文字、无障碍属性和设置区。 */
function applySessionMenuShortcuts(bindings: SessionMenuShortcutMap): void {
  sessionMenuShortcuts = shortcutsCore.resolveBindings(shortcutsCore.overridesFromBindings(bindings, isMacPlatform), isMacPlatform);
  const buttonIds: Record<TerminalMenuAction, string> = {
    copy: "termMenuCopy",
    paste: "termMenuPaste",
    cut: "termMenuCut",
    "select-all": "termMenuSelectAll",
    search: "termMenuSearch",
  };
  for (const action of shortcutsCore.ACTIONS) {
    const button = document.getElementById(buttonIds[action]) as HTMLButtonElement | null;
    if (!button) continue;
    const binding = sessionMenuShortcuts[action];
    const label = button.querySelector<HTMLElement>("[data-shortcut]");
    if (label) {
      label.textContent = shortcutsCore.formatShortcut(binding, isMacPlatform);
      label.hidden = !binding;
    }
    const aria = shortcutsCore.ariaKeyShortcuts(binding);
    if (aria) button.setAttribute("aria-keyshortcuts", aria);
    else button.removeAttribute("aria-keyshortcuts");
  }
  sessionMenuShortcutEditor?.setBindings(sessionMenuShortcuts);
}

function saveBrowserSessionMenuShortcuts(next: SessionMenuShortcutMap): boolean {
  const overrides = shortcutsCore.overridesFromBindings(next, isMacPlatform);
  try {
    if (Object.keys(overrides).length > 0) localStorage.setItem(STORAGE_SESSION_MENU_SHORTCUTS, JSON.stringify(overrides));
    else localStorage.removeItem(STORAGE_SESSION_MENU_SHORTCUTS);
    return true;
  } catch {
    return false;
  }
}

/** 桌面端写入主进程偏好并广播，Web 页面写入当前浏览器；两条路径都立即刷新当前菜单。 */
async function saveSessionMenuShortcuts(next: SessionMenuShortcutMap): Promise<ShortcutEditorResult> {
  const validated = shortcutsCore.validateBindings(next);
  if (!validated.ok) return { ok: false, error: validated.error };
  const overrides: SessionMenuShortcutOverrides = shortcutsCore.overridesFromBindings(validated.bindings, isMacPlatform);
  if (desktopBridge?.setSessionMenuShortcuts) {
    const result = await desktopBridge.setSessionMenuShortcuts(validated.bindings);
    if (!result.ok) return { ok: false, error: result.error || "保存快捷键失败" };
    const saved = result.bindings || shortcutsCore.resolveBindings(overrides, isMacPlatform);
    applySessionMenuShortcuts(saved);
    return { ok: true, bindings: sessionMenuShortcuts, warning: result.warning };
  }
  const stored = saveBrowserSessionMenuShortcuts(validated.bindings);
  applySessionMenuShortcuts(validated.bindings);
  return stored
    ? { ok: true, bindings: sessionMenuShortcuts }
    : { ok: true, bindings: sessionMenuShortcuts, warning: "快捷键已立即生效，但当前浏览器无法持久保存，刷新后会恢复默认。" };
}

/** 快捷键只在对应菜单动作当前确实可执行时占用按键，避免覆盖终端控制字符。 */
function canRunSessionMenuShortcut(action: SessionMenuAction, owner: TabRecord): boolean {
  const hasSelection = owner.term.getSelection().length > 0;
  if (action === "copy") return hasSelection;
  if (action === "cut") return hasSelection && canWriteTerminal();
  if (action === "paste") return canWriteTerminal();
  return true;
}

/* ---------------------------------------------------------------- 会话内搜索 */

function escapeSearchPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 从 xterm 当前 buffer 逐行收集匹配；返回可传给 term.select 的行/列/单元格长度。 */
function collectTerminalSearchMatches(term: Terminal, query: string): TerminalSearchMatch[] {
  if (!query) return [];
  let re: RegExp;
  try {
    re = new RegExp(escapeSearchPattern(query), "gi");
  } catch {
    return [];
  }
  const buffer = term.buffer.active;
  const matches: TerminalSearchMatch[] = [];
  for (let row = 0; row < buffer.length; row += 1) {
    const line = buffer.getLine(row);
    if (!line) continue;
    const cells: { text: string; col: number; width: number }[] = [];
    for (let col = 0; col < term.cols; col += 1) {
      const cell = line.getCell(col);
      if (!cell) break;
      const width = cell.getWidth();
      if (width === 0) continue;
      const chars = cell.getChars();
      if (chars === "") continue;
      cells.push({ text: chars, col, width });
    }
    while (cells.length > 0 && cells[cells.length - 1]!.text.trim() === "") cells.pop();
    if (cells.length === 0) continue;
    const text = cells.map((cell) => cell.text).join("");
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      const matchStart = match.index;
      const matchEnd = match.index + match[0].length;
      let startCol = -1;
      let endCol = -1;
      let cursor = 0;
      for (const cell of cells) {
        const nextCursor = cursor + cell.text.length;
        if (startCol < 0 && matchStart < nextCursor) startCol = cell.col;
        if (matchEnd <= nextCursor && matchEnd > cursor) {
          endCol = cell.col + cell.width;
          break;
        }
        cursor = nextCursor;
      }
      if (startCol >= 0 && endCol > startCol) matches.push({ row, col: startCol, length: endCol - startCol });
    }
  }
  return matches;
}

function renderTerminalSearchState(rec: TabRecord): void {
  const { search } = rec;
  const total = search.matches.length;
  if (!search.query) search.count.textContent = "";
  else if (total === 0) search.count.textContent = "无结果";
  else search.count.textContent = `${search.index + 1}/${total}`;
  search.prev.disabled = total === 0;
  search.next.disabled = total === 0;
}

function focusTerminalSearchMatch(rec: TabRecord, index: number): void {
  const { search } = rec;
  const match = search.matches[index];
  if (!match) {
    rec.term.clearSelection();
    renderTerminalSearchState(rec);
    return;
  }
  search.index = index;
  const buffer = rec.term.buffer.active;
  const line = Math.max(0, Math.min(buffer.baseY, match.row - Math.floor(rec.term.rows / 2)));
  rec.term.scrollToLine(line);
  rec.term.select(match.col, match.row, match.length);
  renderTerminalSearchState(rec);
}

function runTerminalSearch(rec: TabRecord, mode: "query" | "next" | "prev"): void {
  if (!terminalAlive(rec)) return;
  const { search } = rec;
  search.matches = collectTerminalSearchMatches(rec.term, search.query);
  if (search.matches.length === 0) {
    search.index = -1;
    rec.term.clearSelection();
    renderTerminalSearchState(rec);
    return;
  }
  if (mode === "next") focusTerminalSearchMatch(rec, (search.index + 1) % search.matches.length);
  else if (mode === "prev") focusTerminalSearchMatch(rec, search.index <= 0 ? search.matches.length - 1 : search.index - 1);
  else focusTerminalSearchMatch(rec, 0);
}

function openTerminalSearch(rec: TabRecord, selectedOverride?: string): void {
  if (!terminalAlive(rec) || !rec.tab.classList.contains("active")) return;
  hideSelectionMenu();
  const { search } = rec;
  const raw = selectedOverride !== undefined ? selectedOverride : rec.term.getSelection();
  // 终端搜索按单行匹配：跨行选区取第一行非空文本，避免换行拼接后搜不到。
  const initial = (raw.split(/\r?\n/).find((line) => line.trim() !== "") ?? "").trim();
  if (initial) {
    search.query = initial;
    search.input.value = initial;
  } else if (!search.query && search.input.value) {
    search.query = search.input.value;
  }
  search.bar.hidden = false;
  search.input.focus();
  search.input.select();
  // 先让终端为搜索栏腾出高度，再按新的可见行数滚动定位匹配。
  rec.fit.fit();
  runTerminalSearch(rec, "query");
}

function closeTerminalSearch(rec: TabRecord): void {
  if (!terminalAlive(rec)) return;
  const { search } = rec;
  search.bar.hidden = true;
  search.matches = [];
  search.index = -1;
  renderTerminalSearchState(rec);
  rec.term.clearSelection();
  rec.fit.fit();
  refocusTerminal(rec);
}

function isEditableElement(target: EventTarget | null): boolean {
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
    return true;
  }
  return target instanceof HTMLElement && target.isContentEditable;
}

function activeTerminalForSearch(): TabRecord | null {
  if (!activeId) return null;
  const rec = terminals.get(activeId);
  if (!rec || !terminalAlive(rec) || !rec.tab.classList.contains("active")) return null;
  if (document.querySelector("#tabs > dialog.window-tab.active[open]")) return null;
  return rec;
}

/**
 * 每个终端自己的选区手势监听：只在左键按下到释放之间记录归属，释放后才弹菜单，
 * 拖拽过程中不会被打断。返回释放函数，disposeTab 必须调用以移除 window 监听和 xterm 订阅。
 */
function bindTerminalSelectionUi(rec: TabRecord): () => void {
  const root = rec.term.element;
  if (!root) return () => {};
  const screen = root.querySelector<HTMLElement>(".xterm-screen");
  const viewport = root.querySelector<HTMLElement>(".xterm-viewport");
  let pointerDown = false;
  let downX = 0;
  let downY = 0;

  const onMouseDown = (ev: MouseEvent) => {
    if (ev.button !== 0) return;
    // 点在选区画面之外（滚动条/终端根上的非内容区域）是用户拖动滚动，不当作新的选区手势
    if (screen && ev.target instanceof Node && !screen.contains(ev.target)) {
      if (selectionMenuOwner === rec) hideSelectionMenu();
      return;
    }
    // 原生滚动条可能仍位于 .xterm-screen 命中区域内：按滚动条槽位几何排除，避免释放时误判成新选区
    if (viewport) {
      const box = viewport.getBoundingClientRect();
      const barW = Math.max(0, viewport.offsetWidth - viewport.clientWidth);
      const barH = Math.max(0, viewport.offsetHeight - viewport.clientHeight);
      const inside = ev.clientX >= box.left && ev.clientX <= box.right && ev.clientY >= box.top && ev.clientY <= box.bottom;
      const onVerticalBar = barW > 0 && ev.clientX >= box.right - barW - 0.5;
      const onHorizontalBar = barH > 0 && ev.clientY >= box.bottom - barH - 0.5;
      if (inside && (onVerticalBar || onHorizontalBar)) {
        if (selectionMenuOwner === rec) hideSelectionMenu();
        return;
      }
    }
    pointerDown = true;
    downX = ev.clientX;
    downY = ev.clientY;
    // 新一轮点击/拖拽开始就收起旧菜单（菜单按钮自己的按下由 document 处理器排除）
    if (selectionMenuOwner) hideSelectionMenu();
  };

  // 必须在 window 冒泡阶段：xterm 在 document 上的 mouseup 会先完成最终选区更新
  const onWindowMouseUp = (ev: MouseEvent) => {
    if (!pointerDown) return;
    pointerDown = false;
    if (ev.button !== 0) return;
    if (!terminalAlive(rec) || !rec.tab.classList.contains("active")) {
      if (selectionMenuOwner === rec) hideSelectionMenu();
      return;
    }
    const text = rec.term.getSelection();
    // 只把真正的空字符串当无选区：纯空格/制表符也是有效文本，应弹菜单并原样复制
    if (text.length === 0) {
      if (selectionMenuOwner === rec) hideSelectionMenu();
      return;
    }
    const x = ev.clientX || downX;
    const y = ev.clientY || downY;
    showSelectionMenu(rec, x, y);
  };

  const onSelectionChange = () => {
    if (selectionMenuOwner !== rec) return;
    const text = rec.term.getSelection();
    // 选区被清空、失效或内容改变才收起；输出导致的自动滚动若不改变选区文本则保持菜单
    if (text.length === 0 || text !== selectionMenuText) hideSelectionMenu();
  };
  // 只用可靠的用户输入信号判断「主动滚动」，不再订阅 term.onScroll：
  // 实时输出换行触发的自动滚动不会派发 wheel/touch/keydown，菜单与 owner 得以保持。
  const onUserScroll = () => {
    if (selectionMenuOwner === rec) hideSelectionMenu();
  };
  const onKeyDown = (ev: KeyboardEvent) => {
    if (TERMINAL_SCROLL_KEYS.has(ev.key)) onUserScroll();
  };

  // 右键：浏览器默认会弹系统菜单，Electron 里则什么都不弹。统一改为本项目的终端操作菜单；
  // 有选区时可复制/剪切，没有选区时仍可粘贴或用“全选”后再复制。
  const onContextMenu = (ev: MouseEvent) => {
    if (!terminalAlive(rec) || !rec.tab.classList.contains("active")) return;
    ev.preventDefault();
    ev.stopPropagation();
    pointerDown = false;
    showSelectionMenu(rec, ev.clientX, ev.clientY);
  };

  root.addEventListener("mousedown", onMouseDown, true);
  root.addEventListener("contextmenu", onContextMenu, true);
  root.addEventListener("wheel", onUserScroll, { capture: true, passive: true });
  root.addEventListener("touchstart", onUserScroll, { capture: true, passive: true });
  root.addEventListener("touchmove", onUserScroll, { capture: true, passive: true });
  root.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("mouseup", onWindowMouseUp);
  const selectionSub = rec.term.onSelectionChange(onSelectionChange);

  return () => {
    pointerDown = false;
    root.removeEventListener("mousedown", onMouseDown, true);
    root.removeEventListener("contextmenu", onContextMenu, true);
    root.removeEventListener("wheel", onUserScroll, true);
    root.removeEventListener("touchstart", onUserScroll, true);
    root.removeEventListener("touchmove", onUserScroll, true);
    root.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("mouseup", onWindowMouseUp);
    selectionSub.dispose();
  };
}

/**
 * 触屏/触摸屏上的单指垂直滑动滚动终端内容。
 * xterm 6 的自定义滚动容器只响应鼠标滚轮，页面加载前后探测为触摸设备时
 * 单指上下滑动也不会滚动终端历史；这里只接管终端内容区内的垂直单指手势，
 * 不拦截轻点、横向滑动、多指手势和滚动条拖动。
 */
function bindTerminalTouchScroll(rec: TabRecord): () => void {
  const root = rec.term.element;
  if (!root) return () => {};
  let tracking = false;
  let scrolling = false;
  let startX = 0;
  let startY = 0;
  let lastY = 0;
  let remainder = 0;
  let rowHeight = 0;

  const reset = () => {
    tracking = false;
    scrolling = false;
    remainder = 0;
  };

  const onTouchStart = (ev: TouchEvent) => {
    if (ev.touches.length !== 1) {
      reset();
      return;
    }
    const target = ev.target;
    // 右侧滚动条位于 .xterm-screen 之外：不抢滚动条拖动/点按。
    if (!(target instanceof Element) || !target.closest(".xterm-screen")) {
      reset();
      return;
    }
    const touch = ev.touches[0];
    if (!touch) {
      reset();
      return;
    }
    const screen = root.querySelector<HTMLElement>(".xterm-screen");
    rowHeight = screen && rec.term.rows > 0 ? screen.clientHeight / rec.term.rows : 0;
    if (rowHeight <= 0) {
      reset();
      return;
    }
    tracking = true;
    scrolling = false;
    startX = touch.clientX;
    startY = touch.clientY;
    lastY = touch.clientY;
    remainder = 0;
  };

  const onTouchMove = (ev: TouchEvent) => {
    if (!tracking || ev.touches.length !== 1) return;
    const touch = ev.touches[0];
    if (!touch) return;
    if (!scrolling) {
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
      if (Math.abs(dx) > Math.abs(dy)) {
        reset();
        return;
      }
      scrolling = true;
      lastY = touch.clientY;
    }
    ev.preventDefault();
    const step = consumeTouchScroll(remainder, touch.clientY - lastY, rowHeight);
    lastY = touch.clientY;
    remainder = step.remainder;
    if (step.lines !== 0) rec.term.scrollLines(step.lines);
  };

  root.addEventListener("touchstart", onTouchStart, { passive: true });
  root.addEventListener("touchmove", onTouchMove, { passive: false });
  root.addEventListener("touchend", reset, { passive: true });
  root.addEventListener("touchcancel", reset, { passive: true });

  return () => {
    reset();
    root.removeEventListener("touchstart", onTouchStart);
    root.removeEventListener("touchmove", onTouchMove);
    root.removeEventListener("touchend", reset);
    root.removeEventListener("touchcancel", reset);
  };
}

function initTerminalSelectionMenu(): void {
  const menu = $("termSelectionMenu");
  const actions: [TerminalMenuAction, HTMLButtonElement][] = [
    ["copy", $("termMenuCopy") as HTMLButtonElement],
    ["paste", $("termMenuPaste") as HTMLButtonElement],
    ["cut", $("termMenuCut") as HTMLButtonElement],
    ["select-all", $("termMenuSelectAll") as HTMLButtonElement],
    ["search", $("termMenuSearch") as HTMLButtonElement],
  ];
  applySessionMenuShortcuts(sessionMenuShortcuts);
  // 鼠标点菜单不把焦点从终端 textarea 移走，选区高亮不闪、也不触发焦点上报
  menu.addEventListener("mousedown", (ev) => ev.preventDefault());
  for (const [action, button] of actions) {
    button.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const owner = selectionMenuOwner;
      if (!owner || button.disabled) return;
      hideSelectionMenu();
      void runSelectionMenuAction(action, owner);
    });
  }

  // 点击菜单外部：pointerdown 覆盖鼠标/触摸/xterm 自定义滚动条滑块（原生滑块只派发 pointerdown），
  // 同时保留 mousedown 以兼容只派发鼠标事件的旧环境；都在终端开始新选区之前收起旧菜单
  const dismissOutside = (ev: Event) => {
    if (!selectionMenuOwner) return;
    const target = ev.target;
    if (target instanceof Node && menu.contains(target)) return;
    hideSelectionMenu();
  };
  document.addEventListener("pointerdown", dismissOutside, true);
  document.addEventListener("mousedown", dismissOutside, true);

  // 会话右键菜单快捷键：按当前配置匹配，动作不可执行时放行终端原本的按键语义。
  document.addEventListener(
    "keydown",
    (ev) => {
      if (ev.defaultPrevented || ev.isComposing || ev.repeat) return;
      const rec = activeTerminalForSearch();
      if (!rec) return;
      const action = shortcutsCore.matchAction(sessionMenuShortcuts, ev);
      if (!action) return;
      const target = ev.target;
      const searchInput = target === rec.search.input;
      if (searchInput) {
        if (action !== "search") return;
        ev.preventDefault();
        ev.stopPropagation();
        rec.search.input.focus();
        rec.search.input.select();
        return;
      }
      const xtermTextarea =
        target instanceof HTMLTextAreaElement && target.classList.contains("xterm-helper-textarea");
      if (!xtermTextarea && isEditableElement(target)) return;
      if (!canRunSessionMenuShortcut(action, rec)) return;
      ev.preventDefault();
      ev.stopPropagation();
      hideSelectionMenu();
      void runSelectionMenuAction(action, rec);
    },
    true,
  );

  // Esc 收起菜单并只把焦点还给仍在的所属终端；不把 ESC 发送给 PTY
  document.addEventListener(
    "keydown",
    (ev) => {
      if (!selectionMenuOwner || ev.key !== "Escape") return;
      const owner = selectionMenuOwner;
      ev.preventDefault();
      ev.stopPropagation();
      hideSelectionMenu();
      refocusTerminal(owner);
    },
    true,
  );

  // 视口变化后旧坐标不再可靠，直接收起，避免悬浮在错误位置
  window.addEventListener("resize", () => {
    if (selectionMenuOwner) hideSelectionMenu();
  });
}

/**
 * 输出进终端：可见的标签页立即渲染；不可见的只按字节缓冲，切回来时一次性补上。
 * 缓冲攒到上限就先塞给终端，避免隐藏会话无限吃内存。
 */
function writeOutput(rec: TabRecord, bytes: Uint8Array): void {
  if (rec.tab.classList.contains("active")) {
    rec.term.write(bytes);
    return;
  }
  rec.pending.push(bytes);
  rec.pendingBytes += bytes.length;
  if (rec.pendingBytes >= PENDING_FLUSH_BYTES) flushPending(rec);
}

function flushPending(rec: TabRecord): void {
  if (rec.pending.length === 0) return;
  const merged = new Uint8Array(rec.pendingBytes);
  let at = 0;
  for (const part of rec.pending) {
    merged.set(part, at);
    at += part.length;
  }
  rec.pending = [];
  rec.pendingBytes = 0;
  rec.term.write(merged);
}

/** 会话输出时状态点闪烁：每会话独立计时，静默后移除标记恢复常亮 */
const OUTPUT_BLINK_MS = 600;
const outputBlinkTimers = new Map<string, number>();

function setRowOutputBlink(id: string, active: boolean): void {
  const row = Array.from(document.querySelectorAll<HTMLLIElement>("#sessionList li")).find((li) => li.dataset.id === id);
  if (!row) return;
  if (active) row.dataset.output = "1";
  else delete row.dataset.output;
}

function pulseSessionOutput(id: string): void {
  const existing = outputBlinkTimers.get(id);
  if (existing !== undefined) window.clearTimeout(existing);
  setRowOutputBlink(id, true);
  const timer = window.setTimeout(() => {
    outputBlinkTimers.delete(id);
    setRowOutputBlink(id, false);
  }, OUTPUT_BLINK_MS);
  outputBlinkTimers.set(id, timer);
}

function stopSessionOutputBlink(id: string): void {
  const existing = outputBlinkTimers.get(id);
  if (existing !== undefined) {
    window.clearTimeout(existing);
    outputBlinkTimers.delete(id);
  }
  setRowOutputBlink(id, false);
}

const WS_RECONNECT_BASE_MS = 500;
const WS_RECONNECT_MAX_MS = 10_000;

function clearSocketReconnect(rec: TabRecord): void {
  if (rec.reconnectTimer !== null) {
    window.clearTimeout(rec.reconnectTimer);
    rec.reconnectTimer = null;
  }
}

function scheduleSocketReconnect(rec: TabRecord): void {
  if (!terminalAlive(rec) || rec.reconnectTimer !== null) return;
  const delay = Math.min(WS_RECONNECT_BASE_MS * 2 ** rec.reconnectAttempt, WS_RECONNECT_MAX_MS);
  rec.reconnectAttempt += 1;
  rec.resetOnNextInit = true;
  const delayText = delay >= 1000 ? `${delay / 1000} 秒` : `${delay} 毫秒`;
  setBarStatus(rec, `连接已断开，${delayText}后自动重连…`, "err");
  rec.reconnectTimer = window.setTimeout(() => {
    rec.reconnectTimer = null;
    if (!terminalAlive(rec)) return;
    attachSocket(rec);
  }, delay);
}

/** 建立（或重建）数据订阅；重建时服务端会回放一段快照 */
function attachSocket(rec: TabRecord): void {
  clearSocketReconnect(rec);
  const previous = rec.ws;
  rec.ws = null;
  try {
    previous?.close();
  } catch {
    /* 已经关了 */
  }
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws/sessions/${rec.id}`);
  rec.ws = ws;
  ws.onmessage = (ev) => {
    if (rec.ws !== ws) return;
    let msg: { type?: string; snapshot?: string; data?: string; dir?: string; seq?: number; message?: string; state?: string };
    try {
      msg = JSON.parse(ev.data) as typeof msg;
    } catch {
      return;
    }
    if (msg.type === "init") {
      const reconnected = rec.resetOnNextInit;
      rec.reconnectAttempt = 0;
      rec.resetOnNextInit = false;
      if (msg.state) applyTabConnectionState(rec, msg.state);
      if (reconnected) rec.term.reset();
      if (msg.snapshot) writeOutput(rec, b64ToBytes(msg.snapshot));
      if (reconnected) setBarStatus(rec, "已重新连接", "ok", 3000);
    } else if (msg.type === "state" && msg.state) {
      applyTabConnectionState(rec, msg.state);
    } else if (msg.type === "chunk" && msg.dir === "sys" && msg.data) {
      handleLinkSysEvent(rec, msg.data);
    } else if (msg.type === "chunk" && msg.dir === "out" && msg.data) {
      const bytes = b64ToBytes(msg.data);
      writeOutput(rec, bytes);
      pulseSessionOutput(rec.id);
      if (rec.saving) rec.saving.pushBytes(msg.seq ?? 0, bytes);
    } else if (msg.type === "error" && msg.message) {
      rec.term.write(`\r\n[warn] ${msg.message}\r\n`);
    }
  };
  ws.onopen = () => {
    if (rec.ws !== ws) return;
    sendWs(rec, { type: "resize", cols: rec.term.cols, rows: rec.term.rows });
  };
  ws.onclose = () => {
    if (rec.ws !== ws) return;
    rec.ws = null;
    if (!terminalAlive(rec)) return;
    scheduleSocketReconnect(rec);
  };
}

function resetSaveButton(rec: TabRecord): void {
  rec.buttons.save.textContent = "实时保存";
  rec.buttons.save.setAttribute("aria-pressed", "false");
}

async function stopLiveSave(rec: TabRecord): Promise<void> {
  const st = rec.saving;
  if (!st) return;
  await st.stop();
}

interface PumpJournalResult {
  bytes: number;
  cancelled: boolean;
}

/** 按 seq 把 journal 里的历史逐段喂给实时保存会话；取消时尽快停下，由会话负责收尾。 */
async function pumpJournal(
  rec: TabRecord,
  stopSeq: number | null,
  write: (text: string) => Promise<boolean>,
  cancelled: () => boolean,
): Promise<PumpJournalResult> {
  const LIMIT = 5000;
  let since = 1;
  let bytes = 0;
  for (;;) {
    if (cancelled()) return { bytes, cancelled: true };
    const page = (await api(`/api/v1/sessions/${rec.id}/log?sinceSeq=${since}&limit=${LIMIT}`)) as {
      chunks: { seq: number; dir: string; text: string }[];
    };
    if (cancelled()) return { bytes, cancelled: true };
    if (!page.chunks.length) break;
    let lastSeq = since - 1;
    for (const chunk of page.chunks) {
      lastSeq = chunk.seq;
      if (chunk.dir !== "out") continue;
      if (stopSeq !== null && chunk.seq >= stopSeq) continue;
      if (cancelled()) return { bytes, cancelled: true };
      if (!(await write(chunk.text))) return { bytes, cancelled: true };
      bytes += utf8.encode(chunk.text).length;
    }
    if (stopSeq !== null && lastSeq >= stopSeq) break;
    if (page.chunks.length < LIMIT) break;
    since = lastSeq + 1;
    setBarStatus(rec, `读取历史 · ${formatBytes(bytes)}`);
  }
  return { bytes, cancelled: false };
}

/**
 * 导出：直接下服务端 journal 拼好的完整日志。
 * 不弹原生保存框、也不依赖 File System Access，localhost / 局域网 http 都能用。
 */
function exportLog(rec: TabRecord): void {
  const name = logFileName(rec.id);
  const link = document.createElement("a");
  link.href = `/api/v1/sessions/${encodeURIComponent(rec.id)}/export?name=${encodeURIComponent(name)}`;
  link.download = name;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setBarStatus(rec, `已开始下载 ${name}`, "ok", 8000);
}

/** 来源不是 localhost/HTTPS 时，浏览器不允许边跑边写本地文件 */
function showSaveUnsupported(rec: TabRecord): void {
  const dialog = $("saveHintDialog") as HTMLDialogElement;
  $("saveHintText").textContent = `当前页面是 ${location.origin}。浏览器只允许 localhost 或 HTTPS 页面直接写本地文件，所以这里没法边跑边存。`;
  $("saveHintExport").onclick = () => {
    dialog.close();
    exportLog(rec);
  };
  openWindowTab(dialog);
}

/** 实时保存：历史写入并提交后，保持单个文件流持续追加实时输出；失败自动重建重放 */
async function toggleLiveSave(rec: TabRecord): Promise<void> {
  if (rec.saving) return stopLiveSave(rec);
  if (!canPickFile()) {
    showSaveUnsupported(rec);
    return;
  }
  let handle: FileSystemFileHandle;
  try {
    handle = await window.showSaveFilePicker!(savePickerOptions(rec.id));
  } catch (err) {
    if ((err as DOMException)?.name === "AbortError") return;
    // 有些环境（iframe、权限策略）会把 picker 直接拒掉，按不支持处理并给出替代方案
    showSaveUnsupported(rec);
    setBarStatus(rec, `选择路径失败: ${(err as Error).message}`, "err");
    return;
  }
  let st!: LiveSaveSession;
  st = new LiveSaveSession({
    handle,
    callbacks: {
      onProgress(position, name) {
        if (rec.saving !== st) return;
        setBarStatus(rec, `保存中 · ${name} · ${formatBytes(position)}`);
      },
      onRetrying(message, position, name) {
        if (rec.saving !== st) return;
        setBarStatus(rec, `保存重试中 · ${name} · ${formatBytes(position)} · ${message}`, "err");
      },
      onInterrupted(message) {
        if (rec.saving === st) {
          rec.saving = null;
          resetSaveButton(rec);
        }
        setBarStatus(rec, `保存中断: ${message}`, "err");
      },
      onStopped(position, name, error) {
        if (rec.saving === st) {
          rec.saving = null;
          resetSaveButton(rec);
        }
        if (error) setBarStatus(rec, `保存中断: ${error}（已保存 ${formatBytes(position)}）`, "err");
        else setBarStatus(rec, `已停止保存 · ${name} · ${formatBytes(position)}`, "ok", 6000);
      },
    },
  });
  rec.saving = st;
  rec.buttons.save.textContent = "停止保存";
  rec.buttons.save.setAttribute("aria-pressed", "true");
  setBarStatus(rec, "正在写入历史…");
  try {
    // 先定边界：此刻之前的输出都在 journal 里，之后的从 WebSocket 来，两边不重不漏
    const info = (await api(`/api/v1/sessions/${rec.id}`)) as { next: number };
    if (st.isStopping) return;
    if (!(await st.startHistory())) return;
    const pump = await pumpJournal(rec, info.next, (text) => st.writeHistory(text), () => st.isStopping);
    if (pump.cancelled || st.isStopping) return;
    await st.finishHistory(info.next);
  } catch (err) {
    await st.abort();
    if (rec.saving === st) {
      rec.saving = null;
      resetSaveButton(rec);
      setBarStatus(rec, `启动保存失败: ${(err as Error).message}`, "err");
    }
  }
}

async function reconnectSession(rec: TabRecord): Promise<void> {
  rec.buttons.reconnect.disabled = true;
  clearSocketReconnect(rec);
  setBarStatus(rec, "重新连接中…");
  try {
    await api(`/api/v1/sessions/${rec.id}/reconnect`, { method: "POST", body: "{}" });
    if (!rec.ws || rec.ws.readyState !== WebSocket.OPEN) {
      // 订阅断了才重建；重建会回放快照，先清屏避免内容重复
      rec.term.reset();
      rec.resetOnNextInit = false;
      rec.reconnectAttempt = 0;
      attachSocket(rec);
    }
    await refreshSessions();
    setBarStatus(rec, rec.kind === "serial" ? "串口已重新打开" : "数据订阅正常（终端进程未重启）", "ok", 6000);
  } catch (err) {
    setBarStatus(rec, `重连失败: ${(err as Error).message}`, "err");
  } finally {
    rec.buttons.reconnect.disabled = false;
    if (
      terminalAlive(rec) &&
      (!rec.ws || rec.ws.readyState === WebSocket.CLOSED || rec.ws.readyState === WebSocket.CLOSING)
    ) {
      scheduleSocketReconnect(rec);
    }
  }
}

function createTab(s: SessionInfo): TabRecord {
  const tab = document.createElement("div");
  tab.className = "tab active";
  tab.id = `tab-${s.id}`;

  const bar = document.createElement("div");
  bar.className = "term-bar";

  const title = document.createElement("span");
  title.className = "term-title";
  title.textContent = tabTitleFor(s);
  title.title = title.textContent;

  const status = document.createElement("span");
  status.className = "term-status";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");

  const connBadge = document.createElement("span");
  connBadge.className = "term-conn";
  connBadge.setAttribute("role", "status");
  connBadge.setAttribute("aria-live", "polite");
  const connDetail = document.createElement("span");
  connDetail.className = "term-conn-detail";

  const actions = document.createElement("div");
  actions.className = "term-actions";
  const mkButton = (act: string, text: string, hint: string): HTMLButtonElement => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "small term-btn";
    button.dataset.act = act;
    button.textContent = text;
    button.title = hint;
    return button;
  };
  const reconnect = mkButton(
    "reconnect",
    "重新连接",
    s.kind === "serial" ? "关闭并重新打开串口，重建数据订阅" : "重建数据订阅（不会重启终端进程）",
  );
  if (role === "viewer") reconnect.disabled = true;
  const exportButton = mkButton("export", "导出日志", "下载本次会话的完整输出日志");
  const saveButton = mkButton(
    "save",
    "实时保存",
    canPickFile()
      ? "选择文件路径后，把输出日志持续写入该文件"
      : "当前来源不支持写本地文件，点开看替代方案",
  );
  saveButton.setAttribute("aria-pressed", "false");
  const mcpButton = mkButton("mcp", "MCP", "配置这个会话的 MCP 连接权限并复制连接配置");
  if (s.params?.elevated === true) {
    mcpButton.disabled = true;
    mcpButton.title = "管理员终端不提供 MCP 接入";
  }
  actions.append(reconnect, exportButton, saveButton, mcpButton);

  const body = document.createElement("div");
  body.className = "term-body";

  const searchBar = document.createElement("div");
  searchBar.className = "term-search";
  searchBar.hidden = true;
  const searchInput = document.createElement("input");
  searchInput.type = "text";
  searchInput.className = "term-search-input";
  searchInput.placeholder = "在当前会话中搜索";
  searchInput.setAttribute("aria-label", "在当前会话中搜索");
  searchInput.autocomplete = "off";
  searchInput.spellcheck = false;
  const searchCount = document.createElement("span");
  searchCount.className = "term-search-count";
  searchCount.setAttribute("role", "status");
  searchCount.setAttribute("aria-live", "polite");
  const searchPrev = document.createElement("button");
  searchPrev.type = "button";
  searchPrev.className = "term-search-btn";
  searchPrev.textContent = "上一个";
  searchPrev.title = "上一个匹配（Shift+Enter）";
  const searchNext = document.createElement("button");
  searchNext.type = "button";
  searchNext.className = "term-search-btn";
  searchNext.textContent = "下一个";
  searchNext.title = "下一个匹配（Enter）";
  const searchClose = document.createElement("button");
  searchClose.type = "button";
  searchClose.className = "term-search-btn term-search-close";
  searchClose.textContent = "×";
  searchClose.title = "关闭搜索（Esc）";
  searchClose.setAttribute("aria-label", "关闭搜索");
  searchBar.append(searchInput, searchCount, searchPrev, searchNext, searchClose);

  bar.append(title, connBadge, connDetail, status, actions);
  tab.append(bar, body, searchBar);
  $("tabs").appendChild(tab);

  const term = new Terminal({
    convertEol: false,
    fontSize: 13,
    fontFamily: terminalFontFamily(),
    // 必须保持 1：行高大于 1 时每个字符单元格底部会留出背景缝隙，
    // TUI 用 ▀▄█ 等块字符跨行拼出的图形中间会出现一条“黑线”。
    lineHeight: 1,
    theme: termTheme(),
    scrollback: 5000,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(body);
  // xterm 6 选区起点的半格吸附会跳过鼠标所在的首个字符（含中文宽字符尾格），打开后立即修正。
  patchXtermSelectionAnchor(term);
  fit.fit();

  const rec: TabRecord = {
    id: s.id,
    kind: s.kind,
    term,
    fit,
    resizeObserver: null,
    ws: null,
    reconnectTimer: null,
    reconnectAttempt: 0,
    resetOnNextInit: false,
    tab,
    status,
    connState: s.state,
    connBadge,
    connDetail,
    linkReason: "",
    linkAttempt: 0,
    linkDelayMs: 0,
    buttons: { reconnect, export: exportButton, save: saveButton, mcp: mcpButton },
    saving: null,
    statusTimer: null,
    search: {
      bar: searchBar,
      input: searchInput,
      count: searchCount,
      prev: searchPrev,
      next: searchNext,
      close: searchClose,
      matches: [],
      index: -1,
      query: "",
    },
    disposeSelectionUi: () => {},
    disposeTitleUi: () => {},
    disposeTouchScroll: () => {},
    suppressFocusReports: false,
    pending: [],
    pendingBytes: 0,
  };
  term.onData((data) => {
    if (rec.suppressFocusReports && (data === "\x1b[O" || data === "\x1b[I")) return;
    sendWs(rec, { type: "input", data: bytesToB64(utf8.encode(data)) });
  });
  term.onResize(({ cols, rows }) => sendWs(rec, { type: "resize", cols, rows }));
  const titleSub = term.onTitleChange((value) => applyTerminalTitle(rec, value));
  rec.disposeTitleUi = () => titleSub.dispose();
  rec.disposeSelectionUi = bindTerminalSelectionUi(rec);
  rec.disposeTouchScroll = bindTerminalTouchScroll(rec);
  reconnect.onclick = () => void reconnectSession(rec);
  exportButton.onclick = () => void exportLog(rec);
  saveButton.onclick = () => void toggleLiveSave(rec);
  mcpButton.onclick = () => void openMcp(rec);
  searchInput.addEventListener("input", () => {
    rec.search.query = searchInput.value;
    runTerminalSearch(rec, "query");
  });
  searchInput.addEventListener("keydown", (ev) => {
    if (ev.isComposing) return;
    if (ev.key === "Enter") {
      ev.preventDefault();
      ev.stopPropagation();
      runTerminalSearch(rec, ev.shiftKey ? "prev" : "next");
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeTerminalSearch(rec);
    }
  });
  searchPrev.onclick = () => runTerminalSearch(rec, "prev");
  searchNext.onclick = () => runTerminalSearch(rec, "next");
  searchClose.onclick = () => closeTerminalSearch(rec);

  renderTabConnectionState(rec);
  terminals.set(s.id, rec);
  if (typeof ResizeObserver !== "undefined") {
    // 状态行显隐、页头/侧栏/窗口尺寸变化都会改变终端可用高度；只重新适配仍存活且可见的标签。
    // 观察承载 xterm 的 .term-body；fit 不改动它的尺寸，不会形成观察循环。
    const resizeObserver = new ResizeObserver(() => {
      if (!terminalAlive(rec) || !rec.tab.classList.contains("active")) return;
      if (body.clientWidth === 0 || body.clientHeight === 0) return;
      rec.fit.fit();
    });
    resizeObserver.observe(body);
    rec.resizeObserver = resizeObserver;
  }
  attachSocket(rec);
  return rec;
}

function openTab(s: SessionInfo): void {
  // 切到任何标签（包括重新点当前标签）都先收起上一标签的选区菜单，不把旧菜单带过来
  hideSelectionMenu();
  activeId = s.id;
  for (const el of document.querySelectorAll("aside li")) el.classList.remove("active");
  document.querySelector(`aside li[data-id="${s.id}"]`)?.classList.add("active");

  const rec = terminals.get(s.id) ?? createTab(s);
  for (const el of document.querySelectorAll(".tab")) el.classList.remove("active");
  rec.tab.classList.add("active");
  noteTerminalActivated(s.id);
  // 不可见期间攒下的输出在这里一次性补渲染，内容不丢
  flushPending(rec);
  rec.fit.fit();
  rec.term.focus();
  syncWindowTitle();
  saveOpenTabs();
}

function disposeTab(id: string): void {
  const rec = terminals.get(id);
  if (!rec) return;
  terminals.delete(id);
  rec.resizeObserver?.disconnect();
  rec.resizeObserver = null;
  if (selectionMenuOwner === rec) hideSelectionMenu();
  rec.disposeSelectionUi();
  rec.disposeSelectionUi = () => {};
  rec.disposeTitleUi();
  rec.disposeTitleUi = () => {};
  rec.disposeTouchScroll();
  rec.disposeTouchScroll = () => {};
  terminalTitles.delete(id);
  stopSessionOutputBlink(id);
  if (rec.statusTimer !== null) {
    clearTimeout(rec.statusTimer);
    rec.statusTimer = null;
  }
  rec.pending = [];
  rec.pendingBytes = 0;
  clearSocketReconnect(rec);
  rec.reconnectAttempt = 0;
  rec.resetOnNextInit = false;
  void stopLiveSave(rec);
  const ws = rec.ws;
  rec.ws = null;
  try {
    ws?.close();
  } catch {
    /* 已关闭 */
  }
  rec.term.dispose();
  rec.tab.remove();
  forgetTerminal(id);
  if (activeId === id) activeId = null;
  refreshWindowSidebar();
  syncWindowTitle();
  saveOpenTabs();
}

const closingSessions = new Set<string>();

/** 关闭前读取会话最新状态；404 返回 null 按已关闭处理，其它错误回退最近列表快照。 */
async function sessionStateForClose(id: string): Promise<SessionInfo | null> {
  try {
    return (await api(`/api/v1/sessions/${id}`)) as SessionInfo;
  } catch (err) {
    if (isSessionNotFoundError(err)) return null;
    return lastSessions.find((s) => s.id === id) ?? null;
  }
}

async function closeSession(id: string): Promise<void> {
  // 防重复提交：检测/确认/DELETE 尚未完成时忽略对同一会话的再次点击。
  if (closingSessions.has(id)) return;
  closingSessions.add(id);
  try {
    // 实时检测终端是否还在运行：运行中先二次确认，取消则不删除会话。
    const latest = await sessionStateForClose(id);
    if (latest && needsCloseConfirm(latest.state)) {
      const confirmed = await closeSessionConfirmDialog.confirm(
        buildCloseConfirmOptions(sessionLabel(latest), latest.kind),
      );
      if (!confirmed) return;
    }

    $("sessionErr").textContent = "";
    let closed = false;
    try {
      await api(`/api/v1/sessions/${id}`, { method: "DELETE" });
      closed = true;
    } catch (err) {
      const error = err as Error & { code?: string };
      // 会话已被其它客户端删除（或引擎重启后丢失）：按已关闭处理，不再误报“关闭失败”。
      if (isSessionNotFoundError(error)) {
        closed = true;
      } else {
        $("sessionErr").textContent = `关闭失败: ${error.message}`;
      }
    }

    if (!closed) {
      // 失败也可能只是列表陈旧：尽量同步一次，但保留原错误提示。
      try {
        await refreshSessions();
      } catch {
        /* 刷新失败时保留当前列表 */
      }
      return;
    }

    disposeTab(id);
    let refreshError: string | null = null;
    try {
      await refreshSessions();
    } catch (err) {
      refreshError = (err as Error).message;
      // 刷新失败时至少从本地列表与侧栏移除已关闭的会话，避免残留可点击的陈旧行。
      lastSessions = lastSessions.filter((s) => s.id !== id);
      for (const row of document.querySelectorAll<HTMLElement>("#sessionList li")) {
        if (row.dataset.id === id) row.remove();
      }
    }
    // 关掉的正好是当前标签：接着打开剩下的那个，别把主区留成一块空白
    if (!activeId) {
      const next = lastSessions.find((s) => terminals.has(s.id));
      if (next) openTab(next);
    }
    if (refreshError) $("sessionErr").textContent = `会话已关闭，但刷新列表失败: ${refreshError}`;
  } finally {
    closingSessions.delete(id);
  }
}

/* ---------------------------------------------------------------- 会话设置弹窗 */

function dialogEl(): HTMLDialogElement {
  return $("sessionDialog") as HTMLDialogElement;
}

/** 关闭弹窗并等待 close 事件与窗口清理完成，用于工作区窗口与顶层模态弹窗之间的形态切换 */
async function closeDialogAndWait(dialog: HTMLDialogElement): Promise<void> {
  if (!dialog.open) return;
  await new Promise<void>((resolve) => {
    dialog.addEventListener("close", () => resolve(), { once: true });
    dialog.close();
  });
}

function syncSheetKind(): void {
  $("serialFields").hidden = sheetKind !== "serial";
  $("shellFields").hidden = sheetKind !== "shell";
  $("sheetElevatedField").hidden = sheetKind !== "shell" || !canUseElevatedShell();
  $("sheetPortHint").hidden = sheetKind !== "serial";
  if (sheetKind !== "serial") ($("sheetPort") as HTMLInputElement).hidden = true;
  $("sheetPortRefresh").hidden = sheetKind !== "serial";
}

/** 只接受正的安全整数；解析与输入校验共用同一套规则 */
function parsePositiveInt(text: string): number | null {
  const trimmed = (text || "").trim();
  const value = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

function readBaud(): number {
  const value = parsePositiveInt(($("sheetBaud") as HTMLInputElement).value);
  if (value === null) throw new Error("波特率必须是正整数");
  return value;
}

/** 波特率下拉始终和输入框同步：预设高亮预设项，其他值（含历史/非法）归到「自定义」项 */
function syncBaudPreset(): void {
  if (!baudCustomOption) return;
  const input = $("sheetBaud") as HTMLInputElement;
  const select = $("sheetBaudPreset") as HTMLSelectElement;
  const value = parsePositiveInt(input.value);
  if (value !== null && BAUD_RATES.includes(value)) {
    baudCustomOption.textContent = "自定义数值…";
    select.value = String(value);
  } else {
    baudCustomOption.textContent = value !== null ? `${value}（自定义）` : "自定义数值…";
    select.value = BAUD_CUSTOM_VALUE;
  }
  select.title = select.selectedOptions[0]?.textContent ?? "";
  syncEnhancedSelect(select);
}

/** 打开弹窗：create 用记忆的默认值，edit 用当前会话参数回填；两者都使用顶层模态弹窗，不切走当前终端。 */
async function openSheet(mode: "create" | "edit", target?: SessionInfo): Promise<void> {
  const dialog = dialogEl();
  const editing = mode === "edit" && target ? target : null;
  const wantModal = true;

  // 先收起可能打开的工作目录选择器，避免跨形态切换后残留在后台
  const picker = $("cwdPickerDialog") as HTMLDialogElement;
  if (picker.open) {
    await new Promise<void>((resolve) => {
      picker.addEventListener("close", () => resolve(), { once: true });
      closeCwdPicker("trigger");
    });
  }

  // 添加与编辑都使用页面顶层模态弹窗，保持同一套弹出式窗口形态。
  const currentlyModal = dialog.classList.contains("sheet-modal");
  if (dialog.open && currentlyModal !== wantModal) await closeDialogAndWait(dialog);
  if (wantModal) detachDialogAsModal(dialog);
  else attachDialogAsWindow(dialog);

  sheet = { mode, session: target ?? null };
  dialog.dataset.windowMode = mode;
  const elevated = $("sheetElevated") as HTMLInputElement;
  elevated.checked = editing?.kind === "shell" && editing.params?.elevated === true;
  elevated.disabled = !canUseElevatedShell();

  $("sheetTitle").textContent = editing ? "会话设置" : "添加会话";
  $("sheetSub").textContent = editing
    ? "改名随时生效；改连接参数会重开串口或重启终端进程"
    : "选好参数后立即建立会话";
  $("sheetSubmit").textContent = editing ? "保存" : "创建";
  $("sheetErr").textContent = "";

  sheetKind = ((editing?.kind ?? localStorage.getItem(STORAGE_KIND)) === "shell" ? "shell" : "serial") as
    | "serial"
    | "shell";
  syncSheetKind();

  ($("sheetName") as HTMLInputElement).value = editing?.name ?? "";
  const desiredPort =
    editing?.kind === "serial" ? (editing.params?.path ?? "") : (localStorage.getItem(STORAGE_PORT) ?? "");
  // 每次打开都从干净状态开始，等端口检测结果回来后再决定选中检测设备还是手动输入
  portSelectionMode = "none";
  portManualDraft = "";
  portDetectedValue = "";
  const portInput = $("sheetPort") as HTMLInputElement;
  portInput.value = "";
  portInput.hidden = true;
  const baud = editing?.kind === "serial" ? editing.params?.baudRate : undefined;
  ($("sheetBaud") as HTMLInputElement).value = String(baud ?? localStorage.getItem(STORAGE_BAUD) ?? DEFAULT_BAUD);
  syncBaudPreset();
  const serialParams = editing?.kind === "serial"
    ? {
        dataBits: normalizeDataBits(editing.params?.dataBits),
        stopBits: normalizeStopBits(editing.params?.stopBits),
        parity: normalizeParity(editing.params?.parity),
        rtscts: editing.params?.rtscts === true,
      }
    : {
        dataBits: normalizeDataBits(localStorage.getItem(STORAGE_DATA_BITS)),
        stopBits: normalizeStopBits(localStorage.getItem(STORAGE_STOP_BITS)),
        parity: normalizeParity(localStorage.getItem(STORAGE_PARITY)),
        rtscts: localStorage.getItem(STORAGE_RTSCTS) === "true",
      };
  ($("sheetDataBits") as HTMLSelectElement).value = String(serialParams.dataBits);
  ($("sheetStopBits") as HTMLSelectElement).value = String(serialParams.stopBits);
  ($("sheetParity") as HTMLSelectElement).value = serialParams.parity;
  ($("sheetRtscts") as HTMLSelectElement).value = String(serialParams.rtscts);
  ($("sheetCwd") as HTMLInputElement).value = editing?.kind === "shell" ? (editing.params?.cwd ?? "") : "";

  const note = $("sheetNote");
  note.hidden = !editing;
  note.textContent = !editing
    ? ""
    : editing.kind === "serial"
      ? "保存后会用新参数重新打开串口，日志继续写进同一条会话。"
      : "保存后会重启该终端进程，正在跑的命令会被结束。";

  await Promise.all([refreshPortList(), refreshShellList()]);
  // 已有会话的 path / 记忆的端口在检测列表中就选中它，否则才进入手动输入并回填；空值自动首选空闲设备
  initializePortSelection(desiredPort.trim());
  const shellSelect = $("sheetShell") as HTMLSelectElement;
  const shellCustomInput = $("sheetShellCustom") as HTMLInputElement;
  const shellArgsInput = $("sheetShellArgs") as HTMLInputElement;
  const wanted = editing?.kind === "shell"
    ? (editing.params?.shell ?? "")
    : (localStorage.getItem(STORAGE_SHELL) ?? "");
  const presetNames = new Set(shellCache.map((s) => s.name));
  shellCustomInput.value = "";
  shellArgsInput.value = "";
  if (wanted && presetNames.has(wanted)) {
    shellSelect.value = wanted;
  } else if (wanted) {
    shellSelect.value = SHELL_CUSTOM_VALUE;
    shellCustomInput.value = wanted;
    shellArgsInput.value = editing?.kind === "shell"
      ? formatShellArgs(editing.params?.args ?? [])
      : (localStorage.getItem(STORAGE_SHELL_ARGS) ?? "");
  } else {
    const first = shellSelect.options[0];
    if (first) shellSelect.value = first.value;
  }
  syncShellCustomFields();
  syncEnhancedSelect(shellSelect);
  renderSessionTargetOptions();

  if (wantModal) {
    lastCustomSelectEscapeAt = 0;
    lastCwdModalCancelAt = 0;
    if (!dialog.open) dialog.showModal();
  } else {
    openWindowTab(dialog);
  }
  startPortPolling();
  const targetSelect = $("sheetTargetSelect") as HTMLSelectElement;
  const focusTarget = customSelects.get(targetSelect)?.trigger ?? targetSelect;
  focusTarget.focus();
}

/** 改名只发名字；改连接参数才带 path/baudRate 或 shell/cwd */
async function submitSheet(ev: Event): Promise<void> {
  ev.preventDefault();
  const submit = $("sheetSubmit") as HTMLButtonElement;
  const err = $("sheetErr");
  const sheetSub = $("sheetSub");
  const originalSheetSub = sheetSub.textContent ?? "";
  err.textContent = "";
  submit.disabled = true;
  try {
    const name = (($("sheetName") as HTMLInputElement).value || "").trim();
    const editing = sheet.mode === "edit" ? sheet.session : null;
    if (sheetKind === "serial") {
      const path =
        portSelectionMode === "manual"
          ? (($("sheetPort") as HTMLInputElement).value || "").trim()
          : portSelectionMode === "detected"
            ? ($("sheetPortSelect") as HTMLSelectElement).value
            : "";
      if (!path) {
        throw new Error(
          portSelectionMode === "manual"
            ? "请填写完整串口设备节点"
            : "请选择串口设备，或在下拉中选择「手动输入其他设备节点」",
        );
      }
      if (/^\d+$/.test(path)) throw new Error("请填写完整设备节点，例如 COM3 或 /dev/ttyUSB0");
      const baudRate = readBaud();
      const serialParams = readSerialParams();
      if (editing) {
        const body: Record<string, unknown> = {};
        if (name !== (editing.name ?? "")) body.name = name;
        if (path !== (editing.params?.path ?? "")) body.path = path;
        if (baudRate !== (editing.params?.baudRate ?? DEFAULT_BAUD)) body.baudRate = baudRate;
        if (serialParams.dataBits !== normalizeDataBits(editing.params?.dataBits)) body.dataBits = serialParams.dataBits;
        if (serialParams.stopBits !== normalizeStopBits(editing.params?.stopBits)) body.stopBits = serialParams.stopBits;
        if (serialParams.parity !== normalizeParity(editing.params?.parity)) body.parity = serialParams.parity;
        if (serialParams.rtscts !== (editing.params?.rtscts === true)) body.rtscts = serialParams.rtscts;
        if (Object.keys(body).length === 0) return void dialogEl().close();
        await api(`/api/v1/sessions/${editing.id}`, { method: "PATCH", body: JSON.stringify(body) });
        await refreshSessions();
        afterReconfigure(editing.id, "串口配置已更新");
      } else {
        const created = (await api("/api/v1/sessions?reuse=true", {
          method: "POST",
          body: JSON.stringify({ kind: "serial", path, baudRate, ...serialParams, ...(name ? { name } : {}) }),
        })) as SessionInfo;
        localStorage.setItem(STORAGE_PORT, path);
        localStorage.setItem(STORAGE_BAUD, String(baudRate));
        localStorage.setItem(STORAGE_DATA_BITS, String(serialParams.dataBits));
        localStorage.setItem(STORAGE_STOP_BITS, String(serialParams.stopBits));
        localStorage.setItem(STORAGE_PARITY, serialParams.parity);
        localStorage.setItem(STORAGE_RTSCTS, String(serialParams.rtscts));
        localStorage.setItem(STORAGE_KIND, "serial");
        await refreshSessions();
        openTab(created);
      }
    } else {
      const shellSelect = $("sheetShell") as HTMLSelectElement;
      const customMode = shellSelect.value === SHELL_CUSTOM_VALUE;
      const argsRaw = customMode ? (($("sheetShellArgs") as HTMLInputElement).value || "") : "";
      const customPath = customMode ? (($("sheetShellCustom") as HTMLInputElement).value || "").trim() : "";
      if (customMode && !customPath) throw new Error("请填写自定义终端的可执行文件路径");
      const shell = customMode ? customPath : shellSelect.value;
      const args = customMode ? parseShellArgs(argsRaw) : undefined;
      // 工作目录是完整文件系统路径：只有空字符串表示未填，非空值（含合法首尾空格）原样提交
      const cwd = ($("sheetCwd") as HTMLInputElement).value || "";
      const elevated = canUseElevatedShell() && ($("sheetElevated") as HTMLInputElement).checked;
      if (elevated && (!editing || editing.params?.elevated !== true)) {
        sheetSub.textContent = "正在请求 Windows 管理员授权，请在 UAC 窗口中确认…";
      }
      if (editing) {
        const body: Record<string, unknown> = {};
        if (name !== (editing.name ?? "")) body.name = name;
        const prevShell = editing.params?.shell ?? "";
        const prevArgs = editing.params?.args ?? [];
        if (shell && shell !== prevShell) body.shell = shell;
        if (customMode) {
          const argsChanged =
            args!.length !== prevArgs.length || args!.some((value, index) => value !== prevArgs[index]);
          if (argsChanged) body.args = args;
        } else if (prevShell && !shellCache.some((s) => s.name === prevShell) && prevArgs.length > 0) {
          // 从自定义终端切回预设：清空旧自定义参数，避免继续传给预设终端
          body.args = [];
        }
        if (cwd !== (editing.params?.cwd ?? "")) body.cwd = cwd;
        if (canUseElevatedShell() && elevated !== (editing.params?.elevated === true)) body.elevated = elevated;
        if (Object.keys(body).length === 0) return void dialogEl().close();
        await api(`/api/v1/sessions/${editing.id}`, { method: "PATCH", body: JSON.stringify(body) });
        await refreshSessions();
        afterReconfigure(editing.id, "终端配置已更新");
      } else {
        const created = (await api("/api/v1/sessions", {
          method: "POST",
          body: JSON.stringify({
            kind: "shell",
            ...(shell ? { shell } : {}),
            ...(args && args.length > 0 ? { args } : {}),
            ...(cwd ? { cwd } : {}),
            ...(name ? { name } : {}),
            ...(elevated ? { elevated: true } : {}),
          }),
        })) as SessionInfo;
        if (shell) localStorage.setItem(STORAGE_SHELL, shell);
        if (customMode && argsRaw) localStorage.setItem(STORAGE_SHELL_ARGS, argsRaw);
        else localStorage.removeItem(STORAGE_SHELL_ARGS);
        localStorage.setItem(STORAGE_KIND, "shell");
        await refreshSessions();
        openTab(created);
      }
    }
    dialogEl().close();
  } catch (e) {
    sheetSub.textContent = originalSheetSub;
    err.textContent = (e as Error).message;
  } finally {
    submit.disabled = false;
  }
}

/** 改完配置：侧栏标题、标签页标题和状态都跟着更新 */
function afterReconfigure(id: string, note: string): void {
  const updated = lastSessions.find((x) => x.id === id);
  const rec = terminals.get(id);
  if (!rec) return;
  if (updated) {
    rec.kind = updated.kind;
    applyTabConnectionState(rec, updated.state);
    const title = rec.tab.querySelector(".term-title");
    if (title) title.textContent = tabTitleFor(updated);
    rec.buttons.mcp.disabled = updated.params?.elevated === true;
    rec.buttons.mcp.title = updated.params?.elevated === true ? "管理员终端不提供 MCP 接入" : "配置这个会话的 MCP 连接权限并复制连接配置";
    const row = Array.from(document.querySelectorAll<HTMLLIElement>("#sessionList li")).find((li) => li.dataset.id === id);
    if (row) syncSessionRowText(row, updated);
    syncWindowTitle();
  }
  setBarStatus(rec, note, "ok", 5000);
}

/* ---------------------------------------------------------------- 工作目录选择器 */

/** 静态文件夹图标；动态目录名/路径一律用 textContent 写入，避免把服务端字符串当 HTML */
const CWD_ITEM_ICON =
  '<svg class="cwd-item-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7A2.5 2.5 0 0 1 6 4.5h3.1c.7 0 1.36.28 1.85.78L12.2 6.5H18A2.5 2.5 0 0 1 20.5 9v8A2.5 2.5 0 0 1 18 19.5H6A2.5 2.5 0 0 1 3.5 17Z"/></svg>';

let cwdPickerSeq = 0;
let cwdPickerView: FsDirsView | null = null;
let cwdPickerLoading = false;
let cwdPickerError = "";
/** 最近一次请求的 path；undefined 表示不传 path（服务端默认目录），供「重试」复用 */
let cwdPickerLastRequested: string | undefined;
let cwdPickerFocusOnClose: "input" | "trigger" = "trigger";

function parseFsDirsView(value: unknown): FsDirsView {
  if (!value || typeof value !== "object") throw new Error("目录接口返回的数据格式异常");
  const raw = value as Record<string, unknown>;
  if (typeof raw.path !== "string" || raw.path === "") throw new Error("目录接口返回的数据格式异常");
  if (!(raw.parent === null || typeof raw.parent === "string")) throw new Error("目录接口返回的数据格式异常");
  if (!Array.isArray(raw.roots) || !Array.isArray(raw.directories)) throw new Error("目录接口返回的数据格式异常");
  const roots: FsRoot[] = [];
  for (const item of raw.roots) {
    if (item && typeof item === "object" && typeof item.name === "string" && typeof item.path === "string") {
      roots.push({ name: item.name, path: item.path });
    }
  }
  const directories: FsDirEntry[] = [];
  for (const item of raw.directories) {
    if (item && typeof item === "object" && typeof item.name === "string" && typeof item.path === "string") {
      directories.push({ name: item.name, path: item.path });
    }
  }
  return { path: raw.path, parent: raw.parent, roots, directories };
}

function cwdPickerErrorMessage(err: unknown): string {
  // 不裁剪后端消息本体：路径可能合法地带首尾空格，错误文案里的路径也原样呈现
  const raw = err instanceof Error ? err.message || "" : "";
  const trimmed = raw.trim();
  if (!trimmed || /failed to fetch|networkerror|load failed/i.test(trimmed)) {
    return "无法连接到服务，请检查连接后重试";
  }
  if (/^\d{3}$/.test(trimmed)) return `读取目录失败（HTTP ${trimmed}）`;
  return raw;
}

function renderCwdPicker(): void {
  const dialog = $("cwdPickerDialog") as HTMLDialogElement;
  const activeBefore = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const activeKey = activeBefore?.dataset.focusKey ?? null;
  const view = cwdPickerView;
  const loading = cwdPickerLoading;
  const pathEl = $("cwdPickerPath");
  pathEl.textContent = view ? view.path : loading ? "正在读取…" : "—";
  pathEl.title = view ? view.path : "";

  const rootsBox = $("cwdPickerRoots");
  rootsBox.replaceChildren();
  rootsBox.hidden = !view || view.roots.length === 0;
  if (view && view.roots.length > 0) {
    const fragment = document.createDocumentFragment();
    for (const root of view.roots) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "cwd-root";
      button.textContent = root.name;
      button.title = `打开 ${root.path}`;
      button.dataset.path = root.path;
      button.dataset.focusKey = `root:${root.path}`;
      button.setAttribute("aria-pressed", String(root.path === view.path));
      button.addEventListener("click", () => void loadCwdDir(root.path));
      fragment.appendChild(button);
    }
    rootsBox.appendChild(fragment);
  }

  const up = $("cwdPickerUp") as HTMLButtonElement;
  up.disabled = !view || !view.parent;

  const status = $("cwdPickerStatus");
  status.dataset.loading = String(loading);
  if (loading) status.textContent = "正在读取目录…";
  else if (view) status.textContent = view.directories.length === 0 ? "此目录下没有子目录" : `共 ${view.directories.length} 个子目录`;
  else status.textContent = "";

  $("cwdPickerErrorText").textContent = cwdPickerError;
  $("cwdPickerError").hidden = cwdPickerError === "";

  const list = $("cwdPickerList");
  list.replaceChildren();
  list.hidden = !view;
  list.setAttribute("aria-busy", String(loading));
  if (view) {
    if (view.directories.length === 0) {
      const empty = document.createElement("div");
      empty.className = "cwd-empty";
      empty.textContent = "此目录下没有子目录，可选择当前文件夹";
      list.appendChild(empty);
    } else {
      const fragment = document.createDocumentFragment();
      for (const entry of view.directories) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "cwd-item";
        button.dataset.path = entry.path;
        button.dataset.focusKey = `dir:${entry.path}`;
        button.title = entry.path;
        button.innerHTML = CWD_ITEM_ICON;
        const name = document.createElement("span");
        name.className = "cwd-item-name";
        name.textContent = entry.name;
        const chevron = document.createElement("span");
        chevron.className = "cwd-item-chevron";
        chevron.setAttribute("aria-hidden", "true");
        chevron.textContent = "›";
        button.append(name, chevron);
        button.addEventListener("click", () => void loadCwdDir(entry.path));
        fragment.appendChild(button);
      }
      list.appendChild(fragment);
    }
  }

  const confirm = $("cwdPickerConfirm") as HTMLButtonElement;
  confirm.disabled = loading || !view;
  if (confirm.disabled) {
    confirm.title = loading ? "目录读取完成后才能确认" : "当前没有可选择的目录";
  } else if (view) {
    confirm.title = `选择 ${view.path}`;
  }

  // 重建根/子目录按钮时把键盘焦点接住：同一入口还在就回到同一入口，否则落到新列表首项或确认按钮
  if (dialog.open && activeBefore && document.activeElement !== activeBefore) {
    let target: HTMLElement | null = null;
    if (activeKey) {
      target =
        Array.from(dialog.querySelectorAll<HTMLElement>("[data-focus-key]")).find(
          (el) => el.dataset.focusKey === activeKey && !(el as HTMLButtonElement).disabled && el.offsetParent !== null,
        ) ?? null;
      if (!target && (activeKey.startsWith("dir:") || activeKey.startsWith("root:"))) {
        target =
          list.querySelector<HTMLElement>(".cwd-item") ??
          (!confirm.disabled ? confirm : !up.disabled ? up : ($("cwdPickerCancel") as HTMLButtonElement));
      }
    }
    if (!target && activeBefore.id) {
      const byId = document.getElementById(activeBefore.id) as HTMLElement | null;
      if (byId && dialog.contains(byId) && byId.offsetParent !== null && !(byId as HTMLButtonElement).disabled) {
        target = byId;
      }
    }
    if (!target && (activeBefore.id === "cwdPickerRetry" || activeBefore.id === "cwdPickerDefault")) {
      target =
        list.querySelector<HTMLElement>(".cwd-item") ??
        (!confirm.disabled ? confirm : !up.disabled ? up : ($("cwdPickerCancel") as HTMLButtonElement));
    }
    target?.focus({ preventScroll: true });
  }
}

/**
 * 读取一个目录。新请求立即递增序号；只有最后一次请求的响应能写入界面，
 * 失败时保留上一个有效目录与列表（初始就失败则没有可确认的目录）。
 */
async function loadCwdDir(requestedPath?: string): Promise<void> {
  const dialog = $("cwdPickerDialog") as HTMLDialogElement;
  if (!dialog.open) return;
  // 只有 undefined/空字符串才回退服务端默认目录；非空路径（包括首尾空格）必须逐字符保留
  const requested = requestedPath ?? "";
  const seq = ++cwdPickerSeq;
  cwdPickerLastRequested = requested === "" ? undefined : requested;
  cwdPickerLoading = true;
  cwdPickerError = "";
  renderCwdPicker();
  try {
    const endpoint =
      cwdPickerLastRequested === undefined
        ? "/api/v1/fs/dirs"
        : `/api/v1/fs/dirs?path=${encodeURIComponent(cwdPickerLastRequested)}`;
    const data: unknown = await api(endpoint);
    if (seq !== cwdPickerSeq || !dialog.open) return;
    const view = parseFsDirsView(data);
    cwdPickerView = view;
    cwdPickerError = "";
    cwdPickerLoading = false;
    renderCwdPicker();
  } catch (err) {
    if (seq !== cwdPickerSeq || !dialog.open) return;
    cwdPickerLoading = false;
    cwdPickerError = cwdPickerErrorMessage(err);
    renderCwdPicker();
  }
}

async function openCwdPicker(): Promise<void> {
  // viewer 不会进入可编辑弹窗；这里再守一道，避免任何程序化调用绕过只读限制
  if (role !== "operator" && role !== "agent") return;
  const host = dialogEl();
  const hostModal = host.open && host.classList.contains("sheet-modal");
  const dialog = $("cwdPickerDialog") as HTMLDialogElement;
  if (hostModal) {
    // 会话设置是顶层模态弹窗：目录选择器也切到模态形态并叠在它上面
    if (dialog.open) {
      if (dialog.classList.contains("sheet-modal")) return;
      await closeDialogAndWait(dialog);
    }
    cwdPickerFocusOnClose = "trigger";
    cwdPickerView = null;
    cwdPickerError = "";
    cwdPickerLastRequested = undefined;
    cwdPickerLoading = true;
    renderCwdPicker();
    detachDialogAsModal(dialog);
    lastCwdModalCancelAt = 0;
    if (!dialog.open) dialog.showModal();
    const initial = ($("sheetCwd") as HTMLInputElement).value;
    void loadCwdDir(initial === "" ? undefined : initial);
    return;
  }
  if (dialog.classList.contains("sheet-modal")) {
    await closeDialogAndWait(dialog);
    attachDialogAsWindow(dialog);
  }
  if (dialog.open) {
    openWindowTab(dialog);
    return;
  }
  cwdPickerFocusOnClose = "trigger";
  cwdPickerView = null;
  cwdPickerError = "";
  cwdPickerLastRequested = undefined;
  cwdPickerLoading = true;
  renderCwdPicker();
  attachDialogAsWindow(dialog);
  openWindowTab(dialog);
  const initial = ($("sheetCwd") as HTMLInputElement).value;
  void loadCwdDir(initial === "" ? undefined : initial);
}

function finishCwdPickerClose(): void {
  const picker = $("cwdPickerDialog") as HTMLDialogElement;
  // close 事件可能延迟到重新打开之后才到达：此时保留新打开的目录选择器状态
  if (picker.open) return;
  cwdPickerSeq++;
  cwdPickerLoading = false;
  cwdPickerView = null;
  cwdPickerError = "";
  cwdPickerLastRequested = undefined;
  renderCwdPicker();
  // 目录选择器关闭后恢复为工作区窗口形态，供「添加会话」继续复用
  attachDialogAsWindow(picker);
  const wantInput = cwdPickerFocusOnClose === "input";
  cwdPickerFocusOnClose = "trigger";
  // 外层会话窗口仍开着才恢复焦点；确认后落在工作目录输入框，其余情况回到文件夹按钮
  if (!dialogEl().open) return;
  if (dialogEl().classList.contains("window-tab") && !dialogEl().classList.contains("active")) openWindowTab(dialogEl());
  if (wantInput) {
    const input = $("sheetCwd") as HTMLInputElement;
    if (!input.isConnected) return;
    input.focus({ preventScroll: true });
    const end = input.value.length;
    input.setSelectionRange(end, end);
  } else {
    const trigger = $("sheetCwdBrowse") as HTMLButtonElement;
    if (trigger.isConnected) trigger.focus({ preventScroll: true });
  }
}

function closeCwdPicker(focusOnClose: "input" | "trigger"): void {
  const dialog = $("cwdPickerDialog") as HTMLDialogElement;
  cwdPickerFocusOnClose = focusOnClose;
  cwdPickerSeq++;
  cwdPickerLoading = false;
  if (dialog.open) dialog.close();
  else finishCwdPickerClose();
}

function confirmCwdPicker(): void {
  const dialog = $("cwdPickerDialog") as HTMLDialogElement;
  const view = cwdPickerView;
  if (!dialog.open || cwdPickerLoading || !view) return;
  const input = $("sheetCwd") as HTMLInputElement;
  input.value = view.path;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  closeCwdPicker("input");
}

function initCwdPicker(): void {
  $("sheetCwdBrowse").addEventListener("click", () => void openCwdPicker());
  $("cwdPickerCancel").addEventListener("click", () => closeCwdPicker("trigger"));
  $("cwdPickerConfirm").addEventListener("click", confirmCwdPicker);
  $("cwdPickerUp").addEventListener("click", () => {
    const parent = cwdPickerView?.parent;
    if (parent) void loadCwdDir(parent);
  });
  $("cwdPickerRetry").addEventListener("click", () => void loadCwdDir(cwdPickerLastRequested));
  $("cwdPickerDefault").addEventListener("click", () => void loadCwdDir(undefined));
  const dialog = $("cwdPickerDialog") as HTMLDialogElement;
  dialog.addEventListener(
    "keydown",
    (ev) => {
      if (!dialog.classList.contains("sheet-modal") || ev.key !== "Escape") return;
      // 在 keydown 阶段阻止浏览器关闭 watcher，再手动只关闭上层目录选择器，避免同一次 Esc 连带关闭下层会话设置弹窗
      ev.preventDefault();
      ev.stopPropagation();
      closeCwdPicker("trigger");
    },
    true,
  );
  dialog.addEventListener("keydown", (ev) => {
    if (dialog.classList.contains("sheet-modal")) ev.stopPropagation();
  });
  dialog.addEventListener("cancel", (ev) => {
    if (dialog.classList.contains("sheet-modal")) {
      // 模态叠在会话设置之上时交给浏览器原生关闭；记录时间戳，阻止同一次 Esc 继续关闭下层会话设置弹窗
      cwdPickerFocusOnClose = "trigger";
      lastCwdModalCancelAt = Date.now();
      return;
    }
    ev.preventDefault();
    closeCwdPicker("trigger");
  });
  dialog.addEventListener("close", finishCwdPickerClose);
}

/* ---------------------------------------------------------------- 自定义下拉菜单 */

/**
 * 原生 select 继续作为唯一的值/表单状态来源；可见的触发器和浮层只是它的呈现层。
 * 选项、方向键、输入法/读屏语义与原有 change 监听均保留，菜单外观对齐登录后 Platform 实拍：
 * 圆角实色浮层、分组标题、选中项对勾 + 高亮、分隔线后带图标的操作项。
 */
const CUSTOM_SELECT_ICONS = {
  plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  terminal: SESSION_ICON_TERMINAL,
  serial: SESSION_ICON_SERIAL,
} as const;

interface CustomSelectConfig {
  heading: string;
  optionIcon: string;
  actionValues: ReadonlySet<string>;
  placeholder: string;
  minWidth: number;
}

interface CustomSelectController {
  select: HTMLSelectElement;
  wrap: HTMLDivElement;
  trigger: HTMLButtonElement;
  iconEl: HTMLSpanElement;
  valueEl: HTMLSpanElement;
  menu: HTMLDivElement;
  menuId: string;
  headingId: string;
  config: CustomSelectConfig;
  open: boolean;
  activeIndex: number;
  optionEls: HTMLDivElement[];
  typeBuffer: string;
  typeTimer: number | null;
  observer: MutationObserver;
}

const customSelects = new Map<HTMLSelectElement, CustomSelectController>();
/** 自定义下拉刚被 Esc 收起的时间戳；模态会话设置据此拦截同一次 Esc 触发的原生 cancel，避免连带关闭整个弹窗 */
let lastCustomSelectEscapeAt = 0;
/** 上层模态目录选择器刚因 Esc 触发 cancel 的时间戳；阻止同一次 Esc 继续关闭下层的会话设置弹窗 */
let lastCwdModalCancelAt = 0;
const customSelectConfigs = new Map<string, CustomSelectConfig>([
  [
    "sheetTargetSelect",
    {
      heading: "会话目标",
      optionIcon: "",
      actionValues: new Set([TARGET_SERIAL_MANUAL_VALUE, TARGET_SHELL_CUSTOM_VALUE]),
      placeholder: "选择串口设备或本地终端",
      minWidth: 260,
    },
  ],
  [
    "sheetPortSelect",
    {
      heading: "串口设备",
      optionIcon: CUSTOM_SELECT_ICONS.serial,
      actionValues: new Set([PORT_MANUAL_VALUE]),
      placeholder: "选择串口设备",
      minWidth: 160,
    },
  ],
  [
    "sheetBaudPreset",
    {
      heading: "波特率",
      optionIcon: "",
      actionValues: new Set([BAUD_CUSTOM_VALUE]),
      placeholder: "选择波特率",
      minWidth: 160,
    },
  ],
  [
    "sheetShell",
    {
      heading: "终端",
      optionIcon: CUSTOM_SELECT_ICONS.terminal,
      actionValues: new Set([SHELL_CUSTOM_VALUE]),
      placeholder: "选择终端",
      minWidth: 160,
    },
  ],
  [
    "mcpPermission",
    {
      heading: "连接权限",
      optionIcon: "",
      actionValues: new Set<string>(),
      placeholder: "选择连接权限",
      minWidth: 160,
    },
  ],
  [
    "agentsClient",
    {
      heading: "客户端类型",
      optionIcon: "",
      actionValues: new Set<string>(),
      placeholder: "选择客户端类型",
      minWidth: 160,
    },
  ],
  [
    "agentsRole",
    {
      heading: "角色",
      optionIcon: "",
      actionValues: new Set<string>(),
      placeholder: "选择角色",
      minWidth: 160,
    },
  ],
  [
    "agentsScope",
    {
      heading: "会话范围",
      optionIcon: "",
      actionValues: new Set<string>(),
      placeholder: "选择会话范围",
      minWidth: 160,
    },
  ],
  [
    "agentsRevealTarget",
    {
      heading: "智能体工具",
      optionIcon: "",
      actionValues: new Set<string>(),
      placeholder: "选择智能体工具",
      minWidth: 160,
    },
  ],
  [
    "agentsTplTarget",
    {
      heading: "目标客户端",
      optionIcon: "",
      actionValues: new Set<string>(),
      placeholder: "选择目标客户端",
      minWidth: 160,
    },
  ],
  [
    "auditOk",
    {
      heading: "结果",
      optionIcon: "",
      actionValues: new Set<string>(),
      placeholder: "全部结果",
      minWidth: 160,
    },
  ],
  [
    "auditRole",
    {
      heading: "角色",
      optionIcon: "",
      actionValues: new Set<string>(),
      placeholder: "全部角色",
      minWidth: 160,
    },
  ],
  [
    "auditAction",
    {
      heading: "动作",
      optionIcon: "",
      actionValues: new Set<string>(),
      placeholder: "全部动作",
      minWidth: 160,
    },
  ],
  [
    "auditLimit",
    {
      heading: "每页条数",
      optionIcon: "",
      actionValues: new Set<string>(),
      placeholder: "每页条数",
      minWidth: 160,
    },
  ],
]);
let customSelectSeq = 0;

function renderCustomSelectIcon(
  icon: HTMLElement,
  option: HTMLOptionElement | null | undefined,
  config: CustomSelectConfig,
): void {
  icon.replaceChildren();
  const iconUrl = option?.dataset.icon ?? "";
  if (iconUrl.startsWith("data:image/")) {
    const image = document.createElement("img");
    image.src = iconUrl;
    image.alt = "";
    image.draggable = false;
    icon.append(image);
    icon.hidden = false;
    return;
  }
  const semantic = option?.dataset.iconKind as keyof typeof CUSTOM_SELECT_ICONS | undefined;
  const action = option ? config.actionValues.has(option.value) : false;
  const markup = action ? CUSTOM_SELECT_ICONS.plus : semantic && CUSTOM_SELECT_ICONS[semantic] ? CUSTOM_SELECT_ICONS[semantic] : config.optionIcon;
  if (markup) {
    icon.innerHTML = markup;
    icon.hidden = false;
  } else {
    icon.hidden = true;
  }
}

function syncEnhancedSelect(select: HTMLSelectElement): void {
  const c = customSelects.get(select);
  if (!c) return;
  c.wrap.hidden = select.hidden;
  const disabled = select.disabled || select.options.length === 0;
  c.trigger.disabled = disabled;
  if (disabled || select.hidden) closeCustomSelect(c);
  const chosen = select.selectedIndex >= 0 ? select.options[select.selectedIndex] : null;
  const label = chosen?.textContent ?? c.config.placeholder;
  renderCustomSelectIcon(c.iconEl, chosen, c.config);
  c.valueEl.textContent = label;
  c.trigger.title = label;
  rebuildCustomSelectMenu(c);
  if (c.open) {
    c.activeIndex = preferredCustomSelectIndex(c);
    positionCustomSelectMenu(c);
    setCustomSelectActive(c, c.activeIndex, true);
  }
}

/** 当前选中项可用就停在它上面；选中项是禁用占位时落到第一个可用项（取消/手动输入等）。 */
function preferredCustomSelectIndex(c: CustomSelectController): number {
  const options = Array.from(c.select.options);
  const selected = c.select.selectedIndex;
  if (selected >= 0 && options[selected] && !options[selected].disabled) return selected;
  return options.findIndex((option) => !option.disabled);
}

function rebuildCustomSelectMenu(c: CustomSelectController): void {
  const options = Array.from(c.select.options);
  const selectedIndex = c.select.selectedIndex;
  c.menu.replaceChildren();
  c.optionEls = [];

  const heading = document.createElement("div");
  heading.className = "ui-select-heading";
  heading.id = c.headingId;
  heading.textContent = c.config.heading;
  c.menu.append(heading);

  let dividerAdded = false;
  options.forEach((option, index) => {
    const action = c.config.actionValues.has(option.value);
    if (action && !dividerAdded && index > 0) {
      const divider = document.createElement("div");
      divider.className = "ui-select-divider";
      divider.setAttribute("role", "separator");
      c.menu.append(divider);
      dividerAdded = true;
    }
    const selected = index === selectedIndex;
    const el = document.createElement("div");
    el.className = "ui-select-option";
    el.id = `${c.menuId}-opt-${index}`;
    el.dataset.index = String(index);
    el.setAttribute("role", "option");
    el.setAttribute("aria-selected", String(selected));
    if (option.disabled) el.setAttribute("aria-disabled", "true");

    // 前导图标显示程序真实图标；无图标时回退到串口/终端语义图标或自定义动作图标。
    const icon = document.createElement("span");
    icon.className = "ui-select-option-icon";
    icon.setAttribute("aria-hidden", "true");
    renderCustomSelectIcon(icon, option, c.config);
    if (!icon.hidden) el.append(icon);

    const text = document.createElement("span");
    text.className = "ui-select-option-label";
    text.textContent = option.textContent ?? option.label;
    el.title = text.textContent;
    el.append(text);
    c.menu.append(el);
    c.optionEls.push(el);
  });

  if (options.length === 0) {
    const empty = document.createElement("div");
    empty.className = "ui-select-empty";
    empty.textContent = c.config.placeholder;
    c.menu.append(empty);
  }
}

function openCustomSelect(c: CustomSelectController): void {
  if (c.trigger.disabled || c.select.hidden || c.select.options.length === 0) return;
  for (const other of customSelects.values()) {
    if (other !== c) closeCustomSelect(other);
  }
  c.open = true;
  c.trigger.setAttribute("aria-expanded", "true");
  c.menu.hidden = false;
  rebuildCustomSelectMenu(c);
  c.activeIndex = preferredCustomSelectIndex(c);
  positionCustomSelectMenu(c);
  setCustomSelectActive(c, c.activeIndex, true);
}

function closeCustomSelect(c: CustomSelectController, focusTrigger = false): void {
  if (c.typeTimer !== null) {
    clearTimeout(c.typeTimer);
    c.typeTimer = null;
  }
  c.typeBuffer = "";
  if (!c.open) return;
  c.open = false;
  c.activeIndex = -1;
  c.trigger.setAttribute("aria-expanded", "false");
  c.trigger.removeAttribute("aria-activedescendant");
  c.menu.hidden = true;
  for (const el of c.optionEls) el.classList.remove("is-active");
  if (focusTrigger && !c.trigger.disabled) c.trigger.focus({ preventScroll: true });
}

function closeCustomSelects(): void {
  for (const c of customSelects.values()) closeCustomSelect(c);
}

function positionCustomSelectMenu(c: CustomSelectController): void {
  if (!c.open) return;
  const rect = c.trigger.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const gap = 4;
  const edge = 8;
  const width = Math.min(Math.max(rect.width, c.config.minWidth), Math.max(160, vw - edge * 2));
  const left = Math.min(Math.max(rect.left, edge), Math.max(edge, vw - width - edge));
  const spaceBelow = Math.max(0, vh - rect.bottom - gap - edge);
  const spaceAbove = Math.max(0, rect.top - gap - edge);

  c.menu.style.visibility = "hidden";
  c.menu.style.width = `${Math.round(width)}px`;
  c.menu.style.left = `${Math.round(left)}px`;
  c.menu.style.right = "auto";
  c.menu.style.top = "0px";
  c.menu.style.maxHeight = "none";
  const natural = c.menu.offsetHeight;
  const fitsBelow = natural <= spaceBelow;
  const fitsAbove = natural <= spaceAbove;
  const below = fitsBelow || (!fitsAbove && spaceBelow >= spaceAbove);
  const available = below ? spaceBelow : spaceAbove;
  c.menu.style.maxHeight = `${Math.max(0, Math.min(natural, available))}px`;
  const height = c.menu.offsetHeight;
  const rawTop = below ? rect.bottom + gap : rect.top - gap - height;
  const top = Math.min(Math.max(edge, rawTop), Math.max(edge, vh - height - edge));
  c.menu.style.top = `${Math.round(top)}px`;
  c.menu.style.visibility = "";
}

function setCustomSelectActive(c: CustomSelectController, index: number, scroll: boolean): void {
  if (!c.open || c.optionEls.length === 0 || index < 0 || index >= c.optionEls.length) {
    c.activeIndex = -1;
    for (const el of c.optionEls) el.classList.remove("is-active");
    c.trigger.removeAttribute("aria-activedescendant");
    return;
  }
  const next = index;
  c.activeIndex = next;
  c.optionEls.forEach((el, i) => el.classList.toggle("is-active", i === next));
  const active = c.optionEls[next];
  if (!active) return;
  c.trigger.setAttribute("aria-activedescendant", active.id);
  if (scroll) active.scrollIntoView({ block: "nearest" });
}

function moveCustomSelectActive(c: CustomSelectController, key: string): void {
  const count = c.optionEls.length;
  if (count === 0) return;
  if (key === "Home" || key === "End") {
    for (let i = 0; i < count; i += 1) {
      const index = key === "Home" ? i : count - 1 - i;
      if (c.optionEls[index]?.getAttribute("aria-disabled") !== "true") {
        setCustomSelectActive(c, index, true);
        return;
      }
    }
    return;
  }
  let next = c.activeIndex;
  const dir = key === "ArrowDown" ? 1 : -1;
  next = (Math.max(0, c.activeIndex) + dir + count) % count;
  // 跳过禁用项；全部禁用时保持原位。
  for (let tries = 0; tries < count; tries += 1) {
    const el = c.optionEls[next];
    if (el && el.getAttribute("aria-disabled") !== "true") break;
    next = (next + dir + count) % count;
  }
  setCustomSelectActive(c, next, true);
}

function chooseCustomSelectOption(c: CustomSelectController, index: number): void {
  const option = c.select.options[index];
  if (!option || option.disabled) return;
  const previous = c.select.value;
  const action = c.config.actionValues.has(option.value);
  if (previous !== option.value) c.select.value = option.value;
  closeCustomSelect(c);
  // 只对真实变化或操作项派发 change：与原生 select 一致，并驱动页面既有的焦点迁移/输入同步。
  if (action || previous !== option.value) c.select.dispatchEvent(new Event("change", { bubbles: true }));
  syncEnhancedSelect(c.select);
  const active = document.activeElement;
  if (!active || active === c.trigger || active === document.body || !active.isConnected) {
    c.trigger.focus({ preventScroll: true });
  }
}

function handleCustomSelectKey(c: CustomSelectController, ev: KeyboardEvent): void {
  if (c.trigger.disabled) return;
  const key = ev.key;
  if (key === "ArrowDown" || key === "ArrowUp" || key === "Home" || key === "End") {
    ev.preventDefault();
    if (!c.open) openCustomSelect(c);
    else moveCustomSelectActive(c, key);
    return;
  }
  if (key === "Enter" || key === " ") {
    ev.preventDefault();
    if (!c.open) openCustomSelect(c);
    else if (c.activeIndex >= 0) chooseCustomSelectOption(c, c.activeIndex);
    return;
  }
  if (key === "Escape") {
    if (c.open) {
      ev.preventDefault();
      ev.stopPropagation();
      lastCustomSelectEscapeAt = Date.now();
      closeCustomSelect(c, true);
    }
    return;
  }
  if (key === "Tab") {
    if (c.open) closeCustomSelect(c);
    return;
  }
  if (ev.ctrlKey || ev.metaKey || ev.altKey || key.length !== 1) return;
  // 英文字母/数字首字定位；连续键入时匹配更长的前缀。
  if (c.typeTimer !== null) clearTimeout(c.typeTimer);
  c.typeBuffer += key.toLocaleLowerCase();
  const query = c.typeBuffer;
  c.typeTimer = window.setTimeout(() => {
    c.typeTimer = null;
    c.typeBuffer = "";
  }, 650);
  if (!c.open) openCustomSelect(c);
  const labels = c.optionEls.map((el) => (el.textContent ?? "").trim().toLocaleLowerCase());
  const start = Math.max(0, c.activeIndex);
  for (let step = 1; step <= labels.length; step += 1) {
    const idx = (start + step) % labels.length;
    if (labels[idx]?.startsWith(query)) {
      ev.preventDefault();
      setCustomSelectActive(c, idx, true);
      return;
    }
  }
}

function enhanceCustomSelect(select: HTMLSelectElement, config: CustomSelectConfig): void {
  if (customSelects.has(select)) return;
  customSelectSeq += 1;
  const menuId = `ui-select-menu-${customSelectSeq}`;
  const headingId = `ui-select-heading-${customSelectSeq}`;

  const wrap = document.createElement("div");
  wrap.className = "ui-select";
  select.parentNode?.insertBefore(wrap, select);
  wrap.appendChild(select);
  select.classList.add("ui-select-native");
  select.tabIndex = -1;
  select.setAttribute("aria-hidden", "true");

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "ui-select-trigger";
  trigger.id = `${select.id}-trigger`;
  trigger.setAttribute("role", "combobox");
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-controls", menuId);
  const nativeLabel = select.getAttribute("aria-label");
  if (nativeLabel) trigger.setAttribute("aria-label", nativeLabel);
  const iconEl = document.createElement("span");
  iconEl.className = "ui-select-leading-icon";
  iconEl.setAttribute("aria-hidden", "true");
  iconEl.hidden = true;
  const valueEl = document.createElement("span");
  valueEl.className = "ui-select-value";
  const chevrons = document.createElement("span");
  chevrons.className = "ui-select-chevrons";
  chevrons.setAttribute("aria-hidden", "true");
  chevrons.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
  trigger.append(iconEl, valueEl, chevrons);

  const menu = document.createElement("div");
  menu.className = "ui-select-menu";
  menu.id = menuId;
  menu.hidden = true;
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-labelledby", headingId);

  wrap.append(trigger, menu);
  const c: CustomSelectController = {
    select,
    wrap,
    trigger,
    iconEl,
    valueEl,
    menu,
    menuId,
    headingId,
    config,
    open: false,
    activeIndex: -1,
    optionEls: [],
    typeBuffer: "",
    typeTimer: null,
    observer: new MutationObserver(() => syncEnhancedSelect(select)),
  };
  customSelects.set(select, c);

  trigger.addEventListener("click", () => {
    if (c.open) closeCustomSelect(c, true);
    else openCustomSelect(c);
  });
  trigger.addEventListener("keydown", (ev) => handleCustomSelectKey(c, ev));
  // 阻止按下选项时把焦点从触发器带走；点击仍会正常触发。
  menu.addEventListener("mousedown", (ev) => ev.preventDefault());
  menu.addEventListener("click", (ev) => {
    const target = ev.target instanceof Element ? ev.target.closest<HTMLDivElement>(".ui-select-option") : null;
    if (!target || target.getAttribute("aria-disabled") === "true") return;
    chooseCustomSelectOption(c, Number(target.dataset.index));
  });
  c.observer.observe(select, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["hidden", "disabled"] });
  syncEnhancedSelect(select);
}

function initCustomSelects(): void {
  for (const [id, config] of customSelectConfigs) {
    const select = document.getElementById(id);
    if (select instanceof HTMLSelectElement) enhanceCustomSelect(select, config);
  }
  document.addEventListener(
    "pointerdown",
    (ev) => {
      const target = ev.target instanceof Node ? ev.target : null;
      for (const c of customSelects.values()) {
        if (c.open && (!target || !c.wrap.contains(target))) closeCustomSelect(c);
      }
    },
    true,
  );
  document.addEventListener(
    "scroll",
    (ev) => {
      const target = ev.target instanceof Node ? ev.target : null;
      for (const c of customSelects.values()) {
        if (c.open && (!target || !c.menu.contains(target))) closeCustomSelect(c);
      }
    },
    true,
  );
  window.addEventListener("resize", () => {
    for (const c of customSelects.values()) if (c.open) positionCustomSelectMenu(c);
  });
}

function initBaudOptions(): void {
  const select = $("sheetBaudPreset") as HTMLSelectElement;
  select.replaceChildren();
  for (const b of BAUD_RATES) {
    const opt = document.createElement("option");
    opt.value = String(b);
    opt.textContent = String(b);
    select.appendChild(opt);
  }
  const custom = document.createElement("option");
  custom.value = BAUD_CUSTOM_VALUE;
  custom.textContent = "自定义数值…";
  select.appendChild(custom);
  baudCustomOption = custom;
  syncBaudPreset();
}

/* ---------------------------------------------------------------- MCP 连接 */

type McpRole = "viewer" | "agent" | "operator";
type McpScope = "local" | "lan";
interface McpConfig {
  mcpServers: Record<string, { command: string; args: string[] }>;
}
interface McpVariant {
  available: boolean;
  url: string | null;
  args: string[];
  config: McpConfig | null;
  addresses?: string[];
  reason?: string;
}
interface McpInfo {
  session: { id: string };
  label: string;
  role: McpRole;
  permissions?: McpRole[];
  configured?: boolean;
  url: string;
  command: string;
  args: string[];
  config: McpConfig;
  local: McpVariant;
  lan: McpVariant;
}

const MCP_ROLE_TEXT: Record<McpRole, string> = {
  viewer: "只读 · viewer",
  agent: "读写 · agent",
  operator: "完全控制 · operator",
};
let lastMcp: McpInfo | null = null;
/** 当前 MCP 窗口对应的会话 id；标题后缀跟随该会话名，会话改名后同步刷新 */
let mcpSessionId: string | null = null;
let mcpShowToken = false;
let mcpScope: McpScope = "local";
let mcpOpenSeq = 0;

/** MCP 窗口标题：`MCP 连接 · <会话名>`；每个会话的 MCP 连接各不相同，不常驻侧栏入口。 */
function setMcpDialogTitle(sessionId: string | null): void {
  const dialog = $("mcpDialog") as HTMLDialogElement;
  const session = sessionId ? lastSessions.find((item) => item.id === sessionId) : undefined;
  const title = session ? `MCP 连接 · ${sessionRowLabel(session)}` : "MCP 连接";
  dialog.dataset.windowTitle = title;
  const heading = document.getElementById("mcpTitle");
  if (heading) heading.textContent = title;
}

function mcpVariantFor(info: McpInfo, scope: McpScope): McpVariant {
  return scope === "lan" ? info.lan : info.local;
}

/** 展示时把 token 打码，复制时才用真值 */
function mcpPretty(variant: McpVariant): string {
  if (!variant.config) return "";
  const clone = JSON.parse(JSON.stringify(variant.config)) as McpConfig;
  for (const entry of Object.values(clone.mcpServers)) {
    const at = entry.args.indexOf("--token");
    if (at >= 0 && at + 1 < entry.args.length) entry.args[at + 1] = "<token>";
  }
  return JSON.stringify(clone, null, 2);
}

function syncMcpPermissionControl(): void {
  const select = $("mcpPermission") as HTMLSelectElement;
  const hint = $("mcpPermissionHint");
  const info = lastMcp;
  if (!info) {
    select.disabled = true;
    syncEnhancedSelect(select);
    hint.textContent = "仅影响这条 MCP 连接";
    return;
  }
  select.value = info.role;
  // 服务端只允许 operator 修改；其他角色打开时只读展示这条连接的实际权限
  const canEditPermission = role === "operator" && (info.permissions?.length ?? 0) > 0;
  select.disabled = !canEditPermission;
  if (role === "operator" && !canEditPermission) hint.textContent = "当前运行的服务尚未加载权限配置接口，重启桌面端后可用";
  else if (role === "operator") hint.textContent = "仅影响这条 MCP 连接；修改后立即生效";
  else if (role === "agent") hint.textContent = "仅 operator 可修改连接权限；当前只读展示";
  else hint.textContent = "只读角色只能查看；连接权限仅 operator 可修改";
  syncEnhancedSelect(select);
}

/** 兼容尚未加载新接口的旧服务进程：至少保留原有单份配置预览，不把弹窗直接打崩。 */
function normalizeMcpInfo(raw: any, sessionId: string): McpInfo {
  const info = raw as McpInfo;
  if (info.local && info.lan) return { ...info, session: info.session ?? { id: sessionId } };
  return {
    ...info,
    session: { id: sessionId },
    permissions: [],
    configured: false,
    local: { available: true, url: info.url, args: info.args, config: info.config },
    lan: {
      available: false,
      url: null,
      args: [],
      config: null,
      reason: "当前运行的服务尚未加载局域网配置接口，重启桌面端后可用",
    },
  };
}

function applyMcpInfo(info: McpInfo): void {
  lastMcp = info;
  if (mcpScope === "lan" && !info.lan.available) mcpScope = "local";
  $("mcpState").textContent = "已就绪";
  $("mcpState").dataset.ok = "true";
  $("mcpLabel").textContent = info.label;
  $("mcpRole").textContent = `${info.role} 权限`;
  syncMcpPermissionControl();
  const base = `--session ${info.session.id} 让 read/write 省略 id 时直接作用于当前会话；配置里的 token 绑定这条连接，修改权限后立即按新权限生效。`;
  $("mcpHint").textContent = info.lan.available ? base : `${base} 局域网配置不可用：${info.lan.reason}。`;
}

function renderMcp(): void {
  if (!lastMcp) return;
  const variant = mcpVariantFor(lastMcp, mcpScope);
  const pre = $("mcpConfig");
  if (!variant.available || !variant.config) {
    pre.textContent = variant.reason ? `局域网配置不可用：${variant.reason}` : "当前连接配置不可用";
  } else {
    pre.textContent = mcpShowToken ? JSON.stringify(variant.config, null, 2) : mcpPretty(variant);
  }
  ($("mcpToggleToken") as HTMLButtonElement).textContent = mcpShowToken ? "隐藏 token" : "显示 token";
  for (const btn of $("mcpScope").querySelectorAll<HTMLButtonElement>("button")) {
    const scope: McpScope = btn.dataset.scope === "lan" ? "lan" : "local";
    const available = mcpVariantFor(lastMcp, scope).available;
    btn.setAttribute("aria-pressed", String(scope === mcpScope));
    btn.disabled = !available;
    btn.title = available
      ? scope === "lan"
        ? `预览局域网地址 ${lastMcp.lan.url} 的配置`
        : `预览本机地址 ${lastMcp.local.url} 的配置`
      : (lastMcp.lan.reason ?? "局域网配置不可用");
  }
  const copyLocal = $("mcpCopyLocal") as HTMLButtonElement;
  const copyLan = $("mcpCopyLan") as HTMLButtonElement;
  copyLocal.disabled = !lastMcp.local.available || !lastMcp.local.config;
  copyLan.disabled = !lastMcp.lan.available || !lastMcp.lan.config;
  copyLocal.title = `复制通过 ${lastMcp.local.url} 连接的本机配置`;
  copyLan.title = lastMcp.lan.available
    ? `复制通过 ${lastMcp.lan.url} 连接的局域网配置`
    : (lastMcp.lan.reason ?? "局域网配置不可用");
}

async function openMcp(rec: TabRecord): Promise<void> {
  const dialog = $("mcpDialog") as HTMLDialogElement;
  const err = $("mcpErr");
  const seq = ++mcpOpenSeq;
  mcpSessionId = rec.id;
  setMcpDialogTitle(rec.id);
  lastMcp = null;
  mcpShowToken = false;
  mcpScope = "local";
  err.textContent = "";
  err.removeAttribute("data-ok");
  $("mcpConfig").textContent = "正在生成…";
  $("mcpLabel").textContent = "";
  $("mcpRole").textContent = "";
  $("mcpHint").textContent = "";
  $("mcpState").textContent = "生成中";
  $("mcpState").removeAttribute("data-ok");
  ($("mcpCopyLocal") as HTMLButtonElement).disabled = true;
  ($("mcpCopyLan") as HTMLButtonElement).disabled = true;
  syncMcpPermissionControl();
  openWindowTab(dialog);
  try {
    const info = normalizeMcpInfo(await api(`/api/v1/sessions/${rec.id}/mcp`), rec.id);
    if (seq !== mcpOpenSeq) return;
    applyMcpInfo(info);
    renderMcp();
  } catch (e) {
    if (seq !== mcpOpenSeq) return;
    lastMcp = null;
    $("mcpConfig").textContent = "";
    $("mcpState").textContent = "生成失败";
    err.textContent = (e as Error).message;
    err.removeAttribute("data-ok");
    syncMcpPermissionControl();
  }
}

async function changeMcpPermission(next: McpRole): Promise<void> {
  const info = lastMcp;
  if (!info || next === info.role) return;
  const select = $("mcpPermission") as HTMLSelectElement;
  const err = $("mcpErr");
  select.disabled = true;
  syncEnhancedSelect(select);
  err.textContent = "正在更新连接权限…";
  err.removeAttribute("data-ok");
  try {
    const updated = (await api(`/api/v1/sessions/${info.session.id}/mcp`, {
      method: "PATCH",
      body: JSON.stringify({ role: next }),
    })) as McpInfo;
    if (lastMcp !== info) return;
    mcpShowToken = false;
    applyMcpInfo(updated);
    renderMcp();
    err.textContent = `已更新为「${MCP_ROLE_TEXT[updated.role]}」；这条连接的 token 权限已立即生效`;
    err.dataset.ok = "true";
  } catch (e) {
    if (lastMcp !== info) return;
    err.textContent = `更新权限失败：${(e as Error).message}`;
    err.removeAttribute("data-ok");
    syncMcpPermissionControl();
    renderMcp();
  }
}

async function copyMcpConfig(scope: McpScope): Promise<void> {
  const info = lastMcp;
  const msg = $("mcpErr");
  if (!info) return;
  const variant = mcpVariantFor(info, scope);
  if (!variant.available || !variant.config) {
    msg.textContent = variant.reason ?? "当前连接配置不可用";
    msg.dataset.ok = "false";
    return;
  }
  const ok = await copyText(JSON.stringify(variant.config, null, 2));
  if (lastMcp !== info) return;
  const label = scope === "lan" ? "局域网配置" : "本地配置";
  msg.textContent = ok ? `已复制${label}到剪贴板` : "复制失败，请手动选中上面的配置";
  msg.dataset.ok = ok ? "true" : "false";
}

interface CopyFallbackHooks {
  /** 即将使用隐藏 textarea 兜底（会把焦点短暂移出原控件） */
  onFallbackStart?: () => void;
  /** 兜底结束且原焦点已恢复 */
  onFallbackEnd?: () => void;
}

/**
 * 复制文本：优先异步 Clipboard API；局域网 http 等非安全上下文退回 execCommand。
 * 兜底会临时聚焦隐藏 textarea，结束后恢复原焦点，且无论成功失败都清理临时节点。
 */
async function copyText(text: string, hooks?: CopyFallbackHooks): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 继续用兜底方案 */
  }
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let area: HTMLTextAreaElement | null = null;
  hooks?.onFallbackStart?.();
  try {
    area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.left = "-9999px";
    area.style.top = "-1000px";
    // 窗口改为非模态后不再有 inert 遮罩；仍优先把临时 textarea 放进当前窗口（优先包含原焦点的那个），
    // 避免挂在窗口外触发滚动或焦点被顶栏/其他已打开但隐藏的窗口干扰。
    const activeWindow = document.querySelector<HTMLDialogElement>("#tabs > dialog.window-tab.active[open]");
    const owner = previous?.closest("dialog[open]") ?? activeWindow ?? document.body;
    owner.appendChild(area);
    area.tabIndex = -1;
    area.setAttribute("aria-hidden", "true");
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, area.value.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    try {
      area?.remove();
      if (previous && previous !== document.body && previous.isConnected) previous.focus({ preventScroll: true });
    } catch {
      /* 恢复焦点失败也不能跳过后面的状态清理 */
    } finally {
      hooks?.onFallbackEnd?.();
    }
  }
}

$("loginBtn").onclick = async () => {
  $("loginErr").textContent = "";
  const input = $("tokenInput") as HTMLInputElement;
  const remember = ($("rememberToken") as HTMLInputElement).checked;
  try {
    await login(input.value.trim(), remember);
  } catch (err) {
    $("loginErr").textContent = (err as Error).message;
  }
};

$("refresh").onclick = () => void refreshSessions();
$("addSession").onclick = () => void openSheet("create");
$("emptyAddSession").addEventListener("click", () => ($("addSession") as HTMLButtonElement).click());
$("emptyOpenAgents").addEventListener("click", () => ($("openAgents") as HTMLButtonElement).click());
$("emptyOpenUsage").addEventListener("click", () => openWindowTab($<HTMLDialogElement>("usageDialog")));
$("logout").onclick = () => {
  // 主动退出 = 不再记住
  rememberToken("", false);
  try {
    localStorage.removeItem(STORAGE_OPEN_TABS);
    localStorage.removeItem(STORAGE_ACTIVE_TAB);
  } catch {
    /* 忽略存储不可用 */
  }
  location.reload();
};

$("tokenInput").addEventListener("keydown", (ev) => {
  if ((ev as KeyboardEvent).key === "Enter") $("loginBtn").click();
});

/* ---------------------------------------------------------------- 桌面端连接管理（应用内窗口） */

let desktopProfileKind: "local" | "remote" | null = null;
let connectionsUi: ReturnType<typeof mountConnectionsDialog> | null = null;
let connectionsInlineReady = false;

/** 仅本机引擎页面允许在应用内打开连接管理；远程服务页面回退到主进程的独立连接窗口（安全边界）。 */
function canUseInlineConnections(): boolean {
  return Boolean(desktopBridge?.connections) && desktopProfileKind === "local";
}

function ensureConnectionsUi(): ReturnType<typeof mountConnectionsDialog> | null {
  if (connectionsUi) return connectionsUi;
  const dialog = document.getElementById("connectionsDialog");
  const api = desktopBridge?.connections;
  if (!(dialog instanceof HTMLDialogElement) || !api) return null;
  connectionsUi = mountConnectionsDialog({ dialog, api });
  return connectionsUi;
}

/** 通知主进程本页面支持应用内连接管理；随后主进程菜单/快捷键可直接派发 cli-server:open-connections 事件。 */
function enableInlineConnections(): void {
  if (connectionsInlineReady || !canUseInlineConnections()) return;
  connectionsInlineReady = true;
  document.documentElement.dataset.connectionsInline = "1";
  window.addEventListener("cli-server:open-connections", () => openConnectionsDialog());
}

function openConnectionsDialog(): void {
  if (!desktopBridge) return;
  if (!canUseInlineConnections()) {
    void desktopBridge.openConnections();
    return;
  }
  const ui = ensureConnectionsUi();
  if (ui) void ui.open();
  else void desktopBridge.openConnections();
}

/* ---------------------------------------------------------------- 资源管理器打开路径 */

let openPathQueue: Promise<void> = Promise.resolve();

/** 资源管理器右键“使用 CLI Server 打开”：在指定目录（文件取其所在目录）新建本地终端并打开标签。 */
async function openPathInTerminal(target: DesktopOpenPathTarget): Promise<void> {
  if (role !== "operator" && role !== "agent") return;
  const cwd = typeof target.cwd === "string" ? target.cwd : "";
  if (!cwd) return;
  try {
    const created = (await api("/api/v1/sessions", {
      method: "POST",
      body: JSON.stringify({ kind: "shell", cwd, name: (target.name || "").slice(0, 80) || undefined }),
    })) as SessionInfo;
    await refreshSessions();
    const session = lastSessions.find((item) => item.id === created.id) ?? created;
    openTab(session);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errEl = document.getElementById("sessionErr");
    if (errEl) errEl.textContent = `无法用 CLI Server 打开路径：${message}`;
  }
}

function enqueueOpenPathTarget(target: DesktopOpenPathTarget): void {
  openPathQueue = openPathQueue
    .then(() => openPathInTerminal(target))
    .catch(() => {
      /* 单个路径失败不影响后续请求 */
    });
}

if (desktopBridge) {
  // 桌面端：主进程已经托管连接与 token，这里只向它取本次会话凭据并直接登录，
  // 不把 token 写进 localStorage（桌面端连接管理窗口用系统安全存储加密保存远程凭据）。
  const desktopMenuBtn = $("desktopMenu") as HTMLButtonElement;
  const getAppMenu = desktopBridge.getAppMenu?.bind(desktopBridge);
  const runAppMenuAction = desktopBridge.runAppMenuAction?.bind(desktopBridge);
  if (getAppMenu && runAppMenuAction) {
    // 标题栏应用菜单使用页面内自绘菜单（opencode 菜单规范）；原生菜单栏与托盘菜单保持不变。
    initDesktopAppMenu(desktopMenuBtn, {
      getAppMenu: () => getAppMenu(),
      runAppMenuAction: (id) => runAppMenuAction(id),
    });
  } else {
    desktopMenuBtn.addEventListener("click", () => void desktopBridge.openMenu());
  }
  desktopBridge.onThemeChanged?.((theme) => {
    try {
      localStorage.setItem(STORAGE_THEME, theme);
    } catch {
      /* 存不住也不影响这次切换 */
    }
    applyTheme(theme);
  });
  desktopBridge.onFontsChanged?.((fonts) => {
    persistFontStorage(fonts.ui, fonts.term);
    applyFontSettings(fonts.ui, fonts.term);
  });
  desktopBridge.onSessionMenuShortcutsChanged?.((bindings) => applySessionMenuShortcuts(bindings));
  desktopBridge.onOpenPath?.((target) => enqueueOpenPathTarget(target));
  const retryBtn = $("desktopRetryBtn") as HTMLButtonElement;
  const manageBtn = $("desktopManageBtn") as HTMLButtonElement;
  retryBtn.onclick = () => {
    retryBtn.disabled = true;
    manageBtn.disabled = true;
    retryBtn.textContent = "正在重新连接…";
    $("desktopAuthErrorText").textContent = "正在重新建立连接并验证本机会话…";
    void desktopBridge.retry().catch((err: unknown) => {
      retryBtn.disabled = false;
      manageBtn.disabled = false;
      retryBtn.textContent = "重新连接";
      $("desktopAuthErrorText").textContent = `重新连接失败：${(err as Error).message || String(err)}`;
    });
  };
  manageBtn.onclick = () => openConnectionsDialog();
  void (async () => {
    try {
      const boot = await desktopBridge.getBootstrap();
      desktopAppVersion = boot.version;
      desktopPlatform = boot.platform;
      desktopProfileKind = boot.profile.kind;
      if (boot.fonts) {
        persistFontStorage(boot.fonts.ui, boot.fonts.term);
        applyFontSettings(boot.fonts.ui, boot.fonts.term);
      }
      if (boot.sessionMenuShortcuts) applySessionMenuShortcuts(boot.sessionMenuShortcuts);
      enableInlineConnections();
      await login(boot.token, false);
      $("loginErr").textContent = "";
      // 页面登录并初始化完成：通知主进程派发启动参数/second-instance 中排队的 --open-path 请求。
      await desktopBridge.appReady?.();
    } catch (err) {
      // 桌面端不退回 Web 手动登录页：明确显示连接失败，并提供重新连接/连接管理（不含登录表单）。
      $("loginBox").hidden = true;
      $("logout").hidden = true;
      $("appBox").hidden = true;
      document.body.classList.remove("authed");
      $("desktopAuthErrorText").textContent = `桌面端连接失败：${(err as Error).message || String(err)}`;
      $("desktopAuthError").hidden = false;
    }
  })();
} else {
  // 之前勾过「记住 token」：自动填好并直接登录；失效就清掉，让用户重新输入
  const saved = storedToken();
  if (saved) {
    const input = $("tokenInput") as HTMLInputElement;
    const rememberBox = $("rememberToken") as HTMLInputElement;
    input.value = saved;
    rememberBox.checked = true;
    void login(saved, true)
      .then(() => {
        $("loginErr").textContent = "";
      })
      .catch((err: Error) => {
        if (err.message === "token 无效") {
          // 服务端换了 token：清掉记忆，让用户重新输入
          rememberToken("", false);
          input.value = "";
          rememberBox.checked = false;
          $("loginErr").textContent = "记住的 token 已失效，请重新输入";
        } else {
          // 网络/服务暂时不可用：保留记忆，只提示这次没登上
          $("loginErr").textContent = `自动登录失败: ${err.message}`;
        }
      });
  }
}

const setTheme = (mode: "light" | "dark"): void => {
  try {
    localStorage.setItem(STORAGE_THEME, mode);
  } catch {
    /* 存不住也不影响这次切换 */
  }
  applyTheme(mode);
};
const toggleTheme = (): void => setTheme(currentTheme() === "dark" ? "light" : "dark");
$("themeToggle").onclick = toggleTheme;
const desktopThemeToggle = document.getElementById("desktopTheme");
if (desktopThemeToggle) desktopThemeToggle.addEventListener("click", toggleTheme);
$("settingsThemeSwitch").addEventListener("click", toggleTheme);

const settingsUiFontInput = $("settingsUiFont") as HTMLInputElement;
const settingsTermFontInput = $("settingsTermFont") as HTMLInputElement;
function commitFontInput(kind: "ui" | "term"): void {
  const input = kind === "ui" ? settingsUiFontInput : settingsTermFontInput;
  const normalized = normalizeFontInput(input.value);
  input.value = normalized;
  const nextUi = kind === "ui" ? normalized : uiFontSetting;
  const nextTerm = kind === "term" ? normalized : termFontSetting;
  persistFontStorage(nextUi, nextTerm);
  applyFontSettings(nextUi, nextTerm);
}
settingsUiFontInput.addEventListener("change", () => commitFontInput("ui"));
settingsTermFontInput.addEventListener("change", () => commitFontInput("term"));
for (const input of [settingsUiFontInput, settingsTermFontInput]) {
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      input.blur();
    }
  });
}

// 关于分区合并在系统设置弹窗内：同步版本、运行方式与桌面端附加信息。
async function refreshSettingsAbout(): Promise<void> {
  const about = $("settingsAbout");
  const version = desktopBridge && desktopAppVersion ? desktopAppVersion : __APP_VERSION__;
  $("settingsAboutVersion").textContent = `v${version}`;
  $("settingsAboutRuntime").textContent = "桌面端";
  let desktopInfo: DesktopAboutInfo | null = null;
  if (desktopBridge?.getAboutInfo) {
    try {
      desktopInfo = await desktopBridge.getAboutInfo();
    } catch {
      desktopInfo = null;
    }
  }
  for (const row of about.querySelectorAll<HTMLElement>("[data-settings-desktop-fact]")) row.hidden = !desktopInfo;
  if (desktopInfo) {
    const setFact = (id: string, value: string) => {
      const el = document.getElementById(id);
      if (el) el.textContent = value;
    };
    setFact("settingsAboutRuntimeEnv", desktopInfo.runtime);
    setFact("settingsAboutConnection", desktopInfo.connection);
    setFact("settingsAboutEngine", desktopInfo.engine);
    setFact("settingsAboutDataDir", desktopInfo.dataDir);
    setFact("settingsAboutCloseAction", desktopInfo.closeAction);
    setFact("settingsAboutOpacity", desktopInfo.opacity);
  }
}
$("settingsAboutOpenUsage").addEventListener("click", () => openWindowTab($<HTMLDialogElement>("usageDialog")));

document.querySelector("aside")?.addEventListener("scroll", updateAsideFades, { passive: true });
window.addEventListener("resize", updateAsideFades);

$("sessionForm").addEventListener("submit", (ev) => void submitSheet(ev));
$("sheetTargetSelect").addEventListener("change", (ev) => applySessionTargetSelection((ev.currentTarget as HTMLSelectElement).value));
for (const btn of document.querySelectorAll<HTMLButtonElement>("[data-close]")) {
  btn.onclick = () => btn.closest("dialog")?.close();
}
$("sheetPortRefresh").onclick = () => void refreshPortList();
($("sheetPort") as HTMLInputElement).addEventListener("input", () => {
  portManualDraft = ($("sheetPort") as HTMLInputElement).value;
});

const portSelect = $("sheetPortSelect") as HTMLSelectElement;
portSelect.addEventListener("change", () => {
  if (portSelect.value === PORT_MANUAL_VALUE) {
    // 只有点了「手动输入其他设备节点」才显示输入框，并把焦点交过去
    enterManualPortMode();
    return;
  }
  if (portSelect.value === PORT_PLACEHOLDER_VALUE) return;
  chooseDetectedPort(portSelect.value);
});

const shellSelectEl = $("sheetShell") as HTMLSelectElement;
shellSelectEl.addEventListener("change", () => {
  syncShellCustomFields();
  syncEnhancedSelect($("sheetTargetSelect") as HTMLSelectElement);
  if (shellSelectEl.value === SHELL_CUSTOM_VALUE) {
    const input = $("sheetShellCustom") as HTMLInputElement;
    if (!input.value.trim()) {
      input.focus();
      input.select();
    }
  }
});

const baudPreset = $("sheetBaudPreset") as HTMLSelectElement;
const baudInput = $("sheetBaud") as HTMLInputElement;
baudInput.addEventListener("input", syncBaudPreset);
baudPreset.addEventListener("change", () => {
  if (baudPreset.value === BAUD_CUSTOM_VALUE) {
    // 选「自定义数值…」只负责把焦点交给输入框并全选，不改写当前值
    baudInput.focus();
    baudInput.select();
    syncBaudPreset();
    return;
  }
  baudInput.value = baudPreset.value;
  syncBaudPreset();
});

$("mcpPermission").addEventListener("change", () => {
  const value = ($("mcpPermission") as HTMLSelectElement).value;
  if (value === "viewer" || value === "agent" || value === "operator") {
    void changeMcpPermission(value);
  }
});
for (const btn of $("mcpScope").querySelectorAll<HTMLButtonElement>("button")) {
  btn.addEventListener("click", () => {
    if (btn.disabled) return;
    const next: McpScope = btn.dataset.scope === "lan" ? "lan" : "local";
    if (next === mcpScope) return;
    mcpScope = next;
    renderMcp();
  });
}
$("mcpCopyLocal").onclick = () => void copyMcpConfig("local");
$("mcpCopyLan").onclick = () => void copyMcpConfig("lan");
$("mcpToggleToken").onclick = () => {
  mcpShowToken = !mcpShowToken;
  renderMcp();
};
$("mcpDialog").addEventListener("close", () => {
  mcpOpenSeq++;
  mcpSessionId = null;
  setMcpDialogTitle(null);
  lastMcp = null;
  mcpShowToken = false;
});

// 左下角已登录身份区：点击（或键盘 Enter/空格）打开系统设置。设置弹窗由可复用组件挂载。
let settingsUi: ReturnType<typeof mountSettingsDialog> | null = null;
async function openSystemSettingsInternal(): Promise<void> {
  if (!role) return;
  if (!settingsUi) {
    settingsUi = mountSettingsDialog({
      dialog: $("settingsDialog") as HTMLDialogElement,
      body: $("settingsBody"),
      err: $("settingsErr"),
      saved: $("settingsSaved"),
      load: async () => {
        try {
          return (await api("/api/v1/settings")) as SettingsView;
        } catch (err) {
          if (/404|not found/i.test((err as Error).message)) {
            throw new Error("当前运行的服务尚未加载系统设置接口，请重启桌面端后使用");
          }
          throw err;
        }
      },
      patch: async (key: string, value: SettingValue) =>
        (await api("/api/v1/settings", {
          method: "PATCH",
          body: JSON.stringify({ values: { [key]: value } }),
        })) as SettingsView,
      canEdit: () => role === "operator",
      roleLabel: () => role || "未登录",
    });
  }
  await Promise.all([settingsUi.open(), refreshSettingsAbout()]);
}
function openSystemSettings(): void {
  void openSystemSettingsInternal();
}
function initSessionMenuShortcutSettings(): void {
  const host = document.getElementById("settingsShortcutsHost");
  if (!host || sessionMenuShortcutEditor) return;
  sessionMenuShortcutEditor = shortcutsCore.mountShortcutEditor({
    container: host,
    isMac: isMacPlatform,
    bindings: sessionMenuShortcuts,
    onChange: saveSessionMenuShortcuts,
  });
}
const statusTrigger = $("status");
statusTrigger.addEventListener("click", openSystemSettings);
statusTrigger.addEventListener("keydown", (ev) => {
  if (!role) return;
  if (ev.key === "Enter" || ev.key === " ") {
    ev.preventDefault();
    openSystemSettings();
  }
});

// 点遮罩关闭已移除：应用内窗口改为工作区内的非模态会话式标签，不再有遮罩。

const sheetDialog = dialogEl();
// 模态会话设置内的按键不冒泡到后台窗口的全局快捷键；若有打开的自定义下拉，Esc 先只收起下拉并阻止连带关闭弹窗
sheetDialog.addEventListener("keydown", (ev) => {
  if (!sheetDialog.classList.contains("sheet-modal")) return;
  if (ev.key === "Escape") {
    // 新的一次 Esc 先清掉上一次下拉/目录选择器的连带关闭标记；否则下拉收起后 250ms 内再按 Esc 会被误判为重复事件吞掉
    lastCustomSelectEscapeAt = 0;
    lastCwdModalCancelAt = 0;
    const openSelect = Array.from(customSelects.values()).find((c) => c.open);
    if (openSelect) {
      ev.preventDefault();
      ev.stopPropagation();
      lastCustomSelectEscapeAt = Date.now();
      closeCustomSelect(openSelect, true);
      return;
    }
  }
  ev.stopPropagation();
});
sheetDialog.addEventListener("cancel", (ev) => {
  if (!sheetDialog.classList.contains("sheet-modal")) return;
  const picker = $("cwdPickerDialog") as HTMLDialogElement;
  // 上层模态目录选择器仍打开或刚被本次 Esc 收起时，不连带关闭下层会话设置弹窗
  if (picker.open && picker.classList.contains("sheet-modal")) {
    ev.preventDefault();
    return;
  }
  if (Date.now() - lastCwdModalCancelAt < 250) {
    lastCwdModalCancelAt = 0;
    ev.preventDefault();
    return;
  }
  // 下拉刚被 Esc 收起时不连带关闭整个会话设置弹窗；没有打开的下拉时 Esc 正常关闭弹窗
  if (Date.now() - lastCustomSelectEscapeAt < 250) {
    lastCustomSelectEscapeAt = 0;
    ev.preventDefault();
  }
});
sheetDialog.addEventListener("close", () => {
  // 对话框可能在异步 close 事件到达前已重新打开（例如关闭设置后立即点「添加会话」），跳过清理旧状态
  if (sheetDialog.open) return;
  closeCustomSelects();
  stopPortPolling();
  // 外层会话弹窗被程序化关闭时，别把目录选择器留在顶层成为孤儿
  const picker = document.getElementById("cwdPickerDialog") as HTMLDialogElement | null;
  if (picker?.open) {
    cwdPickerSeq++;
    picker.close();
  }
});

applyTheme(currentTheme());
applyFontSettings(uiFontSetting, termFontSetting);
initSidebarLayout();
initBaudOptions();
initCustomSelects();
initTerminalSelectionMenu();
initSessionMenuShortcutSettings();
initSessionDragSorting();
initCwdPicker();
initWindowTabs({
  activateTerminal: (id) => {
    const target =
      (id ? lastSessions.find((s) => s.id === id) : undefined) ?? lastSessions.find((s) => terminals.has(s.id));
    if (target) openTab(target);
  },
  isDesktop: () => Boolean(desktopBridge),
  openConnections: () => openConnectionsDialog(),
  openSettings: () => openSystemSettings(),
});

// 工作区窗口确认（智能体面板）与关闭运行中会话的页面顶层模态确认弹窗各自独立，互不覆盖。
const confirmDialog = createConfirmDialog(
  $("agentsConfirmDialog") as HTMLDialogElement,
  closeCustomSelects,
);
const closeSessionConfirmDialog = createModalConfirmDialog(
  $("closeSessionDialog") as HTMLDialogElement,
  closeCustomSelects,
);

// 智能体接入面板：连接 / 一次性 token / 接入模板 / 审计；所有状态在组件自己的内存里。
const agentsUi = mountAgentsPanel({
  dialog: $("agentsDialog") as HTMLDialogElement,
  confirmDialog,
  trigger: $("openAgents") as HTMLButtonElement,
  getCsrf: () => csrf,
  getRole: () => role,
  getSessions: () => lastSessions,
  copyText,
  syncSelect: (select) => syncEnhancedSelect(select),
  closeSelects: closeCustomSelects,
});
$("openAgents").addEventListener("click", () => void agentsUi.open());

// 桌面端正常退出/升级退出前先把仍在进行的实时保存收尾提交，避免只留在临时交换文件里。
desktopBridge?.onBeforeQuit?.(async () => {
  await Promise.all(Array.from(terminals.values()).map((rec) => stopLiveSave(rec)));
});
