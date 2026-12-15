import "@xterm/xterm/css/xterm.css";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";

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
  params?: { path?: string; baudRate?: number; shell?: string; cwd?: string };
}

interface ShellInfo {
  name: string;
  available: boolean;
}

const BAUD_RATES = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1500000];
const DEFAULT_BAUD = 115200;
const STORAGE_PORT = "ttyhub.lastPort";
const STORAGE_BAUD = "ttyhub.lastBaud";
const STORAGE_SHELL = "ttyhub.lastShell";
const STORAGE_KIND = "ttyhub.lastKind";
const STORAGE_THEME = "ttyhub.theme";
/** 「记住 token」存在这里；只有用户主动勾选并登录成功才写入 */
const STORAGE_TOKEN = "ttyhub.token";

/** xterm 主题：深色/浅色各一套，颜色值和 style.css 的令牌保持一致。 */
const TERM_THEME_DARK: ITheme = {
  background: "#0d0e11",
  foreground: "#e7e9ee",
  cursor: "#0a84ff",
  cursorAccent: "#0d0e11",
  selectionBackground: "rgba(10, 132, 255, 0.28)",
  black: "#3a3d44",
  red: "#ff6b6b",
  green: "#5ee08a",
  yellow: "#ffd60a",
  blue: "#6cb6ff",
  magenta: "#c98bff",
  cyan: "#5adfff",
  white: "#e7e9ee",
  brightBlack: "#7a7f88",
  brightRed: "#ff9a9a",
  brightGreen: "#8ff0ae",
  brightYellow: "#ffe45c",
  brightBlue: "#a3d0ff",
  brightMagenta: "#dcb0ff",
  brightCyan: "#9cecff",
  brightWhite: "#ffffff",
};

const TERM_THEME_LIGHT: ITheme = {
  background: "#ffffff",
  foreground: "#17171a",
  cursor: "#0071e3",
  cursorAccent: "#ffffff",
  selectionBackground: "rgba(0, 113, 227, 0.2)",
  black: "#1c1c1e",
  red: "#c4271f",
  green: "#1a7f37",
  yellow: "#8a6100",
  blue: "#0550ae",
  magenta: "#8250df",
  cyan: "#0f766e",
  white: "#d0d0d6",
  brightBlack: "#5a5a63",
  brightRed: "#d13a30",
  brightGreen: "#1f9a45",
  brightYellow: "#a37200",
  brightBlue: "#0a63c9",
  brightMagenta: "#a24fd0",
  brightCyan: "#1488a0",
  brightWhite: "#7e7e88",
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
  if (meta) meta.setAttribute("content", mode === "light" ? "#f6f6f9" : "#0a0b0d");
  const toggle = document.getElementById("themeToggle");
  if (toggle) {
    const label = mode === "light" ? "切换到深色模式" : "切换到浅色模式";
    toggle.title = label;
    toggle.setAttribute("aria-label", label);
  }
  for (const rec of terminals.values()) rec.term.options.theme = termTheme();
}

let csrf = "";
let role = "";
let activeId: string | null = null;
let lastSessions: SessionInfo[] = [];
let portCache: PortInfo[] = [];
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
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message ?? String(res.status));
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
  $("loginBox").hidden = true;
  $("appBox").hidden = false;
  $("logout").hidden = false;
  $("status").textContent = role === "viewer" ? "已登录: viewer（只读）" : `已登录: ${role}`;
  $("status").dataset.authed = "1";
  applyRole();
  await refreshSessions();
  updateAsideFades();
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
  for (const button of document.querySelectorAll<HTMLButtonElement>(".term-btn[data-act='reconnect'], aside li .gear")) {
    button.disabled = readOnly;
  }
}

/** 串口设备：自动枚举当前连接着的设备；弹窗开着时每 2 秒再刷一次 */
async function refreshPortList(): Promise<void> {
  try {
    portCache = ((await api("/api/v1/ports")) as { ports: PortInfo[] }).ports;
  } catch {
    portCache = [];
  }
  renderPortDevices();
}

