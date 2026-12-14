import "@xterm/xterm/css/xterm.css";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";

interface SessionInfo {
  id: string;
  kind: string;
  name: string | null;
  state: string;
  next: number;
}

let csrf = "";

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
  const res = await fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      "x-csrf-token": csrf,
      ...(init.headers ?? {}),
    },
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
  $("loginBox").hidden = true;
  $("appBox").hidden = false;
  $("logout").hidden = false;
  $("status").textContent = `已登录: ${json.role}`;
  await Promise.all([refreshSessions(), loadShells()]);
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

async function refreshSessions(): Promise<void> {
  const { sessions } = (await api("/api/v1/sessions")) as { sessions: SessionInfo[] };
  const ul = $("sessionList");
  ul.innerHTML = "";
  for (const s of sessions) {
    const li = document.createElement("li");
    li.dataset.id = s.id;
    li.innerHTML = `<span>${s.kind} ${s.id}${s.name ? " · " + s.name : ""}</span><span class="muted">${s.state}</span>`;
    li.onclick = () => openTab(s);
    ul.appendChild(li);
  }
}

const terminals = new Map<string, { term: Terminal; fit: FitAddon; ws: WebSocket }>();

function openTab(s: SessionInfo): void {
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

    rec = { term, fit, ws };
    terminals.set(s.id, rec);
    window.addEventListener("resize", () => fit.fit());
  }

  for (const el of document.querySelectorAll(".tab")) el.classList.remove("active");
  document.getElementById(`tab-${s.id}`)?.classList.add("active");
  rec.fit.fit();
  rec.term.focus();
}

$("loginBtn").onclick = async () => {
  $("loginErr").textContent = "";
  try {
    await login(($("tokenInput") as HTMLInputElement).value.trim());
  } catch (err) {
    $("loginErr").textContent = (err as Error).message;
  }
};

$("refresh").onclick = () => refreshSessions();

$("newShell").onclick = async () => {
  const shell = ($("shellSelect") as HTMLSelectElement).value || undefined;
  const s = await api("/api/v1/sessions", {
    method: "POST",
    body: JSON.stringify({ kind: "shell", shell }),
  });
  await refreshSessions();
  openTab({ ...s, next: s.next ?? 0 });
};

$("logout").onclick = () => location.reload();
