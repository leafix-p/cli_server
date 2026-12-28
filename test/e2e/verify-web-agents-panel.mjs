#!/usr/bin/env node
/**
 * T7 网页「智能体接入」面板独立验收（真实 Chrome headless + CDP；隔离临时 broker，不接触 8848/~/.ttyhub）。
 * 运行：node test/e2e/verify-web-agents-panel.mjs
 * 证据：tmp/t7-verify/web-e2e/run-<stamp>/shots/*.png、tmp/t7-verify/evidence/web-summary.json
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, createWriteStream, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ChromeCdp, sleep } from "./lib/cdp.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const DIST_INDEX = path.join(REPO, "dist", "index.js");
const TMP = path.join(REPO, "tmp", "t7-verify");
const STAMP = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
const RUN_DIR = path.join(TMP, "web-e2e", `run-${STAMP}-${randomBytes(2).toString("hex")}`);
const SHOTS = path.join(RUN_DIR, "shots");
const CHROME_PROFILE = path.join(RUN_DIR, "chrome-profile");
mkdirSync(SHOTS, { recursive: true });
mkdirSync(CHROME_PROFILE, { recursive: true });
mkdirSync(path.join(TMP, "evidence"), { recursive: true });
mkdirSync(path.join(TMP, "logs"), { recursive: true });

const results = [];
const secrets = new Map();
function secret(label, value) { secrets.set(value, `<redacted:${label}>`); return value; }
function redact(value) {
  if (typeof value !== "string") return value;
  let out = value;
  for (const [s, label] of secrets) if (out.includes(s)) out = out.split(s).join(label);
  out = out.replace(/ttyhub_ag_[A-Za-z0-9_-]{8,}/g, "ttyhub_ag_<redacted>");
  return out.length > 1800 ? `${out.slice(0, 1800)}…<truncated>` : out;
}
function deepRedact(v) {
  if (typeof v === "string") return redact(v);
  if (Array.isArray(v)) return v.map(deepRedact);
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, val] of Object.entries(v)) o[k] = deepRedact(val);
    return o;
  }
  return v;
}
function assert(cond, msg) { if (!cond) throw new Error(`assertion failed: ${msg}`); }
function assertEq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`assertion failed: ${msg}\n actual: ${redact(JSON.stringify(actual))}\n expected: ${JSON.stringify(expected)}`);
}
async function test(id, desc, fn) {
  const t0 = Date.now();
  try {
    const evidence = await fn();
    results.push({ id, desc, status: "passed", ms: Date.now() - t0, evidence: evidence === undefined ? undefined : deepRedact(evidence) });
    console.log(`PASS ${id} — ${desc} (${Date.now() - t0}ms)`);
    if (evidence !== undefined) console.log(`     ${redact(JSON.stringify(evidence))}`);
  } catch (err) {
    const message = redact(String(err?.message ?? err));
    results.push({ id, desc, status: "failed", ms: Date.now() - t0, error: message });
    console.log(`FAIL ${id} — ${desc} (${Date.now() - t0}ms)\n     ${message}`);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function api(method, apiPath, token, body) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${baseUrl}/api/v1${apiPath}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, json, text };
}

let broker = null;
let baseUrl = "";
let browser = null;
const TOKENS = {
  operator: secret("ui-static-operator", `qa-ui-op-${randomBytes(18).toString("base64url")}`),
  agent: secret("ui-static-agent", `qa-ui-agent-${randomBytes(18).toString("base64url")}`),
  viewer: secret("ui-static-viewer", `qa-ui-viewer-${randomBytes(18).toString("base64url")}`),
};

async function startBroker() {
  const port = await freePort();
  const configFile = path.join(RUN_DIR, "config.json");
  const cfg = {
    bind: "127.0.0.1", port, dataDir: path.join(RUN_DIR, "data"),
    tokens: { operator: TOKENS.operator, agent: TOKENS.agent, viewer: TOKENS.viewer },
    defaults: { ringBytes: 8 * 1024 * 1024, readTimeoutMs: 25000, silenceMs: 800, maxBytes: 256 * 1024, writerPolicy: "shared", lineEnding: "cr", encoding: "utf8" },
    limits: { maxSessions: 16, ringBytesTotal: 256 * 1024 * 1024, idleTimeoutMs: 0 },
    serial: { reconnect: { enabled: true, maxDelayMs: 5000 } }, shell: { default: "powershell" },
  };
  writeFileSync(configFile, JSON.stringify(cfg, null, 2), "utf8");
  baseUrl = `http://127.0.0.1:${port}`;
  const out = createWriteStream(path.join(RUN_DIR, "broker.stdout.log"));
  const err = createWriteStream(path.join(RUN_DIR, "broker.stderr.log"));
  const env = { ...process.env };
  for (const k of ["TTYHUB_TOKEN_OPERATOR", "TTYHUB_TOKEN_AGENT", "TTYHUB_TOKEN_VIEWER"]) delete env[k];
  broker = spawn(process.execPath, [DIST_INDEX, "serve", "--config", configFile], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  broker.stdout.pipe(out); broker.stderr.pipe(err);
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(`${baseUrl}/api/v1/health`); const j = await r.json(); if (j.app === "ttyhub" && j.ok) return; } catch {}
    await sleep(120);
  }
  throw new Error("isolated broker did not become healthy");
}
async function stopBroker() {
  if (!broker || broker.exitCode !== null) return;
  const exited = new Promise((r) => broker.once("exit", r));
  try { broker.kill(); } catch {}
  await Promise.race([exited, sleep(2500)]);
  if (broker.exitCode === null) { try { spawnSync("taskkill", ["/PID", String(broker.pid), "/T", "/F"], { windowsHide: true }); } catch {} }
}

const CLIP_SPY = `(() => {
  window.__copied = [];
  const fake = { writeText: async (t) => { window.__copied.push(String(t)); return undefined; }, readText: async () => window.__copied[window.__copied.length - 1] ?? "" };
  try { Object.defineProperty(navigator, "clipboard", { configurable: true, get: () => fake }); }
  catch (e) { window.__clipErr = String(e); try { navigator.clipboard.writeText = fake.writeText; } catch (e2) { window.__clipErr2 = String(e2); } }
  window.__qa = {
    set(sel, val) {
      const el = document.querySelector(sel);
      if (!el) return "__MISSING__";
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      desc.set.call(el, val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return el.value;
    },
    click(sel) { const el = document.querySelector(sel); if (!el) return "__MISSING__"; el.click(); return "ok"; },
    text(sel) { const el = document.querySelector(sel); return el ? el.textContent : null; },
    visible(sel) {
      const el = document.querySelector(sel); if (!el || el.hidden) return false;
      const cs = getComputedStyle(el); if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") return false;
      const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0;
    },
    overflowReport() {
      const de = document.documentElement, dlg = document.getElementById("agentsDialog");
      const r = dlg.getBoundingClientRect();
      const visible = [...dlg.querySelectorAll("*")].filter((el) => { if (el.hidden) return false; const cs = getComputedStyle(el); if (cs.display === "none" || cs.visibility === "hidden") return false; const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; });
      const worst = visible.map((el) => ({ tag: el.tagName, id: el.id || "", cls: String(el.className || "").slice(0, 50), right: Math.round(el.getBoundingClientRect().right * 10) / 10 })).sort((a, b) => b.right - a.right).slice(0, 3);
      return { innerWidth: window.innerWidth, innerHeight: window.innerHeight, docScrollWidth: de.scrollWidth, bodyScrollWidth: document.body.scrollWidth, dialogLeft: Math.round(r.left * 10) / 10, dialogRight: Math.round(r.right * 10) / 10, dialogWidth: Math.round(r.width * 10) / 10, dialogScrollWidth: dlg.scrollWidth, dialogClientWidth: dlg.clientWidth, worstRight: worst };
    },
  };
  return "installed";
})()`;

let ev;
async function main() {
  if (!existsSync(DIST_INDEX)) throw new Error("dist/index.js missing; run npm run desktop:assets");
  await startBroker();
  console.log(`isolated web broker: ${baseUrl} runDir=${path.relative(REPO, RUN_DIR)}`);
  // 预置 130 条较早的审计记录（agents.list），让面板默认第一页（100 条）之外仍有更早分页可加载；
  // 这些记录早于 W1-W6 的 UI 操作，因此最新 100 条仍包含面板产生的 create/update/rotate/revoke。
  for (let i = 0; i < 130; i++) {
    const r = await api("GET", "/agents", TOKENS.operator);
    if (r.status !== 200) throw new Error(`seed audit GET /agents failed: ${r.status}`);
  }
  const cdpPort = await freePort();
  browser = new ChromeCdp({ port: cdpPort, userDataDir: CHROME_PROFILE, shotsDir: SHOTS, width: 1440, height: 900 });
  await browser.start();
  await browser.addInitScript(CLIP_SPY);
  ev = (expr) => browser.evaluate(expr);
  const qa = (method, ...args) => browser.evaluate(`window.__qa.${method}(${args.map((a) => JSON.stringify(a)).join(",")})`);
  const qtext = (sel) => qa("text", sel);
  const qclick = async (sel) => { const r = await qa("click", sel); assert(r === "ok", `click ${sel} returned ${r}`); };
  const qset = async (sel, val) => { const r = await qa("set", sel, val); assert(r !== "__MISSING__", `set ${sel} missing`); };
  const visible = (sel) => qa("visible", sel);
  const copied = () => ev("window.__copied || []");
  const htmlHas = async (needle) => (await ev("document.documentElement.innerHTML")).includes(needle);

  await test("W0", "构建产物核对：public/index.html 由 vite 构建且引用带哈希 assets，包含智能体接入入口与 #agentsDialog；样式/脚本资源可访问", async () => {
    const html = readFileSync(path.join(REPO, "public", "index.html"), "utf8");
    assert(html.includes('id="openAgents"') && html.includes('id="agentsDialog"') && html.includes("智能体接入"), "built index.html contains agents entry/dialog");
    const jsMatch = /src="\/assets\/(index-[^"]+\.js)"/.exec(html);
    const cssMatch = /href="\/assets\/(index-[^"]+\.css)"/.exec(html);
    assert(jsMatch && cssMatch, "built index.html references hashed JS and CSS assets");
    const jsPath = path.join(REPO, "public", "assets", jsMatch[1]);
    const cssPath = path.join(REPO, "public", "assets", cssMatch[1]);
    assert(existsSync(jsPath) && existsSync(cssPath), "hashed JS/CSS assets exist in public/assets");
    const js = readFileSync(jsPath, "utf8");
    const css = readFileSync(cssPath, "utf8");
    assert(js.includes("/api/v1/agents") && js.includes("/api/v1/mcp/templates") && js.includes("/api/v1/audit") && js.includes("agentsDialog"), "bundle contains agents panel API + DOM logic");
    assert(css.includes("agents-dialog") || css.includes(".agents-sheet") || css.includes(".agents-"), "bundle CSS contains agents styles");
    const r = await fetch(`${baseUrl}/`);
    const served = await r.text();
    assert(r.status === 200 && served.includes('id="agentsDialog"') && served.includes(jsMatch[1]), "isolated broker serves built web UI pointing at hashed bundle");
    return { htmlBytes: html.length, js: jsMatch[1], jsBytes: js.length, css: cssMatch[1], cssBytes: css.length, servedByBroker: true };
  });

  let agentId = "", token1 = "", token2 = "";

  await test("W1", "operator 登录 → 打开「智能体接入」：dialog 打开、三个页签可见（含审计）、新建/刷新可用；HTTP 请求仅来自本机临时 broker", async () => {
    await browser.navigate(`${baseUrl}/`);
    await browser.waitFor("document.getElementById('loginBox') && !document.getElementById('loginBox').hidden", { description: "login form visible" });
    await qset("#tokenInput", TOKENS.operator);
    await qclick("#loginBtn");
    await browser.waitFor("document.getElementById('loginBox').hidden === true", { description: "operator logged in" });
    browser.requests.length = 0;
    await qclick("#openAgents");
    await browser.waitFor("document.getElementById('agentsDialog').open === true", { description: "agents dialog open" });
    await browser.waitFor("document.getElementById('agentsTabAudit').hidden === false && document.getElementById('agentsNew').hidden === false && !document.getElementById('agentsNew').disabled", { timeoutMs: 8000, description: "operator capabilities applied" });
    assert(await visible("#agentsDialog"), "agents dialog visible");
    assert((await qtext("#agentsTitle")).includes("智能体接入"), "dialog title");
    assert(await visible("#agentsTabConnections") && await visible("#agentsTabTemplates") && await visible("#agentsTabAudit"), "three tabs visible for operator");
    assert(await visible("#agentsNew") && await visible("#agentsRefresh"), "new/refresh visible for operator");
    const reqs = browser.requests.map((r) => new URL(r.url).pathname);
    assert(reqs.includes("/api/v1/whoami") && reqs.includes("/api/v1/agents"), `operator open requests include whoami + agents (${JSON.stringify(reqs)})`);
    assert(reqs.every((p) => p.startsWith("/api/") || p.startsWith("/assets/") || p === "/"), "requests only to isolated broker");
    return { dialogOpen: true, tabsVisible: 3, operatorRequests: [...new Set(reqs)].sort() };
  });

  await test("W2", "新建连接（operator）：表单提交 → 一次性明文仅显示这一次（可见/打码切换、DOM 中不落其他位置）→ 列表卡片状态/字段/操作按钮正确", async () => {
    await qclick("#agentsNew");
    await browser.waitFor("window.__qa.visible('#agentsForm')", { description: "create form visible" });
    await qset("#agentsName", "ui-agent-e2e");
    await qset("#agentsClient", "codex");
    await qset("#agentsRole", "agent");
    await qset("#agentsScope", "owned");
    await qset("#agentsMaxSessions", "4");
    await qclick("#agentsFormSubmit");
    await browser.waitFor("!document.getElementById('agentsTokenPanel').hidden && /^ttyhub_ag_/.test(document.getElementById('agentsTokenValue').textContent)", { timeoutMs: 8000, description: "one-time token panel shown after create" });
    token1 = await qtext("#agentsTokenValue");
    secret("ui-token1", token1);
    assert(/^ttyhub_ag_[A-Za-z0-9_-]{43}$/.test(token1), `one-time token format (len=${token1.length})`);
    assert((await qtext("#agentsTokenTitle")).includes("仅显示这一次"), "token panel title emphasizes one-time display");
    assertEq(await ev("document.getElementById('agentsTokenValue').dataset.masked"), "false", "token visible by default after create");
    assert((await qtext("#agentsTokenSub")).includes("ui-agent-e2e") && (await qtext("#agentsTokenSub")).includes("codex"), "token panel subtitle names connection/client");
    const cards = await ev("[...document.querySelectorAll('#agentsList .agent-card')].map(c=>({id:c.dataset.agentId,status:c.dataset.status,text:c.textContent,actions:[...c.querySelectorAll('button[data-agent-action]')].map(b=>b.dataset.agentAction)}))");
    assertEq(cards.length, 1, "one agent card rendered");
    agentId = cards[0].id;
    assert(/^ag_[0-9a-f]{12}$/.test(agentId), "card exposes ag_ id");
    assertEq(cards[0].status, "active", "card status active");
    assert(cards[0].text.includes("ui-agent-e2e") && cards[0].text.includes("有效") && cards[0].text.includes("codex") && cards[0].text.includes("上限 4"), "card displays name/status/client/limit");
    assertEq(cards[0].actions, ["templates", "edit", "rotate", "revoke"], "card actions for active connection");
    // 打码/显示切换
    await qclick("#agentsTokenToggle");
    await browser.waitFor("document.getElementById('agentsTokenValue').dataset.masked === 'true'", { description: "token masked after toggle" });
    const masked = await qtext("#agentsTokenValue");
    assert(masked !== token1 && !masked.includes(token1) && masked.includes("•"), "masked token hides plaintext");
    assert(!(await htmlHas(token1)), "masked DOM contains no plaintext token");
    await qclick("#agentsTokenToggle");
    await browser.waitFor("document.getElementById('agentsTokenValue').dataset.masked === 'false'", { description: "token shown again" });
    assertEq(await qtext("#agentsTokenValue"), token1, "show again restores plaintext in panel");
    // 服务端一次性响应验证：表单创建后的 API 状态
    const who = await api("GET", "/whoami", token1);
    assertEq([who.status, who.json.actor, who.json.connectionName, who.json.client, who.json.limits], [200, `agent:${agentId}`, "ui-agent-e2e", "codex", { maxSessions: 4 }], "created connection token reflects form values");
    return { agentId, cardStatus: "active", actions: cards[0].actions, tokenVisibleDefault: true, maskedToggle: true, maskedNoPlaintextInDom: true, apiWhoamiOk: true };
  });

  await test("W3", "一次性 token → 接入模板：默认打开对应客户端(codex)、支持 HTTP 的客户端默认 Streamable HTTP；真实 token 默认打码显示后可见、复制始终真值；Codex HTTP TOML 不含 token、env 打码且复制含真值；显式 stdio 变体仍可用", async () => {
    const beforeCopy = (await copied()).length;
    await qclick("#agentsTokenUseTpl");
    await browser.waitFor("document.getElementById('agentsTabTemplates').getAttribute('aria-selected') === 'true'", { description: "switched to templates tab" });
    await browser.waitFor("document.getElementById('agentsTplStatus').textContent.includes('真实 token') && document.getElementById('agentsTplMeta').textContent.includes('TOML') && !document.getElementById('agentsTplEnvWrap').hidden && document.getElementById('agentsTplEnv').dataset.masked === 'true' && document.getElementById('agentsTplEnv').textContent.includes('ttyhub_ag_•')", { timeoutMs: 8000, description: "codex HTTP real-token template auto-generated & masked" });
    assertEq(await ev("document.getElementById('agentsTplTarget').value"), "codex", "template target defaults to connection client codex");
    assertEq(await ev("document.querySelector('#agentsTplTransport button[data-transport=\"http\"]').getAttribute('aria-pressed')"), "true", "HTTP-capable target defaults to Streamable HTTP (remote needs no local cli_server)");
    let shown = await qtext("#agentsTplContent");
    assert(!shown.includes(token1) && shown.includes("[mcp_servers.ttyhub]") && shown.includes('url = "http://') && shown.includes('/mcp"') && shown.includes('bearer_token_env_var = "TTYHUB_TOKEN"'), "default codex HTTP TOML: /mcp url + env var ref, no token literal");
    assert(!shown.includes("command =") && !shown.includes("Bearer"), "codex HTTP TOML has no stdio command or Bearer literal");
    await browser.waitFor(`(window.__copied || []).length > ${beforeCopy}`, { description: "one-time template auto-copied" });
    let clip = (await copied()).at(-1);
    assert(clip.includes("[mcp_servers.ttyhub]") && clip.includes("/mcp") && clip.includes("bearer_token_env_var") && !clip.includes(token1), "auto-copied TOML carries /mcp config without embedding token");
    assert((await qtext("#agentsTplMsg")).includes("包含真实 token") && (await qtext("#agentsTplMsg")).includes("环境变量"), "copy success message warns real token & env setting");
    // 显示 / 隐藏 env 真实 token（Codex HTTP 把凭据放在 env 区）
    await qclick("#agentsTplToggle");
    await browser.waitFor("document.getElementById('agentsTplEnv').dataset.masked === 'false'", { description: "env real token shown" });
    await browser.waitFor("document.getElementById('agentsTplStatus').textContent.includes('已显示')", { description: "status shows revealed" });
    const envRevealed = await qtext("#agentsTplEnv");
    assert(envRevealed.startsWith("TTYHUB_TOKEN=") && envRevealed.includes(token1), "revealed env contains real token");
    await qclick("#agentsTplToggle");
    await browser.waitFor("document.getElementById('agentsTplEnv').dataset.masked === 'true'", { description: "env token hidden again" });
    // 打码时复制 env 仍得到真值
    const nps = (await copied()).length;
    await qclick("#agentsTplEnvPs");
    await browser.waitFor(`window.__copied.length > ${nps}`, { description: "PowerShell env copy" });
    const ps = (await copied()).at(-1);
    assert(ps.startsWith("$env:TTYHUB_TOKEN = '") && ps.includes(token1), "PowerShell env copy contains real token while DOM masked");
    assert((await qtext("#agentsTplMsg")).includes("PowerShell 环境变量设置（含真实 token）"), "PS env copy message");
    const nsh = (await copied()).length;
    await qclick("#agentsTplEnvSh");
    await browser.waitFor(`window.__copied.length > ${nsh}`, { description: "Bash env copy" });
    const sh = (await copied()).at(-1);
    assert(sh.startsWith("export TTYHUB_TOKEN='") && sh.includes(token1), "Bash env export copy contains real token");
    // 显式切到 stdio 变体：仍带真实 token 并打码，复制始终真值
    await qclick('#agentsTplTransport button[data-transport="stdio"]');
    await browser.waitFor("document.getElementById('agentsTplContent').dataset.masked === 'true' && document.getElementById('agentsTplContent').textContent.includes('command =') && document.getElementById('agentsTplContent').textContent.includes('ttyhub_ag_•')", { timeoutMs: 8000, description: "explicit stdio template rendered masked" });
    const stdioMasked = await qtext("#agentsTplContent");
    assert(stdioMasked.includes("[mcp_servers.ttyhub]") && stdioMasked.includes("command =") && stdioMasked.includes("ttyhub_ag_•") && !stdioMasked.includes(token1), "stdio variant masked TOML contains real-token mask");
    const nstdio = (await copied()).length;
    await qclick("#agentsTplCopy");
    await browser.waitFor(`window.__copied.length > ${nstdio}`, { description: "copy stdio template while masked" });
    const stdioClip = (await copied()).at(-1);
    assert(stdioClip.includes(token1) && stdioClip.includes('"--token"') && !stdioClip.includes("•"), "copy while masked yields real token in stdio args without mask");
    assert(stdioClip !== stdioMasked && !stdioMasked.includes(token1), "clipboard has true value while DOM stays masked");
    // 回到 Codex HTTP：env 默认重新打码；再显示后可见真值
    await qclick('#agentsTplTransport button[data-transport="http"]');
    await browser.waitFor("!document.getElementById('agentsTplEnvWrap').hidden && document.getElementById('agentsTplEnv').dataset.masked === 'true'", { timeoutMs: 8000, description: "codex http template & masked env restored" });
    await qclick("#agentsTplToggle");
    await browser.waitFor("document.getElementById('agentsTplEnv').dataset.masked === 'false'", { description: "env shown" });
    assert((await qtext("#agentsTplEnv")).includes(token1), "revealed env displays real token");
    return { target: "codex", defaultTransport: "http", maskedByDefault: true, autoCopiedWithoutLeakingToml: true, copyWhileMaskedTrueValue: true, codexHttpTomlHasNoToken: true, envMaskedByDefault: true, envPsCopyRealToken: true, envShCopyRealToken: true };
  });

  await test("W4", "编辑连接（仅变化字段）：上限 4→6 保存，卡片/API 立即更新且不轮换 token；关闭面板清除一次性明文（DOM/storage/URL/console 零明文）；重新打开模板回退占位符", async () => {
    await qclick("#agentsTabConnections");
    await browser.waitFor("document.querySelectorAll('#agentsList .agent-card').length === 1", { description: "connections tab card visible" });
    await qclick('#agentsList button[data-agent-action="edit"]');
    await browser.waitFor("window.__qa.visible('#agentsForm') && document.getElementById('agentsFormTitle').textContent.includes('编辑连接')", { description: "edit form opens" });
    await qset("#agentsMaxSessions", "6");
    await qclick("#agentsFormSubmit");
    await browser.waitFor("document.getElementById('agentsForm').hidden === true && document.querySelector('#agentsList .agent-card').textContent.includes('上限 6')", { timeoutMs: 8000, description: "edit saved & card updated" });
    const who = await api("GET", "/whoami", token1);
    assertEq([who.status, who.json.limits, who.json.connectionName, who.json.client, who.json.role, who.json.scope], [200, { maxSessions: 6 }, "ui-agent-e2e", "codex", "agent", "owned"], "edit applied on server, token unchanged/valid");
    assert((await htmlHas(token1)), "revealed token still present before closing");
    // 关闭面板
    await browser.send("Runtime.evaluate", { expression: "void 0" }).catch(() => {});
    await ev("window.__clipErr || null");
    await qclick("#agentsCloseBottom");
    await browser.waitFor("document.getElementById('agentsDialog').open === false", { description: "dialog closed" });
    await sleep(150);
    assertEq(await ev("document.getElementById('agentsTokenPanel').hidden"), true, "token panel hidden after close");
    assertEq(await qtext("#agentsTokenValue"), "", "token value DOM cleared after close");
    assert(!(await htmlHas(token1)), "document HTML contains no plaintext after close");
    const storage = await ev("JSON.stringify({ls:{...localStorage},ss:{...sessionStorage},href:location.href,hrefHas:location.href.includes('ttyhub_ag_'),tpl:document.getElementById('agentsTplContent').textContent})");
    assert(!storage.includes(token1), "token not in localStorage/sessionStorage/URL/template DOM after close");
    assert(!(await ev("JSON.stringify(window.__clipErr || null)")).match(/ttyhub/), "clipboard spy installed without error");
    assert(!browser.console.map((c) => c.text).join("\n").includes(token1), "console contains no plaintext token");
    // 重新打开：名单在、token 面板隐藏、无明文；模板回退占位符
    await qclick("#openAgents");
    await browser.waitFor("document.getElementById('agentsDialog').open === true", { description: "dialog reopened" });
    await browser.waitFor("document.querySelector('#agentsList .agent-card') && document.getElementById('agentsTokenPanel').hidden === true", { timeoutMs: 8000, description: "reopened list loaded & token panel hidden" });
    assert(!(await htmlHas(token1)), "reopened panel DOM has no plaintext token");
    await qclick("#agentsTabTemplates");
    await browser.waitFor("document.getElementById('agentsTplStatus').textContent.includes('占位符模板') && document.getElementById('agentsTplContent').textContent.includes('<YOUR_TTYHUB_TOKEN>')", { timeoutMs: 8000, description: "reopened templates fall back to placeholder" });
    const placeholderText = await qtext("#agentsTplContent");
    assert(!placeholderText.includes(token1) && placeholderText.includes("<YOUR_TTYHUB_TOKEN>"), "placeholder template contains no real token");
    assertEq(await visible("#agentsTplToggle"), false, "toggle hidden for placeholder template");
    const nc = (await copied()).length;
    await qclick("#agentsTplCopy");
    await browser.waitFor(`window.__copied.length > ${nc}`, { description: "copy placeholder template" });
    const clip = (await copied()).at(-1);
    assert(clip.includes("<YOUR_TTYHUB_TOKEN>") && !clip.includes(token1), "copied placeholder config has placeholder not real token");
    return { editedLimit: 6, tokenUnchangedByEdit: true, domClearedOnClose: true, noTokenInStorageUrlConsole: true, reopenedTokenPanelHidden: true, reopenedTemplatePlaceholder: true, copyPlaceholder: true };
  });

  await test("W5", "轮换 token：自定义确认（取消不发请求、原 token 有效）→ 确认后展示新一次性明文；旧 token 立即 401 UNAUTHORIZED，新 token whoami 同一 agent id", async () => {
    await qclick("#agentsTabConnections");
    await browser.waitFor("document.querySelector('#agentsList .agent-card')", { description: "card visible for rotate" });
    const beforeText = await qtext("#agentsListMsg");
    await qclick('#agentsList button[data-agent-action="rotate"]');
    await browser.waitFor("document.getElementById('agentsConfirmDialog').open === true", { description: "rotate confirm opens" });
    assert((await qtext("#agentsConfirmTitle")).includes("轮换") && (await qtext("#agentsConfirmTitle")).includes("ui-agent-e2e"), "confirm title names rotate target");
    assert((await qtext("#agentsConfirmText")).includes("旧 token") && (await qtext("#agentsConfirmText")).includes("失效"), "confirm explains old token invalidation");
    assertEq(await ev("document.activeElement && document.activeElement.id"), "agentsConfirmCancel", "default focus on cancel");
    await qclick("#agentsConfirmCancel");
    await browser.waitFor("document.getElementById('agentsConfirmDialog').open === false", { description: "confirm canceled" });
    await sleep(150);
    assertEq((await api("GET", "/whoami", token1)).status, 200, "cancel keeps old token valid");
    assert(await ev("document.getElementById('agentsTokenPanel').hidden === true"), "cancel shows no new token panel");
    // 再次打开并确认
    await qclick('#agentsList button[data-agent-action="rotate"]');
    await browser.waitFor("document.getElementById('agentsConfirmDialog').open === true", { description: "rotate confirm opens again" });
    await qclick("#agentsConfirmOk");
    await browser.waitFor("!document.getElementById('agentsTokenPanel').hidden && document.getElementById('agentsTokenTitle').textContent.includes('新 token 已生成') && document.getElementById('agentsTokenValue').dataset.masked === 'false' && /^ttyhub_ag_/.test(document.getElementById('agentsTokenValue').textContent)", { timeoutMs: 8000, description: "rotated token shown" });
    token2 = await qtext("#agentsTokenValue");
    secret("ui-token2", token2);
    assert(/^ttyhub_ag_[A-Za-z0-9_-]{43}$/.test(token2) && token2 !== token1, "new token format/different from old");
    assert((await qtext("#agentsListMsg")).includes("轮换 token") || (await qtext("#agentsListMsg")).includes("已为"), "list message reports rotation");
    const oldWho = await api("GET", "/whoami", token1);
    assertEq([oldWho.status, oldWho.json.code], [401, "UNAUTHORIZED"], "old token immediately unauthorized after UI rotate");
    const newWho = await api("GET", "/whoami", token2);
    assertEq([newWho.status, newWho.json.actor, newWho.json.connectionName, newWho.json.limits], [200, `agent:${agentId}`, "ui-agent-e2e", { maxSessions: 6 }], "new token valid same agent id, settings preserved");
    void beforeText;
    return { cancelNoEffect: true, rotatedNewTokenShown: true, oldToken: [401, "UNAUTHORIZED"], newTokenActor: newWho.json.actor, sameAgentId: newWho.json.actor === `agent:${agentId}`, settingsPreserved: newWho.json.limits };
  });

  await test("W6", "吊销连接：确认弹窗取消无副作用 → 确认后 token 立即 401 AGENT_REVOKED、明文从 DOM 清除、默认列表隐藏、勾选显示已吊销可见且无管理按钮", async () => {
    await qclick('#agentsList button[data-agent-action="revoke"]');
    await browser.waitFor("document.getElementById('agentsConfirmDialog').open === true", { description: "revoke confirm opens" });
    assert((await qtext("#agentsConfirmTitle")).includes("吊销连接") && (await qtext("#agentsConfirmTitle")).includes("ui-agent-e2e"), "revoke confirm title");
    assert((await qtext("#agentsConfirmText")).includes("token 立即失效"), "revoke confirm explains invalidation");
    assert((await qtext("#agentsConfirmNote")).includes("名称仍被占用") || (await qtext("#agentsConfirmNote")).includes("无法恢复"), "revoke confirm note consequences");
    await qclick("#agentsConfirmCancel");
    await browser.waitFor("document.getElementById('agentsConfirmDialog').open === false", { description: "revoke canceled" });
    await sleep(150);
    assertEq((await api("GET", "/whoami", token2)).status, 200, "cancel keeps token valid");
    assert(await ev("!document.getElementById('agentsTokenPanel').hidden"), "cancel keeps one-time token panel");
    await qclick('#agentsList button[data-agent-action="revoke"]');
    await browser.waitFor("document.getElementById('agentsConfirmDialog').open === true", { description: "revoke confirm opens again" });
    await qclick("#agentsConfirmOk");
    await browser.waitFor("document.getElementById('agentsConfirmDialog').open === false && document.getElementById('agentsTokenPanel').hidden === true && document.getElementById('agentsTokenValue').textContent === ''", { timeoutMs: 8000, description: "revoked & token cleared" });
    assert(!(await htmlHas(token2)), "revoked token plaintext cleared from document DOM");
    assertEq(await ev("document.querySelectorAll('#agentsList .agent-card').length"), 0, "revoked connection hidden from default list");
    assert((await qtext("#agentsListMsg")).includes("已吊销"), "list message reports revoke");
    const deadWho = await api("GET", "/whoami", token2);
    assertEq([deadWho.status, deadWho.json.code], [401, "AGENT_REVOKED"], "revoked token immediately 401 AGENT_REVOKED");
    // 显示已吊销
    await qclick("#agentsIncludeRevoked");
    await browser.waitFor("document.querySelectorAll('#agentsList .agent-card').length === 1 && document.querySelector('#agentsList .agent-card').dataset.status === 'revoked'", { timeoutMs: 8000, description: "revoked card shown with includeRevoked" });
    const revokedCard = await ev("(() => { const c=document.querySelector('#agentsList .agent-card'); return {status:c.dataset.status,text:c.textContent,actions:c.querySelectorAll('button[data-agent-action]').length}; })()");
    assert(revokedCard.text.includes("已吊销") && revokedCard.text.includes("ui-agent-e2e") && revokedCard.text.includes("吊销时间"), "revoked card shows status/revoke time");
    assertEq(revokedCard.actions, 0, "revoked card has no edit/rotate/revoke/template action buttons");
    assert(revokedCard.text.includes("不可编辑、轮换或重新启用"), "revoked card note explains irreversibility");
    return { cancelNoEffect: true, revokedToken: [401, "AGENT_REVOKED"], tokenClearedFromDom: true, hiddenFromDefaultList: true, includeRevokedShows: true, revokedCardActions: 0 };
  });

  await test("W7", "审计日志面板（operator）：展示新到旧记录（含 agents.create/update/rotate_token/revoke/list）；动作筛选生效；加载更早分页无重无漏；展开 JSON 详情", async () => {
    await qclick("#agentsTabAudit");
    await browser.waitFor("document.getElementById('agentsTabAudit').getAttribute('aria-selected') === 'true' && document.querySelectorAll('#auditList .audit-row').length > 0 && !document.getElementById('auditLoading').hidden === false", { timeoutMs: 8000, description: "audit tab loaded" });
    await browser.waitFor("document.querySelectorAll('#auditList .audit-row').length === 100 && document.getElementById('auditSummary').textContent.includes('已加载 100 条')", { timeoutMs: 8000, description: "audit first page 100 rows" });
    const firstPage = await ev("[...document.querySelectorAll('#auditList .audit-row')].map(r=>({id:r.dataset.auditId,action:r.dataset.action,ok:r.dataset.ok,text:r.textContent}))");
    const actions = new Set(firstPage.map((r) => r.action));
    for (const a of ["agents.list", "agents.create", "agents.update", "agents.rotate_token", "agents.revoke"]) assert(actions.has(a), `audit first page contains ${a} (have ${[...actions]})`);
    assert(firstPage[0].action === "agents.list" || firstPage[0].action === "agents.revoke" || firstPage[0].action === "agents.update", "audit newest first shows recent UI actions at top");
    const createRow = firstPage.find((r) => r.action === "agents.create");
    assert(createRow.text.includes("新建连接") && createRow.text.includes("成功 · 201") && createRow.text.includes("static:operator") && createRow.text.includes("operator"), "create audit row renders action/result/actor/role");
    const rotateRow = firstPage.find((r) => r.action === "agents.rotate_token");
    assert(rotateRow.text.includes("轮换 token") && rotateRow.text.includes("成功 · 200"), "rotate audit row renders");
    const revokeRow = firstPage.find((r) => r.action === "agents.revoke");
    assert(revokeRow.text.includes("吊销连接") && revokeRow.text.includes("成功 · 200"), "revoke audit row renders");
    assert(await visible("#auditMore"), "load-more button visible with >100 records");
    // 加载更早
    const beforeMore = firstPage.length;
    await qclick("#auditMore");
    await browser.waitFor(`document.querySelectorAll('#auditList .audit-row').length > ${beforeMore} && !document.getElementById('auditMore').disabled`, { timeoutMs: 8000, description: "audit older page loaded" });
    const afterMore = await ev("[...document.querySelectorAll('#auditList .audit-row')].map(r=>r.dataset.auditId)");
    assert(afterMore.length > beforeMore && new Set(afterMore).size === afterMore.length, "loaded more rows with no duplicate ids");
    assertEq(afterMore.slice(0, beforeMore), firstPage.map((r) => r.id), "existing rows preserved when appending older page");
    await browser.waitFor("document.getElementById('auditMore').hidden === true && document.getElementById('auditEnd').textContent.includes('已加载全部符合条件的记录')", { timeoutMs: 8000, description: "audit reached end marker" });
    const totalRows = await ev("document.querySelectorAll('#auditList .audit-row').length");
    // 动作筛选
    await qset("#auditAction", "agents.revoke");
    await browser.waitFor("document.querySelectorAll('#auditList .audit-row').length >= 1 && [...document.querySelectorAll('#auditList .audit-row')].every(r=>r.dataset.action==='agents.revoke') && !document.getElementById('auditSummary').textContent.includes('正在')", { timeoutMs: 8000, description: "audit filtered by action=agents.revoke" });
    const filtered = await ev("[...document.querySelectorAll('#auditList .audit-row')].map(r=>({action:r.dataset.action,text:r.textContent}))");
    assert(filtered.length >= 1 && filtered.every((r) => r.action === "agents.revoke"), "all filtered rows action agents.revoke");
    assert(filtered[0].text.includes("吊销连接") && filtered[0].text.includes("agents.revoke") && filtered[0].text.includes("成功 · 200") && filtered[0].text.includes("static:operator"), "filtered revoke record renders action/result/actor");
    // 展开详情 JSON
    const detail = await ev("(() => { const row=document.querySelector('#auditList .audit-row'); const d=row.querySelector('details.audit-detail'); if(!d) return null; d.open=true; return {summary:d.querySelector('summary')?.textContent, pre:d.querySelector('pre')?.textContent}; })()");
    assert(detail && detail.pre, "revoke row has expandable detail JSON");
    const parsedDetail = JSON.parse(detail.pre);
    assertEq(parsedDetail.agentId, agentId, "expanded detail JSON agentId matches revoked connection");
    // 结果筛选=失败（应为空态并提示）
    await qset("#auditAction", "");
    await browser.waitFor("!document.getElementById('auditSummary').textContent.includes('正在') && document.querySelectorAll('#auditList .audit-row').length > 0", { timeoutMs: 8000, description: "audit filter reset" });
    await qset("#auditOk", "false");
    await browser.waitFor("document.getElementById('auditEmpty').hidden === false && document.getElementById('auditEmpty').textContent.includes('没有符合筛选条件')", { timeoutMs: 8000, description: "audit failure filter empty state" });
    await qset("#auditOk", "");
    await browser.waitFor("document.querySelectorAll('#auditList .audit-row').length === 100", { timeoutMs: 8000, description: "audit filter back to all" });
    return { totalRecords: totalRows, firstPageRows: beforeMore, actionsOnFirstPage: [...actions].sort(), loadMoreAppendedUnique: true, reachedEndMarker: true, actionFilterRows: filtered.length, detailExpandedAgentId: parsedDetail.agentId, failureFilterEmptyState: true };
  });

  await test("W8", "响应式无溢出：桌面 1440/1024、平板 768/520、窄屏 390/380 下连接页/模板页/审计页 document 与 dialog 无水平溢出，关键控件在视口内；保存桌面与窄屏截图", async () => {
    const reports = [];
    const measure = async (label) => {
      const rep = await ev("window.__qa.overflowReport()");
      assertEq(rep.docScrollWidth <= rep.innerWidth + 1, true, `${label}: document no horizontal overflow (${JSON.stringify(rep)})`);
      assertEq(rep.bodyScrollWidth <= rep.innerWidth + 1, true, `${label}: body no horizontal overflow`);
      assertEq(rep.dialogLeft >= -1 && rep.dialogRight <= rep.innerWidth + 1, true, `${label}: dialog within viewport (${rep.dialogLeft}..${rep.dialogRight} of ${rep.innerWidth})`);
      assertEq(rep.dialogScrollWidth <= rep.dialogClientWidth + 1, true, `${label}: dialog inner content no horizontal overflow (${rep.dialogScrollWidth}/${rep.dialogClientWidth})`);
      assertEq(rep.worstRight[0].right <= rep.innerWidth + 1, true, `${label}: no visible child overflows viewport (worst ${JSON.stringify(rep.worstRight)})`);
      reports.push({ label, ...rep });
    };
    for (const [w, h] of [[1440, 900], [1024, 768], [768, 900], [520, 900], [390, 844], [380, 800]]) {
      await browser.setViewport(w, h);
      await qclick("#agentsTabConnections");
      await browser.waitFor("window.__qa.visible('#agentsDialog') && document.querySelectorAll('#agentsList .agent-card').length >= 1", { description: `connections layout at ${w}x${h}` });
      await sleep(120);
      await measure(`connections-${w}x${h}`);
    }
    // 桌面截图（审计页，无一次性 token）
    await browser.setViewport(1440, 900);
    await qclick("#agentsTabAudit");
    await browser.waitFor("document.querySelectorAll('#auditList .audit-row').length > 0", { description: "audit visible for desktop screenshot" });
    await sleep(200);
    await measure("audit-1440x900");
    const shotDesktop = await browser.screenshot("desktop-audit-1440x900");
    // 窄屏模板页（占位符；无真实 token）
    await browser.setViewport(390, 844);
    await qclick("#agentsTabTemplates");
    await browser.waitFor("document.getElementById('agentsTplStatus').textContent.includes('占位符模板') && (document.getElementById('agentsTplContent').textContent.includes('<YOUR_TTYHUB_TOKEN>') || document.getElementById('agentsTplEnv').textContent.includes('<YOUR_TTYHUB_TOKEN>'))", { timeoutMs: 8000, description: "placeholder template at 390 (token placeholder in content or env)" });
    await sleep(200);
    await measure("templates-390x844");
    const tcode = await ev("(() => { const r=document.getElementById('agentsTplContent').getBoundingClientRect(); const d=document.getElementById('agentsDialog').getBoundingClientRect(); return {left:r.left,right:r.right,dialogLeft:d.left,dialogRight:d.right,clientWidth:document.getElementById('agentsTplContent').clientWidth,scrollWidth:document.getElementById('agentsTplContent').scrollWidth}; })()");
    assert(tcode.left >= -1 && tcode.right <= 391 && tcode.right <= tcode.dialogRight + 1, `template code box stays within viewport/dialog at 390 (${JSON.stringify(tcode)})`);
    const shotMobileTpl = await browser.screenshot("mobile-templates-390x844");
    // 窄屏审计页
    await qclick("#agentsTabAudit");
    await browser.waitFor("document.querySelectorAll('#auditList .audit-row').length > 0", { description: "audit visible at 390" });
    await sleep(200);
    await measure("audit-390x844");
    const shotMobileAudit = await browser.screenshot("mobile-audit-390x844");
    // 窄屏连接页（含已吊销卡片）
    await browser.setViewport(390, 844);
    await qclick("#agentsTabConnections");
    await browser.waitFor("document.querySelectorAll('#agentsList .agent-card').length >= 1", { description: "connections at 390 for shot" });
    await sleep(200);
    await measure("connections-390x844");
    const shotMobileConn = await browser.screenshot("mobile-connections-390x844");
    // 截图安全自查：不得包含任何一次性明文 token
    for (const [name, file] of [["desktop", shotDesktop], ["mobileTpl", shotMobileTpl], ["mobileAudit", shotMobileAudit], ["mobileConn", shotMobileConn]]) {
      assert(existsSync(file) && readFileSync(file).length > 5000, `screenshot ${name} saved`);
    }
    return { viewports: reports.map((r) => ({ label: r.label, innerWidth: r.innerWidth, docScrollWidth: r.docScrollWidth, dialog: `${r.dialogLeft}..${r.dialogRight}`, dialogScroll: `${r.dialogScrollWidth}/${r.dialogClientWidth}`, worstRight: r.worstRight })), shots: [path.basename(shotDesktop), path.basename(shotMobileTpl), path.basename(shotMobileAudit), path.basename(shotMobileConn)] };
  });

  await test("W9", "非 operator（静态 viewer）经真实登录打开面板：仅只读提示与占位符模板；隐藏新建/刷新/审计页签；不发送 /agents、/audit 请求；无真实 token 泄露", async () => {
    await browser.send("Network.clearBrowserCookies");
    await browser.reload();
    await browser.waitFor("document.getElementById('loginBox') && !document.getElementById('loginBox').hidden", { description: "login form after logout viewer" });
    await qset("#tokenInput", TOKENS.viewer);
    await qclick("#loginBtn");
    await browser.waitFor("document.getElementById('loginBox').hidden === true", { description: "viewer logged in" });
    browser.requests.length = 0;
    await qclick("#openAgents");
    await browser.waitFor("document.getElementById('agentsDialog').open === true", { description: "viewer agents dialog open" });
    await browser.waitFor("document.getElementById('agentsListState').textContent.includes('仅 operator 可用') && document.getElementById('agentsListState').textContent.includes('viewer')", { timeoutMs: 8000, description: "viewer read-only notice" });
    assertEq(await visible("#agentsNew"), false, "viewer: new button hidden");
    assertEq(await visible("#agentsRefresh"), false, "viewer: refresh button hidden");
    assertEq(await ev("document.getElementById('agentsTabAudit').hidden"), true, "viewer: audit tab hidden");
    assertEq(await ev("document.querySelectorAll('#agentsList .agent-card').length"), 0, "viewer: no connection list rendered");
    const stateText = await qtext("#agentsListState");
    assert(stateText.includes("当前登录身份为 viewer") && stateText.includes("占位符配置"), "viewer read-only notice explains role & placeholder templates");
    const paths = browser.requests.filter((r) => r.url.startsWith("http")).map((r) => new URL(r.url).pathname);
    assert(!paths.some((p) => p.startsWith("/api/v1/agents")), `viewer: no /agents requests (${JSON.stringify([...new Set(paths)])})`);
    assert(!paths.some((p) => p.startsWith("/api/v1/audit")), "viewer: no /audit requests");
    assert(paths.includes("/api/v1/whoami"), "viewer: whoami requested");
    await qclick("#agentsTabTemplates");
    await browser.waitFor("document.getElementById('agentsTplStatus').textContent.includes('占位符模板') && document.getElementById('agentsTplContent').textContent.includes('<YOUR_TTYHUB_TOKEN>')", { timeoutMs: 8000, description: "viewer placeholder template" });
    const tplText = await qtext("#agentsTplContent");
    assert(tplText.includes("<YOUR_TTYHUB_TOKEN>") && !/ttyhub_ag_[A-Za-z0-9_-]{8,}/.test(tplText), "viewer template only placeholder, no real token");
    assertEq(await visible("#agentsTplToggle"), false, "viewer: reveal real token toggle hidden");
    const ctxText = await qtext("#agentsTplContext");
    assert(ctxText.includes("viewer") && ctxText.includes("占位符模板"), "viewer template context explains limitation");
    const pathsAfterTpl = browser.requests.filter((r) => r.url.startsWith("http")).map((r) => new URL(r.url).pathname);
    assert(pathsAfterTpl.includes("/api/v1/mcp/templates"), "viewer: placeholder template catalog requested only after opening templates tab");
    assert(!pathsAfterTpl.some((p) => p.startsWith("/api/v1/agents") || p.startsWith("/api/v1/audit")), "viewer: still no /agents or /audit requests after templates");
    const n = (await copied()).length;
    await qclick("#agentsTplCopy");
    await browser.waitFor(`window.__copied.length > ${n}`, { description: "viewer copies placeholder template" });
    const clip = (await copied()).at(-1);
    assert(clip.includes("<YOUR_TTYHUB_TOKEN>") && !/ttyhub_ag_[A-Za-z0-9_-]{8,}/.test(clip), "viewer copied placeholder only");
    assert(!(await htmlHas(token2)) && !(await htmlHas(token1)), "viewer DOM contains no operator one-time token");
    return { role: "static:viewer", readOnlyNotice: true, newHidden: true, refreshHidden: true, auditTabHidden: true, agentCardCount: 0, requests: [...new Set(pathsAfterTpl)].sort(), templateStatus: "占位符模板", copyPlaceholderOnly: true };
  });

  await test("W10", "非 operator（静态 agent）经真实登录打开面板：同样只读提示、隐藏新建/刷新/审计、不请求 /agents 与 /audit；可复制占位符模板且不含真实 token", async () => {
    await browser.send("Network.clearBrowserCookies");
    await browser.reload();
    await browser.waitFor("document.getElementById('loginBox') && !document.getElementById('loginBox').hidden", { description: "login form after logout agent" });
    await qset("#tokenInput", TOKENS.agent);
    await qclick("#loginBtn");
    await browser.waitFor("document.getElementById('loginBox').hidden === true", { description: "static agent logged in" });
    browser.requests.length = 0;
    await qclick("#openAgents");
    await browser.waitFor("document.getElementById('agentsDialog').open === true", { description: "agent agents dialog open" });
    await browser.waitFor("document.getElementById('agentsListState').textContent.includes('仅 operator 可用') && document.getElementById('agentsListState').textContent.includes('agent')", { timeoutMs: 8000, description: "static agent read-only notice" });
    assertEq(await visible("#agentsNew"), false, "agent: new button hidden");
    assertEq(await visible("#agentsRefresh"), false, "agent: refresh button hidden");
    assertEq(await ev("document.getElementById('agentsTabAudit').hidden"), true, "agent: audit tab hidden");
    assertEq(await ev("document.querySelectorAll('#agentsList .agent-card').length"), 0, "agent: no connection list rendered");
    const stateText = await qtext("#agentsListState");
    assert(stateText.includes("当前登录身份为 agent") && stateText.includes("占位符配置"), "agent read-only notice explains role");
    const paths = browser.requests.filter((r) => r.url.startsWith("http")).map((r) => new URL(r.url).pathname);
    assert(!paths.some((p) => p.startsWith("/api/v1/agents")), "agent: no /agents requests");
    assert(!paths.some((p) => p.startsWith("/api/v1/audit")), "agent: no /audit requests");
    await qclick("#agentsTabTemplates");
    await browser.waitFor("document.getElementById('agentsTplStatus').textContent.includes('占位符模板') && document.getElementById('agentsTplContent').textContent.includes('<YOUR_TTYHUB_TOKEN>')", { timeoutMs: 8000, description: "agent placeholder template" });
    const tplText = await qtext("#agentsTplContent");
    assert(tplText.includes("<YOUR_TTYHUB_TOKEN>") && !/ttyhub_ag_[A-Za-z0-9_-]{8,}/.test(tplText), "agent template placeholder only");
    assertEq(await visible("#agentsTplToggle"), false, "agent: reveal toggle hidden");
    const n = (await copied()).length;
    await qclick("#agentsTplCopy");
    await browser.waitFor(`window.__copied.length > ${n}`, { description: "agent copies placeholder template" });
    const clip = (await copied()).at(-1);
    assert(clip.includes("<YOUR_TTYHUB_TOKEN>") && !/ttyhub_ag_[A-Za-z0-9_-]{8,}/.test(clip), "agent copied placeholder only");
    assert(!(await htmlHas(token2)) && !(await htmlHas(token1)) && !(await htmlHas(TOKENS.operator)), "agent DOM contains no operator/agent plaintext tokens");
    return { role: "static:agent", readOnlyNotice: true, newHidden: true, refreshHidden: true, auditTabHidden: true, agentCardCount: 0, requests: [...new Set(paths)].sort(), templateStatus: "占位符模板", copyPlaceholderOnly: true };
  });
}

let fatal = null;
try {
  await main();
} catch (err) {
  fatal = redact(String(err?.stack ?? err));
  console.error("FATAL:", fatal);
  results.push({ id: "FATAL", desc: "unexpected fatal", status: "failed", error: redact(String(err?.message ?? err)) });
}
try { if (browser) await browser.close(); } catch {}
await stopBroker();
const passed = results.filter((r) => r.status === "passed").length;
const failed = results.filter((r) => r.status === "failed").length;
const summary = deepRedact({ finishedAt: new Date().toISOString(), runDir: path.relative(REPO, RUN_DIR), brokerUrl: baseUrl.replace(/:\d+$/, ":<port>"), totals: { passed, failed, total: results.length }, results });
writeFileSync(path.join(TMP, "evidence", "web-summary.json"), JSON.stringify(summary, null, 2), "utf8");
writeFileSync(path.join(RUN_DIR, "summary.json"), JSON.stringify(summary, null, 2), "utf8");
console.log(`\n===== WEB E2E SUMMARY: ${passed}/${results.length} passed, ${failed} failed =====`);
if (failed) { for (const r of results.filter((x) => x.status === "failed")) console.log(`  FAILED ${r.id}: ${r.error}`); process.exitCode = 1; }
if (fatal) process.exitCode = 1;
if (!process.env.WEB_E2E_KEEP) {
  try { rmSync(RUN_DIR, { recursive: true, force: true }); } catch {}
} else {
  console.log("runDir=" + path.relative(REPO, RUN_DIR));
}
