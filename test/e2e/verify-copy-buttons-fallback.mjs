#!/usr/bin/env node
/**
 * 回归：局域网 HTTP（非安全上下文，没有 navigator.clipboard）下，网页里所有复制类按钮都必须真正复制预期文本。
 * 背景：模态 <dialog> 外部的节点是 inert 的，复制兜底若把临时 textarea 挂到 body，select() 选不中，
 * execCommand("copy") 失败或保留旧剪贴板（出现“只复制到 IP”）。本脚本用真实 Chrome headless + 可信鼠标事件，
 * 逐一覆盖：复制 token、用一次性 token 生成并复制配置、复制配置（真实 token 打码 / 占位符）、
 * 复制 PowerShell / Bash 环境变量、旧单会话 MCP 弹窗的复制本地 / 局域网配置、终端选区菜单的复制与剪切。
 *
 * 运行：node test/e2e/verify-copy-buttons-fallback.mjs
 * 全程隔离：随机端口 + 临时 config/data/profile + 临时随机 token，不读 ~/.ttyhub、不碰真实 8848。
 * 不读取/打印真实 token：只断言复制到的文本长度与结构。
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ChromeCdp, sleep } from "./lib/cdp.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const RUN = path.join(REPO, "tmp", "copy-buttons-verify", "run-" + Date.now());
mkdirSync(path.join(RUN, "profile"), { recursive: true });
mkdirSync(path.join(RUN, "shots"), { recursive: true });

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

function assert(cond, msg) {
  if (!cond) throw new Error("assertion failed: " + msg);
}

const tokens = {
  operator: "probe-op-" + randomBytes(12).toString("hex"),
  agent: "probe-ag-" + randomBytes(12).toString("hex"),
  viewer: "probe-vw-" + randomBytes(12).toString("hex"),
};
const port = await freePort();
const baseUrl = `http://127.0.0.1:${port}`;
const configFile = path.join(RUN, "config.json");
writeFileSync(
  configFile,
  JSON.stringify(
    {
      bind: "0.0.0.0",
      port,
      dataDir: path.join(RUN, "data"),
      tokens,
      defaults: { ringBytes: 8 * 1024 * 1024, readTimeoutMs: 25000, silenceMs: 800, maxBytes: 262144, writerPolicy: "shared", lineEnding: "cr", encoding: "utf8" },
      limits: { maxSessions: 16, ringBytesTotal: 256 * 1024 * 1024, idleTimeoutMs: 0 },
      serial: { reconnect: { enabled: true, maxDelayMs: 5000 } },
      shell: { default: "powershell" },
    },
    null,
    2,
  ),
  "utf8",
);
const env = { ...process.env };
for (const k of ["TTYHUB_TOKEN_OPERATOR", "TTYHUB_TOKEN_AGENT", "TTYHUB_TOKEN_VIEWER"]) delete env[k];
const broker = spawn(process.execPath, [path.join(REPO, "dist", "index.js"), "serve", "--config", configFile], {
  cwd: REPO,
  env,
  stdio: "ignore",
  windowsHide: true,
});

let browser;
let sid = "";
let tokenA = "";
let failures = 0;
let passes = 0;

async function api(method, apiPath, body) {
  const res = await fetch(`${baseUrl}/api/v1${apiPath}`, {
    method,
    headers: { authorization: `Bearer ${tokens.operator}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, json, text };
}

async function step(name, fn) {
  const t0 = Date.now();
  try {
    const info = await fn();
    passes += 1;
    console.log(`PASS ${name} (${Date.now() - t0}ms)${info ? " — " + info : ""}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL ${name} (${Date.now() - t0}ms) — ${err?.message ?? err}`);
    if (process.env.COPY_E2E_DEBUG) console.log(String(err?.stack ?? "").split("\n").slice(0, 4).join("\n"));
  }
}

const MARKER = "TTYHUB_COPY_PROBE_OK";
try {
  // 1) 预置一个隔离终端会话并写入标记行，用于旧 MCP 弹窗与终端选区复制验证。
  let healthy = false;
  for (let i = 0; i < 120; i++) {
    try { const j = await (await fetch(`${baseUrl}/api/v1/health`)).json(); if (j.app === "ttyhub" && j.ok) { healthy = true; break; } } catch {}
    await sleep(100);
  }
  if (!healthy) throw new Error("isolated broker did not become healthy");
  const created = await api("POST", "/sessions", { kind: "shell", shell: "powershell", name: "copy-probe" });
  assert(created.status === 201 && created.json?.id, `create isolated shell session (status=${created.status})`);
  sid = created.json.id;
  let sawMarker = false;
  for (let i = 0; i < 5 && !sawMarker; i++) {
    await api("POST", `/sessions/${sid}/write`, { data: `Write-Output ${MARKER}`, mode: "line", waitFor: { prompt: true }, timeoutMs: 8000, stripAnsi: true });
    for (let j = 0; j < 20; j++) {
      const tail = await api("POST", `/sessions/${sid}/read`, { tailLines: 80, stripAnsi: true });
      if (JSON.stringify(tail.json?.tail?.text ?? tail.json?.chunks ?? "").includes(MARKER)) { sawMarker = true; break; }
      await sleep(200);
    }
  }
  console.log(`isolated broker ${baseUrl} session=${sid} markerVisible=${sawMarker}`);

  browser = new ChromeCdp({ port: await freePort(), userDataDir: path.join(RUN, "profile"), shotsDir: path.join(RUN, "shots"), width: 1440, height: 900 });
  await browser.start();
  await browser.addInitScript(`(() => {
    window.__copyProbe = { calls: [] };
    // 模拟局域网 HTTP 非安全上下文：没有 Clipboard API，只能走 execCommand 兜底。
    try { Object.defineProperty(navigator, "clipboard", { configurable: true, get: () => undefined }); } catch (e) { window.__copyProbe.overrideErr = String(e); }
    const orig = Document.prototype.execCommand;
    Document.prototype.execCommand = function (cmd, ...rest) {
      const ret = orig.call(this, cmd, ...rest);
      if (cmd === "copy") {
        const el = document.activeElement;
        window.__copyProbe.calls.push({
          ret,
          value: el && typeof el.value === "string" ? el.value : "",
          activeTag: el ? el.tagName : "",
          inDialog: !!(el && el.closest && el.closest("dialog[open]")),
        });
      }
      return ret;
    };
  })()`);

  const send = (expression) => browser.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  const clickByScript = (sel) => send(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error("missing " + ${JSON.stringify(sel)}); el.click(); return "ok"; })()`);
  const setVal = (sel, val) =>
    browser.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error("missing " + ${JSON.stringify(sel)}); const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(val)}); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return el.value; })()`);
  const text = (sel) => browser.evaluate(`(document.querySelector(${JSON.stringify(sel)})?.textContent ?? "")`);
  const callCount = () => browser.evaluate("window.__copyProbe.calls.length");
  const lastCall = () => browser.evaluate("window.__copyProbe.calls[window.__copyProbe.calls.length - 1]");

  const realClick = async (sel) => {
    const p = await browser.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, disabled: !!el.disabled }; })()`);
    assert(p && p.w > 0 && p.h > 0, `${sel} visible`);
    assert(!p.disabled, `${sel} enabled`);
    await browser.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
    await browser.send("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "left", clickCount: 1 });
    await browser.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button: "left", clickCount: 1 });
  };

  // 可信鼠标点击复制按钮后，读取被拦截的 execCommand("copy") 记录；断言返回 true、焦点在弹窗内临时 textarea、文本符合预期。
  async function expectCopy(label, trigger, validate, { inDialog = true } = {}) {
    const before = await callCount();
    await trigger();
    await browser.waitFor(`window.__copyProbe.calls.length > ${before}`, { timeoutMs: 15000, description: `${label} execCommand("copy") call` });
    const call = await lastCall();
    assert(call.ret === true, `${label}: execCommand("copy") returned true (got ${call.ret})`);
    assert(call.activeTag === "TEXTAREA", `${label}: copy used temporary TEXTAREA (got ${call.activeTag})`);
    assert(call.inDialog === inDialog, `${label}: textarea inDialog=${call.inDialog}, expected ${inDialog}`);
    assert(typeof call.value === "string" && call.value.length > 0, `${label}: captured text is non-empty`);
    validate(call.value, call);
    return call;
  }

  await browser.navigate(`${baseUrl}/`);
  await browser.waitFor("document.getElementById('loginBox') && !document.getElementById('loginBox').hidden", { description: "login form visible" });
  await setVal("#tokenInput", tokens.operator);
  await clickByScript("#loginBtn");
  await browser.waitFor("document.getElementById('loginBox').hidden === true", { description: "operator logged in" });
  await browser.waitFor(`document.querySelector('#sessionList li[data-id="${sid}"]') !== null`, { timeoutMs: 10000, description: "session listed in sidebar" });
  await clickByScript(`#sessionList li[data-id="${sid}"]`);
  await browser.waitFor("document.querySelector('#tabs .term-btn[data-act=\"mcp\"]') !== null", { timeoutMs: 10000, description: "session tab rendered" });
  await browser.waitFor(`(document.querySelector('.xterm-rows')?.textContent || '').includes(${JSON.stringify(MARKER)})`, { timeoutMs: 12000, description: "terminal shows marker" });

  await clickByScript("#openAgents");
  await browser.waitFor("document.getElementById('agentsDialog').open === true", { description: "agents dialog open" });
  await browser.waitFor("document.getElementById('agentsTabAudit').hidden === false", { description: "operator capabilities loaded" });

  // 建一个真实连接以取得一次性明文，用于复制 token / 真实配置 / env 兜底验证。
  await step("准备：新建连接（operator，claude-code/agent/owned）", async () => {
    await clickByScript("#agentsNew");
    await browser.waitFor("!document.getElementById('agentsForm').hidden", { description: "create form visible" });
    await setVal("#agentsName", "copy-probe-e2e");
    await setVal("#agentsClient", "claude-code");
    await setVal("#agentsRole", "agent");
    await setVal("#agentsScope", "owned");
    await setVal("#agentsMaxSessions", "4");
    await clickByScript("#agentsFormSubmit");
    await browser.waitFor("!document.getElementById('agentsTokenPanel').hidden && /^ttyhub_ag_/.test(document.getElementById('agentsTokenValue').textContent)", { timeoutMs: 8000, description: "one-time token panel shown" });
    tokenA = await text("#agentsTokenValue");
    assert(/^ttyhub_ag_[A-Za-z0-9_-]{43}$/.test(tokenA), "one-time token shape");
    return "一次性明文已生成（不打印）";
  });

  await step("① 复制 token（#agentsTokenCopy，先隐藏为圆点再复制，仍须得到完整明文）", async () => {
    await clickByScript("#agentsTokenToggle");
    await browser.waitFor("document.getElementById('agentsTokenValue').dataset.masked === 'true' && document.getElementById('agentsTokenValue').textContent.includes('•')", { timeoutMs: 3000, description: "token masked in DOM" });
    const call = await expectCopy("token", () => realClick("#agentsTokenCopy"), (v) => {
      assert(v === tokenA, "clipboard payload equals one-time token exactly");
    });
    await browser.waitFor("document.getElementById('agentsTokenMsg').textContent.includes('已复制 token')", { timeoutMs: 3000, description: "token copied feedback" });
    await clickByScript("#agentsTokenToggle");
    await browser.waitFor("document.getElementById('agentsTokenValue').dataset.masked === 'false'", { timeoutMs: 3000, description: "token shown again" });
    return `${call.value.length} chars = 完整 token（复制时页面显示为圆点）`;
  });

  await step("② 用此 token 生成并复制接入配置（#agentsTokenUseTpl，默认 HTTP，异步生成后自动复制真实 token 配置）", async () => {
    const before = await callCount();
    await realClick("#agentsTokenUseTpl");
    let autoCopied = false;
    try {
      await browser.waitFor(`window.__copyProbe.calls.length > ${before}`, { timeoutMs: 12000, description: "auto copy call" });
      autoCopied = true;
    } catch {}
    if (autoCopied) {
      const call = await lastCall();
      assert(call.ret === true, `auto-copy execCommand returned true (got ${call.ret}); msg=${JSON.stringify(await text("#agentsTplMsg"))}`);
      assert(call.activeTag === "TEXTAREA" && call.inDialog === true, "auto-copy used textarea inside dialog");
      await browser.waitFor("document.getElementById('agentsTabTemplates').getAttribute('aria-selected') === 'true' && document.getElementById('agentsTplStatus').textContent.includes('真实 token') && document.getElementById('agentsTplContent').dataset.masked === 'true'", { timeoutMs: 8000, description: "real-token template generated & masked" });
      const shownMasked = await text("#agentsTplContent");
      assert(!shownMasked.includes(tokenA) && shownMasked.includes("ttyhub_ag_•"), "DOM stays masked");
      await clickByScript("#agentsTplToggle");
      await browser.waitFor("document.getElementById('agentsTplContent').dataset.masked === 'false'", { timeoutMs: 3000, description: "token revealed" });
      const shownPlain = await text("#agentsTplContent");
      assert(shownPlain === call.value, "auto-copied payload equals full plaintext template");
      const parsed = JSON.parse(call.value);
      const entry = parsed.mcpServers?.ttyhub;
      assert(entry && entry.type === "http" && typeof entry.url === "string" && entry.url.endsWith("/mcp"), "auto-copied value is Claude Code HTTP JSON ending /mcp (no Windows stdio paths)");
      assert(!entry.url.includes("127.0.0.1") && !entry.url.includes("localhost"), "auto-copied HTTP url uses detected LAN device IP, not loopback");
      assert(entry.headers?.Authorization === `Bearer ${tokenA}`, "auto-copied HTTP headers carry the real one-time token");
      assert(!call.value.includes("command"), "HTTP template has no stdio command/Windows paths");
      await clickByScript("#agentsTplToggle");
      await browser.waitFor("document.getElementById('agentsTplContent').dataset.masked === 'true'", { timeoutMs: 3000, description: "token masked again" });
      assert((await text("#agentsTplMsg")).includes("包含真实 token"), "auto-copy success feedback");
      return `异步生成后自动复制成功：${call.value.length} chars JSON（Claude Code HTTP 含真实 token；仅经局域网设备 IP 的 /mcp，无本机路径）`;
    }
    // 没有发生 execCommand：可能走了 Clipboard API？本上下文已置 undefined；输出当前状态辅助定位。
    const state = await browser.evaluate("({ msg: document.getElementById('agentsTplMsg').textContent, msgKind: document.getElementById('agentsTplMsg').dataset.kind, status: document.getElementById('agentsTplStatus').textContent, calls: window.__copyProbe.calls.length, hasClipboard: typeof navigator.clipboard })");
    throw new Error("点击「用此 token 生成并复制接入配置」后没有发生兜底复制：" + JSON.stringify(state));
  });

  await step("③ 复制配置：真实 token 模板（#agentsTplCopy，Claude Desktop JSON，打码显示复制真值）", async () => {
    await setVal("#agentsTplTarget", "claude-desktop");
    await browser.waitFor("document.getElementById('agentsTplStatus').textContent.includes('真实 token') && document.getElementById('agentsTplMeta').textContent.includes('claude_desktop_config.json') && document.getElementById('agentsTplContent').dataset.masked === 'true'", { timeoutMs: 8000, description: "claude desktop real-token template ready" });
    const maskedDom = await text("#agentsTplContent");
    assert(!maskedDom.includes(tokenA), "DOM masked");
    const call = await expectCopy("template(claude-desktop, real)", () => realClick("#agentsTplCopy"), (v) => {
      const parsed = JSON.parse(v);
      const entry = parsed.mcpServers?.ttyhub;
      assert(entry && Array.isArray(entry.args), "full mcpServers JSON");
      assert(entry.args.includes(tokenA) && entry.args.includes("--token") && entry.args.includes("mcp"), "args contain real token, --token and mcp bridge");
      assert(!v.includes("<YOUR_TTYHUB_TOKEN>") && !v.includes("ttyhub_ag_•"), "no placeholder or mask in copied value");
    });
    await browser.waitFor("document.getElementById('agentsTplMsg').textContent.includes('已复制 Claude Desktop')", { timeoutMs: 3000, description: "template copied feedback" });
    return `${call.value.length} chars 完整 JSON（真实 token）`;
  });

  await step("④ 复制配置：占位符模板（#agentsTplCopy，generic JSON）", async () => {
    await clickByScript("#agentsTabConnections");
    await clickByScript("#agentsTokenDismiss");
    await clickByScript("#agentsTabTemplates");
    await browser.waitFor("document.getElementById('agentsTplStatus').textContent.includes('占位符模板') && document.getElementById('agentsTplMeta').textContent.includes('JSON')", { timeoutMs: 8000, description: "placeholder template after dismiss" });
    await setVal("#agentsTplTarget", "generic");
    await browser.waitFor("document.getElementById('agentsTplStatus').textContent.includes('占位符模板') && document.getElementById('agentsTplMeta').textContent.includes('JSON')", { timeoutMs: 8000, description: "generic placeholder template ready" });
    // 显式切回 stdio 变体，继续覆盖 stdio 模板的复制兜底。
    await clickByScript('#agentsTplTransport button[data-transport="stdio"]');
    await browser.waitFor("document.getElementById('agentsTplContent').textContent.includes('--url') && document.getElementById('agentsTplContent').textContent.includes('<YOUR_TTYHUB_TOKEN>')", { timeoutMs: 8000, description: "explicit stdio placeholder template ready" });
    const call = await expectCopy("template(generic, placeholder)", () => realClick("#agentsTplCopy"), (v) => {
      const parsed = JSON.parse(v);
      const entry = parsed.mcpServers?.ttyhub;
      assert(entry && entry.args?.includes("<YOUR_TTYHUB_TOKEN>"), "placeholder JSON contains full args");
      assert(!v.includes(tokenA), "placeholder copy does not contain old real token");
    });
    assert((await text("#agentsTplMsg")).includes("占位符配置"), "placeholder copied feedback");
    return `${call.value.length} chars 完整 JSON（占位符）`;
  });

  await step("⑤ 复制 PowerShell / Bash 环境变量（#agentsTplEnvPs / #agentsTplEnvSh，Codex HTTP env 区）", async () => {
    await setVal("#agentsTplTarget", "codex");
    await browser.waitFor("document.getElementById('agentsTplMeta').textContent.includes('TOML')", { timeoutMs: 8000, description: "codex template ready" });
    await clickByScript('#agentsTplTransport button[data-transport="http"]');
    await browser.waitFor("!document.getElementById('agentsTplEnvWrap').hidden && document.getElementById('agentsTplEnv').textContent.includes('TTYHUB_TOKEN')", { timeoutMs: 8000, description: "codex http env shown" });
    const ps = await expectCopy("env ps", () => realClick("#agentsTplEnvPs"), (v) => {
      assert(v.startsWith("$env:TTYHUB_TOKEN = '") && v.includes("<YOUR_TTYHUB_TOKEN>") && !v.includes(tokenA), "PowerShell env payload");
    });
    await browser.waitFor("document.getElementById('agentsTplMsg').textContent.includes('PowerShell 环境变量设置')", { timeoutMs: 3000, description: "ps copied feedback" });
    const sh = await expectCopy("env sh", () => realClick("#agentsTplEnvSh"), (v) => {
      assert(v.startsWith("export TTYHUB_TOKEN=") && v.includes("<YOUR_TTYHUB_TOKEN>") && !v.includes(tokenA), "Bash env payload");
    });
    await browser.waitFor("document.getElementById('agentsTplMsg').textContent.includes('Bash 导出命令')", { timeoutMs: 3000, description: "sh copied feedback" });
    assert(ps.activeTag === "TEXTAREA" && sh.activeTag === "TEXTAREA", "env copies used fallback textarea");
    return `PS=${ps.value.length} chars, Bash=${sh.value.length} chars，均完整`;
  });

  await clickByScript("#agentsCloseTop");
  await browser.waitFor("document.getElementById('agentsDialog').open === false", { description: "agents dialog closed" });

  await step("⑥ 旧单会话 MCP 弹窗：复制本地配置 / 复制局域网配置（#mcpCopyLocal / #mcpCopyLan，完整 JSON）", async () => {
    await clickByScript('#tabs .term-btn[data-act="mcp"]');
    await browser.waitFor("document.getElementById('mcpDialog').open === true && document.getElementById('mcpState').textContent.includes('已就绪') && document.getElementById('mcpConfig').textContent.includes('mcpServers')", { timeoutMs: 8000, description: "mcp dialog ready" });
    const localCall = await expectCopy("mcp local", () => realClick("#mcpCopyLocal"), (v) => {
      const parsed = JSON.parse(v);
      const entry = Object.values(parsed.mcpServers ?? {})[0];
      assert(entry && entry.args?.includes(sid) && entry.args.includes("--token") && entry.args.includes("mcp"), "full local config JSON with session id & args");
      assert(!v.includes("ttyhub_ag_•"), "no mask in copied config");
    });
    await browser.waitFor("document.getElementById('mcpErr').textContent.includes('已复制本地配置到剪贴板')", { timeoutMs: 3000, description: "local copied feedback" });
    const lanDisabled = await browser.evaluate("document.getElementById('mcpCopyLan').disabled");
    assert(!lanDisabled, "mcpCopyLan enabled (broker bound 0.0.0.0)");
    const lanCall = await expectCopy("mcp lan", () => realClick("#mcpCopyLan"), (v) => {
      const parsed = JSON.parse(v);
      const entry = Object.values(parsed.mcpServers ?? {})[0];
      assert(entry && entry.args?.includes(sid) && entry.args.includes("--token") && entry.args.includes("mcp"), "full LAN config JSON with session id & args");
      assert(!v.includes("127.0.0.1"), "LAN variant does not use loopback URL");
    });
    await browser.waitFor("document.getElementById('mcpErr').textContent.includes('已复制局域网配置到剪贴板')", { timeoutMs: 3000, description: "lan copied feedback" });
    await clickByScript('#mcpDialog [data-close]');
    await browser.waitFor("document.getElementById('mcpDialog').open === false", { description: "mcp dialog closed" });
    return `local=${localCall.value.length} chars, lan=${lanCall.value.length} chars 完整 JSON`;
  });

  // 在终端里拖选含标记的一行 → 弹出自定义选区菜单 → 复制 / 剪切。
  async function dragSelectMarker() {
    const row = await browser.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.xterm-rows > div')];
      const matches = rows.filter((r) => (r.textContent || '').includes(${JSON.stringify(MARKER)}));
      const el = matches[matches.length - 1];
      if (!el) return { found: false, rows: rows.length, text: (document.querySelector('.xterm-rows')?.textContent || '').slice(0, 300) };
      const r = el.getBoundingClientRect();
      return { found: true, x: r.left, y: r.top, w: r.width, h: r.height, text: (el.textContent || '').slice(0, 160) };
    })()`);
    assert(row.found, "xterm row with marker found: " + JSON.stringify(row).slice(0, 400));
    const y = row.y + row.h / 2;
    const x0 = row.x + 1;
    const x1 = row.x + Math.min(row.w - 2, 300);
    await browser.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0, y });
    await browser.send("Input.dispatchMouseEvent", { type: "mousePressed", x: x0, y, button: "left", buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 12; i++) {
      await browser.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0 + ((x1 - x0) * i) / 12, y, button: "left", buttons: 1 });
      await sleep(15);
    }
    await browser.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x1, y, button: "left", buttons: 0, clickCount: 1 });
    await browser.waitFor("document.getElementById('termSelectionMenu').hidden === false", { timeoutMs: 4000, description: "terminal selection menu shown" });
  }

  await step("⑦ 终端选区菜单：复制 / 剪切（#termMenuCopy / #termMenuCut，body 内非弹窗兜底）", async () => {
    await dragSelectMarker();
    const copyCall = await expectCopy("term copy", () => realClick("#termMenuCopy"), (v) => {
      assert(v.includes(MARKER), `terminal copy payload contains selected marker text (got ${v.length} chars: ${JSON.stringify(v.slice(0, 160))})`);
    }, { inDialog: false });
    await browser.waitFor("document.querySelector('#tabs .tab.active .term-status').textContent.includes('已复制选中文本')", { timeoutMs: 3000, description: "terminal copy feedback" });
    await dragSelectMarker();
    const cutCall = await expectCopy("term cut", () => realClick("#termMenuCut"), (v) => {
      assert(v.includes(MARKER), `terminal cut payload contains selected marker text (got ${v.length} chars: ${JSON.stringify(v.slice(0, 160))})`);
    }, { inDialog: false });
    await browser.waitFor("document.querySelector('#tabs .tab.active .term-status').textContent.includes('已复制并清除选区')", { timeoutMs: 3000, description: "terminal cut feedback" });
    return `copy=${copyCall.value.length} chars, cut=${cutCall.value.length} chars，均含选中标记`;
  });

  await browser.screenshot("copy-buttons-fallback");
} catch (err) {
  failures += 1;
  console.error("FATAL —", err?.stack ?? err);
} finally {
  try { await browser?.close(); } catch {}
  try { broker.kill(); } catch {}
  await sleep(400);
  try { if (broker.exitCode === null) spawnSync("taskkill", ["/PID", String(broker.pid), "/T", "/F"], { windowsHide: true, timeout: 4000 }); } catch {}
  console.log(`===== COPY BUTTONS FALLBACK: passed=${passes} failed=${failures} =====`);
  if (!process.env.COPY_E2E_KEEP) {
    try { (await import("node:fs")).rmSync(RUN, { recursive: true, force: true }); } catch {}
  } else {
    console.log("runDir=" + path.relative(REPO, RUN));
  }
}
process.exit(failures ? 1 : 0);
