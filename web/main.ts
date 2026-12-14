import "@xterm/xterm/css/xterm.css";
import { Terminal } from "@xterm/xterm";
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
  params?: { path?: string; baudRate?: number };
}

const BAUD_RATES = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1500000];
const DEFAULT_BAUD = 115200;
const STORAGE_PORT = "ttyhub.lastPort";
const STORAGE_BAUD = "ttyhub.lastBaud";

let csrf = "";
let role = "";
let activeId: string | null = null;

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

async function login(token: string): Promise<void> {
  const res = await fetch("/api/v1/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  if (!res.ok) throw new Error("token 无效");
  const json = await res.json();
  csrf = json.csrfToken;
  role = json.role;
  $("loginBox").hidden = true;
  $("appBox").hidden = false;
  $("logout").hidden = false;
  $("status").textContent = role === "viewer" ? "已登录: viewer（只读）" : `已登录: ${role}`;
  applyRole();
  await Promise.all([refreshSessions(), loadShells(), loadPorts()]);
}

/** viewer 只能看，按钮直接禁用，避免点了才报 403。 */
function applyRole(): void {
  const readOnly = role === "viewer";
  for (const id of ["openPort", "newShell", "refreshPorts"]) {
    $(id).toggleAttribute("disabled", readOnly);
  }
}

async function loadShells(): Promise<void> {
  try {
    const { shells } = (await api("/api/v1/shells")) as { shells: { name: string; available: boolean }[] };
    const sel = $("shellSelect") as HTMLSelectElement;
    sel.innerHTML = "";
    for (const s of shells) {
      if (!s.available) continue;
      const opt = document.createElement("option");
      opt.value = s.name;
      opt.textContent = s.name;
      sel.appendChild(opt);
    }
  } catch {
    /* 只读角色可能拿不到，忽略 */
  }
}

async function loadPorts(): Promise<void> {
  const hint = $("portStatus");
  const input = $("portPath") as HTMLInputElement;
  try {
    const { ports } = (await api("/api/v1/ports")) as { ports: PortInfo[] };
    const list = $("portOptions") as HTMLDataListElement;
    list.innerHTML = "";
    for (const p of ports) {
      const opt = document.createElement("option");
      opt.value = p.path;
      opt.label = `${p.label}${p.busy ? " · 已打开" : ""}`;
      list.appendChild(opt);
    }
    if (!input.value) {
      const remembered = localStorage.getItem(STORAGE_PORT);
      const preferred = ports.find((p) => p.path === remembered) ?? ports[0];
      if (preferred) input.value = preferred.path;
    }
    hint.textContent =
      ports.length === 0 ? "没有检测到串口，可直接输入端口名" : `检测到 ${ports.length} 个串口`;
  } catch (err) {
    hint.textContent = `[warn] 无法列出串口: ${(err as Error).message}`;
  }
}

async function refreshSessions(): Promise<void> {
  const { sessions } = (await api("/api/v1/sessions")) as { sessions: SessionInfo[] };
  const ul = $("sessionList");
  ul.innerHTML = "";
  for (const s of sessions) {
    const li = document.createElement("li");
    li.dataset.id = s.id;
    li.title = `会话 ${s.id}（${s.state}）`;
    if (s.id === activeId) li.classList.add("active");

    const label = document.createElement("span");
    const kind = s.kind === "serial" ? "串口" : "终端";
    const target = s.params?.path ?? s.id;
    const baud = s.kind === "serial" && s.params?.baudRate ? ` @${s.params.baudRate}` : "";
    label.textContent = `${kind} ${target}${baud}${s.name ? ` · ${s.name}` : ""}`;

    const state = document.createElement("span");
    state.className = "muted";
    state.textContent = s.state;

    const close = document.createElement("button");
    close.className = "close";
    close.textContent = "×";
    close.title = "关闭会话并释放设备";
    close.onclick = (ev) => {
      ev.stopPropagation();
      void closeSession(s.id);
    };

    li.append(label, state, close);
    li.onclick = () => openTab(s);
    ul.appendChild(li);
  }
}

const terminals = new Map<string, { term: Terminal; fit: FitAddon; ws: WebSocket; host: HTMLElement }>();

function openTab(s: SessionInfo): void {
  activeId = s.id;
  for (const el of document.querySelectorAll("aside li")) el.classList.remove("active");
  document.querySelector(`aside li[data-id="${s.id}"]`)?.classList.add("active");

  let rec = terminals.get(s.id);
  if (!rec) {
    const host = document.createElement("div");
    host.className = "tab active";
    host.id = `tab-${s.id}`;
    $("tabs").appendChild(host);

    const term = new Terminal({
      convertEol: false,
      fontSize: 13,
      theme: { background: "#111111", foreground: "#dddddd" },
      scrollback: 5000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    fit.fit();

    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws/sessions/${s.id}`);

    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === "init") {
        if (msg.snapshot) term.write(b64ToBytes(msg.snapshot));
      } else if (msg.type === "chunk" && msg.dir === "out") {
        term.write(b64ToBytes(msg.data));
      } else if (msg.type === "error") {
        term.write(`\r\n[warn] ${msg.message}\r\n`);
      }
    };
    ws.onopen = () => {
      const enc = new TextEncoder();
      term.onData((d) => ws.send(JSON.stringify({ type: "input", data: bytesToB64(enc.encode(d)) })));
      term.onResize(({ cols, rows }) => ws.send(JSON.stringify({ type: "resize", cols, rows })));
      ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
    };

    rec = { term, fit, ws, host };
    terminals.set(s.id, rec);
    window.addEventListener("resize", () => fit.fit());
  }

  for (const el of document.querySelectorAll(".tab")) el.classList.remove("active");
  rec.host.classList.add("active");
  rec.fit.fit();
  rec.term.focus();
}

function disposeTab(id: string): void {
  const rec = terminals.get(id);
  if (!rec) return;
  terminals.delete(id);
  try {
    rec.ws.close();
  } catch {
    /* 已关闭 */
  }
  rec.term.dispose();
  rec.host.remove();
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
  await Promise.all([refreshSessions(), loadPorts()]);
}

async function openPort(): Promise<void> {
  const path = (($("portPath") as HTMLInputElement).value || "").trim();
  const baudText = (($("baudRate") as HTMLInputElement).value || "").trim();
  const hint = $("portStatus");
  if (!path) {
    hint.textContent = "请先选择或输入端口名";
    return;
  }
  const baudRate = Number(baudText);
  if (!/^\d+$/.test(baudText) || !Number.isSafeInteger(baudRate) || baudRate <= 0) {
    hint.textContent = "波特率必须是正整数";
    return;
  }
  const button = $("openPort") as HTMLButtonElement;
  button.disabled = true;
  hint.textContent = `正在打开 ${path} @ ${baudRate}…`;
  try {
    const s = (await api("/api/v1/sessions?reuse=true", {
      method: "POST",
      body: JSON.stringify({ kind: "serial", path, baudRate }),
    })) as SessionInfo;
    localStorage.setItem(STORAGE_PORT, path);
    localStorage.setItem(STORAGE_BAUD, baudText);
    await Promise.all([refreshSessions(), loadPorts()]);
    openTab(s);
    hint.textContent = `已打开 ${path} @ ${baudRate}`;
  } catch (err) {
    hint.textContent = `打开失败: ${(err as Error).message}`;
  } finally {
    if (role !== "viewer") button.disabled = false;
  }
}

function initBaudOptions(): void {
  const list = $("baudOptions") as HTMLDataListElement;
  list.innerHTML = "";
  for (const b of BAUD_RATES) {
    const opt = document.createElement("option");
    opt.value = String(b);
    list.appendChild(opt);
  }
  const remembered = (localStorage.getItem(STORAGE_BAUD) ?? "").trim();
  ($("baudRate") as HTMLInputElement).value = /^\d+$/.test(remembered) ? remembered : String(DEFAULT_BAUD);
}

$("loginBtn").onclick = async () => {
  $("loginErr").textContent = "";
  try {
    await login(($("tokenInput") as HTMLInputElement).value.trim());
  } catch (err) {
    $("loginErr").textContent = (err as Error).message;
  }
};

$("refresh").onclick = () => void refreshSessions();
$("refreshPorts").onclick = () => void loadPorts();
$("openPort").onclick = () => void openPort();
$("logout").onclick = () => location.reload();

$("portPath").addEventListener("keydown", (ev) => {
  if ((ev as KeyboardEvent).key === "Enter") void openPort();
});

$("baudRate").addEventListener("keydown", (ev) => {
  if ((ev as KeyboardEvent).key === "Enter") void openPort();
});

$("newShell").onclick = async () => {
  const shell = ($("shellSelect") as HTMLSelectElement).value || undefined;
  const s = await api("/api/v1/sessions", {
    method: "POST",
    body: JSON.stringify({ kind: "shell", shell }),
  });
  await refreshSessions();
  openTab({ ...s, next: s.next ?? 0 });
};

initBaudOptions();