function renderPortDevices(): void {
  const datalist = $("portOptions") as HTMLDataListElement;
  datalist.innerHTML = "";
  for (const p of portCache) {
    const opt = document.createElement("option");
    // 只放完整设备节点，避免浏览器把展示文字写进输入框
    opt.value = p.path;
    datalist.appendChild(opt);
  }

  const list = $("sheetPortList");
  list.innerHTML = "";
  const input = $("sheetPort") as HTMLInputElement;
  const current = input.value.trim();
  for (const p of portCache) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "port-row";
    row.dataset.path = p.path;
    row.setAttribute("aria-pressed", String(p.path === current));

    const path = document.createElement("span");
    path.className = "port-path";
    path.textContent = p.path;
    row.appendChild(path);

    if (p.label && p.label !== p.path) {
      const label = document.createElement("span");
      label.className = "port-label";
      label.textContent = p.label;
      row.appendChild(label);
    }
    if (p.busy) {
      const flag = document.createElement("span");
      flag.className = "port-flag";
      flag.textContent = "已打开";
      row.appendChild(flag);
    }
    row.onclick = () => {
      input.value = p.path;
      syncPortSelection();
    };
    list.appendChild(row);
  }

  list.hidden = portCache.length === 0;
  $("sheetPortHint").textContent =
    portCache.length === 0
      ? "没有检测到串口设备，请手动填写完整设备节点（如 COM11 或 /dev/ttyUSB0）"
      : `检测到 ${portCache.length} 个设备`;
}

function syncPortSelection(): void {
  const input = $("sheetPort") as HTMLInputElement;
  const current = input.value.trim();
  for (const row of $("sheetPortList").querySelectorAll<HTMLButtonElement>(".port-row")) {
    row.setAttribute("aria-pressed", String(row.dataset.path === current));
  }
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
    select.appendChild(opt);
  }
  if (current) select.value = current;
}

async function refreshSessions(): Promise<void> {
  const { sessions } = (await api("/api/v1/sessions")) as { sessions: SessionInfo[] };
  lastSessions = sessions;
  const ul = $("sessionList");
  ul.innerHTML = "";
  for (const s of sessions) {
    const li = document.createElement("li");
    li.dataset.id = s.id;
    // 行内会被拉长省略，悬停给完整信息
    li.title = `${sessionLabel(s)} · ${s.state}`;
    if (s.id === activeId) li.classList.add("active");

    const label = document.createElement("span");
    label.textContent = sessionLabel(s);

    const state = document.createElement("span");
    state.className = "state";
    state.textContent = s.state;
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
    close.className = "close";
    close.textContent = "×";
    close.title = "关闭会话并释放设备";
    close.onclick = (ev) => {
      ev.stopPropagation();
      void closeSession(s.id);
    };

    li.append(label, state, gear, close);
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
  }
  updateAsideFades();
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

interface LiveSave {
  handle: FileSystemFileHandle;
  name: string;
  position: number;
  pending: string[];
  timer: number | null;
  flushing: boolean;
  /** 启动那一刻之前的输出已经在 journal 里，用 seq 切开，避免写重或漏写 */
  boundary: number | null;
  capture: { seq: number; text: string }[];
  decoder: TextDecoder;
}

interface TabRecord {
  id: string;
  kind: SessionInfo["kind"];
  term: Terminal;
  fit: FitAddon;
  ws: WebSocket | null;
  tab: HTMLElement;
  status: HTMLElement;
  buttons: {
    reconnect: HTMLButtonElement;
    export: HTMLButtonElement;
    save: HTMLButtonElement;
    mcp: HTMLButtonElement;
  };
  saving: LiveSave | null;
  statusTimer: number | null;
  /** 不可见时先把输出攒在这里，切回来再一次性写进终端（按需渲染） */
  pending: Uint8Array[];
  pendingBytes: number;
}

const terminals = new Map<string, TabRecord>();
const utf8 = new TextEncoder();
/** 单标签缓冲上限：攒满先刷给终端（终端自己按 5000 行滚动窗口裁剪），内存有界 */
const PENDING_FLUSH_BYTES = 512 * 1024;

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
  if (rec.ws && rec.ws.readyState === WebSocket.OPEN) rec.ws.send(JSON.stringify(message));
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

/** 建立（或重建）数据订阅；重建时服务端会回放一段快照 */
function attachSocket(rec: TabRecord): void {
  try {
    rec.ws?.close();
  } catch {
    /* 已经关了 */
  }
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws/sessions/${rec.id}`);
  rec.ws = ws;
  ws.onmessage = (ev) => {
    let msg: { type?: string; snapshot?: string; data?: string; dir?: string; seq?: number; message?: string };
    try {
      msg = JSON.parse(ev.data) as typeof msg;
    } catch {
      return;
    }
    if (msg.type === "init") {
      if (msg.snapshot) writeOutput(rec, b64ToBytes(msg.snapshot));
    } else if (msg.type === "chunk" && msg.dir === "out" && msg.data) {
      const bytes = b64ToBytes(msg.data);
      writeOutput(rec, bytes);
      if (rec.saving) queueLiveSave(rec, msg.seq ?? 0, rec.saving.decoder.decode(bytes, { stream: true }));
    } else if (msg.type === "error" && msg.message) {
      rec.term.write(`\r\n[warn] ${msg.message}\r\n`);
    }
  };
  ws.onopen = () => sendWs(rec, { type: "resize", cols: rec.term.cols, rows: rec.term.rows });
}

function queueLiveSave(rec: TabRecord, seq: number, text: string): void {
  const st = rec.saving;
  if (!st || !text) return;
  if (st.boundary === null) {
    // 历史还在写：先攒着，写完按边界合并
    st.capture.push({ seq, text });
    return;
  }
  if (seq < st.boundary) return;
  st.pending.push(text);
  if (st.timer === null) st.timer = window.setTimeout(() => void flushLiveSave(rec), 250);
}

async function flushLiveSave(rec: TabRecord): Promise<void> {
  const st = rec.saving;
  if (!st) return;
  if (st.timer !== null) {
    clearTimeout(st.timer);
    st.timer = null;
  }
  if (st.flushing || st.pending.length === 0) return;
  st.flushing = true;
  const text = st.pending.join("");
  st.pending = [];
  try {
    // keepExistingData + 绝对位置，保证每批数据落盘而不是等流关闭
    const writable = await st.handle.createWritable({ keepExistingData: true });
    await writable.write({ type: "write", position: st.position, data: text });
    await writable.close();
    st.position += utf8.encode(text).length;
    if (rec.saving === st) setBarStatus(rec, `保存中 · ${st.name} · ${formatBytes(st.position)}`);
  } catch (err) {
    rec.saving = null;
    resetSaveButton(rec);
    setBarStatus(rec, `保存中断: ${(err as Error).message}`, "err");
    return;
  } finally {
    st.flushing = false;
  }
  if (rec.saving === st && st.pending.length > 0) {
    st.timer = window.setTimeout(() => void flushLiveSave(rec), 120);
  }
}

function resetSaveButton(rec: TabRecord): void {
  rec.buttons.save.textContent = "实时保存";
  rec.buttons.save.setAttribute("aria-pressed", "false");
}

async function stopLiveSave(rec: TabRecord): Promise<void> {
  const st = rec.saving;
  if (!st) return;
  rec.saving = null;
  resetSaveButton(rec);
  if (st.timer !== null) {
    clearTimeout(st.timer);
    st.timer = null;
  }
  const rest = st.pending.join("");
  st.pending = [];
  if (rest) {
    try {
      const writable = await st.handle.createWritable({ keepExistingData: true });
      await writable.write({ type: "write", position: st.position, data: rest });
      await writable.close();
      st.position += utf8.encode(rest).length;
    } catch {
      /* 收尾写失败就保留已经写进去的部分 */
    }
  }
  setBarStatus(rec, `已停止保存 · ${st.name} · ${formatBytes(st.position)}`, "ok", 6000);
}

/** 按 seq 把 journal 里的历史逐段喂出去，返回写入的字节数 */
async function pumpJournal(
  rec: TabRecord,
  stopSeq: number | null,
  write: (text: string) => Promise<void>,
): Promise<number> {
  const LIMIT = 5000;
  let since = 1;
  let bytes = 0;
  for (;;) {
    const page = (await api(`/api/v1/sessions/${rec.id}/log?sinceSeq=${since}&limit=${LIMIT}`)) as {
      chunks: { seq: number; dir: string; text: string }[];
    };
    if (!page.chunks.length) break;
    let lastSeq = since - 1;
    for (const chunk of page.chunks) {
      lastSeq = chunk.seq;
      if (chunk.dir !== "out") continue;
      if (stopSeq !== null && chunk.seq >= stopSeq) continue;
      await write(chunk.text);
      bytes += utf8.encode(chunk.text).length;
    }
    if (stopSeq !== null && lastSeq >= stopSeq) break;
    if (page.chunks.length < LIMIT) break;
    since = lastSeq + 1;
    setBarStatus(rec, `读取历史 · ${formatBytes(bytes)}`);
  }
  return bytes;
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
  if (!dialog.open) dialog.showModal();
}

/** 实时保存：先补齐历史，再把新输出按 250ms 一批追加到同一个文件 */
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
  const st: LiveSave = {
    handle,
    name: handle.name,
    position: 0,
    pending: [],
    timer: null,
    flushing: false,
    boundary: null,
    capture: [],
    decoder: new TextDecoder("utf-8"),
  };
  rec.saving = st;
  rec.buttons.save.textContent = "停止保存";
  rec.buttons.save.setAttribute("aria-pressed", "true");
  setBarStatus(rec, "正在写入历史…");
  try {
    // 先定边界：此刻之前的输出都在 journal 里，之后的从 WebSocket 来，两边不重不漏
    const info = (await api(`/api/v1/sessions/${rec.id}`)) as { next: number };
    const writable = await handle.createWritable();
    st.position = await pumpJournal(rec, info.next, (text) => writable.write(text));
    await writable.close();
    st.boundary = info.next;
    for (const entry of st.capture) if (entry.seq >= info.next) st.pending.push(entry.text);
    st.capture = [];
    setBarStatus(rec, `保存中 · ${st.name} · ${formatBytes(st.position)}`);
    if (st.pending.length > 0) st.timer = window.setTimeout(() => void flushLiveSave(rec), 120);
  } catch (err) {
    rec.saving = null;
    resetSaveButton(rec);
    setBarStatus(rec, `启动保存失败: ${(err as Error).message}`, "err");
  }
}

async function reconnectSession(rec: TabRecord): Promise<void> {
  rec.buttons.reconnect.disabled = true;
  setBarStatus(rec, "重新连接中…");
  try {
    await api(`/api/v1/sessions/${rec.id}/reconnect`, { method: "POST", body: "{}" });
    if (!rec.ws || rec.ws.readyState !== WebSocket.OPEN) {
      // 订阅断了才重建；重建会回放快照，先清屏避免内容重复
      rec.term.reset();
      attachSocket(rec);
    }
    await refreshSessions();
    setBarStatus(rec, rec.kind === "serial" ? "串口已重新打开" : "数据订阅正常（终端进程未重启）", "ok", 6000);
  } catch (err) {
    setBarStatus(rec, `重连失败: ${(err as Error).message}`, "err");
  } finally {
    rec.buttons.reconnect.disabled = false;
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
  title.textContent = sessionLabel(s);

  const status = document.createElement("span");
  status.className = "term-status";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");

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
  const mcpButton = mkButton("mcp", "MCP", "复制这个会话的 MCP 连接配置");
  actions.append(reconnect, exportButton, saveButton, mcpButton);

  const body = document.createElement("div");
  body.className = "term-body";

  bar.append(title, status, actions);
  tab.append(bar, body);
  $("tabs").appendChild(tab);

  const term = new Terminal({
    convertEol: false,
    fontSize: 13,
    fontFamily:
      'ui-monospace, "SF Mono", "Cascadia Mono", "JetBrains Mono", Menlo, Consolas, monospace',
    lineHeight: 1.35,
    theme: termTheme(),
    scrollback: 5000,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(body);
  fit.fit();

  const rec: TabRecord = {
    id: s.id,
    kind: s.kind,
    term,
    fit,
    ws: null,
    tab,
    status,
    buttons: { reconnect, export: exportButton, save: saveButton, mcp: mcpButton },
    saving: null,
    statusTimer: null,
    pending: [],
    pendingBytes: 0,
  };
  term.onData((data) => sendWs(rec, { type: "input", data: bytesToB64(utf8.encode(data)) }));
  term.onResize(({ cols, rows }) => sendWs(rec, { type: "resize", cols, rows }));
  reconnect.onclick = () => void reconnectSession(rec);
  exportButton.onclick = () => void exportLog(rec);
  saveButton.onclick = () => void toggleLiveSave(rec);
  mcpButton.onclick = () => void openMcp(rec);

  terminals.set(s.id, rec);
  attachSocket(rec);
  return rec;
}

function openTab(s: SessionInfo): void {
  activeId = s.id;
  for (const el of document.querySelectorAll("aside li")) el.classList.remove("active");
  document.querySelector(`aside li[data-id="${s.id}"]`)?.classList.add("active");

  const rec = terminals.get(s.id) ?? createTab(s);
  for (const el of document.querySelectorAll(".tab")) el.classList.remove("active");
  rec.tab.classList.add("active");
  // 不可见期间攒下的输出在这里一次性补渲染，内容不丢
  flushPending(rec);
  rec.fit.fit();
  rec.term.focus();
}

function disposeTab(id: string): void {
  const rec = terminals.get(id);
  if (!rec) return;
  terminals.delete(id);
  rec.pending = [];
  rec.pendingBytes = 0;
  void stopLiveSave(rec);
  try {
    rec.ws?.close();
  } catch {
    /* 已关闭 */
  }
  rec.term.dispose();
  rec.tab.remove();
  if (activeId === id) activeId = null;
}

async function closeSession(id: string): Promise<void> {
  $("sessionErr").textContent = "";
  try {
    await api(`/api/v1/sessions/${id}`, { method: "DELETE" });
  } catch (err) {
    $("sessionErr").textContent = `关闭失败: ${(err as Error).message}`;
    return;
  }
  disposeTab(id);
  await refreshSessions();
  // 关掉的正好是当前标签：接着打开剩下的那个，别把主区留成一块空白
  if (!activeId) {
    const next = lastSessions.find((s) => terminals.has(s.id));
    if (next) openTab(next);
  }
}

/* ---------------------------------------------------------------- 会话设置弹窗 */

function dialogEl(): HTMLDialogElement {
  return $("sessionDialog") as HTMLDialogElement;
}

function syncSheetKind(): void {
  $("serialFields").hidden = sheetKind !== "serial";
  $("shellFields").hidden = sheetKind !== "shell";
  for (const btn of $("kindSwitch").querySelectorAll<HTMLButtonElement>("button")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.kind === sheetKind));
  }
}

function readBaud(): number {
  const text = (($("sheetBaud") as HTMLInputElement).value || "").trim();
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error("波特率必须是正整数");
  }
  return value;
}

/** 打开弹窗：create 用记忆的默认值，edit 用这条会话当前的参数回填 */
async function openSheet(mode: "create" | "edit", target?: SessionInfo): Promise<void> {
  sheet = { mode, session: target ?? null };
  const editing = mode === "edit" && target ? target : null;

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
  for (const btn of $("kindSwitch").querySelectorAll<HTMLButtonElement>("button")) {
    btn.disabled = Boolean(editing);
  }

  ($("sheetName") as HTMLInputElement).value = editing?.name ?? "";
  ($("sheetPort") as HTMLInputElement).value =
    editing?.kind === "serial" ? (editing.params?.path ?? "") : (localStorage.getItem(STORAGE_PORT) ?? "");
  const baud = editing?.kind === "serial" ? editing.params?.baudRate : undefined;
  ($("sheetBaud") as HTMLInputElement).value = String(baud ?? localStorage.getItem(STORAGE_BAUD) ?? DEFAULT_BAUD);
  ($("sheetCwd") as HTMLInputElement).value = editing?.kind === "shell" ? (editing.params?.cwd ?? "") : "";

  const note = $("sheetNote");
  note.hidden = !editing;
  note.textContent = !editing
    ? ""
    : editing.kind === "serial"
      ? "保存后会用新参数重新打开串口，日志继续写进同一条会话。"
      : "保存后会重启该终端进程，正在跑的命令会被结束。";

  await Promise.all([refreshPortList(), refreshShellList()]);
  const portInput = $("sheetPort") as HTMLInputElement;
  // 没填过就自动选一个：优先没被占用的设备
  if (!portInput.value) {
    const preferred = portCache.find((p) => !p.busy) ?? portCache[0];
    if (preferred) portInput.value = preferred.path;
  }
  syncPortSelection();
  const shellSelect = $("sheetShell") as HTMLSelectElement;
  const wanted = editing?.kind === "shell" ? editing.params?.shell : localStorage.getItem(STORAGE_SHELL);
  if (wanted) shellSelect.value = wanted;

  if (!dialogEl().open) dialogEl().showModal();
  startPortPolling();
  const focusTarget = editing?.kind === "serial" ? portInput : ($("sheetName") as HTMLInputElement);
  focusTarget.focus();
  focusTarget.select();
}

/** 改名只发名字；改连接参数才带 path/baudRate 或 shell/cwd */
async function submitSheet(ev: Event): Promise<void> {
  ev.preventDefault();
  const submit = $("sheetSubmit") as HTMLButtonElement;
  const err = $("sheetErr");
  err.textContent = "";
  submit.disabled = true;
  try {
    const name = (($("sheetName") as HTMLInputElement).value || "").trim();
    const editing = sheet.mode === "edit" ? sheet.session : null;
    if (sheetKind === "serial") {
      const path = (($("sheetPort") as HTMLInputElement).value || "").trim();
      if (!path) throw new Error("请选择或填写串口设备节点");
      if (/^\d+$/.test(path)) throw new Error("请填写完整设备节点，例如 COM3 或 /dev/ttyUSB0");
      const baudRate = readBaud();
      if (editing) {
        const body: Record<string, unknown> = {};
        if (name !== (editing.name ?? "")) body.name = name;
        if (path !== (editing.params?.path ?? "")) body.path = path;
        if (baudRate !== (editing.params?.baudRate ?? DEFAULT_BAUD)) body.baudRate = baudRate;
        if (Object.keys(body).length === 0) return void dialogEl().close();
        await api(`/api/v1/sessions/${editing.id}`, { method: "PATCH", body: JSON.stringify(body) });
        await refreshSessions();
        afterReconfigure(editing.id, "串口配置已更新");
      } else {
        const created = (await api("/api/v1/sessions?reuse=true", {
          method: "POST",
          body: JSON.stringify({ kind: "serial", path, baudRate, ...(name ? { name } : {}) }),
        })) as SessionInfo;
        localStorage.setItem(STORAGE_PORT, path);
        localStorage.setItem(STORAGE_BAUD, String(baudRate));
        localStorage.setItem(STORAGE_KIND, "serial");
        await refreshSessions();
        openTab(created);
      }
    } else {
      const shell = ($("sheetShell") as HTMLSelectElement).value;
      const cwd = (($("sheetCwd") as HTMLInputElement).value || "").trim();
      if (editing) {
        const body: Record<string, unknown> = {};
        if (name !== (editing.name ?? "")) body.name = name;
        if (shell && shell !== (editing.params?.shell ?? "")) body.shell = shell;
        if (cwd !== (editing.params?.cwd ?? "")) body.cwd = cwd;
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
            ...(cwd ? { cwd } : {}),
            ...(name ? { name } : {}),
          }),
        })) as SessionInfo;
        if (shell) localStorage.setItem(STORAGE_SHELL, shell);
        localStorage.setItem(STORAGE_KIND, "shell");
        await refreshSessions();
        openTab(created);
      }
    }
    dialogEl().close();
  } catch (e) {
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
    const title = rec.tab.querySelector(".term-title");
    if (title) title.textContent = sessionLabel(updated);
  }
  setBarStatus(rec, note, "ok", 5000);
}

function initBaudOptions(): void {
  const list = $("baudOptions") as HTMLDataListElement;
  list.innerHTML = "";
  for (const b of BAUD_RATES) {
    const opt = document.createElement("option");
    opt.value = String(b);
    list.appendChild(opt);
  }
}

/* ---------------------------------------------------------------- MCP 连接 */

interface McpInfo {
  label: string;
  role: string;
  url: string;
  command: string;
  args: string[];
  config: { mcpServers: Record<string, { command: string; args: string[] }> };
}

let lastMcp: McpInfo | null = null;
let mcpShowToken = false;

/** 展示时把 token 打码，复制时才用真值 */
function mcpPretty(info: McpInfo): string {
  const clone = JSON.parse(JSON.stringify(info.config)) as McpInfo["config"];
  for (const entry of Object.values(clone.mcpServers)) {
    const at = entry.args.indexOf("--token");
    if (at >= 0 && at + 1 < entry.args.length) entry.args[at + 1] = "<token>";
  }
  return JSON.stringify(clone, null, 2);
}

function renderMcp(): void {
  if (!lastMcp) return;
  $("mcpConfig").textContent = mcpShowToken ? JSON.stringify(lastMcp.config, null, 2) : mcpPretty(lastMcp);
  ($("mcpToggleToken") as HTMLButtonElement).textContent = mcpShowToken ? "隐藏 token" : "显示 token";
}

async function openMcp(rec: TabRecord): Promise<void> {
  const dialog = $("mcpDialog") as HTMLDialogElement;
  const err = $("mcpErr");
  err.textContent = "";
  err.removeAttribute("data-ok");
  $("mcpConfig").textContent = "正在生成…";
  $("mcpLabel").textContent = "";
  $("mcpRole").textContent = "";
  $("mcpHint").textContent = "";
  $("mcpState").textContent = "生成中";
  $("mcpState").removeAttribute("data-ok");
  if (!dialog.open) dialog.showModal();
  try {
    const info = (await api(`/api/v1/sessions/${rec.id}/mcp`)) as McpInfo;
    lastMcp = info;
    mcpShowToken = false;
    $("mcpState").textContent = "已就绪";
    $("mcpState").dataset.ok = "true";
    $("mcpLabel").textContent = info.label;
    $("mcpRole").textContent = `${info.role} 权限`;
    $("mcpHint").textContent = `--session ${rec.id} 让 read/write 省略 id 时直接作用于这个会话；token 按当前登录角色给出，复制时一并带上。`;
    renderMcp();
  } catch (e) {
    $("mcpConfig").textContent = "";
    $("mcpState").textContent = "生成失败";
    err.textContent = (e as Error).message;
    err.removeAttribute("data-ok");
  }
}

/** 剪贴板在非安全上下文（局域网 http）不可用，退回 execCommand */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 继续用兜底方案 */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-1000px";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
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
$("logout").onclick = () => {
  // 主动退出 = 不再记住
  rememberToken("", false);
  location.reload();
};

$("tokenInput").addEventListener("keydown", (ev) => {
  if ((ev as KeyboardEvent).key === "Enter") $("loginBtn").click();
});

// 之前勾过「记住 token」：自动填好并直接登录；失效就清掉，让用户重新输入
{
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

$("themeToggle").onclick = () => {
  const next = currentTheme() === "dark" ? "light" : "dark";
  try {
    localStorage.setItem(STORAGE_THEME, next);
  } catch {
    /* 存不住也不影响这次切换 */
  }
  applyTheme(next);
};

document.querySelector("aside")?.addEventListener("scroll", updateAsideFades, { passive: true });
window.addEventListener("resize", updateAsideFades);

$("sessionForm").addEventListener("submit", (ev) => void submitSheet(ev));
for (const btn of $("kindSwitch").querySelectorAll<HTMLButtonElement>("button")) {
  btn.onclick = () => {
    if (btn.disabled) return;
    sheetKind = btn.dataset.kind === "shell" ? "shell" : "serial";
    syncSheetKind();
  };
}
for (const btn of document.querySelectorAll<HTMLButtonElement>("[data-close]")) {
  btn.onclick = () => btn.closest("dialog")?.close();
}
$("sheetPortRefresh").onclick = () => void refreshPortList();
($("sheetPort") as HTMLInputElement).addEventListener("input", syncPortSelection);

$("mcpCopy").onclick = async () => {
  if (!lastMcp) return;
  const ok = await copyText(JSON.stringify(lastMcp.config, null, 2));
  const msg = $("mcpErr");
  msg.textContent = ok ? "已复制到剪贴板" : "复制失败，请手动选中上面的配置";
  msg.dataset.ok = ok ? "true" : "false";
};
$("mcpToggleToken").onclick = () => {
  mcpShowToken = !mcpShowToken;
  renderMcp();
};

// 点遮罩关闭：只看事件目标是不是 dialog 本身（键盘触发的 click 坐标是 0,0）
for (const dialog of Array.from(document.querySelectorAll<HTMLDialogElement>("dialog.sheet"))) {
  dialog.addEventListener("click", (ev) => {
    if (ev.target === dialog) dialog.close();
  });
}

const sheetDialog = dialogEl();
sheetDialog.addEventListener("close", stopPortPolling);

applyTheme(currentTheme());
initBaudOptions();
