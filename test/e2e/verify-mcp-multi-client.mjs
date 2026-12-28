#!/usr/bin/env node
/**
 * T7 独立端到端验收脚本（不修改实现；只使用构建产物 dist/index.js 与隔离临时配置）。
 *
 * 运行：
 *   node test/e2e/verify-mcp-multi-client.mjs
 *
 * 依赖：@modelcontextprotocol/sdk（官方 Client + StdioClientTransport + StreamableHTTPClientTransport）、
 *       yaml（仓库 node_modules 内已有，用于解析 DSH 模板）、Python 3.11+（仅用于 tomllib 解析 Codex TOML）。
 * 产出：tmp/t7-verify/e2e/run-<时间戳>/（隔离 broker 的 config/data/agents/audit/driver/日志）
 *       tmp/t7-verify/evidence/e2e-summary.json（脱敏后的断言与证据）
 * 隔离：随机空闲端口 + 临时 configFile/dataDir；不读取也不写入 ~/.ttyhub；不接触 8848 实例；不打开串口。
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { registerGroupK, snapshotHomeTtyhub } from "./lib/verify-k.mjs";
import { parseDshYaml } from "./lib/dsh-yaml.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const DIST_INDEX = path.join(REPO, "dist", "index.js");
const TMP = path.join(REPO, "tmp", "t7-verify");
const E2E_ROOT = path.join(TMP, "e2e");
const EVIDENCE = path.join(TMP, "evidence");
mkdirSync(E2E_ROOT, { recursive: true });
mkdirSync(EVIDENCE, { recursive: true });
const STAMP = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
const RUN_DIR = path.join(E2E_ROOT, `run-${STAMP}-${randomBytes(2).toString("hex")}`);
const STATE_DIR = path.join(RUN_DIR, "state");
const DATA_DIR = path.join(RUN_DIR, "data");
mkdirSync(STATE_DIR, { recursive: true });
mkdirSync(DATA_DIR, { recursive: true });
const args = parseArgs({ options: { keep: { type: "boolean", default: false } }, allowPositionals: true }).values;
const homeTtyhubBefore = snapshotHomeTtyhub();

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secrets = new Map();
function secret(label, value) {
  secrets.set(value, `<redacted:${label}>`);
  return value;
}
function redact(value) {
  if (typeof value !== "string") return value;
  let out = value;
  for (const [s, label] of secrets) if (out.includes(s)) out = out.split(s).join(label);
  // 兜底：任何形似 AgentConnection token 的片段一律不进入证据
  out = out.replace(/ttyhub_ag_[A-Za-z0-9_-]{8,}/g, "ttyhub_ag_<redacted>");
  return out.length > 2400 ? `${out.slice(0, 2400)}…<truncated>` : out;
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
function assert(cond, msg) {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
}
function assertEq(actual, expected, msg) {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(`assertion failed: ${msg}\n  actual:   ${redact(JSON.stringify(actual))}\n  expected: ${redact(JSON.stringify(expected))}`);
  }
}
function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
async function waitFor(fn, { timeoutMs = 8000, intervalMs = 100, description = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${description}${lastErr ? ` (last error: ${lastErr.message})` : ""}`);
}
function safeTokenLabel(t) {
  return sha256(t).slice(0, 8);
}

const results = [];
let currentGroup = "setup";
function group(name) {
  currentGroup = name;
  console.log(`\n=== ${name} ===`);
}
async function test(id, desc, fn) {
  const started = Date.now();
  try {
    const evidence = await fn();
    const safe = evidence === undefined ? undefined : deepRedact(evidence);
    results.push({ id, group: currentGroup, desc, status: "passed", ms: Date.now() - started, evidence: safe });
    console.log(`PASS ${id} — ${desc} (${Date.now() - started}ms)`);
    if (safe !== undefined) console.log(`     ${typeof safe === "string" ? safe : JSON.stringify(safe)}`);
    return { ok: true, value: evidence };
  } catch (err) {
    const message = redact(String(err?.message ?? err));
    results.push({ id, group: currentGroup, desc, status: "failed", ms: Date.now() - started, error: message, stack: redact(String(err?.stack ?? "").slice(0, 2000)) });
    console.log(`FAIL ${id} — ${desc} (${Date.now() - started}ms)\n     ${message}`);
    return { ok: false, error: message };
  }
}

// ---------------------------------------------------------------------------
// 冻结契约常量（docs/superpowers/specs/2026-12-15-mcp-multi-client-design.md §4.1 / §4.3）
// ---------------------------------------------------------------------------
const EXPECTED_INSTRUCTIONS = [
  "TTYHub 是终端与串口会话 broker 的 MCP 服务：人、多个智能体共享串口与本地终端会话。以下是简版参数使用说明，随时可调用 get_usage 主动查询详细用法。",
  "",
  "【主动查询】get_usage({}) 返回全部工具速查与通用规则；get_usage({\"tool\":\"<工具名>\"}) 返回该工具的完整参数表、默认值、示例与注意事项；get_usage({\"topic\":\"<主题>\"}) 查主题说明（quickstart / sessions / reading / writing / lease / events / access / errors）。tool 与 topic 最多传一个。",
  "",
  "【通用规则】",
  "- id：带 id 的工具先用 list_sessions({}) 取 id；HTTP /mcp 必须显式传 id，stdio 可省略 id 使用 --session 默认会话（显式 id 优先）。create_session 返回的新 id 立即记住，不要假设固定 id 或复用已关闭会话。",
  "- 身份：whoami({}) 查实时角色/scope/limits；只可操作可见会话；工具失败返回 isError:true 的 ApiError: CODE: message，根据错误码调整，不要盲目重试。不要泄露 token。",
  "【常用工具与参数】",
  "- list_sessions({})：列出可见会话（id/state/next/writerPolicy/lease/活动时间）；list_ports({})：列出串口及占用。",
  "- read_session({id, tailLines?, stripAnsi?, cursor?, silence?, pattern?, timeout?, maxBytes?})：tailLines(1–5000) 立即返回最近 N 行并忽略 cursor/等待；否则增量读（cursor 默认 0 读历史，只看新输出用 next；silence 默认 800；timeout 默认 25000；maxBytes 默认 256KiB；stripAnsi:true 去颜色）。more:true 时用返回 cursor 续读。",
  "- write_session({id, data, mode?, waitPrompt?, pattern?, timeoutMs?})：data 必填；mode 默认 line（line 自动加行结束符/半行保护，raw 原样）；waitPrompt:true 等提示符；pattern 为正则且优先于 waitPrompt；timeoutMs 默认 10000；两者都不给则写完即返回。串口或提示符不稳用 pattern，或写后 read_session 等静默。",
  "- signal_session({id, kind})：kind=\"int\" 发 Ctrl-C；kind=\"break\" 发 0x00。",
  "- create_session({kind, path?, baudRate?, shell?, args?, cwd?, name?, reuse?, cols?, rows?})：kind 必填 \"shell\"|\"serial\"；串口先 list_ports，path 必填，baudRate 默认 115200，reuse:true 只对同串口复用；终端 shell 省略用服务端默认，cwd 省略用服务端默认工作目录（默认 tmp_cli），cols/rows 默认 120/30。返回会话 JSON（含新 id）。",
  "- rename_session({id, name})：name trim 后 1–64 字符无控制字符。reconfigure_session({id, path?, baudRate?, shell?, cwd?, writerPolicy?})：至少一项；writerPolicy 取 shared|exclusive-lease|human-only（立即生效）。reconnect_session({id})：串口重开，终端只记事件不重启。close_session({id})：销毁会话并释放设备/租约。",
  "- wait_events({since?, kinds?, sessionId?, timeoutMs?, limit?})：长轮询协作事件（session_created/session_closed/session_state/session_renamed/session_reconfigured/lease_claimed/lease_released）。since 省略只看新事件，显式 since 返回 id>since；把 next 作为下次 since。timeoutMs 默认 25000、上限 30000；limit 默认 100、上限 500。",
  "- read_log({id, sinceSeq?, limit?, grep?})：读磁盘历史；grep 是区分大小写字面子串；sinceSeq 默认 1；limit 默认 2000（上限 10000）。",
  "- lease_session({id, action, ttlMs?, force?})：action=\"claim\"|\"renew\"|\"release\"|\"status\"；ttlMs 5000–300000（默认 30000）。exclusive-lease 下 agent 写/信号前先 claim，完成后 release；human-only 禁止 agent 写/信号；operator 豁免。写等待期间自动续租，结束后不自动释放；force:true 仅 operator 且仅用于 release。",
  "【更多】完整参数、默认值、示例与主题：get_usage({\"tool\":\"read_session\"})、get_usage({\"topic\":\"lease\"})。",
].join("\n");
const EXPECTED_TOOLS = [
  "create_session", "list_ports", "list_sessions", "read_session", "write_session", "signal_session", "close_session",
  "wait_events", "rename_session", "reconnect_session", "reconfigure_session", "read_log", "lease_session", "whoami",
  "get_usage",
];
// get_usage 是纯本地工具，不访问 broker、不产生 mcp.tool_call 审计；审计覆盖断言只看业务工具。
const AUDITED_TOOLS = EXPECTED_TOOLS.filter((name) => name !== "get_usage");
const MISSING_ID_TEXT = "missing id：当前 MCP 没有 --session 默认会话，请显式传 id（先 list_sessions 拿会话 id）";
const PLACEHOLDER = "<YOUR_TTYHUB_TOKEN>";
const EXPECTED_TEMPLATE_TARGETS = [
  { target: "generic", transports: ["stdio", "http"], format: "json", location: "任意支持 mcpServers JSON 的 MCP 客户端配置（无固定文件）" },
  { target: "dsh", transports: ["stdio"], format: "yaml", location: "~/.dsh/profiles/<profile>/cordis.patch.yml" },
  { target: "claude-desktop", transports: ["stdio"], format: "json", location: "claude_desktop_config.json" },
  { target: "claude-code", transports: ["stdio", "http"], format: "json", location: ".mcp.json" },
  { target: "codex", transports: ["stdio", "http"], format: "toml", location: "~/.codex/config.toml" },
  { target: "cursor", transports: ["stdio", "http"], format: "json", location: ".cursor/mcp.json" },
];

// ---------------------------------------------------------------------------
// 假终端驱动：以 node 作为 shell 的“确定性终端”（仅在临时目录运行；不接触任何真实串口/用户设备）
// ---------------------------------------------------------------------------
const DRIVER_PATH = path.join(RUN_DIR, "driver.cjs");
const DRIVER_SOURCE = [
  "// Deterministic PTY driver for QA only. Raw mode, no echo; outputs fixed markers.",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const stateDir = process.argv[2];",
  "const label = process.argv[3] || 'driver';",
  "fs.mkdirSync(stateDir, { recursive: true });",
  "fs.writeFileSync(path.join(stateDir, label + '.pid'), String(process.pid));",
  "const recFile = path.join(stateDir, label + '.rec');",
  "const send = (s) => process.stdout.write(s + '\\n');",
  "try { if (process.stdin.isTTY) process.stdin.setRawMode(true); } catch {}",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.resume();",
  "let buf = '';",
  "function handleLine(line) {",
  "  line = line.replace(/\\r+$/, '');",
  "  if (!line) return;",
  "  if (line.startsWith('ECHO ')) { send('ECHO[' + line.slice(5) + ']'); return; }",
  "  if (line.startsWith('LINES ')) { const n = Number(line.slice(6)); for (let i = 1; i <= n; i++) send('TL-' + i + '-' + 'x'.repeat(24)); send('TL-END'); return; }",
  "  if (line.startsWith('SLEEP ')) { const m = /^SLEEP (\\d+) (\\S+)$/.exec(line); if (m) setTimeout(() => send('WAKE[' + m[2] + ']'), Number(m[1])); return; }",
  "  if (line.startsWith('ANSI ')) { process.stdout.write('\\x1b[31mRED-' + line.slice(5) + '\\x1b[0m\\n'); return; }",
  "  if (line.startsWith('REC ')) { fs.appendFileSync(recFile, line.slice(4) + '\\n'); return; }",
  "  if (line === 'PING') { send('PONG'); return; }",
  "  if (line === 'EXIT') { send('BYE'); setTimeout(() => process.exit(0), 20); return; }",
  "  send('UNKNOWN[' + line + ']');",
  "}",
  "process.stdin.on('data', (chunk) => {",
  "  let s = String(chunk);",
  "  s = s.replace(/\\x03/g, () => { send('SIGNAL[int]'); return ''; });",
  "  s = s.replace(/\\x00/g, () => { send('SIGNAL[break]'); return ''; });",
  "  buf += s;",
  "  let m;",
  "  while ((m = /\\r\\n|\\r|\\n/.exec(buf)) !== null) {",
  "    const idx = m.index;",
  "    const sepLen = m[0].length;",
  "    const line = buf.slice(0, idx);",
  "    buf = buf.slice(idx + sepLen);",
  "    handleLine(line);",
  "  }",
  "});",
  "send('READY');",
].join("\n");
writeFileSync(DRIVER_PATH, DRIVER_SOURCE, "utf8");

// ---------------------------------------------------------------------------
// 隔离 broker 生命周期
// ---------------------------------------------------------------------------
let brokerPort = null;
let brokerChild = null;
let brokerStartCount = 0;
let configFile = null;
let agentsFile = null;
let auditFile = null;
let baseUrl = null;
const TOKENS = {
  operator: secret("static-operator", `qa-static-op-${randomBytes(18).toString("base64url")}`),
  agent: secret("static-agent", `qa-static-agent-${randomBytes(18).toString("base64url")}`),
  viewer: secret("static-viewer", `qa-static-viewer-${randomBytes(18).toString("base64url")}`),
};
const brokerLogs = [];

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function makeTempConfig(port) {
  configFile = path.join(RUN_DIR, "config.json");
  agentsFile = path.join(RUN_DIR, "agents.json");
  auditFile = path.join(RUN_DIR, "audit.jsonl");
  const cfg = {
    bind: "127.0.0.1",
    port,
    dataDir: DATA_DIR,
    tokens: { operator: TOKENS.operator, agent: TOKENS.agent, viewer: TOKENS.viewer },
    defaults: {
      ringBytes: 8 * 1024 * 1024,
      readTimeoutMs: 25000,
      silenceMs: 800,
      maxBytes: 256 * 1024,
      writerPolicy: "shared",
      lineEnding: "cr",
      encoding: "utf8",
    },
    limits: { maxSessions: 32, ringBytesTotal: 256 * 1024 * 1024, idleTimeoutMs: 0 },
    serial: { reconnect: { enabled: true, maxDelayMs: 5000 } },
    shell: { default: "powershell" },
  };
  writeFileSync(configFile, JSON.stringify(cfg, null, 2), "utf8");
}

async function startBroker() {
  brokerStartCount += 1;
  const tag = `broker-${brokerStartCount}`;
  const outLog = path.join(RUN_DIR, `${tag}.stdout.log`);
  const errLog = path.join(RUN_DIR, `${tag}.stderr.log`);
  brokerLogs.push({ stdout: outLog, stderr: errLog });
  const out = createWriteStream(outLog, { flags: "a" });
  const err = createWriteStream(errLog, { flags: "a" });
  const env = { ...process.env };
  for (const k of ["TTYHUB_TOKEN_OPERATOR", "TTYHUB_TOKEN_AGENT", "TTYHUB_TOKEN_VIEWER"]) delete env[k];
  const child = spawn(process.execPath, [DIST_INDEX, "serve", "--config", configFile], {
    cwd: REPO,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  brokerChild = child;
  child.stdout.pipe(out);
  child.stderr.pipe(err);
  child.on("exit", () => {
    try { out.end(); err.end(); } catch {}
  });
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`broker exited early with code ${child.exitCode}`);
    const res = await fetch(`${baseUrl}/api/v1/health`);
    const j = await res.json();
    return j?.app === "ttyhub" && j?.ok === true;
  }, { timeoutMs: 20000, intervalMs: 150, description: "isolated broker health" });
  return child;
}

async function stopBroker() {
  const child = brokerChild;
  brokerChild = null;
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try { child.kill(); } catch {}
  const ok = await Promise.race([exited.then(() => true), sleep(3000).then(() => false)]);
  if (!ok && child.exitCode === null) {
    try { spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }); } catch {}
    await Promise.race([exited, sleep(2000)]);
  }
}

function statePids() {
  const out = [];
  for (const f of readdirSync(STATE_DIR)) {
    if (!f.endsWith(".pid")) continue;
    const pid = Number(readFileSync(path.join(STATE_DIR, f), "utf8").trim());
    if (Number.isInteger(pid) && pid > 0) out.push({ file: f, pid });
  }
  return out;
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function killStateDrivers() {
  // 不按可能被系统复用的历史 PID 发信号；仅在确认命令行仍指向本次临时 driver.cjs 时清理孤儿驱动。
  try {
    const r = spawnSync("pwsh", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }"], { encoding: "utf8", windowsHide: true });
    for (const line of String(r.stdout ?? "").split(/\r?\n/)) {
      const tab = line.indexOf("\t");
      if (tab < 0) continue;
      const pid = Number(line.slice(0, tab));
      const cmd = line.slice(tab + 1);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && cmd.includes(DRIVER_PATH) && cmd.includes(STATE_DIR)) {
        try { process.kill(pid); } catch {}
      }
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// REST / MCP 辅助
// ---------------------------------------------------------------------------
const issuedTokens = new Map(); // label -> plaintext (测试进程内存；不落盘)
function apiRaw(method, apiPath, token, body, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return fetch(`${baseUrl}/api/v1${apiPath}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
async function api(method, apiPath, token, body, extraHeaders = {}) {
  const res = await apiRaw(method, apiPath, token, body, extraHeaders);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, json, text, headers: res.headers };
}
async function mustApi(method, apiPath, token, body, expectedStatus) {
  const r = await api(method, apiPath, token, body);
  if (expectedStatus !== undefined) assertEq(r.status, expectedStatus, `${method} ${apiPath} status (body=${redact(r.text.slice(0, 300))})`);
  else assert(r.status >= 200 && r.status < 300, `${method} ${apiPath} expected 2xx, got ${r.status}: ${redact(r.text.slice(0, 300))}`);
  return r.json;
}
function toolText(res) {
  return (res?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
}
async function mcpTool(client, name, toolArgs = {}) {
  let res;
  try {
    res = await client.callTool({ name, arguments: toolArgs });
  } catch (err) {
    return { threw: true, error: err, isError: true, text: String(err?.message ?? err), json: null, raw: null };
  }
  const text = toolText(res);
  let json = null;
  if (!res.isError) { try { json = JSON.parse(text); } catch {} }
  return { threw: false, raw: res, isError: res.isError === true, text, json };
}
function errorCodeOf(result) {
  const m = /ApiError:\s*([A-Z_]+)/.exec(result?.text ?? "");
  return m ? m[1] : null;
}

const sdkClients = [];
async function connectHttp(token, name = "qa-http-client") {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(transport);
  const rec = { kind: "http", client, transport, token, name, label: name };
  sdkClients.push(rec);
  return rec;
}
async function connectStdio(token, extraArgs = [], name = "qa-stdio-client") {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_INDEX, "mcp", "--url", baseUrl, "--token", token, ...extraArgs],
    cwd: REPO,
    env: { ...process.env },
    stderr: "pipe",
  });
  let stderrText = "";
  try { transport.stderr?.on("data", (d) => { stderrText += String(d); }); } catch {}
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(transport);
  const rec = { kind: "stdio", client, transport, token, name, label: name, getStderr: () => stderrText };
  sdkClients.push(rec);
  return rec;
}
async function closeAllClients() {
  for (const rec of sdkClients.splice(0)) {
    try { await rec.client.close(); } catch {}
    try { await rec.transport.close?.(); } catch {}
  }
}
function driverBody(label, extra = {}) {
  return {
    kind: "shell",
    shell: process.execPath,
    args: [DRIVER_PATH, STATE_DIR, label],
    cwd: RUN_DIR,
    cols: 120,
    rows: 30,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
const ctx = {
  agents: {},
  sessions: {},
  tokens: {},
  templateResponses: {},
};

async function main() {
  if (!existsSync(DIST_INDEX)) throw new Error(`missing ${DIST_INDEX}; run npm run desktop:assets first`);
  brokerPort = await freePort();
  assert(brokerPort !== 8848, "test broker must not use 8848");
  baseUrl = `http://127.0.0.1:${brokerPort}`;
  makeTempConfig(brokerPort);
  await startBroker();
  console.log(`isolated broker: ${baseUrl} runDir=${path.relative(REPO, RUN_DIR)}`);

  // ======================= A. 基础/身份治理（REST） =======================
  group("A. 隔离环境与 AgentConnection 管理 API");
  await test("A1", "隔离 broker 健康检查与静态三角色 token 生效", async () => {
    const health = await mustApi("GET", "/health", null, undefined, 200);
    assertEq(health.app, "ttyhub", "health.app");
    const op = await mustApi("GET", "/whoami", TOKENS.operator, undefined, 200);
    assertEq(op, {
      actor: "static:operator", role: "operator", via: "bearer", credentialKind: "static",
      connectionId: null, connectionName: null, client: "generic", scope: "all", sessionIds: [], limits: null,
      capabilities: { read: true, write: true, manageAgents: true, readAudit: true, renderRealTokenTemplates: true },
    }, "static operator whoami");
    const ag = await mustApi("GET", "/whoami", TOKENS.agent, undefined, 200);
    assertEq(ag.actor, "static:agent", "static agent actor");
    assertEq(ag.capabilities, { read: true, write: true, manageAgents: false, readAudit: false, renderRealTokenTemplates: false }, "static agent caps");
    const vw = await mustApi("GET", "/whoami", TOKENS.viewer, undefined, 200);
    assertEq(vw.capabilities, { read: true, write: false, manageAgents: false, readAudit: false, renderRealTokenTemplates: false }, "static viewer caps");
    const unauth = await api("GET", "/whoami", null);
    assertEq(unauth.status, 401, "no auth whoami status");
    assertEq(unauth.json.code, "UNAUTHORIZED", "no auth whoami code");
    return { baseUrl, op, agCaps: ag.capabilities, vwCaps: vw.capabilities };
  });

  let admin, stdioAll, httpAll, ownedA, ownedB, viewerConn;
  await test("A2", "POST /agents 创建连接：默认值、token 格式、AgentView 字段（不含 tokenHash）", async () => {
    const created = [];
    async function create(label, body, expected = {}) {
      const r = await api("POST", "/agents", TOKENS.operator, body);
      assertEq(r.status, 201, `create ${label} status: ${redact(r.text.slice(0, 200))}`);
      assertEq(Object.keys(r.json).sort(), ["agent", "token"], `create ${label} top-level keys only agent+token`);
      const token = r.json.token;
      secret(label, token);
      issuedTokens.set(label, token);
      assert(/^ttyhub_ag_[A-Za-z0-9_-]{43}$/.test(token), `token format for ${label}: ${token.slice(0, 12)}… len=${token.length}`);
      const a = r.json.agent;
      assert(/^ag_[0-9a-f]{12}$/.test(a.id), `agent id format ${a.id}`);
      assertEq(Object.keys(a).sort(), ["activeSessions","client","connectionName","createdAt","id","lastUsedAt","limits","name","revokedAt","role","scope","sessionIds","status","updatedAt"].filter(k=>k!=="connectionName").sort(), `AgentView keys ${label}`);
      assert(!("tokenHash" in a) && !("token" in a), "AgentView must not expose token/tokenHash");
      assertEq(a.name, body.name, "name");
      assertEq(a.client, expected.client ?? body.client ?? "generic", "client");
      assertEq(a.role, expected.role ?? body.role ?? "agent", "role");
      assertEq(a.scope, expected.scope ?? body.scope ?? "owned", "scope");
      assertEq(a.sessionIds, expected.sessionIds ?? body.sessionIds ?? [], "sessionIds");
      assertEq(a.limits, expected.limits ?? body.limits ?? { maxSessions: 8 }, "limits");
      assertEq(a.status, "active", "status");
      assertEq(a.revokedAt, null, "revokedAt");
      assertEq(a.lastUsedAt, null, "lastUsedAt initially null");
      assertEq(a.activeSessions, 0, "activeSessions initially 0");
      assert(a.createdAt > 0 && a.updatedAt === a.createdAt, "timestamps");
      created.push({ label, token, agent: a });
      return { token, agent: a };
    }
    admin = (await create("admin", { name: "admin-op", role: "operator", scope: "all", client: "claude-code", limits: { maxSessions: 16 } })).agent;
    stdioAll = (await create("stdioAll", { name: "stdio-all", role: "agent", scope: "all", client: "codex", limits: { maxSessions: 8 } })).agent;
    httpAll = (await create("httpAll", { name: "http-all", role: "agent", scope: "all", client: "cursor" })).agent;
    ownedA = (await create("ownedA", { name: "owned-a", scope: "owned", client: "dsh", limits: { maxSessions: 2 } })).agent;
    ownedB = (await create("ownedB", { name: "owned-b", scope: "owned", client: "claude-desktop", limits: { maxSessions: 4 } })).agent;
    viewerConn = (await create("viewerConn", { name: "viewer-conn", role: "viewer", scope: "all", client: "dsh" })).agent;
    ctx.agents = { admin, stdioAll, httpAll, ownedA, ownedB, viewerConn };
    ctx.tokens = Object.fromEntries(created.map((c) => [c.label, c.token]));
    // 默认值一个不传可选字段
    const defaults = await create("defaultsConn", { name: "defaults-conn" });
    assertEq(defaults.agent, { ...defaults.agent, client: "generic", role: "agent", scope: "owned", sessionIds: [], limits: { maxSessions: 8 } }, "defaults");
    ctx.agents.defaultsConn = defaults.agent;
    ctx.tokens.defaultsConn = defaults.token;
    return { created: created.map((c) => ({ id: c.agent.id, name: c.agent.name, role: c.agent.role, scope: c.agent.scope, client: c.agent.client, limits: c.agent.limits })), defaults: { client: "generic", role: "agent", scope: "owned", maxSessions: 8 } };
  });

  await test("A3", "agents.json 持久化：仅 64 位 tokenHash，不含明文/ttyhub_ag_；默认落盘配置文件同目录", async () => {
    assert(existsSync(agentsFile), "agents.json should exist in temp dir");
    assertEq(path.dirname(agentsFile), path.dirname(configFile), "agents.json beside temp config");
    assert(!path.resolve(agentsFile).startsWith(path.resolve(os.homedir(), ".ttyhub")), "agents.json not in home .ttyhub");
    const raw = readFileSync(agentsFile, "utf8");
    assert(!raw.includes("ttyhub_ag_"), "agents.json contains no plaintext token prefix");
    const parsed = JSON.parse(raw);
    assertEq(parsed.version, 1, "agents.json version");
    assertEq(parsed.agents.length, 7, "7 agents persisted");
    for (const a of parsed.agents) {
      assert(/^[0-9a-f]{64}$/.test(a.tokenHash), "tokenHash is 64 lowercase hex");
      assertEq(a.tokenHash, sha256(ctx.tokens[Object.keys(ctx.agents).find((k) => ctx.agents[k].id === a.id)]), "tokenHash = sha256(plaintext)");
      for (const [label, token] of issuedTokens) assert(!raw.includes(token), `agents.json must not contain plaintext ${label}`);
    }
    assert(!raw.includes("tokenHash\":\"ttyhub_ag_"), "sanity");
    const dirs = readdirSync(RUN_DIR).filter((f) => f.startsWith("agents.json.") && f.endsWith(".tmp"));
    assertEq(dirs.length, 0, "no leftover atomic temp files");
    return { file: "tmp/t7-verify/e2e/run-…/agents.json", records: parsed.agents.length, recordKeys: Object.keys(parsed.agents[0]), tokenHashLen: 64 };
  });

  await test("A4", "管理 API 校验与权限：非 operator 403、未认证 401、名称冲突/非法字段/selected 规则", async () => {
    for (const [label, token] of [["static-agent", TOKENS.agent], ["static-viewer", TOKENS.viewer], ["agent-conn", ctx.tokens.httpAll], ["viewer-conn", ctx.tokens.viewerConn]]) {
      for (const [method, p, body] of [["GET", "/agents", undefined], ["POST", "/agents", { name: `noauth-${label}-${Date.now()}` }], ["GET", "/audit", undefined]]) {
        const r = await api(method, p, token, body);
        assertEq(r.status, 403, `${label} ${method} ${p} status`);
        assertEq(r.json.code, "FORBIDDEN", `${label} ${method} ${p} code`);
      }
    }
    assertEq((await api("GET", "/agents", null)).status, 401, "GET /agents unauth");
    assertEq((await api("POST", "/agents", null, { name: "x" })).status, 401, "POST /agents unauth");
    assertEq((await api("GET", "/audit", null)).status, 401, "GET /audit unauth");
    // operator 角色的 AgentConnection 拥有管理权限
    assert((await api("GET", "/agents", ctx.tokens.admin)).status === 200, "operator-role AgentConnection can GET /agents");
    const adminWho = await mustApi("GET", "/whoami", ctx.tokens.admin, undefined, 200);
    assertEq(adminWho.actor, `agent:${admin.id}`, "admin actor");
    assertEq(adminWho.credentialKind, "agent", "admin credentialKind");
    assertEq(adminWho.capabilities, { read: true, write: true, manageAgents: true, readAudit: true, renderRealTokenTemplates: true }, "admin caps");
    const badBodies = [
      ["missing name", {}, "name"],
      ["blank name", { name: "   " }, "name"],
      ["long name", { name: "x".repeat(65) }, "name"],
      ["control char name", { name: "bad\u0007name" }, "name"],
      ["unknown field", { name: "unk-1", surprise: 1 }, "surprise"],
      ["bad client", { name: "badclient-1", client: "vscode" }, "client"],
      ["bad role", { name: "badrole-1", role: "admin" }, "role"],
      ["bad scope", { name: "badscope-1", scope: "world" }, "scope"],
      ["extra limits key", { name: "badlimits-1", limits: { maxSessions: 2, extra: 1 } }, "extra"],
      ["maxSessions 0", { name: "badmax-0", limits: { maxSessions: 0 } }, "maxSessions"],
      ["maxSessions 65", { name: "badmax-65", limits: { maxSessions: 65 } }, "maxSessions"],
      ["maxSessions float", { name: "badmax-f", limits: { maxSessions: 1.5 } }, "maxSessions"],
      ["selected empty", { name: "badsel-empty", scope: "selected", sessionIds: [] }, "sessionIds"],
      ["selected omitted ids", { name: "badsel-none", scope: "selected" }, "sessionIds"],
      ["owned with ids", { name: "badowned-ids", scope: "owned", sessionIds: ["abc123"] }, "sessionIds"],
      ["all with ids", { name: "badall-ids", scope: "all", sessionIds: ["abc123"] }, "sessionIds"],
      ["bad session id", { name: "badsel-id", scope: "selected", sessionIds: ["bad id!"] }, "sessionIds"],
    ];
    const observed = [];
    for (const [label, body, needle] of badBodies) {
      const r = await api("POST", "/agents", TOKENS.operator, body);
      assertEq(r.status, 400, `${label} status (${redact(r.text.slice(0, 160))})`);
      assertEq(r.json.code, "BAD_REQUEST", `${label} code`);
      assert(r.text.toLowerCase().includes(needle.toLowerCase()) || r.text.includes("sessionIds") || r.text.includes("maxSessions"), `${label} message mentions ${needle}: ${r.text}`);
      observed.push({ label, status: r.status, code: r.json.code });
    }
    // 名称唯一性：trim + 大小写不敏感；已吊销仍占用名称
    const c1 = await api("POST", "/agents", TOKENS.operator, { name: "  Case-Name  ", role: "viewer", scope: "all" });
    assertEq(c1.status, 201, "create mixed case");
    assertEq(c1.json.agent.name, "Case-Name", "name trimmed");
    secret("caseNameConn", c1.json.token); issuedTokens.set("caseNameConn", c1.json.token);
    ctx.agents.caseName = c1.json.agent; ctx.tokens.caseName = c1.json.token;
    for (const name of ["case-name", "CASE-NAME", "  Case-Name  ", "admin-op", " ADMIN-OP "]) {
      const r = await api("POST", "/agents", TOKENS.operator, { name });
      assertEq(r.status, 409, `duplicate name "${name}" status`);
      assertEq(r.json.code, "AGENT_NAME_CONFLICT", `duplicate name "${name}" code`);
    }
    // 已吊销名称占用 + 409
    const rv = await api("DELETE", `/agents/${ctx.agents.caseName.id}`, TOKENS.operator);
    assertEq(rv.status, 200, "revoke caseName");
    const dupRevoked = await api("POST", "/agents", TOKENS.operator, { name: "case-name" });
    assertEq(dupRevoked.status, 409, "revoked name still occupied");
    assertEq(dupRevoked.json.code, "AGENT_NAME_CONFLICT", "revoked name conflict code");
    // 404 / unknown patch / rotate / delete
    assertEq((await api("GET", "/agents/ag_000000000000", TOKENS.operator)).json.code, "AGENT_NOT_FOUND", "GET unknown agent");
    assertEq((await api("PATCH", "/agents/ag_000000000000", TOKENS.operator, { role: "viewer" })).status, 404, "PATCH unknown agent");
    assertEq((await api("POST", "/agents/ag_000000000000/rotate-token", TOKENS.operator, {})).status, 404, "rotate unknown agent");
    assertEq((await api("DELETE", "/agents/ag_000000000000", TOKENS.operator)).status, 404, "DELETE unknown agent");
    const inactivePatch = await api("PATCH", `/agents/${ctx.agents.caseName.id}`, TOKENS.operator, { role: "agent" });
    assertEq(inactivePatch.status, 409, "PATCH revoked status");
    assertEq(inactivePatch.json.code, "AGENT_INACTIVE", "PATCH revoked code");
    const inactiveRotate = await api("POST", `/agents/${ctx.agents.caseName.id}/rotate-token`, TOKENS.operator, {});
    assertEq(inactiveRotate.status, 409, "rotate revoked status");
    assertEq(inactiveRotate.json.code, "AGENT_INACTIVE", "rotate revoked code");
    const active = ctx.agents.httpAll;
    for (const body of [{}, [], { bubble: true }, { limits: { maxSessions: 3, other: 1 } }, { limits: {} , name: "" }]) {
      const r = await api("PATCH", `/agents/${active.id}`, TOKENS.operator, body);
      assertEq(r.status, 400, `PATCH invalid ${JSON.stringify(body)} status`);
    }
    assertEq((await api("POST", `/agents/${ctx.agents.admin.id}/rotate-token`, TOKENS.operator, { extra: 1 })).status, 400, "rotate body fields rejected");
    assertEq((await api("DELETE", `/agents/${ctx.agents.caseName.id}`, TOKENS.operator, { x: 1 })).status, 400, "DELETE body rejected");
    // 非 operator 操作者不能修改
    assertEq((await api("PATCH", `/agents/${active.id}`, TOKENS.agent, { role: "operator" })).status, 403, "static agent cannot PATCH agent");
    assertEq((await api("DELETE", `/agents/${active.id}`, TOKENS.agent)).status, 403, "static agent cannot DELETE agent");
    // includeRevoked
    const listActive = await mustApi("GET", "/agents", TOKENS.operator, undefined, 200);
    assert(!listActive.agents.some((a) => a.id === ctx.agents.caseName.id), "default list excludes revoked");
    const listAll = await mustApi("GET", "/agents?includeRevoked=true", TOKENS.operator, undefined, 200);
    const revokedView = listAll.agents.find((a) => a.id === ctx.agents.caseName.id);
    assert(revokedView && revokedView.status === "revoked" && revokedView.revokedAt > 0, "includeRevoked includes revoked view");
    assertEq((await api("GET", "/agents?includeRevoked=maybe", TOKENS.operator)).status, 400, "bad includeRevoked");
    for (const [label, view] of [["listActive", listActive], ["listAll", listAll], ["getOne", await mustApi("GET", `/agents/${active.id}`, TOKENS.operator, undefined, 200)]]) {
      const serialized = JSON.stringify(view);
      assert(!serialized.includes("tokenHash") && !serialized.includes('"token"') && !serialized.includes("ttyhub_ag_"), `${label} views leak no token material`);
    }
    return { forbiddenRolesChecked: 4, invalidCreateCases: badBodies.length, duplicateNameCases: 5, revoked: { id: ctx.agents.caseName.id, status: revokedView.status, inactivePatch: inactivePatch.json.code, inactiveRotate: inactiveRotate.json.code } };
  });

  await test("A5", "whoami / 模板权限 / 登录与旧凭据兼容边界（static、agent、viewer、cookie、/login 拒绝 AgentConnection）", async () => {
    const op = await mustApi("GET", "/whoami", TOKENS.operator, undefined, 200);
    assertEq(op.credentialKind, "static", "op kind");
    const agWho = await mustApi("GET", "/whoami", TOKENS.agent, undefined, 200);
    assertEq([agWho.actor, agWho.role, agWho.credentialKind, agWho.scope, agWho.limits, agWho.client, agWho.connectionId, agWho.connectionName, agWho.sessionIds], ["static:agent", "agent", "static", "all", null, "generic", null, null, []], "static agent whoami");
    const httpWho = await mustApi("GET", "/whoami", ctx.tokens.httpAll, undefined, 200);
    assertEq(httpWho, {
      actor: `agent:${ctx.agents.httpAll.id}`, role: "agent", via: "bearer", credentialKind: "agent",
      connectionId: ctx.agents.httpAll.id, connectionName: "http-all", client: "cursor", scope: "all", sessionIds: [], limits: { maxSessions: 8 },
      capabilities: { read: true, write: true, manageAgents: false, readAudit: false, renderRealTokenTemplates: false },
    }, "httpAll whoami full shape");
    const vwWho = await mustApi("GET", "/whoami", ctx.tokens.viewerConn, undefined, 200);
    assertEq(vwWho.role, "viewer", "viewerConn role");
    assertEq(vwWho.capabilities, { read: true, write: false, manageAgents: false, readAudit: false, renderRealTokenTemplates: false }, "viewerConn caps");
    // /login 接受静态角色；返回 HttpOnly cookie + csrf；cookie 读 whoami
    const login = await fetch(`${baseUrl}/api/v1/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: TOKENS.viewer }) });
    assertEq(login.status, 200, "login viewer status");
    const setCookies = login.headers.getSetCookie ? login.headers.getSetCookie() : [login.headers.get("set-cookie")];
    const cookieHeader = setCookies.filter(Boolean).map((c) => c.split(";")[0]).join("; ");
    const loginJson = await login.json();
    assertEq(loginJson.role, "viewer", "login role");
    const cookieWho = await fetch(`${baseUrl}/api/v1/whoami`, { headers: { cookie: cookieHeader } });
    assertEq(cookieWho.status, 200, "cookie whoami status");
    const cookieWhoJson = await cookieWho.json();
    assertEq([cookieWhoJson.role, cookieWhoJson.via, cookieWhoJson.actor, cookieWhoJson.credentialKind], ["viewer", "cookie", "static:viewer", "static"], "cookie whoami fields");
    // /login 不识别 AgentConnection token（含 operator 角色连接）
    for (const [label, token] of [["httpAll", ctx.tokens.httpAll], ["admin", ctx.tokens.admin], ["viewerConn", ctx.tokens.viewerConn]]) {
      const r = await api("POST", "/login", null, { token });
      assertEq(r.status, 401, `/login with ${label} token status`);
      assertEq(r.json.code, "UNAUTHORIZED", `/login with ${label} token code`);
    }
    // cookie-only 管理写需要 CSRF；这里验证 GET /agents 以 cookie(operator) 可工作；cookie 方式用 AgentConnection token 不行
    const opLogin = await fetch(`${baseUrl}/api/v1/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: TOKENS.operator }) });
    const opCookies = (opLogin.headers.getSetCookie ? opLogin.headers.getSetCookie() : [opLogin.headers.get("set-cookie")]).filter(Boolean).map((c) => c.split(";")[0]).join("; ");
    // AgentConnection token 放进 cookie 不被 REST 接受
    const forgedCookie = await api("GET", "/whoami", null, undefined, { cookie: `ttyhub_session=${ctx.tokens.httpAll}` });
    assertEq(forgedCookie.status, 401, "AgentConnection token in cookie rejected");
    // 优先 Authorization：无效 bearer 不回退 cookie
    const bearerBadPlusCookie = await api("GET", "/whoami", "ttyhub_ag_not-a-real-token", undefined, { cookie: opCookies });
    assertEq(bearerBadPlusCookie.status, 401, "invalid bearer must not fall back to cookie");
    // Bearer 静态 operator 可访问 whoami；whoami 不写审计
    const auditBefore = existsSync(auditFile) ? readFileSync(auditFile, "utf8") : "";
    const nBefore = auditBefore.split("\n").filter(Boolean).length;
    await mustApi("GET", "/whoami", TOKENS.operator, undefined, 200);
    const nAfter = readFileSync(auditFile, "utf8").split("\n").filter(Boolean).length;
    assertEq(nAfter, nBefore, "whoami must not write audit records");
    return { staticOperator: op.actor, httpWho: { actor: httpWho.actor, role: httpWho.role, scope: httpWho.scope, limits: httpWho.limits }, cookieWho: { role: cookieWhoJson.role, via: cookieWhoJson.via }, loginRejectsAgentTokens: 3 };
  });

  // ======================= B. 官方 MCP SDK：stdio / Streamable HTTP =======================
  group("B. 官方 MCP SDK 双入口（initialize / tools/list / tools/call / 错误路径）");
  let stdioClient, httpClient, adminClient, viewerClient;
  await test("B1", "官方 Client 经 `ttyhub mcp` stdio 接入（AgentConnection token）：initialize/tools/list/whoami/list_ports/错误路径", async () => {
    stdioClient = await connectStdio(ctx.tokens.stdioAll, [], "qa-stdio-all");
    ctx.stdio = stdioClient;
    const info = stdioClient.client.getServerVersion();
    assertEq(info, { name: "ttyhub", version: "0.1.0" }, "stdio serverInfo");
    assertEq(stdioClient.client.getInstructions(), EXPECTED_INSTRUCTIONS, "stdio instructions exact");
    assert(stdioClient.client.getServerCapabilities()?.tools, "stdio capabilities.tools");
    const listed = await stdioClient.client.listTools();
    ctx.stdioTools = listed.tools;
    assertEq(listed.tools.map((t) => t.name), EXPECTED_TOOLS, "stdio 15 tools exact names/order");
    const byName = Object.fromEntries(listed.tools.map((t) => [t.name, t]));
    for (const n of ["create_session", "write_session", "signal_session", "rename_session", "lease_session"]) assert(byName[n].inputSchema.required?.length >= 1, `${n} has required args`);
    assert(byName.read_session.inputSchema.properties.tailLines && byName.read_session.inputSchema.properties.stripAnsi, "read_session schema has tailLines/stripAnsi");
    assert(byName.wait_events.inputSchema.properties.kinds.items.enum.includes("lease_released"), "wait_events kinds enum");
    const who = await mcpTool(stdioClient.client, "whoami");
    assertEq(who.isError, false, "stdio whoami not error");
    const restWho = await mustApi("GET", "/whoami", ctx.tokens.stdioAll, undefined, 200);
    assertEq(who.json, restWho, "stdio whoami equals REST whoami");
    assertEq([who.json.actor, who.json.credentialKind, who.json.connectionId, who.json.scope, who.json.client, who.json.limits], [`agent:${ctx.agents.stdioAll.id}`, "agent", ctx.agents.stdioAll.id, "all", "codex", { maxSessions: 8 }], "stdio identity fields");
    const ports = await mcpTool(stdioClient.client, "list_ports");
    assertEq(ports.isError, false, "stdio list_ports success");
    assert(Array.isArray(ports.json.ports), "stdio list_ports returns {ports:[]}");
    assertEq(stdioClient.client.getServerVersion(), info, "info unchanged");
    // 错误路径：本地校验失败、REST 业务失败都不抛协议错、isError:true
    const badKind = await mcpTool(stdioClient.client, "create_session", { kind: "serial", path: undefined });
    assertEq(badKind.isError, true, "create_session invalid kind isError");
    assert(errorCodeOf(badKind) === "BAD_REQUEST", `invalid kind code: ${badKind.text}`);
    const missing = await mcpTool(stdioClient.client, "read_session", {});
    assertEq(missing.isError, true, "stdio missing id isError");
    assertEq(missing.text, MISSING_ID_TEXT, "stdio missing-id exact text");
    const notFound = await mcpTool(stdioClient.client, "read_session", { id: "nosuchsession" });
    assertEq(notFound.isError, true, "read nonexistent isError");
    assert(errorCodeOf(notFound) === "SESSION_NOT_FOUND", `read nonexistent code: ${notFound.text}`);
    return { transport: "stdio (official StdioClientTransport → dist/index.js mcp --url --token)", serverInfo: info, toolCount: listed.tools.length, tools: listed.tools.map((t) => t.name), instructionsLen: EXPECTED_INSTRUCTIONS.length, actor: who.json.actor, portsCount: ports.json.ports.length, errors: { badKind: badKind.text, missingId: missing.text, notFound: notFound.text } };
  });

  await test("B2", "官方 Client 经 broker /mcp Streamable HTTP 接入（AgentConnection token）：initialize/tools/list 与 stdio 完全一致/whoami", async () => {
    httpClient = await connectHttp(ctx.tokens.httpAll, "qa-http-all");
    ctx.http = httpClient;
    assertEq(httpClient.client.getServerVersion(), { name: "ttyhub", version: "0.1.0" }, "http serverInfo");
    assertEq(httpClient.client.getInstructions(), EXPECTED_INSTRUCTIONS, "http instructions exact");
    assert(httpClient.client.getServerCapabilities()?.tools, "http capabilities.tools");
    const listed = await httpClient.client.listTools();
    ctx.httpTools = listed.tools;
    assertEq(listed.tools, ctx.stdioTools, "HTTP tools/list deep-equal stdio tools/list");
    assert(httpClient.transport.sessionId, "stateful Mcp-Session-Id assigned");
    const who = await mcpTool(httpClient.client, "whoami");
    assertEq(who.isError, false, "http whoami success");
    assertEq(who.json, await mustApi("GET", "/whoami", ctx.tokens.httpAll, undefined, 200), "http whoami equals REST");
    assertEq([who.json.actor, who.json.credentialKind, who.json.connectionId, who.json.scope, who.json.client], [`agent:${ctx.agents.httpAll.id}`, "agent", ctx.agents.httpAll.id, "all", "cursor"], "http identity");
    const ports = await mcpTool(httpClient.client, "list_ports");
    assertEq(ports.isError, false, "http list_ports success");
    assert(Array.isArray(ports.json.ports), "http list_ports {ports:[]}");
    const missing = await mcpTool(httpClient.client, "read_session", {});
    assertEq(missing.isError, true, "http missing id isError");
    assertEq(missing.text, MISSING_ID_TEXT, "HTTP missing-id exact text");
    const badKind = await mcpTool(httpClient.client, "create_session", { kind: "nope" });
    assertEq(badKind.isError, true, "http invalid kind isError");
    assert(errorCodeOf(badKind) === "BAD_REQUEST", `http invalid kind code: ${badKind.text}`);
    assertEq(httpClient.transport.sessionId, (await httpClient.client.listTools(), httpClient.transport.sessionId), "session persists");
    // admin / viewer 的 HTTP MCP 客户端也通过官方 SDK 建立
    adminClient = await connectHttp(ctx.tokens.admin, "qa-http-admin");
    ctx.adminMcp = adminClient;
    assertEq(adminClient.client.getInstructions(), EXPECTED_INSTRUCTIONS, "admin http instructions exact");
    const adminWho = await mcpTool(adminClient.client, "whoami");
    assertEq([adminWho.json.actor, adminWho.json.role, adminWho.json.credentialKind, adminWho.json.capabilities.manageAgents], [`agent:${ctx.agents.admin.id}`, "operator", "agent", true], "admin MCP whoami");
    viewerClient = await connectHttp(ctx.tokens.viewerConn, "qa-http-viewer");
    ctx.viewerMcp = viewerClient;
    const viewerWho = await mcpTool(viewerClient.client, "whoami");
    assertEq([viewerWho.isError, viewerWho.json.role, viewerWho.json.capabilities.write], [false, "viewer", false], "viewer HTTP MCP whoami");
    return { transport: "Streamable HTTP /mcp (official StreamableHTTPClientTransport, stateful)", sessionIdIssued: true, toolsEqualStdio: true, serverInfo: httpClient.client.getServerVersion(), actor: who.json.actor, instructionsLen: EXPECTED_INSTRUCTIONS.length, adminActor: adminWho.json.actor, viewerActor: viewerWho.json.actor };
  });

  await test("B3", "HTTP /mcp 鉴权拒绝：无凭据 401 + WWW-Authenticate、无效 token 401、cookie-only 401、错误/缺失/未绑定会话 400/404", async () => {
    const initBody = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw", version: "1" } } };
    const accept = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const noAuth = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: accept, body: JSON.stringify(initBody) });
    assertEq(noAuth.status, 401, "no auth /mcp status");
    assert((noAuth.headers.get("www-authenticate") ?? "").includes('Bearer realm="ttyhub"'), "401 has WWW-Authenticate Bearer realm");
    assertEq((await noAuth.json()).code, "UNAUTHORIZED", "no auth code");
    const badAuth = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: { ...accept, authorization: "Bearer ttyhub_ag_invalid_invalid_invalid_invalid" }, body: JSON.stringify(initBody) });
    assertEq(badAuth.status, 401, "invalid bearer /mcp status");
    assertEq((await badAuth.json()).code, "UNAUTHORIZED", "invalid bearer code");
    const badScheme = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: { ...accept, authorization: `Basic ${TOKENS.operator}` }, body: JSON.stringify(initBody) });
    assertEq(badScheme.status, 401, "Basic scheme rejected on /mcp");
    // cookie-only：先用静态 operator 登录拿 cookie
    const login = await fetch(`${baseUrl}/api/v1/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: TOKENS.operator }) });
    const cookieHeader = (login.headers.getSetCookie ? login.headers.getSetCookie() : [login.headers.get("set-cookie")]).filter(Boolean).map((c) => c.split(";")[0]).join("; ");
    const cookieOnly = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: { ...accept, cookie: cookieHeader }, body: JSON.stringify(initBody) });
    assertEq(cookieOnly.status, 401, "cookie-only /mcp status");
    assertEq((await cookieOnly.json()).code, "UNAUTHORIZED", "cookie-only code");
    // 无 Mcp-Session-Id 且不是 initialize → 400 JSON-RPC -32000
    const noSid = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: { ...accept, authorization: `Bearer ${ctx.tokens.httpAll}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) });
    assertEq(noSid.status, 400, "tools/list without session id status");
    const noSidJson = await noSid.json();
    assertEq(noSidJson.error.code, -32000, "missing sid jsonrpc code");
    // 未知 sid → 404 JSON-RPC -32001
    const unknownSid = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: { ...accept, authorization: `Bearer ${ctx.tokens.httpAll}`, "mcp-session-id": randomUUID() }, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }) });
    assertEq(unknownSid.status, 404, "unknown sid status");
    assertEq((await unknownSid.json()).error.code, -32001, "unknown sid jsonrpc code");
    // 另一凭据携带 httpAll 的合法 sid → 404（绑定 tokenHash/connectionId，不关闭原会话）
    const crossToken = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: { ...accept, authorization: `Bearer ${ctx.tokens.stdioAll}`, "mcp-session-id": httpClient.transport.sessionId }, body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }) });
    assertEq(crossToken.status, 404, "cross-token sid status");
    assertEq((await crossToken.json()).error.message, "Session not found", "cross-token sid message");
    const crossStatic = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: { ...accept, authorization: `Bearer ${TOKENS.operator}`, "mcp-session-id": httpClient.transport.sessionId }, body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }) });
    assertEq(crossStatic.status, 404, "static token with agent sid must 404");
    const stillAlive = await mcpTool(httpClient.client, "list_sessions");
    assertEq(stillAlive.isError, false, "original session still alive after cross-token attempts");
    // GET/DELETE 无 bearer 也 401
    assertEq((await fetch(`${baseUrl}/mcp`, { method: "GET", headers: { accept: "text/event-stream" } })).status, 401, "GET /mcp no auth");
    assertEq((await fetch(`${baseUrl}/mcp`, { method: "DELETE", headers: { authorization: "Bearer bad" } })).status, 401, "DELETE /mcp bad auth");
    // initialize 缺 Accept: text/event-stream → SDK 406 JSON-RPC
    const onlyJson = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${ctx.tokens.httpAll}` }, body: JSON.stringify(initBody) });
    assertEq(onlyJson.status, 406, "initialize with only Accept application/json → 406");
    return { noAuth: 401, invalidBearer: 401, basicScheme: 401, cookieOnly: 401, missingSid: { status: 400, code: -32000 }, unknownSid: { status: 404, code: -32001 }, crossTokenSid: 404, originalSessionStillWorks: true, initializeOnlyJsonAccept: 406, wwwAuthenticate: noAuth.headers.get("www-authenticate") };
  });

  await test("B4", "HTTP 多客户端并发：同一 SDK 会话 10 并发 whoami + 第二个 HTTP 会话并发 list_sessions/whoami 互不串身份", async () => {
    const second = await connectHttp(ctx.tokens.stdioAll, "qa-http-second");
    const calls = [];
    for (let i = 0; i < 10; i++) calls.push(mcpTool(httpClient.client, "whoami"));
    for (let i = 0; i < 5; i++) calls.push(mcpTool(second.client, "whoami"), mcpTool(second.client, "list_sessions"));
    const outs = await Promise.all(calls);
    for (let i = 0; i < 10; i++) {
      assertEq(outs[i].isError, false, `httpAll concurrent whoami ${i}`);
      assertEq(outs[i].json.actor, `agent:${ctx.agents.httpAll.id}`, `httpAll concurrent whoami ${i} identity`);
    }
    for (let i = 0; i < 5; i++) {
      const w = outs[10 + i * 2], l = outs[11 + i * 2];
      assertEq(w.json.actor, `agent:${ctx.agents.stdioAll.id}`, `second http whoami ${i} identity`);
      assertEq(w.json.connectionId, ctx.agents.stdioAll.id, "second connectionId");
      assert(l.json && Array.isArray(l.json.sessions), "second list_sessions array");
    }
    assert(second.transport.sessionId !== httpClient.transport.sessionId, "two HTTP MCP sessions have distinct ids");
    ctx.secondHttp = second;
    return { parallelRequests: 20, httpAllIdentities: 10, secondSessionCalls: 10, distinctSessionIds: 2 };
  });

  await runRemaining(ctx);
  finish();
}

// ---------------------------------------------------------------------------
// 后续分组在文件下方追加（保持主流程可读）
// ---------------------------------------------------------------------------
let runRemaining = async () => {};
let finish = () => {};

async function cleanupAndReport() {
  try { await closeAllClients(); } catch {}
  try { await stopBroker(); } catch {}
  try { killStateDrivers(); } catch {}
}

function writeSummary(extra = {}) {
  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const summary = deepRedact({
    startedAt: STAMP, finishedAt: new Date().toISOString(), runDir: path.relative(REPO, RUN_DIR), port: brokerPort, baseUrl,
    totals: { passed, failed, total: results.length }, results, ...extra,
  });
  writeFileSync(path.join(EVIDENCE, "e2e-summary.json"), JSON.stringify(summary, null, 2), "utf8");
  writeFileSync(path.join(RUN_DIR, "summary.json"), JSON.stringify(summary, null, 2), "utf8");
  return summary;
}

finish = () => {
  const summary = writeSummary({ brokerLogs: brokerLogs.map((b) => ({ stdout: path.relative(REPO, b.stdout), stderr: path.relative(REPO, b.stderr) })) });
  console.log(`\n===== E2E SUMMARY: ${summary.totals.passed}/${summary.totals.total} passed, ${summary.totals.failed} failed =====`);
  if (summary.totals.failed > 0) for (const r of results.filter((x) => x.status === "failed")) console.log(`  FAILED ${r.id}: ${r.error}`);
  process.exitCode = summary.totals.failed > 0 ? 1 : 0;
  // 不在此处退出：让 finally 清理后自然结束
};

runRemaining = async (c) => {
  await groupC(c);
  await groupD(c);
  await groupE(c);
  await groupF(c);
  await groupG(c);
  await groupH(c);
  await groupI(c);
  await groupJ(c);
  await registerGroupK(c, {
    test, group, api, mustApi, readValidAuditRecords, TOKENS, EXPECTED_TOOLS, PLACEHOLDER,
    EVIDENCE, REPO, brokerLogs, agentsFile, auditFile, issuedTokens, brokerPort,
    configFile, dataDir: DATA_DIR, runDir: RUN_DIR, homeTtyhubBefore,
  });
};

main()
  .catch((err) => {
    console.error("FATAL:", redact(String(err?.stack ?? err)));
    results.push({ id: "FATAL", group: "fatal", desc: "unexpected fatal", status: "failed", error: redact(String(err?.message ?? err)) });
    process.exitCode = 1;
  })
  .finally(async () => {
    await cleanupAndReport();
    try { if (results.length > 0) writeSummary({}); } catch {}
    if (!args.keep) {
      try { rmSync(RUN_DIR, { recursive: true, force: true }); } catch {}
    }
    if (process.exitCode) process.exit(process.exitCode);
  });

// ---------------------------------------------------------------------------
// C. 全量接管与自动建会话
// ---------------------------------------------------------------------------
async function readTailRest(id, token, lines = 100) {
  return api("POST", `/sessions/${id}/read`, token, { tailLines: lines });
}
async function waitTailContains(id, token, needle, timeoutMs = 10000) {
  return waitFor(async () => {
    const r = await readTailRest(id, token, 200);
    return r.status === 200 && typeof r.json?.tail?.text === "string" && r.json.tail.text.includes(needle) ? r.json : null;
  }, { timeoutMs, intervalMs: 100, description: `tail of ${id} contains ${needle}` });
}
async function waitLogContains(id, needle, timeoutMs = 5000) {
  // journal 追加为异步 50ms 批量落盘（既有设计）；读盘接口在刚写入后的极短窗口可能滞后，这里等待落盘后再对照 MCP 与 REST。
  return waitFor(async () => {
    const r = await api("GET", `/sessions/${id}/log?limit=10000`, TOKENS.operator);
    if (r.status !== 200) return null;
    const joined = r.json.chunks.map((c) => c.text ?? "").join("");
    return joined.includes(needle) ? r.json : null;
  }, { timeoutMs, intervalMs: 60, description: `journal of ${id} contains ${needle}` });
}
function normLines(text) {
  return text.replace(/\r\n/g, "\n").split("\n").filter((l, i, arr) => !(i === arr.length - 1 && l === ""));
}
function sessionIdList(json) {
  return (json?.sessions ?? []).map((s) => s.id).sort();
}

async function groupC(ctx) {
  group("C. 全量接管与自动建会话（scope=all 的 stdio + HTTP 双客户端）");
  const stdioClient = ctx.stdio;
  const httpClient = ctx.http;

  await test("C1", "静态 operator（REST）创建终端会话：增强 SessionView 字段齐全，驱动就绪", async () => {
    const r = await api("POST", "/sessions", TOKENS.operator, driverBody("opSession", { name: "op-owned" }));
    assertEq(r.status, 201, `create opSession status: ${redact(r.text.slice(0, 300))}`);
    const s = r.json;
    assert(/^[a-z0-9]{3,24}$/.test(s.id), `session id format ${s.id}`);
    assertEq(s.kind, "shell", "kind");
    assertEq(s.name, "op-owned", "name");
    assertEq(s.state, "running", "state");
    assertEq(s.createdBy, "operator", "createdBy");
    assertEq(s.createdByActor, "static:operator", "createdByActor");
    assertEq(s.createdByConnectionId, null, "createdByConnectionId");
    assertEq(s.writerPolicy, "shared", "default writerPolicy from config");
    assertEq(s.lease, null, "lease null");
    for (const k of ["head", "next", "createdAt", "lastActivityAt"]) assert(typeof s[k] === "number", `${k} number`);
    assert(s.next > s.head, "next > head");
    assert(s.lastOutputAt === null || typeof s.lastOutputAt === "number", "lastOutputAt number|null");
    assertEq(s.params.shell, process.execPath, "params.shell preserved");
    ctx.sessions.op = s;
    const ready = await waitTailContains(s.id, TOKENS.operator, "READY");
    assert(ready.tail.text.includes("READY"), "driver READY visible");
    return { id: s.id, kind: s.kind, state: s.state, createdBy: s.createdBy, createdByActor: s.createdByActor, createdByConnectionId: s.createdByConnectionId, writerPolicy: s.writerPolicy, viewKeys: Object.keys(s) };
  });

  await test("C2", "stdio 官方 Client 调用 create_session 自动建会话：记住返回 id 并继续 write_session/read_session", async () => {
    const created = await mcpTool(stdioClient.client, "create_session", driverBody("s_stdio", { name: "stdio-created" }));
    assertEq(created.isError, false, `stdio create_session isError: ${created.text}`);
    const s = created.json;
    assert(/^[a-z0-9]{3,24}$/.test(s.id), `new id ${s.id}`);
    assertEq([s.kind, s.name, s.state, s.writerPolicy], ["shell", "stdio-created", "running", "shared"], "new session view");
    assertEq(s.createdBy, "agent", "createdBy role agent");
    assertEq(s.createdByActor, `agent:${ctx.agents.stdioAll.id}`, "createdByActor");
    assertEq(s.createdByConnectionId, ctx.agents.stdioAll.id, "createdByConnectionId stdioAll");
    ctx.sessions.stdio = s;
    await waitTailContains(s.id, TOKENS.operator, "READY");
    const wr = await mcpTool(stdioClient.client, "write_session", { id: s.id, data: "ECHO hello-from-stdio", pattern: "ECHO\\[hello-from-stdio\\]", timeoutMs: 8000 });
    assertEq(wr.isError, false, `stdio write_session isError: ${wr.text}`);
    const w = wr.json;
    assert(w.written > 0, "written > 0");
    assertEq(w.matched?.kind, "pattern", "matched kind pattern");
    assertEq(w.timedOut, false, "not timedOut");
    assertEq(w.state, "running", "write view state");
    assert(w.chunks.some((c) => c.dir === "out" && c.text.includes("ECHO[hello-from-stdio]")), "write view contains echoed output");
    assert(typeof w.cursor === "number" || typeof w.cursor === "string", "write cursor");
    const rd = await mcpTool(stdioClient.client, "read_session", { id: s.id, cursor: 0, timeout: 500 });
    assertEq(rd.isError, false, `stdio read_session isError: ${rd.text}`);
    assert(rd.json.chunks.length > 0, "read cursor=0 returns chunks");
    const allText = rd.json.chunks.map((c) => c.text ?? "").join("");
    assert(allText.includes("READY") && allText.includes("ECHO[hello-from-stdio]"), "read includes READY and echo");
    assert(rd.json.chunks.some((c) => c.dir === "out"), "has out chunks");
    assert(rd.json.chunks.some((c) => c.dir === "in"), "has in chunks (recorded input)");
    assert(rd.json.chunks.some((c) => c.dir === "in" && c.source === "agent"), "agent input source");
    const c1 = rd.json.cursor;
    const rd2 = await mcpTool(stdioClient.client, "read_session", { id: s.id, cursor: c1, timeout: 250 });
    assertEq(rd2.isError, false, "second read not error");
    assertEq(rd2.json.chunks.length, 0, "incremental read at latest cursor has no new chunks");
    assertEq(rd2.json.timedOut, true, "wait timed out with no new output");
    assert(rd2.json.cursor === c1, "cursor unchanged on timeout");
    ctx.sessions.stdioCursor = c1;
    return { id: s.id, createdByActor: s.createdByActor, createdByConnectionId: s.createdByConnectionId, write: { written: w.written, matched: w.matched, cursor: w.cursor }, readInitialChunks: rd.json.chunks.length, incrementalEmptyTimedOut: rd2.json.timedOut };
  });

  await test("C3", "HTTP 官方 Client 调用 create_session 自动建会话并继续 write_session/read_session", async () => {
    const created = await mcpTool(httpClient.client, "create_session", driverBody("s_http", { name: "http-created" }));
    assertEq(created.isError, false, `http create_session isError: ${created.text}`);
    const s = created.json;
    assert(/^[a-z0-9]{3,24}$/.test(s.id) && s.id !== ctx.sessions.stdio.id && s.id !== ctx.sessions.op.id, "unique new id");
    assertEq([s.kind, s.state, s.createdBy, s.createdByActor, s.createdByConnectionId], ["shell", "running", "agent", `agent:${ctx.agents.httpAll.id}`, ctx.agents.httpAll.id], "http-created ownership");
    ctx.sessions.http = s;
    await waitTailContains(s.id, TOKENS.operator, "READY");
    const wr = await mcpTool(httpClient.client, "write_session", { id: s.id, data: "ECHO hello-from-http", pattern: "ECHO\\[hello-from-http\\]", timeoutMs: 8000 });
    assertEq(wr.isError, false, `http write_session isError: ${wr.text}`);
    assert(wr.json.written > 0 && wr.json.matched?.kind === "pattern" && wr.json.timedOut === false, "http write matched pattern");
    assert(wr.json.chunks.some((c) => c.dir === "out" && c.text.includes("ECHO[hello-from-http]")), "http write returned output");
    const rd = await mcpTool(httpClient.client, "read_session", { id: s.id, cursor: 0, timeout: 500 });
    assertEq(rd.isError, false, "http read_session ok");
    const text = rd.json.chunks.map((c) => c.text ?? "").join("");
    assert(text.includes("READY") && text.includes("ECHO[hello-from-http]"), "http read includes READY + echo");
    ctx.sessions.httpCursor = rd.json.cursor;
    return { id: s.id, createdByActor: s.createdByActor, createdByConnectionId: s.createdByConnectionId, written: wr.json.written, readChunks: rd.json.chunks.length, cursor: rd.json.cursor };
  });

  await test("C4", "scope=all 的 stdio 连接 list_sessions 能看到 operator 与其他连接创建的会话；字段含所有权/时间/策略/租约", async () => {
    const r = await mcpTool(stdioClient.client, "list_sessions");
    assertEq(r.isError, false, "stdio list_sessions ok");
    assert(Array.isArray(r.json.sessions), "sessions array");
    const ids = sessionIdList(r.json);
    const want = [ctx.sessions.op.id, ctx.sessions.stdio.id, ctx.sessions.http.id].sort();
    assertEq(ids, want, "stdioAll sees op/stdio/http sessions");
    const byId = Object.fromEntries(r.json.sessions.map((s) => [s.id, s]));
    const op = byId[ctx.sessions.op.id], st = byId[ctx.sessions.stdio.id], ht = byId[ctx.sessions.http.id];
    assertEq([op.createdBy, op.createdByActor, op.createdByConnectionId], ["operator", "static:operator", null], "op ownership in list");
    assertEq([st.createdBy, st.createdByActor, st.createdByConnectionId], ["agent", `agent:${ctx.agents.stdioAll.id}`, ctx.agents.stdioAll.id], "stdio ownership in list");
    assertEq([ht.createdBy, ht.createdByActor, ht.createdByConnectionId], ["agent", `agent:${ctx.agents.httpAll.id}`, ctx.agents.httpAll.id], "http ownership in list");
    for (const s of [op, st, ht]) {
      for (const k of ["id", "kind", "name", "state", "head", "next", "createdBy", "params", "createdAt", "lastActivityAt", "lastOutputAt", "createdByActor", "createdByConnectionId", "writerPolicy", "lease"]) assert(k in s, `${s.id} missing field ${k}`);
      assertEq(s.writerPolicy, "shared", "default shared");
      assertEq(s.lease, null, "lease null");
      assert(typeof s.lastActivityAt === "number" && s.lastActivityAt >= s.createdAt, "lastActivityAt >= createdAt");
    }
    assert(typeof st.lastOutputAt === "number" && st.lastOutputAt >= st.createdAt, "stdio lastOutputAt updated by out");
    assert(typeof ht.lastOutputAt === "number", "http lastOutputAt number");
    // HTTP list_sessions 同样看到全部
    const hr = await mcpTool(httpClient.client, "list_sessions");
    assertEq(hr.isError, false, "http list_sessions ok");
    assertEq(sessionIdList(hr.json).filter((id) => want.includes(id)), want, "httpAll sees all three");
    // REST 对照：MCP 返回与 REST 列表一致
    const restList = await mustApi("GET", "/sessions", ctx.tokens.stdioAll, undefined, 200);
    const restIds = sessionIdList(restList).filter((id) => want.includes(id));
    assertEq(restIds, want, "REST GET /sessions as stdioAll matches MCP list_sessions");
    ctx.sessions.allIdsAfterC = want;
    return { sessions: r.json.sessions.map((s) => ({ id: s.id, name: s.name, createdByActor: s.createdByActor, createdByConnectionId: s.createdByConnectionId, state: s.state, writerPolicy: s.writerPolicy })) };
  });

  await test("C5", "全量接管：stdioAll 显式写/读 HTTP 连接创建的会话；httpAll 显式读 stdio 连接创建的会话（他人会话）", async () => {
    const { stdio, http } = ctx.sessions;
    const wr = await mcpTool(stdioClient.client, "write_session", { id: http.id, data: "ECHO stdio-touched-http-session", pattern: "ECHO\\[stdio-touched-http-session\\]", timeoutMs: 8000 });
    assertEq(wr.isError, false, `stdio write other's session isError: ${wr.text}`);
    assertEq(wr.json.matched?.kind, "pattern", "stdio write to http session matched");
    assert(wr.json.chunks.some((c) => c.dir === "in" && c.source === "agent" && c.text.includes("stdio-touched-http-session")) || wr.json.chunks.some((c) => c.dir === "out"), "write returned chunks");
    // httpAll 读回 stdioAll 写入产生的输出与 in chunk（带 x-ttyhub-mcp-tool 审计仍应是 httpAll 身份）
    const rdHttp = await mcpTool(httpClient.client, "read_session", { id: http.id, cursor: 0, timeout: 500 });
    assertEq(rdHttp.isError, false, "http read_session own session ok");
    const allText = rdHttp.json.chunks.map((c) => c.text ?? "").join("");
    assert(allText.includes("ECHO[hello-from-http]") && allText.includes("ECHO[stdio-touched-http-session]"), "http sees own + stdioAll written output");
    assert(rdHttp.json.chunks.some((c) => c.dir === "in" && c.text.includes("stdio-touched-http-session")), "input recorded");
    // httpAll 显式读 stdio 创建的会话（对方会话）
    const rdOther = await mcpTool(httpClient.client, "read_session", { id: stdio.id, cursor: 0, timeout: 500 });
    assertEq(rdOther.isError, false, "http read stdio's session ok");
    const otherText = rdOther.json.chunks.map((c) => c.text ?? "").join("");
    assert(otherText.includes("ECHO[hello-from-stdio]"), "httpAll reads output of stdio-created session");
    assert(rdOther.json.chunks.some((c) => c.dir === "in" && c.text.includes("hello-from-stdio")), "sees stdio input");
    // httpAll 写 stdio 创建的会话
    const wrOther = await mcpTool(httpClient.client, "write_session", { id: stdio.id, data: "ECHO http-touched-stdio-session", pattern: "ECHO\\[http-touched-stdio-session\\]", timeoutMs: 8000 });
    assertEq(wrOther.isError, false, `http write stdio session isError: ${wrOther.text}`);
    assertEq(wrOther.json.matched?.kind, "pattern", "http write to stdio session matched");
    // REST 直接读同一会话验证输出落盘
    const restTail = await readTailRest(stdio.id, TOKENS.operator, 100);
    assertEq(restTail.status, 200, "REST tail ok");
    assert(restTail.json.tail.text.includes("ECHO[http-touched-stdio-session]"), "REST observes cross-write output");
    return { stdioWroteHttpSession: true, httpReadStdioOutput: true, httpWroteStdioSession: true, httpSessionNext: rdHttp.json.cursor, stdioTailContains: "ECHO[http-touched-stdio-session]" };
  });

  await test("C6", "stdio `--session <id>` 默认会话：省略 id 的 read_session 作用于默认会话；显式 id 仍可覆盖；HTTP 没有默认会话", async () => {
    const def = await connectStdio(ctx.tokens.stdioAll, ["--session", ctx.sessions.stdio.id], "qa-stdio-default-session");
    try {
      assertEq(def.client.getInstructions(), EXPECTED_INSTRUCTIONS, "default-session client instructions exact");
      const rd = await mcpTool(def.client, "read_session", { cursor: 0, timeout: 500 });
      assertEq(rd.isError, false, `stdio default read_session isError: ${rd.text}`);
      assert(rd.json.chunks.map((c) => c.text ?? "").join("").includes("ECHO[hello-from-stdio]"), "default session read returns stdio session output");
      const rdOther = await mcpTool(def.client, "read_session", { id: ctx.sessions.op.id, cursor: 0, timeout: 500 });
      assertEq(rdOther.isError, false, "explicit id overrides default");
      assert(rdOther.json.chunks.map((c) => c.text ?? "").join("").includes("READY"), "explicit id reads op session");
      const wr = await mcpTool(def.client, "write_session", { data: "ECHO default-id-write", pattern: "ECHO\\[default-id-write\\]", timeoutMs: 8000 });
      assertEq(wr.isError, false, "default-id write_session success");
      assert(wr.json.chunks.some((c) => c.dir === "out" && c.text.includes("ECHO[default-id-write]")), "default-id write targets default session");
      // HTTP 无默认会话：缺 id 精确报错
      const httpMissing = await mcpTool(httpClient.client, "read_session", {});
      assertEq(httpMissing.isError, true, "HTTP missing id isError");
      assertEq(httpMissing.text, MISSING_ID_TEXT, "HTTP missing-id exact text");
      return { defaultSessionId: ctx.sessions.stdio.id, readWithoutId: true, writeWithoutId: true, explicitOverride: true, httpMissingIdText: httpMissing.text };
    } finally {
      try { await def.client.close(); } catch {}
    }
  });
}

// ---------------------------------------------------------------------------
// D. 事件长轮询 / tailLines / 独立游标
// ---------------------------------------------------------------------------
async function groupD(ctx) {
  group("D. 会话协作：wait_events 长轮询、tailLines 最近行、stripAnsi、独立游标");
  const { stdio: stdioClient, http: httpClient } = ctx;

  await test("D1", "stdio MCP wait_events 等待 session_created：事件信封/actor/data 正确，next 游标续读无重无漏", async () => {
    const pending = mcpTool(stdioClient.client, "wait_events", { kinds: ["session_created"], timeoutMs: 8000 });
    await sleep(300);
    const t0 = Date.now();
    const cr = await api("POST", "/sessions", TOKENS.operator, driverBody("tempoEvent", { name: "tempo-event" }));
    assertEq(cr.status, 201, "create tempo session");
    const tempo = cr.json;
    ctx.sessions.tempo = tempo;
    const r = await pending;
    assertEq(r.isError, false, `wait_events isError: ${r.text}`);
    assert(r.json && Array.isArray(r.json.events), "wait_events returns {events,next,timedOut}");
    const ev = r.json.events.find((e) => e.type === "session_created" && e.sessionId === tempo.id);
    assert(ev, `session_created event for ${tempo.id} present in ${JSON.stringify(r.json.events)}`);
    assert(Number.isSafeInteger(ev.id) && ev.id > 0, "event id positive integer");
    assert(typeof ev.ts === "number" && ev.ts >= t0 - 2000 && ev.ts <= Date.now() + 1000, "event ts sane");
    assertEq(ev.actor, "static:operator", "event actor");
    assertEq(ev.data, { kind: "shell", name: "tempo-event", state: "running", createdBy: "operator", createdByConnectionId: null }, "session_created data");
    assertEq(r.json.timedOut, false, "wait_events woke before timeout");
    assertEq(typeof r.json.next, "number", "next numeric");
    assert(r.json.next >= ev.id, "next >= event id");
    assert(Date.now() - t0 < 5000, "woke promptly, not after timeout");
    // 以 next 续读：无新事件 → 空批、next 不倒退、不重复
    const follow = await mcpTool(stdioClient.client, "wait_events", { since: r.json.next, timeoutMs: 0 });
    assertEq(follow.isError, false, "follow-up wait_events ok");
    assertEq(follow.json.events, [], "no duplicate events after next cursor");
    assertEq(follow.json.timedOut, false, "timeoutMs=0 immediate");
    assert(follow.json.next >= r.json.next, "next not moving backwards");
    ctx.events = { createdNext: r.json.next };
    return { sessionId: tempo.id, wakeMs: Date.now() - t0, event: ev, followUp: { events: follow.json.events.length, next: follow.json.next } };
  });

  await test("D2", "stdio MCP wait_events 等待 session_closed：DELETE 自动建会话后收到关闭事件，历史顺序 session_state→session_closed 且恰一次", async () => {
    const tempo = ctx.sessions.tempo;
    const pending = mcpTool(stdioClient.client, "wait_events", { kinds: ["session_closed"], sessionId: tempo.id, timeoutMs: 8000 });
    await sleep(300);
    const t0 = Date.now();
    const del = await api("DELETE", `/sessions/${tempo.id}`, TOKENS.operator);
    assertEq(del.status, 200, `DELETE tempo status: ${redact(del.text)}`);
    assertEq(del.json, { ok: true }, "delete response");
    const r = await pending;
    assertEq(r.isError, false, "wait closed ok");
    const closed = r.json.events.filter((e) => e.type === "session_closed" && e.sessionId === tempo.id);
    assertEq(closed.length, 1, "exactly one session_closed event");
    assertEq(closed[0].data, { reason: "deleted" }, "close reason deleted");
    assertEq(closed[0].actor, "static:operator", "close actor");
    assertEq(r.json.timedOut, false, "closed event not timeout");
    // 用 REST 回放该会话状态转换
    const hist = await mustApi("GET", `/events?since=0&sessionId=${tempo.id}`, TOKENS.operator, undefined, 200);
    const types = hist.events.map((e) => e.type);
    assert(types.includes("session_created"), "history includes session_created");
    assert(types.includes("session_closed"), "history includes session_closed");
    const closedIdx = hist.events.findIndex((e) => e.type === "session_closed");
    const stateIdx = hist.events.findIndex((e) => e.type === "session_state" && e.data?.to === "closed");
    assert(stateIdx >= 0 && stateIdx < closedIdx, `session_state(closed) precedes session_closed (types=${types.join(",")})`);
    assertEq(hist.events[stateIdx].data, { from: "running", to: "closed" }, "state transition closed");
    assertEq(hist.events.filter((e) => e.type === "session_closed").length, 1, "history has exactly one session_closed");
    const ids = hist.events.map((e) => e.id);
    for (let i = 1; i < ids.length; i++) assert(ids[i] > ids[i - 1], "event ids strictly increasing");
    // 会话已不在 registry
    assertEq((await api("GET", `/sessions/${tempo.id}`, TOKENS.operator)).status, 404, "deleted session GET 404");
    return { sessionId: tempo.id, eventsTypes: types, closed: closed[0], wakeMs: Date.now() - t0 };
  });

  await test("D3", "HTTP MCP wait_events 等待 session_renamed；超时返回 timedOut:true 非错误；REST /events 参数校验与 scope 过滤", async () => {
    // 事件目标会话：由 operator 创建，便于 PATCH 改名
    const target = await mustApi("POST", "/sessions", TOKENS.operator, driverBody("eventTarget", { name: "event-target" }), 201);
    ctx.sessions.eventTarget = target;
    await waitTailContains(target.id, TOKENS.operator, "READY");
    const pending = mcpTool(httpClient.client, "wait_events", { kinds: ["session_renamed"], sessionId: target.id, timeoutMs: 8000 });
    await sleep(300);
    const pr = await api("PATCH", `/sessions/${target.id}`, TOKENS.operator, { name: "event-target-renamed" });
    assertEq(pr.status, 200, "op rename status");
    const r = await pending;
    assertEq(r.isError, false, "http wait_events ok");
    const ev = r.json.events.find((e) => e.type === "session_renamed" && e.sessionId === target.id);
    assert(ev, "session_renamed event received");
    assertEq(ev.data, { oldName: "event-target", newName: "event-target-renamed" }, "renamed data");
    assertEq(ev.actor, "static:operator", "renamed actor");
    // 超时不是错误
    const before = Date.now();
    const to = await mcpTool(httpClient.client, "wait_events", { kinds: ["lease_claimed"], timeoutMs: 300 });
    const elapsed = Date.now() - before;
    assertEq(to.isError, false, "timeout wait_events isError false");
    assertEq(to.json.events, [], "timeout events empty");
    assertEq(to.json.timedOut, true, "timeout timedOut true");
    assert(typeof to.json.next === "number", "timeout next number");
    assert(elapsed >= 250 && elapsed < 3000, `timeout ~300ms (elapsed=${elapsed})`);
    // scope 过滤：ownedB 当前没有会话/事件，since=0 回放也只得到空（全局缓冲中已有其他会话事件）
    const filtered = await mustApi("GET", "/events?since=0", ctx.tokens.ownedB, undefined, 200);
    assert(Array.isArray(filtered.events), "events array");
    assertEq(filtered.events, [], "ownedB sees no events for sessions it does not own");
    assert(filtered.next > 0, "global event ids exist but hidden");
    const all = await mustApi("GET", "/events?since=0", TOKENS.operator, undefined, 200);
    assert(all.events.length > 0, "operator sees global events");
    // 非法参数
    for (const [q, label] of [["since=-1", "negative since"], ["since=abc", "non-numeric since"], ["kinds=bogus", "unknown kind"], ["kinds=session_created,,session_closed", "empty kind"], ["timeoutMs=-5", "negative timeout"], ["limit=0", "limit zero"]]) {
      const bad = await api("GET", `/events?${q}`, TOKENS.operator);
      assertEq(bad.status, 400, `GET /events?${q} (${label}) status`);
      assertEq(bad.json.code, "BAD_REQUEST", `GET /events?${q} (${label}) code`);
    }
    // MCP 本地参数校验
    const badTool = await mcpTool(stdioClient.client, "wait_events", { kinds: ["not_an_event"] });
    assertEq(badTool.isError, true, "unknown kind via MCP isError");
    assert(errorCodeOf(badTool) === "BAD_REQUEST", "unknown kind MCP BAD_REQUEST");
    return { renamedEvent: ev, timeout: { elapsedMs: elapsed, timedOut: to.json.timedOut, events: to.json.events.length }, scopeFilter: { ownedBVisible: filtered.events.length, operatorVisible: all.events.length }, invalidQueries: 6 };
  });

  await test("D4", "tailLines 最近行（stdio + HTTP + REST POST/GET 一致）：只含 out、跨 chunk 行、truncated、text===chunks join、cursor=lastSeq", async () => {
    const id = ctx.sessions.stdio.id;
    const nonce = randomBytes(3).toString("hex");
    const wr = await mcpTool(httpClient.client, "write_session", { id, data: "LINES 9", pattern: "TL-END", timeoutMs: 8000 });
    assertEq(wr.isError, false, "write LINES 9 ok");
    assert(wr.json.matched, "TL-END matched");
    const tailStdio = await mcpTool(stdioClient.client, "read_session", { id, tailLines: 4 });
    assertEq(tailStdio.isError, false, `stdio tailLines isError: ${tailStdio.text}`);
    const t = tailStdio.json;
    assertEq(Object.keys(t.tail).sort(), ["evicted", "lines", "returnedLines", "text", "truncated"].sort(), "tail info keys");
    assertEq([t.tail.lines, t.tail.returnedLines, t.tail.truncated, t.tail.evicted], [4, 4, true, false], "tail counts/flags");
    assertEq([t.more, t.matched, t.timedOut, t.dropped, t.state], [false, null, false, null, "running"], "TailView fields");
    assert(Array.isArray(t.chunks) && t.chunks.length > 0, "tail chunks non-empty");
    assert(t.chunks.every((c) => c.dir === "out"), "tail chunks all dir=out (no in/sys)");
    assertEq(t.chunks.map((c) => c.text).join(""), t.tail.text, "tail.text === chunks text join");
    const lines = normLines(t.tail.text);
    assertEq(lines.length, 4, "tail text has 4 lines");
    assertEq(lines[lines.length - 1], "TL-END", "last line TL-END");
    assert(lines[lines.length - 2].startsWith("TL-9-"), "line -2 is TL-9");
    assert(lines[lines.length - 3].startsWith("TL-8-"), "line -3 is TL-8");
    assert(lines[lines.length - 4].startsWith("TL-7-"), "line -4 is TL-7");
    assert(!t.tail.text.includes("TL-6-") && !t.tail.text.includes("READY"), "earlier lines truncated from tail");
    // 与 REST 视图对照
    const view = await mustApi("GET", `/sessions/${id}`, TOKENS.operator, undefined, 200);
    assertEq(t.cursor, view.next - 1, "tail.cursor === session.lastSeq (next-1)");
    const restPost = await api("POST", `/sessions/${id}/read`, TOKENS.operator, { tailLines: 4 });
    assertEq(restPost.status, 200, "REST POST tail status");
    assertEq(restPost.json.tail, t.tail, "REST POST tail equals MCP tail");
    assertEq(restPost.json.cursor, t.cursor, "REST POST cursor equals MCP");
    const restGet = await api("GET", `/sessions/${id}/read?tailLines=4`, TOKENS.operator);
    assertEq(restGet.status, 200, "REST GET tail status");
    assertEq(restGet.json.tail, t.tail, "REST GET tail equals MCP tail");
    // HTTP MCP 独立取 tail 与 stdio 一致
    const tailHttp = await mcpTool(httpClient.client, "read_session", { id, tailLines: 4 });
    assertEq(tailHttp.isError, false, "http tail ok");
    assertEq(tailHttp.json.tail, t.tail, "HTTP MCP tail equals stdio tail");
    assertEq(tailHttp.json.chunks.map((c) => [c.seq, c.text]), t.chunks.map((c) => [c.seq, c.text]), "HTTP MCP tail chunks equal stdio");
    // 返回 cursor 后普通增量续读：不重读 tail 之前/之中的内容
    const after = await mcpTool(stdioClient.client, "read_session", { id, cursor: t.cursor, timeout: 250 });
    assertEq(after.isError, false, "read from tail cursor ok");
    assertEq(after.json.chunks, [], "read from tail cursor returns no already-read chunks");
    assertEq(after.json.timedOut, true, "read from tail cursor waits and times out");
    // tailLines 大于总行数：全部返回、truncated false
    const tailAll = await mcpTool(stdioClient.client, "read_session", { id, tailLines: 5000 });
    assertEq(tailAll.isError, false, "tailLines 5000 ok");
    assertEq(tailAll.json.tail.truncated, false, "N>lines => truncated false");
    assert(tailAll.json.tail.returnedLines > 4 && tailAll.json.tail.text.includes("READY"), "large tail includes READY");
    assertEq(tailAll.json.tail.text, tailAll.json.chunks.map((c) => c.text).join(""), "large tail join invariant");
    // 非法 tailLines：本地校验/REST 校验 400
    for (const badVal of [0, 5001, 1.5, -1]) {
      const bad = await mcpTool(stdioClient.client, "read_session", { id, tailLines: badVal });
      assertEq(bad.isError, true, `tailLines=${badVal} isError`);
      assert(errorCodeOf(bad) === "BAD_REQUEST", `tailLines=${badVal} BAD_REQUEST got ${bad.text}`);
    }
    const restBad = await api("POST", `/sessions/${id}/read`, TOKENS.operator, { tailLines: 0 });
    assertEq(restBad.status, 400, "REST tailLines 0 status");
    assertEq(restBad.json.code, "BAD_REQUEST", "REST tailLines 0 code");
    return { id, tail: { lines: t.tail.lines, returnedLines: t.tail.returnedLines, truncated: t.tail.truncated, evicted: t.tail.evicted, textLines: lines, cursor: t.cursor, next: view.next }, restPostGetMatch: true, httpStdioMatch: true, largeTailReturned: tailAll.json.tail.returnedLines, invalidTailRejected: 4 };
  });

  await test("D5", "read_session stripAnsi:true 仅剥离返回文本 ANSI；tailLines/普通读取均生效", async () => {
    const id = ctx.sessions.stdio.id;
    const tag = `color-${randomBytes(2).toString("hex")}`;
    const wr = await mcpTool(stdioClient.client, "write_session", { id, data: `ANSI ${tag}`, pattern: `RED-${tag}`, timeoutMs: 8000 });
    assertEq(wr.isError, false, "write ANSI ok");
    assert(wr.json.chunks.some((c) => c.text.includes(`RED-${tag}`)), "raw write chunks contain marker");
    const raw = await mcpTool(stdioClient.client, "read_session", { id, tailLines: 3, stripAnsi: false });
    assertEq(raw.isError, false, "tail raw ok");
    assert(raw.json.tail.text.includes("\u001b[31m") && raw.json.tail.text.includes(`RED-${tag}`), "raw tail keeps ANSI escape");
    const stripped = await mcpTool(stdioClient.client, "read_session", { id, tailLines: 3, stripAnsi: true });
    assertEq(stripped.isError, false, "tail stripped ok");
    assert(!stripped.json.tail.text.includes("\u001b["), "stripAnsi tail has no ESC[ sequence");
    assert(stripped.json.tail.text.includes(`RED-${tag}`), "stripAnsi tail keeps visible marker text");
    assertEq(stripped.json.tail.text, stripped.json.chunks.map((c) => c.text).join(""), "stripped tail join invariant");
    // 普通增量读取（cursor 0）同样按 stripAnsi 处理，不改存储
    const plain = await mcpTool(stdioClient.client, "read_session", { id, cursor: 0, stripAnsi: true, timeout: 500 });
    assertEq(plain.isError, false, "normal stripped read ok");
    const joined = plain.json.chunks.map((c) => c.text).join("");
    assert(!joined.includes("\u001b["), "stripAnsi normal read has no ANSI");
    assert(joined.includes(`RED-${tag}`), "stripAnsi normal read keeps visible text");
    const rawAgain = await readTailRest(id, TOKENS.operator, 3);
    assert(rawAgain.json.tail.text.includes("\u001b[31m"), "storage still contains raw ANSI after stripped reads");
    return { tag, rawTailHasAnsi: true, strippedTailHasAnsi: false, strippedText: normLines(stripped.json.tail.text), storageUntouched: true };
  });

  await test("D6", "独立游标：stdio 与 HTTP 两客户端从同一 cursor 读全量；新输出各读一次互不消费，重复读无重复", async () => {
    const id = ctx.sessions.stdio.id;
    // 真 PTY（ConPTY）可能在标记之后异步补发终端收尾控制序列；先等 next 稳定，避免把跨读取时刻的新 chunk 误判为串读。
    let prevNext = -1;
    for (let stable = 0; stable < 3; ) {
      const v = await mustApi("GET", `/sessions/${id}`, TOKENS.operator, undefined, 200);
      if (v.next === prevNext) stable += 1; else { stable = 0; prevNext = v.next; }
      await sleep(120);
    }
    const a0 = await mcpTool(stdioClient.client, "read_session", { id, cursor: 0, timeout: 500 });
    const b0 = await mcpTool(httpClient.client, "read_session", { id, cursor: 0, timeout: 500 });
    assertEq(a0.isError, false, "stdio cursor0 read ok");
    assertEq(b0.isError, false, "http cursor0 read ok");
    const textA0 = a0.json.chunks.map((c) => c.text).join("");
    const textB0 = b0.json.chunks.map((c) => c.text).join("");
    assertEq(textA0, textB0, "two clients at cursor 0 see identical history");
    assertEq(normLines(textA0).length, normLines(textB0).length, "same line count");
    assertEq(a0.json.cursor, b0.json.cursor, "same latest cursor after full read");
    const cA = a0.json.cursor, cB = b0.json.cursor;
    const nonce = randomBytes(3).toString("hex");
    const marker = `ECHO cursor-new-${nonce}`;
    const wr = await mcpTool(httpClient.client, "write_session", { id, data: marker, pattern: `ECHO\\[cursor-new-${nonce}\\]`, timeoutMs: 8000 });
    assertEq(wr.isError, false, "write new output ok");
    // A 读取新输出（自己游标 cA）
    const a1 = await mcpTool(stdioClient.client, "read_session", { id, cursor: cA, timeout: 500 });
    assertEq(a1.isError, false, "A incremental read ok");
    const a1Text = a1.json.chunks.map((c) => c.text ?? "").join("");
    assert(a1Text.includes(`ECHO[cursor-new-${nonce}]`), "A gets new output");
    assert(!a1Text.includes("ECHO[hello-from-stdio]"), "A incremental read does not re-read old output");
    assert(a1.json.cursor !== cA && Number(a1.json.cursor) > Number(cA), "A cursor advances");
    assert(!a1.json.dropped, "A no drop");
    // A 再次读取同一新游标：空 + timedOut
    const a2 = await mcpTool(stdioClient.client, "read_session", { id, cursor: a1.json.cursor, timeout: 250 });
    assertEq(a2.isError, false, "A second incremental read ok");
    assertEq(a2.json.chunks, [], "A does not re-read; no duplicates");
    assertEq(a2.json.cursor, a1.json.cursor, "A cursor stable");
    assertEq(a2.json.timedOut, true, "A waits then times out");
    // B 仍用旧游标 cB 独立读取同样新输出（未被 A 消费）
    const b1 = await mcpTool(httpClient.client, "read_session", { id, cursor: cB, timeout: 500 });
    assertEq(b1.isError, false, "B incremental read ok");
    const b1Text = b1.json.chunks.map((c) => c.text ?? "").join("");
    assert(b1Text.includes(`ECHO[cursor-new-${nonce}]`), "B independently gets same new output");
    assert(!b1Text.includes("ECHO[hello-from-stdio]"), "B incremental read excludes old output");
    assertEq(b1.json.cursor, a1.json.cursor, "both converge to same global cursor");
    const b2 = await mcpTool(httpClient.client, "read_session", { id, cursor: b1.json.cursor, timeout: 250 });
    assertEq(b2.json.chunks, [], "B second read empty");
    // A 继续读：从 a1.cursor 只得到之后的新输出，不重复
    const marker2 = `ECHO after-both-${nonce}`;
    const wr2 = await mcpTool(stdioClient.client, "write_session", { id, data: marker2, pattern: `ECHO\\[after-both-${nonce}\\]`, timeoutMs: 8000 });
    assertEq(wr2.isError, false, "write second new output ok");
    const b3 = await mcpTool(httpClient.client, "read_session", { id, cursor: b1.json.cursor, timeout: 500 });
    const b3Text = b3.json.chunks.map((c) => c.text ?? "").join("");
    assert(b3Text.includes(`ECHO[after-both-${nonce}]`) && !b3Text.includes(`ECHO[cursor-new-${nonce}]`), "B next read gets only newer output, no duplicate");
    return { cursorStart: { A: cA, B: cB }, A: { gotNew: true, cursorAfter: a1.json.cursor, secondReadEmpty: true }, B: { gotSameNewIndependently: true, cursorAfter: b1.json.cursor, nextOnlyNew: true }, globalCursorConverged: a1.json.cursor === b1.json.cursor };
  });
}

// ---------------------------------------------------------------------------
// E. 14 个 MCP 工具在 stdio 与 HTTP 上各调用一次（会话管理/日志/租约/身份），结果与 REST 对照
// ---------------------------------------------------------------------------
async function exerciseToolsOverMcp(ctx, label, rec) {
  const isStdio = label === "stdio";
  const client = rec.client;
  const actor = `agent:${ctx.agents[label === "stdio" ? "stdioAll" : "httpAll"].id}`;
  const token = label === "stdio" ? ctx.tokens.stdioAll : ctx.tokens.httpAll;
  const tag = `${label}-tools`;
  const created = await mcpTool(client, "create_session", driverBody(`tools_${label}`, { name: `tools-${label}` }));
  assertEq(created.isError, false, `${label} create_session: ${created.text}`);
  const id = created.json.id;
  assertEq(created.json.createdByActor, actor, `${label} create actor`);
  await waitTailContains(id, TOKENS.operator, "READY");
  ctx.sessions[`tools_${label}`] = created.json;
  // rename_session
  const renamed = await mcpTool(client, "rename_session", { id, name: `  renamed-${label}  ` });
  assertEq(renamed.isError, false, `${label} rename_session: ${renamed.text}`);
  assertEq(renamed.json.name, `renamed-${label}`, "trimmed new name");
  assertEq([renamed.json.id, renamed.json.state, renamed.json.writerPolicy], [id, "running", "shared"], "rename keeps id/state/policy");
  const restAfterRename = await mustApi("GET", `/sessions/${id}`, TOKENS.operator, undefined, 200);
  assertEq(restAfterRename.name, `renamed-${label}`, "REST view matches rename result");
  const badRename = await mcpTool(client, "rename_session", { id, name: "   " });
  assertEq(badRename.isError, true, "blank rename isError");
  assert(errorCodeOf(badRename) === "BAD_REQUEST", "blank rename BAD_REQUEST");
  // reconnect_session（shell：只记 sys，不重启进程）
  const beforeReconnect = await mustApi("GET", `/sessions/${id}`, TOKENS.operator, undefined, 200);
  const reconn = await mcpTool(client, "reconnect_session", { id });
  assertEq(reconn.isError, false, `${label} reconnect_session: ${reconn.text}`);
  assertEq([reconn.json.id, reconn.json.state, reconn.json.name], [id, "running", `renamed-${label}`], "reconnect view");
  assert(reconn.json.next >= beforeReconnect.next, "reconnect adds sys chunk or stays");
  const restAfterReconnect = await mustApi("GET", `/sessions/${id}`, TOKENS.operator, undefined, 200);
  assertEq([restAfterReconnect.state, restAfterReconnect.name], ["running", `renamed-${label}`], "REST after reconnect");
  const badReconnect = await mcpTool(client, "reconnect_session", { id: "zzzzzz" });
  assertEq(badReconnect.isError, true, "reconnect missing isError");
  assert(errorCodeOf(badReconnect) === "SESSION_NOT_FOUND", "reconnect missing SESSION_NOT_FOUND");
  // reconfigure_session：writerPolicy 立即生效并体现在 view/REST；无字段/仅 name 被拒
  const rec1 = await mcpTool(client, "reconfigure_session", { id, writerPolicy: "human-only" });
  assertEq(rec1.isError, false, `${label} reconfigure human-only: ${rec1.text}`);
  assertEq([rec1.json.id, rec1.json.writerPolicy], [id, "human-only"], "reconfigure human-only view");
  const restRec1 = await mustApi("GET", `/sessions/${id}`, TOKENS.operator, undefined, 200);
  assertEq(restRec1.writerPolicy, "human-only", "REST view writerPolicy human-only");
  const rec2 = await mcpTool(client, "reconfigure_session", { id, writerPolicy: "shared" });
  assertEq(rec2.isError, false, "reconfigure shared ok");
  assertEq(rec2.json.writerPolicy, "shared", "reconfigured back to shared");
  for (const [badArgs, label2] of [[{}, "no fields"], [{ name: "not-allowed" }, "name only"], [{ writerPolicy: "nope" }, "invalid policy"], [{ baudRate: -1 }, "bad baudRate"]]) {
    const bad = await mcpTool(client, "reconfigure_session", { id, ...badArgs });
    assertEq(bad.isError, true, `reconfigure ${label2} isError`);
    assert(errorCodeOf(bad) === "BAD_REQUEST", `reconfigure ${label2} BAD_REQUEST got ${bad.text}`);
  }
  // signal_session：int / break，受同一写门禁，由驱动打印确定标记
  const sigInt = await mcpTool(client, "signal_session", { id, kind: "int" });
  assertEq(sigInt.isError, false, `${label} signal int: ${sigInt.text}`);
  assertEq(sigInt.json.ok, true, "signal int ok=true");
  assert(typeof sigInt.json.seq === "number", "signal returns seq");
  await waitTailContains(id, TOKENS.operator, "SIGNAL[int]");
  const sigBreak = await mcpTool(client, "signal_session", { id, kind: "break" });
  assertEq(sigBreak.isError, false, `${label} signal break ok`);
  assert(sigBreak.json.seq > sigInt.json.seq, "break seq increases");
  assertEq(sigBreak.json.ok, true, "signal break ok=true");
  // ConPTY 是否会向子进程投递 NUL(break) 取决于平台；这里只验证 API 契约与 seq 递增，echo 回显由 signal int 覆盖。
  await waitLogContains(id, "SIGNAL[int]");
  const badSig = await mcpTool(client, "signal_session", { id, kind: "kill" });
  assertEq(badSig.isError, true, "signal invalid kind isError");
  assert(errorCodeOf(badSig) === "BAD_REQUEST", "signal invalid kind BAD_REQUEST");
  // read_log：与 REST 完全一致；grep 区分大小写字面子串
  const logDefault = await mcpTool(client, "read_log", { id });
  assertEq(logDefault.isError, false, `${label} read_log default: ${logDefault.text.slice(0, 160)}`);
  const restLogDefault = await mustApi("GET", `/sessions/${id}/log`, TOKENS.operator, undefined, 200);
  assertEq(logDefault.json, restLogDefault, `${label} read_log default equals REST`);
  const logSignal = await mcpTool(client, "read_log", { id, grep: "SIGNAL" });
  assertEq(logSignal.isError, false, "read_log grep SIGNAL ok");
  const restLogSignal = await mustApi("GET", `/sessions/${id}/log?grep=SIGNAL`, TOKENS.operator, undefined, 200);
  assertEq(logSignal.json, restLogSignal, "read_log grep equals REST");
  const joinedSignal = logSignal.json.chunks.map((c) => c.text).join("");
  assert(joinedSignal.includes("SIGNAL[int]"), `grep SIGNAL includes int marker (chunks=${JSON.stringify(logSignal.json.chunks.map((c) => [c.seq, c.dir, c.text]))})`);
  assert(logSignal.json.chunks.every((c) => c.text.includes("SIGNAL")), "grep filters rows");
  const logLower = await mcpTool(client, "read_log", { id, grep: "signal" });
  assertEq(logLower.isError, false, "read_log lowercase ok");
  assertEq(logLower.json, { chunks: [] }, "grep is case-sensitive: lowercase 'signal' matches nothing");
  const logRegexLiteral = await mcpTool(client, "read_log", { id, grep: "SIGNAL\\[int\\]" });
  assertEq(logRegexLiteral.json, { chunks: [] }, "grep is literal substring, not regex");
  for (const bad of [{ sinceSeq: -1 }, { limit: 0 }, { sinceSeq: 1.5 }]) {
    const b = await mcpTool(client, "read_log", { id, ...bad });
    assertEq(b.isError, true, `read_log invalid ${JSON.stringify(bad)} isError`);
    assert(errorCodeOf(b) === "BAD_REQUEST", `read_log invalid BAD_REQUEST got ${b.text}`);
  }
  // lease_session: status（只读）与 REST 一致
  const lstat = await mcpTool(client, "lease_session", { id, action: "status" });
  assertEq(lstat.isError, false, `${label} lease status: ${lstat.text}`);
  const restLease = await mustApi("GET", `/sessions/${id}/lease`, TOKENS.operator, undefined, 200);
  assertEq(lstat.json, restLease, `${label} lease status equals REST`);
  assertEq(lstat.json, { sessionId: id, writerPolicy: "shared", lease: null }, "lease status shape");
  // close_session：删除成功；随后 REST 404；read_log 仍可按内存所有权读取同一 journal
  const closed = await mcpTool(client, "close_session", { id });
  assertEq(closed.isError, false, `${label} close_session: ${closed.text}`);
  assertEq(closed.json, { ok: true }, "close_session result");
  assertEq((await api("GET", `/sessions/${id}`, TOKENS.operator)).status, 404, "closed session GET 404");
  const logAfterClose = await mcpTool(client, "read_log", { id, grep: "SIGNAL" });
  assertEq(logAfterClose.isError, false, `${label} read_log after close ok: ${logAfterClose.text.slice(0, 160)}`);
  assertEq(logAfterClose.json, logSignal.json, "owner AgentConnection can still read own deleted session journal (ownerOf history)");
  const gone = await mcpTool(client, "read_session", { id, cursor: 0, timeout: 100 });
  assertEq(gone.isError, true, "read closed isError");
  assert(errorCodeOf(gone) === "SESSION_NOT_FOUND", "read closed SESSION_NOT_FOUND");
  const leaseGone = await mcpTool(client, "lease_session", { id, action: "claim" });
  assertEq(leaseGone.isError, true, "lease on closed isError");
  assert(errorCodeOf(leaseGone) === "SESSION_NOT_FOUND", "lease on closed SESSION_NOT_FOUND");
  return { id, tools: ["create_session", "rename_session", "reconnect_session", "reconfigure_session", "signal_session", "read_log", "lease_session", "close_session", "read_session"], logChunks: logDefault.json.chunks.length, signalRows: logSignal.json.chunks.length, logAfterCloseEqual: true };
}

async function groupE(ctx) {
  group("E. 14 个工具在 stdio 与 HTTP 两入口的完整覆盖（rename/reconnect/reconfigure/signal/read_log/lease/close 与 REST 对照）");
  await test("E1", "stdio 官方 Client：全部会话管理与日志/租约工具（stdin/stdout 经 `ttyhub mcp` 桥）", async () => {
    return exerciseToolsOverMcp(ctx, "stdio", ctx.stdio);
  });
  await test("E2", "HTTP 官方 Client：全部会话管理与日志/租约工具（内嵌 REST 仍按调用者身份）", async () => {
    return exerciseToolsOverMcp(ctx, "http", ctx.http);
  });
  await test("E3", "工具错误路径统一为 isError:true（未知工具由 SDK 返回协议错误、不崩溃；后续调用仍正常）", async () => {
    for (const [label, rec] of [["stdio", ctx.stdio], ["http", ctx.http]]) {
      let threw = false;
      let msg = "";
      try {
        const r = await rec.client.callTool({ name: "definitely_not_a_tool", arguments: {} });
        if (r?.isError) msg = toolText(r);
      } catch (err) {
        threw = true;
        msg = String(err?.message ?? err);
      }
      assert(threw || msg.length > 0, `${label} unknown tool reports error (${threw} ${msg})`);
      const after = await mcpTool(rec.client, "whoami");
      assertEq(after.isError, false, `${label} server still serves after unknown tool`);
    }
    return { unknownToolHandled: true, bothServersStillResponsive: true };
  });
}

// ---------------------------------------------------------------------------
// F. 治理矩阵：scope（all / owned / selected）、删除权限、配额、viewer、实时改权
// ---------------------------------------------------------------------------
async function groupF(ctx) {
  group("F. 治理矩阵：scope all/owned/selected、删除权限、maxSessions 配额、viewer 只读、实时角色/范围/配额");
  const { op, stdio, http, eventTarget } = ctx.sessions;
  const opTok = TOKENS.operator;
  async function expectErr(method, apiPath, token, body, status, code, label = "") {
    const r = await api(method, apiPath, token, body);
    assertEq(r.status, status, `${label} ${method} ${apiPath} status (body=${redact(r.text.slice(0, 200))})`);
    assertEq(r.json?.code, code, `${label} ${method} ${apiPath} code`);
    return r;
  }
  const idsOf = (json) => (json.sessions ?? []).map((s) => s.id).sort();

  await test("F1", "owned 连接隔离：列表为空；对他人会话的详情/读/tail/写/信号/改名/重连/删除/日志/导出/租约全部越权拒绝；不存在返回 404", async () => {
    const tok = ctx.tokens.ownedA;
    const list0 = await mustApi("GET", "/sessions", tok, undefined, 200);
    assertEq(idsOf(list0), [], "ownedA initially sees no sessions");
    const ev = await mustApi("GET", "/events?since=0", tok, undefined, 200);
    assertEq(ev.events, [], "ownedA events since=0 empty (others' events filtered)");
    const sid = op.id;
    const checks = [
      ["GET", `/sessions/${sid}`, undefined, 403, "SESSION_OUT_OF_SCOPE"],
      ["POST", `/sessions/${sid}/read`, { cursor: 0, timeout: 50 }, 403, "SESSION_OUT_OF_SCOPE"],
      ["GET", `/sessions/${sid}/read?tailLines=2`, undefined, 403, "SESSION_OUT_OF_SCOPE"],
      ["POST", `/sessions/${sid}/write`, { data: "ECHO hacked-by-ownedA" }, 403, "SESSION_OUT_OF_SCOPE"],
      ["POST", `/sessions/${sid}/signal`, { kind: "int" }, 403, "SESSION_OUT_OF_SCOPE"],
      ["PATCH", `/sessions/${sid}`, { name: "hacked" }, 403, "SESSION_OUT_OF_SCOPE"],
      ["DELETE", `/sessions/${sid}`, undefined, 403, "SESSION_OUT_OF_SCOPE"],
      ["POST", `/sessions/${sid}/reconnect`, undefined, 403, "SESSION_OUT_OF_SCOPE"],
      ["GET", `/sessions/${sid}/log`, undefined, 403, "SESSION_OUT_OF_SCOPE"],
      ["GET", `/sessions/${sid}/export`, undefined, 403, "SESSION_OUT_OF_SCOPE"],
      ["GET", `/sessions/${sid}/lease`, undefined, 403, "SESSION_OUT_OF_SCOPE"],
      ["POST", `/sessions/${sid}/lease/claim`, {}, 403, "SESSION_OUT_OF_SCOPE"],
      ["POST", `/sessions/${sid}/lease/release`, {}, 403, "SESSION_OUT_OF_SCOPE"],
      ["GET", `/sessions/${sid}/mcp`, undefined, 403, "FORBIDDEN"],
      ["GET", `/sessions/${stdio.id}`, undefined, 403, "SESSION_OUT_OF_SCOPE"],
      ["GET", `/sessions/${http.id}/log`, undefined, 403, "SESSION_OUT_OF_SCOPE"],
    ];
    for (const [m, p, b, st, code] of checks) await expectErr(m, p, tok, b, st, code, "ownedA");
    // 不存在：活跃会话类 404 SESSION_NOT_FOUND；日志特例不泄露存在性 → SESSION_OUT_OF_SCOPE
    const missing = "zzzzzz";
    await expectErr("GET", `/sessions/${missing}`, tok, undefined, 404, "SESSION_NOT_FOUND", "ownedA");
    await expectErr("POST", `/sessions/${missing}/read`, tok, { cursor: 0, timeout: 50 }, 404, "SESSION_NOT_FOUND", "ownedA");
    await expectErr("POST", `/sessions/${missing}/write`, tok, { data: "x" }, 404, "SESSION_NOT_FOUND", "ownedA");
    await expectErr("DELETE", `/sessions/${missing}`, tok, undefined, 404, "SESSION_NOT_FOUND", "ownedA");
    await expectErr("GET", `/sessions/${missing}/log`, tok, undefined, 403, "SESSION_OUT_OF_SCOPE", "ownedA");
    await expectErr("GET", `/sessions/${missing}/export`, tok, undefined, 404, "SESSION_NOT_FOUND", "ownedA");
    await expectErr("GET", `/sessions/${missing}/lease`, tok, undefined, 404, "SESSION_NOT_FOUND", "ownedA");
    // 被拒写入无副作用：op 会话 next 未变化、无越权文本
    const view = await mustApi("GET", `/sessions/${sid}`, opTok, undefined, 200);
    assertEq(view.name, "op-owned", "op session name untouched");
    const full = await readTailRest(sid, opTok, 500);
    assert(!full.json.tail.text.includes("hacked-by-ownedA"), "denied write left no output");
    const restLog = await mustApi("GET", `/sessions/${sid}/log?grep=hacked-by-ownedA`, opTok, undefined, 200);
    assertEq(restLog.chunks, [], "denied write left no journal/in chunk");
    return { listInitially: 0, deniedChecks: checks.length, notFound: { read: 404, log: 403 }, noSideEffects: true };
  });

  await test("F2", "maxSessions=2 配额：第 3 个 429 AGENT_LIMIT_REACHED(detail)；DELETE 释放；自然退出释放；activeSessions 实时；静态 token 不受每连接限制", async () => {
    const tok = ctx.tokens.ownedA;
    const mk = async (label, name) => {
      const r = await api("POST", "/sessions", tok, driverBody(label, { name }));
      assertEq(r.status, 201, `ownedA create ${name} status (${redact(r.text.slice(0, 200))})`);
      return r.json;
    };
    const a1 = await mk("ownedA1", "owned-a-1");
    const a2 = await mk("ownedA2", "owned-a-2");
    ctx.sessions.ownedA1 = a1; ctx.sessions.ownedA2 = a2;
    let list = await mustApi("GET", "/sessions", tok, undefined, 200);
    assertEq(idsOf(list), [a1.id, a2.id].sort(), "ownedA sees its two sessions");
    let av = await mustApi("GET", `/agents/${ctx.agents.ownedA.id}`, opTok, undefined, 200);
    assertEq(av.agent.activeSessions, 2, "activeSessions 2");
    const over = await api("POST", "/sessions", tok, driverBody("ownedAOver", { name: "over-quota" }));
    assertEq(over.status, 429, `3rd create status: ${redact(over.text.slice(0, 200))}`);
    assertEq(over.json.code, "AGENT_LIMIT_REACHED", "3rd create code");
    assertEq(over.json.detail, { connectionId: ctx.agents.ownedA.id, limit: 2, active: 2 }, "429 detail");
    assertEq(idsOf(await mustApi("GET", "/sessions", tok, undefined, 200)), [a1.id, a2.id].sort(), "no session created on 429");
    // 静态 operator 不占每连接配额：ownedA 已满时 operator 仍可创建
    const opExtra = await mustApi("POST", "/sessions", opTok, driverBody("opExtra", { name: "op-extra-at-quota" }), 201);
    await mustApi("DELETE", `/sessions/${opExtra.id}`, opTok, undefined, 200);
    // DELETE 释放名额
    await mustApi("DELETE", `/sessions/${a2.id}`, tok, undefined, 200);
    assertEq((await mustApi("GET", `/agents/${ctx.agents.ownedA.id}`, opTok, undefined, 200)).agent.activeSessions, 1, "activeSessions after DELETE = 1");
    const a3 = await mk("ownedA3", "owned-a-3");
    ctx.sessions.ownedA3 = a3;
    assertEq((await mustApi("GET", `/agents/${ctx.agents.ownedA.id}`, opTok, undefined, 200)).agent.activeSessions, 2, "activeSessions back to 2");
    // 自然退出：write EXIT -> 进程退出 -> state closed -> 不占名额，activeSessions 减少
    const ex = await api("POST", `/sessions/${a1.id}/write`, tok, { data: "EXIT", mode: "line" });
    assertEq(ex.status, 200, `EXIT write status: ${redact(ex.text.slice(0, 200))}`);
    await waitFor(async () => {
      const r = await api("GET", `/sessions/${a1.id}`, tok);
      return r.status === 200 && r.json.state === "closed" ? r.json : null;
    }, { timeoutMs: 8000, intervalMs: 100, description: "ownedA1 shell process exit → state closed" });
    assertEq((await mustApi("GET", `/agents/${ctx.agents.ownedA.id}`, opTok, undefined, 200)).agent.activeSessions, 1, "activeSessions after natural exit = 1");
    const a4 = await mk("ownedA4", "owned-a-4");
    ctx.sessions.ownedA4 = a4;
    av = await mustApi("GET", `/agents/${ctx.agents.ownedA.id}`, opTok, undefined, 200);
    assertEq(av.agent.activeSessions, 2, "activeSessions 2 after replacement");
    list = await mustApi("GET", "/sessions", tok, undefined, 200);
    assertEq(idsOf(list), [a1.id, a3.id, a4.id].sort(), "ownedA list includes closed own session + 2 new live");
    return {
      limit: 2,
      thirdCreate: { status: over.status, code: over.json.code, detail: over.json.detail },
      activeSessionsSequence: [2, 1, 2, 1, 2],
      staticOperatorCreatedWhileOwnedFull: true,
      deleteReleased: true,
      naturalExitReleased: true,
      sessions: { a1: a1.id, a2Deleted: a2.id, a3: a3.id, a4: a4.id },
    };
  });

  await test("F3", "operator 角色 AgentConnection 也受 maxSessions 配额；admin 可管理 agents、删除他方会话；operator 静态/连接均免写策略", async () => {
    const adminTok = ctx.tokens.admin;
    const patched = await mustApi("PATCH", `/agents/${ctx.agents.admin.id}`, opTok, { limits: { maxSessions: 1 } }, 200);
    assertEq(patched.agent.limits, { maxSessions: 1 }, "admin limits patched to 1");
    const first = await api("POST", "/sessions", adminTok, driverBody("adminQuota1", { name: "admin-quota-1" }));
    assertEq(first.status, 201, `admin create 1 status: ${redact(first.text.slice(0, 200))}`);
    assertEq(first.json.createdBy, "operator", "operator-role connection createdBy operator legacy field");
    assertEq(first.json.createdByActor, `agent:${ctx.agents.admin.id}`, "admin actor on session");
    const second = await api("POST", "/sessions", adminTok, driverBody("adminQuota2", { name: "admin-quota-2" }));
    assertEq(second.status, 429, "admin second create 429");
    assertEq(second.json.code, "AGENT_LIMIT_REACHED", "admin second code");
    assertEq(second.json.detail, { connectionId: ctx.agents.admin.id, limit: 1, active: 1 }, "admin 429 detail");
    await mustApi("PATCH", `/agents/${ctx.agents.admin.id}`, opTok, { limits: { maxSessions: 16 } }, 200);
    // operator-role AgentConnection 可删除他人创建的会话
    const delOther = await api("DELETE", `/sessions/${ctx.sessions.ownedA4.id}`, adminTok);
    assertEq(delOther.status, 200, `admin delete ownedA4 status: ${redact(delOther.text.slice(0, 200))}`);
    assertEq((await api("GET", `/sessions/${ctx.sessions.ownedA4.id}`, opTok)).status, 404, "ownedA4 deleted");
    await mustApi("DELETE", `/sessions/${first.json.id}`, adminTok, undefined, 200);
    // admin 创建/查看/吊销另一个连接（operator 角色管理权）
    const made = await api("POST", "/agents", adminTok, { name: "admin-made", role: "viewer", scope: "all", client: "generic" });
    assertEq(made.status, 201, "admin creates agent (operator-role AgentConnection manage right)");
    secret("adminMade", made.json.token); issuedTokens.set("adminMade", made.json.token);
    assertEq((await mustApi("GET", "/whoami", made.json.token, undefined, 200)).role, "viewer", "admin-made token works as viewer");
    assertEq((await api("GET", "/audit?limit=1", adminTok)).status, 200, "admin agent can query audit");
    assertEq((await api("DELETE", `/agents/${made.json.agent.id}`, adminTok)).status, 200, "admin revokes admin-made");
    assertEq((await api("GET", "/whoami", made.json.token)).json.code, "AGENT_REVOKED", "admin-made revoked");
    return { adminQuota: { first: 201, second: 429, code: "AGENT_LIMIT_REACHED", detail: second.json.detail }, adminDeletedOthersSession: true, adminManagedAgent: true, adminAudit200: true };
  });

  await test("F4", "selected 作用域：仅显式 sessionIds + 自建可见；范围内读写租约日志导出可用；范围外 403；自建自动可见；删非自有 FORBIDDEN；改 sessionIds 立即生效", async () => {
    const cr = await api("POST", "/agents", opTok, { name: "selected-s", role: "agent", scope: "selected", sessionIds: [op.id], client: "generic", limits: { maxSessions: 4 } });
    assertEq(cr.status, 201, `create selectedS: ${redact(cr.text.slice(0, 200))}`);
    const sel = cr.json.agent;
    const selTok = cr.json.token;
    secret("selectedS", selTok); issuedTokens.set("selectedS", selTok);
    ctx.agents.selectedS = sel; ctx.tokens.selectedS = selTok;
    assertEq([sel.scope, sel.sessionIds, sel.role], ["selected", [op.id], "agent"], "selected view");
    let list = await mustApi("GET", "/sessions", selTok, undefined, 200);
    assertEq(idsOf(list), [op.id], "selectedS initially sees only opSession");
    // 范围内 opSession：读/写/改名/信号/租约/日志/导出
    assertEq((await mustApi("GET", `/sessions/${op.id}`, selTok, undefined, 200)).id, op.id, "selectedS GET op");
    const rd = await mustApi("POST", `/sessions/${op.id}/read`, selTok, { cursor: 0, timeout: 500 }, 200);
    assert(rd.chunks.map((c) => c.text).join("").includes("READY"), "selectedS reads opSession");
    const tailOp = await mustApi("POST", `/sessions/${op.id}/read`, selTok, { tailLines: 2 }, 200);
    assertEq(tailOp.chunks.map((c) => c.text).join(""), tailOp.tail.text, "selectedS tail op");
    const wrOp = await api("POST", `/sessions/${op.id}/write`, selTok, { data: "ECHO selected-wrote-op", mode: "line", waitFor: { pattern: "ECHO\\[selected-wrote-op\\]" }, timeoutMs: 8000 });
    assertEq(wrOp.status, 200, `selectedS write op status: ${redact(wrOp.text.slice(0, 200))}`);
    assertEq(wrOp.json.matched?.kind, "pattern", "selectedS write op matched");
    assert(wrOp.json.chunks.some((c) => c.dir === "out" && c.text.includes("ECHO[selected-wrote-op]")), "selectedS write op output");
    const sigOp = await api("POST", `/sessions/${op.id}/signal`, selTok, { kind: "int" });
    assertEq(sigOp.status, 200, "selectedS signal op allowed (shared)");
    assertEq(sigOp.json.ok, true, "selectedS signal ok");
    const patchName = await api("PATCH", `/sessions/${op.id}`, selTok, { name: "op-renamed-by-selected" });
    assertEq(patchName.status, 200, "selectedS can rename visible session (non-owner, agent role allowed)");
    assertEq(patchName.json.name, "op-renamed-by-selected", "name changed");
    await mustApi("PATCH", `/sessions/${op.id}`, selTok, { name: "op-owned" }, 200);
    await waitLogContains(op.id, "selected-wrote-op");
    const logOp = await mustApi("GET", `/sessions/${op.id}/log?grep=${encodeURIComponent("selected-wrote-op")}`, selTok, undefined, 200);
    assert(logOp.chunks.length > 0, "selectedS reads op journal");
    const expOp = await api("GET", `/sessions/${op.id}/export`, selTok);
    assertEq(expOp.status, 200, "selectedS export op status");
    const expText = expOp.text;
    assert(expText.includes("READY") && expText.includes("ECHO[selected-wrote-op]"), "selectedS export content");
    const claim = await api("POST", `/sessions/${op.id}/lease/claim`, selTok, {});
    assertEq(claim.status, 200, "selectedS lease claim visible");
    assertEq(claim.json.lease?.owner, `agent:${sel.id}`, "selectedS lease owner");
    assertEq((await api("GET", `/sessions/${op.id}/lease`, selTok)).status, 200, "selectedS lease status");
    assertEq((await api("POST", `/sessions/${op.id}/lease/release`, selTok, {})).json.released, true, "selectedS lease release");
    // 范围外 S_stdio：全部 403 SESSION_OUT_OF_SCOPE（agent 凭据 GET mcp 仍优先 FORBIDDEN）
    for (const [m, p, b, code] of [
      ["GET", `/sessions/${stdio.id}`, undefined, "SESSION_OUT_OF_SCOPE"],
      ["POST", `/sessions/${stdio.id}/read`, { cursor: 0, timeout: 50 }, "SESSION_OUT_OF_SCOPE"],
      ["GET", `/sessions/${stdio.id}/read?tailLines=2`, undefined, "SESSION_OUT_OF_SCOPE"],
      ["POST", `/sessions/${stdio.id}/write`, { data: "ECHO selected-hack" }, "SESSION_OUT_OF_SCOPE"],
      ["POST", `/sessions/${stdio.id}/signal`, { kind: "int" }, "SESSION_OUT_OF_SCOPE"],
      ["PATCH", `/sessions/${stdio.id}`, { name: "x" }, "SESSION_OUT_OF_SCOPE"],
      ["DELETE", `/sessions/${stdio.id}`, undefined, "SESSION_OUT_OF_SCOPE"],
      ["POST", `/sessions/${stdio.id}/reconnect`, undefined, "SESSION_OUT_OF_SCOPE"],
      ["GET", `/sessions/${stdio.id}/log`, undefined, "SESSION_OUT_OF_SCOPE"],
      ["GET", `/sessions/${stdio.id}/export`, undefined, "SESSION_OUT_OF_SCOPE"],
      ["GET", `/sessions/${stdio.id}/lease`, undefined, "SESSION_OUT_OF_SCOPE"],
      ["POST", `/sessions/${stdio.id}/lease/claim`, {}, "SESSION_OUT_OF_SCOPE"],
      ["GET", `/sessions/${stdio.id}/mcp`, undefined, "FORBIDDEN"],
    ]) await expectErr(m, p, selTok, b, 403, code, "selectedS");
    await expectErr("GET", `/sessions/${ctx.sessions.ownedA3.id}`, selTok, undefined, 403, "SESSION_OUT_OF_SCOPE", "selectedS");
    // 可见但非自有 → 删除 FORBIDDEN（scope 通过后删除权限拒绝）
    const delOp = await expectErr("DELETE", `/sessions/${op.id}`, selTok, undefined, 403, "FORBIDDEN", "selectedS");
    assertEq(delOp.json.code, "FORBIDDEN", "selectedS cannot delete operator-created opSession");
    assertEq((await api("GET", `/sessions/${op.id}`, opTok)).status, 200, "opSession still exists");
    // 自建会话自动可见，无需列入 sessionIds；关闭后仍可读自己的日志（ownerOf 历史）
    const own = await mustApi("POST", "/sessions", selTok, driverBody("selectedOwn", { name: "selected-own" }), 201);
    assertEq([own.createdByActor, own.createdByConnectionId], [`agent:${sel.id}`, sel.id], "selectedS own session ownership");
    await waitTailContains(own.id, opTok, "READY");
    list = await mustApi("GET", "/sessions", selTok, undefined, 200);
    assertEq(idsOf(list), [op.id, own.id].sort(), "selectedS sees own-created auto plus selected opSession");
    assertEq((await api("GET", `/sessions/${own.id}`, selTok)).status, 200, "selectedS GET own session visible");
    assert((await mustApi("GET", `/sessions/${own.id}/log`, selTok, undefined, 200)).chunks.length > 0, "selectedS reads own log");
    await mustApi("DELETE", `/sessions/${own.id}`, selTok, undefined, 200);
    assertEq((await api("GET", `/sessions/${own.id}`, selTok)).status, 404, "own deleted");
    assert((await mustApi("GET", `/sessions/${own.id}/log`, selTok, undefined, 200)).chunks.length > 0, "selectedS still reads own deleted journal via ownerOf");
    await expectErr("GET", `/sessions/${own.id}/lease`, selTok, undefined, 404, "SESSION_NOT_FOUND", "selectedS own deleted");
    // 修改 sessionIds 立即生效；移除后立即失效
    await mustApi("PATCH", `/agents/${sel.id}`, opTok, { sessionIds: [op.id, stdio.id] }, 200);
    assertEq((await api("GET", `/sessions/${stdio.id}`, selTok)).status, 200, "after PATCH selected includes stdio → GET 200");
    assert((await mustApi("GET", `/sessions/${stdio.id}/log`, selTok, undefined, 200)).chunks.length > 0, "after PATCH selected can read stdio journal");
    await expectErr("DELETE", `/sessions/${stdio.id}`, selTok, undefined, 403, "FORBIDDEN", "selectedS on newly visible stdio (not owner)");
    await mustApi("PATCH", `/agents/${sel.id}`, opTok, { sessionIds: [op.id] }, 200);
    await expectErr("GET", `/sessions/${stdio.id}`, selTok, undefined, 403, "SESSION_OUT_OF_SCOPE", "selectedS after removing stdio from sessionIds");
    await expectErr("GET", `/sessions/${stdio.id}/log`, selTok, undefined, 403, "SESSION_OUT_OF_SCOPE", "selectedS log after removal");
    // 事件只包含可见会话
    const evs = await mustApi("GET", "/events?since=0", selTok, undefined, 200);
    const visible = new Set([op.id, own.id]);
    assert(evs.events.length > 0, "selectedS sees events of visible sessions");
    for (const e of evs.events) assert(visible.has(e.sessionId), `selectedS must not see event for hidden session ${e.sessionId}`);
    ctx.sessions.selectedOwnDeleted = own.id;
    return { selectedId: sel.id, initialVisible: [op.id], allowedOnOp: ["GET","read","tail","write","signal","rename","lease claim/status/release","log grep","export"], outOfScopeDenied: 13, deleteNonOwned: { status: 403, code: "FORBIDDEN" }, ownAutoVisible: own.id, logAfterOwnDelete: true, liveSessionIdsPatch: true, eventsScoped: evs.events.length };
  });

  await test("F5", "删除权限与兼容：all-agent 不能删非自有；静态 agent 可读写任意但只能删 createdBy=agent；operator 可删任意；旧 MCP 弹窗保留且拒绝 AgentConnection", async () => {
    const httpTok = ctx.tokens.httpAll, stdioTok = ctx.tokens.stdioAll;
    for (const [label, tok, target, code] of [
      ["httpAll delete stdio-owned", httpTok, stdio.id, "FORBIDDEN"],
      ["httpAll delete operator-owned opSession", httpTok, op.id, "FORBIDDEN"],
      ["stdioAll delete http-owned session", stdioTok, http.id, "FORBIDDEN"],
      ["httpAll delete operator-owned eventTarget", httpTok, eventTarget.id, "FORBIDDEN"],
    ]) await expectErr("DELETE", `/sessions/${target}`, tok, undefined, 403, code, label);
    for (const id of [op.id, stdio.id, http.id, eventTarget.id]) assertEq((await api("GET", `/sessions/${id}`, opTok)).status, 200, `session ${id} survives denied deletes`);
    // 静态 agent legacy
    const st = await api("POST", "/sessions", TOKENS.agent, driverBody("staticAgentOwn", { name: "static-agent-own" }));
    assertEq(st.status, 201, "static agent create session");
    assertEq([st.json.createdBy, st.json.createdByActor, st.json.createdByConnectionId], ["agent", "static:agent", null], "static agent createdBy legacy fields");
    assertEq((await api("GET", `/sessions/${stdio.id}`, TOKENS.agent)).status, 200, "static agent can GET any visible session");
    const legacyWr = await api("POST", `/sessions/${op.id}/write`, TOKENS.agent, { data: "ECHO static-agent-writes-op", mode: "line", waitFor: { pattern: "ECHO\\[static-agent-writes-op\\]" }, timeoutMs: 8000 });
    assertEq(legacyWr.status, 200, `static agent can write operator-created session (legacy): ${redact(legacyWr.text.slice(0, 160))}`);
    await expectErr("DELETE", `/sessions/${op.id}`, TOKENS.agent, undefined, 403, "FORBIDDEN", "static agent delete operator session");
    assertEq((await api("GET", `/sessions/${st.json.id}`, TOKENS.agent)).status, 200, "static agent own session exists");
    await mustApi("DELETE", `/sessions/${st.json.id}`, TOKENS.agent, undefined, 200);
    // 静态 operator 可删除任意；旧会话 MCP 弹窗兼容
    const legacyS = await mustApi("POST", "/sessions", opTok, driverBody("legacyPopup", { name: "legacy-popup" }), 201);
    await waitTailContains(legacyS.id, opTok, "READY");
    const mcpInfo = await mustApi("GET", `/sessions/${legacyS.id}/mcp`, opTok, undefined, 200);
    for (const k of ["url", "command", "args", "config", "local", "lan", "session", "label", "role", "permission", "configured", "permissions"]) assert(k in mcpInfo, `legacy mcp info has ${k}`);
    assertEq(mcpInfo.command, process.execPath, "legacy mcp command");
    assertEq(mcpInfo.config.mcpServers[`ttyhub-${legacyS.id}`].command, process.execPath, "legacy config mcpServers command");
    assert(mcpInfo.args[0].endsWith("index.js") && mcpInfo.args[1] === "mcp" && mcpInfo.args[2] === "--url", "legacy args shape: [entry, mcp, --url, ...]");
    assert(mcpInfo.args.includes("--session") && mcpInfo.args.includes(legacyS.id) && mcpInfo.args.includes("--token"), "legacy args include session+token");
    assertEq(mcpInfo.local.available, true, "legacy local available");
    assertEq(mcpInfo.url, `http://127.0.0.1:${brokerPort}`, "legacy url default points to isolated broker");
    assertEq(mcpInfo.role, "operator", "legacy role operator before configure");
    assertEq(mcpInfo.permissions, ["viewer", "agent", "operator"], "operator sees all permissions");
    const cfg = await api("PATCH", `/sessions/${legacyS.id}/mcp`, opTok, { role: "viewer" });
    assertEq(cfg.status, 200, "legacy PATCH mcp role viewer");
    assertEq([cfg.json.role, cfg.json.permission, cfg.json.configured], ["viewer", "viewer", true], "legacy PATCH result");
    const popupSessionToken = cfg.json.args[cfg.json.args.indexOf("--token") + 1];
    secret("legacySessionToken", popupSessionToken);
    assert(popupSessionToken !== TOKENS.operator, "session-specific token issued (not static operator token)");
    const popupWho = await mustApi("GET", "/whoami", popupSessionToken, undefined, 200);
    assertEq([popupWho.credentialKind, popupWho.role, popupWho.actor], ["session", "viewer", `session-mcp:${legacyS.id}`], "session-specific token identity");
    // AgentConnection（即使 operator 角色）访问会话 MCP 弹窗一律 403 FORBIDDEN
    for (const tok of [ctx.tokens.admin, ctx.tokens.stdioAll, ctx.tokens.viewerConn]) {
      await expectErr("GET", `/sessions/${legacyS.id}/mcp`, tok, undefined, 403, "FORBIDDEN", "AgentConnection legacy mcp GET");
      await expectErr("PATCH", `/sessions/${legacyS.id}/mcp`, tok, { role: "viewer" }, 403, "FORBIDDEN", "AgentConnection legacy mcp PATCH");
      await expectErr("PUT", `/sessions/${legacyS.id}/mcp`, tok, { role: "viewer" }, 403, "FORBIDDEN", "AgentConnection legacy mcp PUT");
    }
    assertEq((await api("GET", `/sessions/${legacyS.id}/mcp`, TOKENS.agent)).status, 200, "static agent legacy popup still allowed");
    // operator 删除任意会话（含 legacy 临时会话）
    await mustApi("DELETE", `/sessions/${legacyS.id}`, opTok, undefined, 200);
    return { deniedDeletes: 4, staticAgentLegacy: { createdBy: "agent", writeOperatorSession: 200, deleteOperatorSession: 403, deleteOwn: 200 }, operatorDeletesAny: true, legacyMcpPopup: { keys: Object.keys(mcpInfo), roleBefore: "operator", patchedRole: "viewer", sessionTokenKind: "session", agentConnectionBlocked: ["admin(operator)", "stdioAll(agent)", "viewerConn(viewer)"] } };
  });

  await test("F6", "viewer 只读矩阵：static viewer 与 viewer AgentConnection 可读会话/日志/导出/租约状态，所有写/管理/审计 403；viewer HTTP MCP 工具调用一致", async () => {
    const before = await mustApi("GET", `/sessions/${op.id}`, opTok, undefined, 200);
    for (const [label, tok] of [["static-viewer", TOKENS.viewer], ["viewer-conn", ctx.tokens.viewerConn]]) {
      const list = await mustApi("GET", "/sessions", tok, undefined, 200);
      assert(list.sessions.length >= 5 && list.sessions.some((s) => s.id === op.id), `${label} lists sessions`);
      assertEq((await mustApi("GET", `/sessions/${op.id}`, tok, undefined, 200)).id, op.id, `${label} GET session`);
      const rd = await mustApi("POST", `/sessions/${op.id}/read`, tok, { cursor: 0, timeout: 500 }, 200);
      assert(rd.chunks.length > 0, `${label} read ok`);
      assertEq((await mustApi("POST", `/sessions/${op.id}/read`, tok, { tailLines: 2 }, 200)).tail.lines, 2, `${label} tail ok`);
      assert((await mustApi("GET", `/sessions/${op.id}/log`, tok, undefined, 200)).chunks.length > 0, `${label} log ok`);
      assertEq((await api("GET", `/sessions/${op.id}/export`, tok)).status, 200, `${label} export ok`);
      assertEq((await mustApi("GET", `/sessions/${op.id}/lease`, tok, undefined, 200)).sessionId, op.id, `${label} lease status ok`);
      for (const [m, p, b] of [
        ["POST", "/sessions", driverBody("viewerTry", { name: "viewer-try" })],
        ["POST", `/sessions/${op.id}/write`, { data: "ECHO viewer-hack" }],
        ["POST", `/sessions/${op.id}/signal`, { kind: "int" }],
        ["PATCH", `/sessions/${op.id}`, { name: "viewer-rename" }],
        ["DELETE", `/sessions/${op.id}`, undefined],
        ["POST", `/sessions/${op.id}/reconnect`, undefined],
        ["POST", `/sessions/${op.id}/lease/claim`, {}],
        ["POST", `/sessions/${op.id}/lease/renew`, {}],
        ["POST", `/sessions/${op.id}/lease/release`, {}],
        ["POST", "/agents", { name: "viewer-made" }],
        ["DELETE", `/agents/${ctx.agents.httpAll.id}`, undefined],
        ["GET", "/agents", undefined],
        ["GET", "/audit", undefined],
      ]) await expectErr(m, p, tok, b, 403, "FORBIDDEN", label);
    }
    const after = await mustApi("GET", `/sessions/${op.id}`, opTok, undefined, 200);
    assertEq(after.next, before.next, "viewer denied writes left opSession next unchanged");
    assertEq(after.name, "op-owned", "viewer denied rename left name");
    // viewer HTTP MCP（SDK）
    const vc = ctx.viewerMcp.client;
    const vlist = await vc.listTools();
    assertEq(vlist.tools, ctx.httpTools, "viewer tools/list same 15 definitions");
    const ls = await mcpTool(vc, "list_sessions");
    assertEq(ls.isError, false, "viewer MCP list_sessions ok");
    assertEq(idsOf(ls.json), idsOf(await mustApi("GET", "/sessions", ctx.tokens.viewerConn, undefined, 200)), "viewer MCP list equals REST viewer list");
    const vread = await mcpTool(vc, "read_session", { id: op.id, cursor: 0, timeout: 500 });
    assertEq(vread.isError, false, "viewer MCP read ok");
    assert(vread.json.chunks.length > 0, "viewer MCP read returns chunks");
    assertEq((await mcpTool(vc, "read_session", { id: op.id, tailLines: 2 })).isError, false, "viewer MCP tail ok");
    assertEq((await mcpTool(vc, "lease_session", { id: op.id, action: "status" })).isError, false, "viewer MCP lease status ok");
    const vWait = await mcpTool(vc, "wait_events", { timeoutMs: 0 });
    assertEq(vWait.isError, false, "viewer MCP wait_events allowed"); assert(Array.isArray(vWait.json.events), "viewer events array");
    const vDenied = [
      ["write_session", { id: op.id, data: "ECHO viewer-mcp-hack" }, "FORBIDDEN"],
      ["signal_session", { id: op.id, kind: "int" }, "FORBIDDEN"],
      ["create_session", driverBody("viewerMcpTry", { name: "viewer-mcp-try" }), "FORBIDDEN"],
      ["rename_session", { id: op.id, name: "viewer-mcp-rename" }, "FORBIDDEN"],
      ["reconnect_session", { id: op.id }, "FORBIDDEN"],
      ["reconfigure_session", { id: op.id, writerPolicy: "human-only" }, "FORBIDDEN"],
      ["close_session", { id: op.id }, "FORBIDDEN"],
      ["lease_session", { id: op.id, action: "claim" }, "FORBIDDEN"],
      ["lease_session", { id: op.id, action: "release" }, "FORBIDDEN"],
    ];
    const deniedCodes = {};
    for (const [name, a, code] of vDenied) {
      const r = await mcpTool(vc, name, a);
      assertEq(r.isError, true, `viewer MCP ${name} isError`);
      assertEq(errorCodeOf(r), code, `viewer MCP ${name} code (${r.text})`);
      deniedCodes[name] = errorCodeOf(r);
    }
    const afterMcp = await mustApi("GET", `/sessions/${op.id}`, opTok, undefined, 200);
    assertEq([afterMcp.next, afterMcp.state, afterMcp.name], [before.next, "running", "op-owned"], "viewer MCP denied writes had no side effects");
    return { restCheckedTokens: ["static:viewer", "agent:viewer-conn"], readAllowed: ["list","get","read","tail","log","export","lease status"], deniedWritesAndAdmin: 13 * 2, viewerMcp: { listTools: EXPECTED_TOOLS.length, readOk: true, tailOk: true, leaseStatusOk: true, waitEventsOk: true, denied: deniedCodes }, nextUnchanged: true };
  });

  await test("F7", "已有 HTTP MCP 会话实时生效：PATCH role(agent→viewer→agent)、scope(owned→selected→all)、limits(4→1→2) 无需重新 initialize；token 不变", async () => {
    const created = await api("POST", "/agents", opTok, { name: "toggle-conn", role: "agent", scope: "owned", client: "generic", limits: { maxSessions: 4 } });
    assertEq(created.status, 201, "create toggle-conn");
    const tog = created.json.agent, tok = created.json.token;
    secret("toggleConn", tok); issuedTokens.set("toggleConn", tok);
    ctx.agents.toggle = tog; ctx.tokens.toggle = tok;
    const tc = await connectHttp(tok, "qa-toggle-conn");
    ctx.toggleClient = tc;
    const initSid = tc.transport.sessionId;
    const w0 = await mcpTool(tc.client, "whoami");
    assertEq([w0.json.actor, w0.json.role, w0.json.scope, w0.json.limits], [`agent:${tog.id}`, "agent", "owned", { maxSessions: 4 }], "initial identity");
    const own = await mcpTool(tc.client, "create_session", driverBody("toggleSession", { name: "toggle-own" }));
    assertEq(own.isError, false, "toggle creates own session");
    const ownId = own.json.id;
    ctx.sessions.toggleOwn = own.json;
    await waitTailContains(ownId, opTok, "READY");
    const ls0 = await mcpTool(tc.client, "list_sessions");
    assertEq(idsOf(ls0.json), [ownId], "owned scope sees only own session");
    // PATCH role → viewer
    const r1 = await mustApi("PATCH", `/agents/${tog.id}`, opTok, { role: "viewer" }, 200);
    assertEq(r1.agent.role, "viewer", "agent role now viewer");
    assert(r1.agent.updatedAt > tog.updatedAt, "updatedAt advanced");
    const w1 = await mcpTool(tc.client, "whoami");
    assertEq([w1.json.role, w1.json.capabilities.write, w1.json.capabilities.manageAgents], ["viewer", false, false], "same HTTP session sees viewer next call");
    const writeDenied = await mcpTool(tc.client, "write_session", { id: ownId, data: "ECHO toggle-write-denied" });
    assertEq(writeDenied.isError, true, "viewer via same HTTP session cannot write");
    assertEq(errorCodeOf(writeDenied), "FORBIDDEN", "write denied FORBIDDEN");
    const createDenied = await mcpTool(tc.client, "create_session", driverBody("toggleViewerTry", { name: "toggle-viewer-try" }));
    assertEq([createDenied.isError, errorCodeOf(createDenied)], [true, "FORBIDDEN"], "viewer via same session cannot create");
    assertEq((await mcpTool(tc.client, "list_sessions")).isError, false, "viewer still reads via same session");
    assertEq((await mcpTool(tc.client, "lease_session", { id: ownId, action: "claim" })).isError, true, "viewer lease claim denied");
    // PATCH role back → agent：同会话写成功
    await mustApi("PATCH", `/agents/${tog.id}`, opTok, { role: "agent" }, 200);
    const wrote = await mcpTool(tc.client, "write_session", { id: ownId, data: "ECHO toggle-back-to-agent", pattern: "ECHO\\[toggle-back-to-agent\\]", timeoutMs: 8000 });
    assertEq(wrote.isError, false, `same session write after revert to agent: ${wrote.text.slice(0, 160)}`);
    assert(wrote.json.chunks.some((c) => c.dir === "out" && c.text.includes("ECHO[toggle-back-to-agent]")), "write success after role revert");
    // scope → selected [op.id]：同一会话立即按新范围过滤
    await mustApi("PATCH", `/agents/${tog.id}`, opTok, { scope: "selected", sessionIds: [op.id] }, 200);
    const ls1 = await mcpTool(tc.client, "list_sessions");
    assertEq(idsOf(ls1.json), [op.id, ownId].sort(), "selected scope list = opSession + own auto-visible");
    assertEq((await mcpTool(tc.client, "read_session", { id: op.id, cursor: 0, timeout: 500 })).isError, false, "selected scope can read opSession via same session");
    const outScope = await mcpTool(tc.client, "read_session", { id: stdio.id, cursor: 0, timeout: 500 });
    assertEq([outScope.isError, errorCodeOf(outScope)], [true, "SESSION_OUT_OF_SCOPE"], "selected scope hides stdio session immediately");
    // scope → all
    await mustApi("PATCH", `/agents/${tog.id}`, opTok, { scope: "all" }, 200);
    const ls2 = await mcpTool(tc.client, "list_sessions");
    const allIds = idsOf(ls2.json);
    assert(allIds.includes(op.id) && allIds.includes(stdio.id) && allIds.includes(http.id) && allIds.includes(ownId), "all scope immediately sees everything");
    // limits → 1：已有 1 个活跃自建会话，再建被 429；调回 2 后可建
    await mustApi("PATCH", `/agents/${tog.id}`, opTok, { limits: { maxSessions: 1 } }, 200);
    const limitHit = await mcpTool(tc.client, "create_session", driverBody("toggleLimitHit", { name: "toggle-limit-hit" }));
    assertEq(limitHit.isError, true, "limit 1 create isError");
    assertEq(errorCodeOf(limitHit), "AGENT_LIMIT_REACHED", `limit code (${limitHit.text})`);
    await mustApi("PATCH", `/agents/${tog.id}`, opTok, { limits: { maxSessions: 2 } }, 200);
    const second = await mcpTool(tc.client, "create_session", driverBody("toggleSecond", { name: "toggle-second" }));
    assertEq(second.isError, false, `after raising limit to 2 create succeeds: ${second.text.slice(0, 150)}`);
    ctx.sessions.toggleSecond = second.json;
    // token 未轮换：原 token 仍有效；同 session id 未变
    assertEq((await mustApi("GET", "/whoami", tok, undefined, 200)).actor, `agent:${tog.id}`, "token unchanged by role/scope/limits PATCH");
    assertEq(tc.transport.sessionId, initSid, "same HTTP MCP session id throughout");
    const finalWho = await mcpTool(tc.client, "whoami");
    assertEq([finalWho.json.role, finalWho.json.scope, finalWho.json.limits], ["agent", "all", { maxSessions: 2 }], "final identity reflects PATCHes");
    return { actor: finalWho.json.actor, sessionIdStable: true, roleFlow: ["agent", "viewer", "agent"], scopeFlow: ["owned", "selected", "all"], limitsFlow: [4, 1, 2], deniedWhenViewer: ["write_session:FORBIDDEN", "create_session:FORBIDDEN", "lease claim denied"], selectedHidden: "SESSION_OUT_OF_SCOPE", limitHit: "AGENT_LIMIT_REACHED", tokenUnchanged: true };
  });
}

// ---------------------------------------------------------------------------
// G. 写协作：writerPolicy 三态、租约生命周期/过期/强制释放/写等待自动续租、并发写入完整性
// ---------------------------------------------------------------------------
async function groupG(ctx) {
  group("G. 写协作：shared / human-only / exclusive-lease，租约 claim/renew/release/force/过期/自动续租，并发写入完整性");
  const { stdio: stdioClient, http: httpClient, adminMcp: adminClient } = ctx;
  const opTok = TOKENS.operator;
  const stdioTok = ctx.tokens.stdioAll, httpTok = ctx.tokens.httpAll, adminTok = ctx.tokens.admin;
  const stdioActor = `agent:${ctx.agents.stdioAll.id}`, httpActor = `agent:${ctx.agents.httpAll.id}`, adminActor = `agent:${ctx.agents.admin.id}`;
  let S_excl, S_human, S_shared;
  async function expectWriteStatus(method, path, token, body, status, code, detail) {
    const r = await api(method, path, token, body);
    assertEq(r.status, status, `${method} ${path} (${code}) status body=${redact(r.text.slice(0, 260))}`);
    assertEq(r.json?.code, code, `${method} ${path} code`);
    if (detail !== undefined) assertEq(r.json?.detail, detail, `${method} ${path} detail`);
    return r;
  }
  async function leaseRest(sessionId) {
    return mustApi("GET", `/sessions/${sessionId}/lease`, opTok, undefined, 200);
  }
  async function leaseEvents(sessionId, kinds = "lease_claimed,lease_released") {
    return (await mustApi("GET", `/events?since=0&sessionId=${sessionId}&kinds=${kinds}`, opTok, undefined, 200)).events;
  }

  await test("G1", "共享策略保持兼容：shared 下 agent 无租约可写；PATCH writerPolicy 立即切换 human-only/shared 并影响下一请求", async () => {
    S_excl = await mustApi("POST", "/sessions", opTok, driverBody("excl", { name: "excl-session", writerPolicy: "exclusive-lease" }), 201);
    S_human = await mustApi("POST", "/sessions", opTok, driverBody("human", { name: "human-session", writerPolicy: "human-only" }), 201);
    S_shared = await mustApi("POST", "/sessions", opTok, driverBody("shared", { name: "shared-session" }), 201);
    ctx.sessions.excl = S_excl; ctx.sessions.human = S_human; ctx.sessions.shared = S_shared;
    assertEq([S_excl.writerPolicy, S_human.writerPolicy, S_shared.writerPolicy], ["exclusive-lease", "human-only", "shared"], "writerPolicy per session");
    for (const s of [S_excl, S_human, S_shared]) { assertEq(s.lease, null, "initial lease null"); await waitTailContains(s.id, opTok, "READY"); }
    // 非法 writerPolicy 创建/PATCH 400
    const badCreate = await api("POST", "/sessions", opTok, driverBody("badPolicy", { name: "bad-policy", writerPolicy: "nope" }));
    assertEq([badCreate.status, badCreate.json.code], [400, "BAD_REQUEST"], "invalid writerPolicy create rejected");
    const badPatch = await api("PATCH", `/sessions/${S_shared.id}`, opTok, { writerPolicy: "nope" });
    assertEq([badPatch.status, badPatch.json.code], [400, "BAD_REQUEST"], "invalid writerPolicy patch rejected");
    // shared：两个 agent 连接都无需租约直接写
    const w1 = await mcpTool(stdioClient.client, "write_session", { id: S_shared.id, data: "ECHO shared-stdio-ok", pattern: "ECHO\\[shared-stdio-ok\\]", timeoutMs: 8000 });
    assertEq(w1.isError, false, `shared stdio write: ${w1.text.slice(0, 160)}`);
    const w2 = await mcpTool(httpClient.client, "write_session", { id: S_shared.id, data: "ECHO shared-http-ok", pattern: "ECHO\\[shared-http-ok\\]", timeoutMs: 8000 });
    assertEq(w2.isError, false, "shared http write");
    assert(w1.json.chunks.some((c) => c.dir === "out" && c.text.includes("ECHO[shared-stdio-ok]")), "shared stdio output");
    assert(w2.json.chunks.some((c) => c.dir === "out" && c.text.includes("ECHO[shared-http-ok]")), "shared http output");
    assertEq((await leaseRest(S_shared.id)).lease, null, "shared writes create no lease");
    // 立即切到 human-only：下一请求 agent 写被拒
    const patched = await mustApi("PATCH", `/sessions/${S_shared.id}`, opTok, { writerPolicy: "human-only" }, 200);
    assertEq(patched.writerPolicy, "human-only", "PATCH writerPolicy immediate view");
    const before = await mustApi("GET", `/sessions/${S_shared.id}`, opTok, undefined, 200);
    const denied = await mcpTool(httpClient.client, "write_session", { id: S_shared.id, data: "ECHO shared-after-human-only" });
    assertEq([denied.isError, errorCodeOf(denied)], [true, "WRITER_POLICY_DENIED"], "after PATCH human-only agent write denied");
    const after = await mustApi("GET", `/sessions/${S_shared.id}`, opTok, undefined, 200);
    assertEq(after.next, before.next, "denied write left no chunks");
    const evs = await mustApi("GET", `/events?since=0&sessionId=${S_shared.id}&kinds=session_reconfigured`, opTok, undefined, 200);
    assert(evs.events.some((e) => e.data?.changes?.includes("writerPolicy") && e.data?.writerPolicy === "human-only"), "session_reconfigured event with writerPolicy");
    // 切回 shared 后下一请求成功
    await mustApi("PATCH", `/sessions/${S_shared.id}`, opTok, { writerPolicy: "shared" }, 200);
    const back = await mcpTool(httpClient.client, "write_session", { id: S_shared.id, data: "ECHO shared-restored", pattern: "ECHO\\[shared-restored\\]", timeoutMs: 8000 });
    assertEq(back.isError, false, "back to shared write succeeds");
    assert(back.json.chunks.some((c) => c.dir === "out" && c.text.includes("ECHO[shared-restored]")), "restored shared output");
    return { sessions: { excl: S_excl.id, human: S_human.id, shared: S_shared.id }, sharedWritesWithoutLease: ["stdioAll", "httpAll"], invalidPolicyRejected: 400, livePolicySwitch: ["shared", "human-only→WRITER_POLICY_DENIED", "shared→ok"], noLeaseCreatedBySharedWrites: true };
  });

  await test("G2", "human-only：agent 连接经 stdio/HTTP MCP 与 REST 的 write/signal 全部 403 WRITER_POLICY_DENIED 且无字节/无 next 变化；operator 静态与 operator 连接均豁免；非写工具仍可用", async () => {
    const id = S_human.id;
    const v0 = await mustApi("GET", `/sessions/${id}`, opTok, undefined, 200);
    const detail = { policy: "human-only", sessionId: id };
    // stdio MCP
    const a1 = await mcpTool(stdioClient.client, "write_session", { id, data: "ECHO human-stdio-hack" });
    assertEq([a1.isError, errorCodeOf(a1)], [true, "WRITER_POLICY_DENIED"], "stdio write denied human-only");
    const a2 = await mcpTool(stdioClient.client, "signal_session", { id, kind: "int" });
    assertEq([a2.isError, errorCodeOf(a2)], [true, "WRITER_POLICY_DENIED"], "stdio signal denied human-only");
    // HTTP MCP
    const b1 = await mcpTool(httpClient.client, "write_session", { id, data: "ECHO human-http-hack" });
    assertEq([b1.isError, errorCodeOf(b1)], [true, "WRITER_POLICY_DENIED"], "http write denied human-only");
    const b2 = await mcpTool(httpClient.client, "signal_session", { id, kind: "int" });
    assertEq([b2.isError, errorCodeOf(b2)], [true, "WRITER_POLICY_DENIED"], "http signal denied human-only");
    // 直接 REST（agent 连接）
    await expectWriteStatus("POST", `/sessions/${id}/write`, httpTok, { data: "ECHO human-rest-hack", mode: "raw" }, 403, "WRITER_POLICY_DENIED", detail);
    await expectWriteStatus("POST", `/sessions/${id}/signal`, httpTok, { kind: "break" }, 403, "WRITER_POLICY_DENIED", detail);
    await expectWriteStatus("POST", `/sessions/${id}/write`, stdioTok, { data: "ECHO human-rest-stdio-hack" }, 403, "WRITER_POLICY_DENIED", detail);
    const v1 = await mustApi("GET", `/sessions/${id}`, opTok, undefined, 200);
    assertEq(v1.next, v0.next, "denied human-only writes/signals leave next unchanged (no in chunk CR guard etc.)");
    const rawLog = await mustApi("GET", `/sessions/${id}/log?limit=10000`, opTok, undefined, 200);
    const joined = rawLog.chunks.map((c) => c.text ?? "").join("");
    assert(!joined.includes("human-stdio-hack") && !joined.includes("human-http-hack") && !joined.includes("human-rest-hack") && !joined.includes("human-rest-stdio-hack"), "denied payloads never reach journal");
    assert(!joined.includes("SIGNAL[int]") && !joined.includes("SIGNAL[break]"), "denied signals never reach driver");
    assert(!rawLog.chunks.some((c) => c.dir === "in" && c.source === "agent"), "no agent in chunk from denied writes");
    // operator 静态豁免：write + signal
    const opW = await api("POST", `/sessions/${id}/write`, opTok, { data: "ECHO operator-human-ok", mode: "line", waitFor: { pattern: "ECHO\\[operator-human-ok\\]" }, timeoutMs: 8000 });
    assertEq(opW.status, 200, `operator static write human-only: ${redact(opW.text.slice(0, 200))}`);
    assertEq(opW.json.matched?.kind, "pattern", "operator static write matched");
    assert(opW.json.chunks.some((c) => c.dir === "out" && c.text.includes("ECHO[operator-human-ok]")), "operator static output");
    const opS = await api("POST", `/sessions/${id}/signal`, opTok, { kind: "int" });
    assertEq([opS.status, opS.json.ok], [200, true], "operator static signal allowed");
    // operator 角色 AgentConnection 豁免
    const adminW = await api("POST", `/sessions/${id}/write`, adminTok, { data: "ECHO admin-human-ok", mode: "line", waitFor: { pattern: "ECHO\\[admin-human-ok\\]" }, timeoutMs: 8000 });
    assertEq(adminW.status, 200, `admin operator-role connection write human-only: ${redact(adminW.text.slice(0, 200))}`);
    assert(adminW.json.chunks.some((c) => c.dir === "out" && c.text.includes("ECHO[admin-human-ok]")), "admin operator-role output");
    const adminS = await api("POST", `/sessions/${id}/signal`, adminTok, { kind: "int" });
    assertEq([adminS.status, adminS.json.ok], [200, true], "admin operator-role signal allowed");
    // human-only 只限制写/信号：agent 仍可改名、管理租约等非写操作
    const rename = await mcpTool(httpClient.client, "rename_session", { id, name: "human-renamed" });
    assertEq(rename.isError, false, "human-only does not block rename");
    assertEq(rename.json.name, "human-renamed", "rename applied on human-only");
    const claimHuman = await mcpTool(httpClient.client, "lease_session", { id, action: "claim" });
    assertEq(claimHuman.isError, false, "lease claim on human-only allowed (policy only gates write/signal)");
    await mcpTool(httpClient.client, "lease_session", { id, action: "release" });
    return { deniedAgentAttempts: 9, deniedSideEffects: "next unchanged; journal has no payload/in chunk/SIGNAL", operatorStaticAllowed: true, operatorConnectionAllowed: true, renameAllowed: true, leaseManagementAllowed: true };
  });

  await test("G3", "WebSocket 写入共用写策略门禁：AgentConnection token 被 WS 拒绝(4401)；静态 agent 在 human-only 下 input 收到 WRITER_POLICY_DENIED 且无字节", async () => {
    const { WebSocket } = await import("ws");
    const id = S_human.id;
    function wsConnect(token, ua) {
      return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${brokerPort}/ws/sessions/${id}?token=${encodeURIComponent(token)}`, { headers: { "user-agent": ua } });
        const timer = setTimeout(() => reject(new Error("ws connect timeout")), 4000);
        ws.once("open", () => { clearTimeout(timer); resolve(ws); });
        ws.once("error", (err) => { clearTimeout(timer); reject(err); });
      });
    }
    // AgentConnection token（operator 角色 admin 也不例外）不是 legacy 凭据 → 4401
    const closed = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${brokerPort}/ws/sessions/${id}?token=${encodeURIComponent(ctx.tokens.httpAll)}`, { headers: { "user-agent": "qa-cli-agent" } });
      const timer = setTimeout(() => reject(new Error("ws agent token was not rejected (timeout)")), 4000);
      ws.on("close", (code, reason) => { clearTimeout(timer); resolve({ code, reason: String(reason) }); });
      ws.on("error", () => {});
    });
    assertEq(closed.code, 4401, "AgentConnection query token rejected by WS with 4401");
    // 静态 agent：human-only input → error 消息含 WRITER_POLICY_DENIED，无字节
    const before = await mustApi("GET", `/sessions/${id}`, opTok, undefined, 200);
    const ws = await wsConnect(TOKENS.agent, "qa-cli-static-agent");
    try {
      const messages = [];
      ws.on("message", (raw) => { try { messages.push(JSON.parse(raw.toString())); } catch {} });
      await waitFor(() => messages.some((m) => m.type === "init") ? true : null, { timeoutMs: 3000, description: "ws init message" });
      const init = messages.find((m) => m.type === "init");
      assertEq(init.role, "agent", "ws init role agent");
      ws.send(JSON.stringify({ type: "input", data: Buffer.from("ECHO ws-human-hack\r", "utf8").toString("base64") }));
      const errMsg = await waitFor(() => messages.find((m) => m.type === "error") ?? null, { timeoutMs: 3000, description: "ws policy error message" });
      assert(String(errMsg.message).includes("WRITER_POLICY_DENIED"), `ws error message includes WRITER_POLICY_DENIED: ${errMsg.message}`);
      await sleep(150);
      const after = await mustApi("GET", `/sessions/${id}`, opTok, undefined, 200);
      assertEq(after.next, before.next, "WS denied input wrote no chunks");
      const log = await mustApi("GET", `/sessions/${id}/log?limit=10000`, opTok, undefined, 200);
      assert(!log.chunks.map((c) => c.text ?? "").join("").includes("ws-human-hack"), "WS denied input absent from journal");
    } finally {
      try { ws.close(); } catch {}
    }
    return { agentConnectionWsCloseCode: 4401, staticAgentHumanOnlyWsError: "WRITER_POLICY_DENIED", wsDeniedNoSideEffects: true };
  });

  await test("G4", "exclusive-lease：无租约 agent write/signal →423 LEASE_REQUIRED；holder 成功；他人 →423 LEASE_HELD；renew 延长不重复事件；operator 豁免且不续租；admin force 释放后旧持有者失效且不复活", async () => {
    const id = S_excl.id;
    const detailReq = { sessionId: id, policy: "exclusive-lease" };
    const v0 = await mustApi("GET", `/sessions/${id}`, opTok, undefined, 200);
    // 无租约：MCP 两入口 + REST 两动作
    for (const [label, cl] of [["stdioAll", stdioClient.client], ["httpAll", httpClient.client]]) {
      const w = await mcpTool(cl, "write_session", { id, data: `ECHO excl-nolease-${label}` });
      assertEq([w.isError, errorCodeOf(w)], [true, "LEASE_REQUIRED"], `${label} no-lease write isError LEASE_REQUIRED`);
      const s = await mcpTool(cl, "signal_session", { id, kind: "int" });
      assertEq([s.isError, errorCodeOf(s)], [true, "LEASE_REQUIRED"], `${label} no-lease signal isError LEASE_REQUIRED`);
    }
    await expectWriteStatus("POST", `/sessions/${id}/write`, httpTok, { data: "ECHO excl-rest-nolease" }, 423, "LEASE_REQUIRED", detailReq);
    await expectWriteStatus("POST", `/sessions/${id}/signal`, httpTok, { kind: "int" }, 423, "LEASE_REQUIRED", detailReq);
    const vNoLease = await mustApi("GET", `/sessions/${id}`, opTok, undefined, 200);
    assertEq(vNoLease.next, v0.next, "all no-lease attempts had no side effects");
    // stdioAll claim 默认 TTL 30000
    const claim = await mcpTool(stdioClient.client, "lease_session", { id, action: "claim" });
    assertEq(claim.isError, false, `claim failed: ${claim.text}`);
    const lease1 = claim.json.lease;
    assertEq([claim.json.sessionId, claim.json.writerPolicy, lease1.owner, lease1.role, lease1.ttlMs], [id, "exclusive-lease", stdioActor, "agent", 30000], "claim result");
    assert(lease1.expiresAt - lease1.claimedAt === 30000, "default TTL 30000");
    assertEq(claim.json, await leaseRest(id), "MCP claim response equals REST lease status shape");
    let ev = await leaseEvents(id);
    assertEq(ev.filter((e) => e.type === "lease_claimed").length, 1, "one lease_claimed event");
    assertEq(ev.find((e) => e.type === "lease_claimed").data, { owner: stdioActor, role: "agent", ttlMs: 30000, expiresAt: lease1.expiresAt }, "lease_claimed data");
    assertEq(ev.find((e) => e.type === "lease_claimed").actor, stdioActor, "lease_claimed actor");
    // holder 写/信号成功
    const hw = await mcpTool(stdioClient.client, "write_session", { id, data: "ECHO excl-holder-write", pattern: "ECHO\\[excl-holder-write\\]", timeoutMs: 8000 });
    assertEq(hw.isError, false, `holder write failed: ${hw.text.slice(0, 160)}`);
    assert(hw.json.chunks.some((c) => c.dir === "out" && c.text.includes("ECHO[excl-holder-write]")), "holder write output");
    const hs = await mcpTool(stdioClient.client, "signal_session", { id, kind: "int" });
    assertEq(hs.isError, false, "holder signal allowed");
    assertEq(hs.json.ok, true, "holder signal ok");
    await waitLogContains(id, "SIGNAL[int]");
    // 他人 httpAll 被拒 LEASE_HELD + detail
    const beforeOther = await mustApi("GET", `/sessions/${id}`, opTok, undefined, 200);
    const heldDetail = { holder: stdioActor, expiresAt: lease1.expiresAt };
    const ow = await mcpTool(httpClient.client, "write_session", { id, data: "ECHO excl-other-write" });
    assertEq([ow.isError, errorCodeOf(ow)], [true, "LEASE_HELD"], "other agent write isError LEASE_HELD");
    const os = await mcpTool(httpClient.client, "signal_session", { id, kind: "int" });
    assertEq([os.isError, errorCodeOf(os)], [true, "LEASE_HELD"], "other agent signal isError LEASE_HELD");
    await expectWriteStatus("POST", `/sessions/${id}/write`, httpTok, { data: "ECHO excl-other-rest" }, 423, "LEASE_HELD", heldDetail);
    await expectWriteStatus("POST", `/sessions/${id}/signal`, httpTok, { kind: "break" }, 423, "LEASE_HELD", heldDetail);
    const vOther = await mustApi("GET", `/sessions/${id}`, opTok, undefined, 200);
    assertEq(vOther.next, beforeOther.next, "other agent denied write/signal left no chunks");
    // 他人对租约的操作
    const oc = await mcpTool(httpClient.client, "lease_session", { id, action: "claim" });
    assertEq([oc.isError, errorCodeOf(oc)], [true, "LEASE_HELD"], "other claim → LEASE_HELD");
    const orn = await mcpTool(httpClient.client, "lease_session", { id, action: "renew" });
    assertEq([orn.isError, errorCodeOf(orn)], [true, "LEASE_HELD"], "other renew → LEASE_HELD");
    const orel = await mcpTool(httpClient.client, "lease_session", { id, action: "release" });
    assertEq([orel.isError, errorCodeOf(orel)], [true, "LEASE_HELD"], "other non-force release → LEASE_HELD");
    const oforce = await mcpTool(httpClient.client, "lease_session", { id, action: "release", force: true });
    assertEq([oforce.isError, errorCodeOf(oforce)], [true, "FORBIDDEN"], "non-operator force release → FORBIDDEN");
    await expectWriteStatus("POST", `/sessions/${id}/lease/release`, httpTok, { force: true }, 403, "FORBIDDEN");
    assertEq((await leaseRest(id)).lease.owner, stdioActor, "lease still owned by stdioAll after failed attempts");
    // holder renew：延长，claimedAt 不变，不重复 lease_claimed
    const renew = await mcpTool(stdioClient.client, "lease_session", { id, action: "renew", ttlMs: 30000 });
    assertEq(renew.isError, false, `holder renew failed: ${renew.text}`);
    assert(renew.json.lease.expiresAt > lease1.expiresAt, "renew extends expiresAt");
    assertEq([renew.json.lease.claimedAt, renew.json.lease.ttlMs, renew.json.lease.owner], [lease1.claimedAt, 30000, stdioActor], "renew keeps claimedAt/ttl/owner");
    ev = await leaseEvents(id);
    assertEq(ev.filter((e) => e.type === "lease_claimed").length, 1, "renew does not emit lease_claimed");
    assertEq(ev.filter((e) => e.type === "lease_released").length, 0, "no release event yet");
    const lease2 = renew.json.lease;
    // operator 静态/admin 连接豁免，且不续租、不释放他人租约
    const adminW = await api("POST", `/sessions/${id}/write`, adminTok, { data: "ECHO excl-admin-exempt", mode: "line", waitFor: { pattern: "ECHO\\[excl-admin-exempt\\]" }, timeoutMs: 8000 });
    assertEq(adminW.status, 200, `operator-role connection exempt write: ${redact(adminW.text.slice(0, 160))}`);
    assert(adminW.json.chunks.some((c) => c.dir === "out" && c.text.includes("ECHO[excl-admin-exempt]")), "admin exempt write output");
    assertEq((await leaseRest(id)).lease.expiresAt, lease2.expiresAt, "operator write does not renew agent lease");
    const adminS = await api("POST", `/sessions/${id}/signal`, adminTok, { kind: "int" });
    assertEq([adminS.status, adminS.json.ok], [200, true], "operator-role signal exempt");
    assertEq((await leaseRest(id)).lease.expiresAt, lease2.expiresAt, "operator signal does not renew agent lease");
    const opW = await api("POST", `/sessions/${id}/write`, opTok, { data: "ECHO excl-static-op-exempt", mode: "line", waitFor: { pattern: "ECHO\\[excl-static-op-exempt\\]" }, timeoutMs: 8000 });
    assertEq(opW.status, 200, "static operator exempt write");
    assertEq((await leaseRest(id)).lease.expiresAt, lease2.expiresAt, "static operator write does not renew lease");
    // admin MCP force release
    const force = await mcpTool(adminClient.client, "lease_session", { id, action: "release", force: true });
    assertEq(force.isError, false, `admin force release failed: ${force.text}`);
    assertEq([force.json.released, force.json.releasedOwner, force.json.lease, force.json.writerPolicy], [true, stdioActor, null, "exclusive-lease"], "force release result");
    assertEq((await leaseRest(id)).lease, null, "lease null after force");
    const afterForceW = await mcpTool(stdioClient.client, "write_session", { id, data: "ECHO excl-after-force" });
    assertEq([afterForceW.isError, errorCodeOf(afterForceW)], [true, "LEASE_REQUIRED"], "old holder write after force → LEASE_REQUIRED");
    const afterForceS = await mcpTool(stdioClient.client, "signal_session", { id, kind: "int" });
    assertEq([afterForceS.isError, errorCodeOf(afterForceS)], [true, "LEASE_REQUIRED"], "old holder signal after force → LEASE_REQUIRED");
    await sleep(1300);
    assertEq((await leaseRest(id)).lease, null, "lease not resurrected by stale renewal timer after force");
    ev = await leaseEvents(id);
    const releasedEvents = ev.filter((e) => e.type === "lease_released");
    assertEq(releasedEvents.length, 1, "exactly one lease_released");
    assertEq([releasedEvents[0].actor, releasedEvents[0].data], [adminActor, { owner: stdioActor, reason: "forced" }], "forced release event actor/data");
    return { id, noLease: { write: "LEASE_REQUIRED", signal: "LEASE_REQUIRED", detail: detailReq }, claim: { owner: lease1.owner, ttlMs: 30000, expiresAt: lease1.expiresAt }, holder: { writeOk: true, signalOk: true }, otherAgent: { write: "LEASE_HELD", signal: "LEASE_HELD", claim: "LEASE_HELD", renew: "LEASE_HELD", release: "LEASE_HELD", force: "FORBIDDEN", detail: heldDetail }, renewExtended: lease2.expiresAt > lease1.expiresAt, operatorExemptDoesNotRenew: true, forceRelease: { released: true, releasedOwner: stdioActor, event: releasedEvents[0].data }, oldHolderAfterForce: "LEASE_REQUIRED", staleTimerNoResurrect: true };
  });

  await test("G5", "exclusive-lease 过期/抢占/释放幂等/TTL 边界：TTL=5000 真实时钟过期后 lease null、他人可抢占；原持有者下次写 423 LEASE_HELD；release 幂等；renew 无租约 409 LEASE_NOT_HELD；非法 TTL 400", async () => {
    const id = S_excl.id;
    // 非法 TTL
    for (const ttl of [4999, 300001, 5000.5]) {
      const r = await mcpTool(httpClient.client, "lease_session", { id, action: "claim", ttlMs: ttl });
      assertEq(r.isError, true, `claim ttlMs=${ttl} isError`);
      assertEq(errorCodeOf(r), "BAD_REQUEST", `claim ttlMs=${ttl} BAD_REQUEST`);
      const rr = await api("POST", `/sessions/${id}/lease/claim`, httpTok, { ttlMs: ttl });
      assertEq([rr.status, rr.json.code], [400, "BAD_REQUEST"], `REST claim ttlMs=${ttl} 400`);
    }
    const noLeaseRenew = await mcpTool(httpClient.client, "lease_session", { id, action: "renew" });
    assertEq([noLeaseRenew.isError, errorCodeOf(noLeaseRenew)], [true, "LEASE_NOT_HELD"], "renew without lease → LEASE_NOT_HELD");
    const restNoLeaseRenew = await api("POST", `/sessions/${id}/lease/renew`, httpTok, {});
    assertEq([restNoLeaseRenew.status, restNoLeaseRenew.json.code], [409, "LEASE_NOT_HELD"], "REST renew without lease 409");
    const idleRelease = await mcpTool(httpClient.client, "lease_session", { id, action: "release" });
    assertEq(idleRelease.isError, false, "release idle is not error");
    assertEq([idleRelease.json.released, idleRelease.json.releasedOwner, idleRelease.json.lease], [false, null, null], "release idle idempotent false/null");
    // stdioAll 5000ms 租约
    const c1 = await mcpTool(stdioClient.client, "lease_session", { id, action: "claim", ttlMs: 5000 });
    assertEq(c1.isError, false, `claim ttl 5000: ${c1.text}`);
    assertEq([c1.json.lease.ttlMs, c1.json.lease.expiresAt - c1.json.lease.claimedAt, c1.json.lease.owner], [5000, 5000, stdioActor], "5000 TTL boundary");
    const beforeExpiry = await leaseRest(id);
    assert(beforeExpiry.lease && beforeExpiry.lease.owner === stdioActor, "lease active immediately after claim");
    // 他人当前被 LEASE_HELD
    const otherEarly = await mcpTool(httpClient.client, "lease_session", { id, action: "claim", ttlMs: 5000 });
    assertEq([otherEarly.isError, errorCodeOf(otherEarly)], [true, "LEASE_HELD"], "other cannot take active lease");
    const releaseEvBefore = (await leaseEvents(id)).filter((e) => e.type === "lease_released").length;
    // 真实时钟等待过期（lazy expiry）
    const waitMs = Math.max(0, c1.json.lease.expiresAt - Date.now()) + 350;
    await sleep(waitMs);
    assertEq((await leaseRest(id)).lease, null, "lease null after TTL expiry (lazy)");
    const evAfterExpiry = await leaseEvents(id);
    assertEq(evAfterExpiry.filter((e) => e.type === "lease_released").length, releaseEvBefore, "expiry emits no lease_released event");
    assertEq(evAfterExpiry.filter((e) => e.type === "lease_claimed").length, 2, "only two claims emitted (G4 + this claim; expired claim no release event)");
    // httpAll 抢占过期租约
    const c2 = await mcpTool(httpClient.client, "lease_session", { id, action: "claim", ttlMs: 300000 });
    assertEq(c2.isError, false, `claim after expiry failed: ${c2.text}`);
    assertEq([c2.json.lease.owner, c2.json.lease.ttlMs, c2.json.lease.expiresAt - c2.json.lease.claimedAt], [httpActor, 300000, 300000], "preempt expired at max TTL boundary");
    const oldW = await mcpTool(stdioClient.client, "write_session", { id, data: "ECHO excl-expired-owner-write" });
    assertEq([oldW.isError, errorCodeOf(oldW)], [true, "LEASE_HELD"], "old holder after preempt → LEASE_HELD");
    const newW = await mcpTool(httpClient.client, "write_session", { id, data: "ECHO excl-new-holder-write", pattern: "ECHO\\[excl-new-holder-write\\]", timeoutMs: 8000 });
    assertEq(newW.isError, false, `new holder write: ${newW.text.slice(0, 160)}`);
    assert(newW.json.chunks.some((c) => c.dir === "out" && c.text.includes("ECHO[excl-new-holder-write]")), "new holder output");
    // release
    const rel = await mcpTool(httpClient.client, "lease_session", { id, action: "release" });
    assertEq(rel.isError, false, "holder release ok");
    assertEq([rel.json.released, rel.json.releasedOwner, rel.json.lease], [true, httpActor, null], "holder release result");
    const rel2 = await mcpTool(httpClient.client, "lease_session", { id, action: "release" });
    assertEq(rel2.isError, false, "second release ok");
    assertEq([rel2.json.released, rel2.json.releasedOwner, rel2.json.lease], [false, null, null], "second release idempotent");
    const ev = await leaseEvents(id);
    const relEvents = ev.filter((e) => e.type === "lease_released");
    assertEq(relEvents.length, 2, "two lease_released events total (forced + released)");
    assertEq([relEvents[1].actor, relEvents[1].data], [httpActor, { owner: httpActor, reason: "released" }], "released event actor/data");
    const renewAfterRelease = await mcpTool(httpClient.client, "lease_session", { id, action: "renew" });
    assertEq([renewAfterRelease.isError, errorCodeOf(renewAfterRelease)], [true, "LEASE_NOT_HELD"], "renew after release → LEASE_NOT_HELD");
    return { ttlBoundaryMs: [5000, 300000], invalidTtlRejected: [4999, 300001, 5000.5], waitedMs: waitMs, expiredStatusNull: true, expiryEmitsNoRelease: true, preemptedByOther: httpActor, oldHolderAfterPreempt: "LEASE_HELD", newHolderWriteOk: true, releaseIdempotent: [true, false], renewAfterRelease: "LEASE_NOT_HELD", leaseEvents: { claimed: ev.filter((e) => e.type === "lease_claimed").length, released: relEvents.map((e) => e.data) } };
  });

  await test("G6", "写等待期间自动续租：TTL=5000 的持有者 write waitFor 等待 6.4s 仍成功，expiresAt 被延长；完成后不自动释放且续租定时器停止", async () => {
    const id = S_excl.id;
    const claim = await mcpTool(httpClient.client, "lease_session", { id, action: "claim", ttlMs: 5000 });
    assertEq(claim.isError, false, `claim for auto-renew failed: ${claim.text}`);
    const initial = claim.json.lease;
    assertEq([initial.owner, initial.ttlMs, initial.expiresAt - initial.claimedAt], [httpActor, 5000, 5000], "initial auto-renew lease");
    const t0 = Date.now();
    const wr = await mcpTool(httpClient.client, "write_session", { id, data: "SLEEP 6400 renew-auto", mode: "line", pattern: "WAKE\\[renew-auto\\]", timeoutMs: 12000 });
    const elapsed = Date.now() - t0;
    assertEq(wr.isError, false, `long waiting write failed: ${wr.text.slice(0, 300)}`);
    assertEq(wr.json.matched?.kind, "pattern", "long write matched WAKE marker");
    assertEq(wr.json.timedOut, false, "long write not timedOut");
    assert(wr.json.chunks.some((c) => c.dir === "out" && c.text.includes("WAKE[renew-auto]")), "long write output");
    assert(elapsed >= 6000, `write waited > TTL (elapsed=${elapsed})`);
    const s1 = await leaseRest(id);
    assert(s1.lease, "lease still active right after write completes (not auto-released)");
    assertEq([s1.lease.owner, s1.lease.ttlMs, s1.lease.claimedAt], [httpActor, 5000, initial.claimedAt], "lease identity/claimedAt unchanged");
    assert(s1.lease.expiresAt > initial.expiresAt, `expiresAt extended by renewal ticks (${initial.expiresAt} → ${s1.lease.expiresAt})`);
    assert(s1.lease.expiresAt - Date.now() > 2500, "lease still has meaningful remaining TTL after wait");
    // 等待超过一个续租节拍后：不应再被延长（定时器已清理），也未释放
    await sleep(1300);
    const s2 = await leaseRest(id);
    assert(s2.lease, "lease still active after completion + 1.3s (manual release required)");
    assertEq(s2.lease.expiresAt, s1.lease.expiresAt, "no renewal ticks after write finished (timer cleared)");
    const rel = await mcpTool(httpClient.client, "lease_session", { id, action: "release" });
    assertEq([rel.json.released, rel.json.releasedOwner], [true, httpActor], "manual release after auto-renewed write");
    return { ttlMs: 5000, waitedMs: elapsed, initialExpiresAt: initial.expiresAt, extendedExpiresAt: s1.lease.expiresAt, extendedByMs: s1.lease.expiresAt - initial.expiresAt, stillActiveAfterWrite: true, timerStopped: s2.lease.expiresAt === s1.lease.expiresAt, notAutoReleased: true, manualRelease: true };
  });

  await test("G7", "并发写入不丢字节/不损坏：stdio MCP + 两个 HTTP MCP 客户端向同一 shared 终端并发 45 次 REC 行，子进程收到恰好 45 条完整唯一记录", async () => {
    const id = S_shared.id;
    assertEq((await mustApi("GET", `/sessions/${id}`, opTok, undefined, 200)).writerPolicy, "shared", "S_shared restored to shared");
    const nonce = randomBytes(4).toString("hex");
    const writers = [
      { name: "stdioAll", client: stdioClient.client, count: 15 },
      { name: "httpAll", client: httpClient.client, count: 15 },
      { name: "admin", client: adminClient.client, count: 15 },
    ];
    const expected = [];
    const calls = [];
    for (const w of writers) {
      for (let i = 0; i < w.count; i++) {
        const payload = `C-${nonce}-${w.name}-${i}-${randomBytes(4).toString("hex")}`;
        expected.push(payload);
        calls.push({ writer: w.name, payload, p: mcpTool(w.client, "write_session", { id, data: `REC ${payload}`, mode: "line", timeoutMs: 8000 }) });
      }
    }
    const t0 = Date.now();
    const outs = await Promise.all(calls.map((c) => c.p));
    const elapsed = Date.now() - t0;
    let errCount = 0;
    for (let i = 0; i < outs.length; i++) {
      const r = outs[i];
      if (r.isError) { errCount += 1; assert(false, `concurrent write #${i} (${calls[i].writer}) failed: ${r.text}`); }
      assert(r.json && typeof r.json.written === "number" && r.json.written > 0, `write #${i} has written>0`);
    }
    assertEq(errCount, 0, "all 45 concurrent writes returned success");
    const recFile = path.join(STATE_DIR, "shared.rec");
    const lines = await waitFor(() => {
      if (!existsSync(recFile)) return null;
      const arr = readFileSync(recFile, "utf8").split("\n").filter((l) => l.length > 0);
      return arr.length >= expected.length ? arr : null;
    }, { timeoutMs: 15000, intervalMs: 100, description: "driver REC file to contain 45 complete lines" });
    // 再等 150ms 确认没有额外重复/分叉行
    await sleep(150);
    const allLines = readFileSync(recFile, "utf8").split("\n").filter((l) => l.length > 0);
    assertEq(allLines.length, 45, "child received exactly 45 lines (no loss, no duplication, no merged/split corruption)");
    assertEq(new Set(allLines).size, 45, "all 45 lines unique");
    assertEq([...allLines].sort(), [...expected].sort(), "received payload set equals sent payload set byte-for-byte");
    for (const l of allLines) assert(new RegExp(`^C-${nonce}-(stdioAll|httpAll|admin)-\\d+-[0-9a-f]{8}$`).test(l), `line format intact: ${l}`);
    for (const w of writers) assertEq(allLines.filter((l) => l.includes(`-${w.name}-`)).length, w.count, `${w.name} contributed 15 intact lines`);
    // 终端的 out/ring 也应包含所有行的 ECHO? 驱动对 REC 不回显；读取 REC 文件即字节到达子进程的证据。另查 journal 中 in chunk 聚合的输入源分别来自 agent/human。
    await waitLogContains(id, `C-${nonce}-stdioAll-0-`);
    const j = await mustApi("GET", `/sessions/${id}/log?limit=10000`, opTok, undefined, 200);
    const inChunks = j.chunks.filter((c) => c.dir === "in");
    const inJoined = inChunks.map((c) => c.text).join("");
    for (const payload of expected) assert(inJoined.includes(payload), `journal preserves payload ${payload}`);
    assert(inChunks.some((c) => c.source === "agent"), "http/stdio agent writes recorded source agent");
    assert(inChunks.some((c) => c.source === "human"), "admin operator-role write recorded source human");
    return { concurrentWrites: 45, clients: { stdioAll: 15, httpAllHttp: 15, adminOperatorHttp: 15 }, allSucceeded: true, elapsedMs: elapsed, recFileLines: allLines.length, uniqueLines: new Set(allLines).size, setEqualsSent: true, sample: allLines.slice(0, 3), journalInChunks: inChunks.length, journalPreservedAllPayloads: true };
  });
}

// ---------------------------------------------------------------------------
// H. 客户端接入模板：目录/占位/真实 token/格式解析/字段/复制粘贴可用/权限与保密
// ---------------------------------------------------------------------------
let PYTHON_BIN = null;
function findPython() {
  if (PYTHON_BIN) return PYTHON_BIN;
  const candidates = [
    process.env.QA_PYTHON,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "Python", "Python312", "python.exe") : null,
    path.join(os.homedir(), ".dsh", "dsh-runtimes", "dsh-primary-runtime", "dependencies", "python", "python.exe"),
    "python3",
    "python",
  ].filter(Boolean);
  for (const c of candidates) {
    const r = spawnSync(c, ["-c", "import tomllib; print('ok')"], { encoding: "utf8", windowsHide: true });
    if (r.status === 0 && String(r.stdout).includes("ok")) { PYTHON_BIN = c; return c; }
  }
  throw new Error("Python 3.11+ with tomllib not found (set QA_PYTHON) for TOML syntax validation");
}
function parseTomlStrict(text) {
  const py = findPython();
  const r = spawnSync(py, ["-c", "import sys,tomllib,json; print(json.dumps(tomllib.loads(sys.stdin.buffer.read().decode('utf-8'))))"], { input: text, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`TOML parse failed: ${String(r.stderr).slice(0, 500)}`);
  return JSON.parse(r.stdout);
}
function jsonHeaderNames(entry) {
  return Object.keys(entry ?? {}).sort();
}

async function groupH(ctx) {
  group("H. 客户端接入模板：6 targets × 适用 transports 解析/字段/占位与真实 token/复制粘贴实际连通/权限与保密");
  const opTok = TOKENS.operator;
  const httpToken = ctx.tokens.httpAll;
  const expectedHttpUrl = `${baseUrl}/mcp`;
  const expectedStdioArgs = [DIST_INDEX, "mcp", "--url", baseUrl, "--token", PLACEHOLDER];
  const targetsExpect = EXPECTED_TEMPLATE_TARGETS;
  const realTemplates = {};

  await test("H1", "GET /api/v1/mcp/templates 能力目录：任意有效身份可读；targets 顺序/transports/format/location/placeholder/envVar 与契约一致；无密钥、Cache-Control no-store", async () => {
    for (const [label, tok] of [["operator-static", opTok], ["agent-static", TOKENS.agent], ["viewer-static", TOKENS.viewer], ["stdioAll-agent-conn", ctx.tokens.stdioAll], ["viewerConn", ctx.tokens.viewerConn]]) {
      const res = await api("GET", "/mcp/templates", tok);
      assertEq(res.status, 200, `catalog ${label} status`);
      assertEq(res.json.targets, targetsExpect, `catalog ${label} targets exact`);
      assertEq(res.json.tokenPlaceholder, PLACEHOLDER, "placeholder constant");
      assertEq(res.json.tokenEnvVar, "TTYHUB_TOKEN", "env var default");
      assertEq(Object.keys(res.json).sort(), ["network", "targets", "tokenEnvVar", "tokenPlaceholder"], "catalog keys only");
      assert(res.json.network && typeof res.json.network.port === "number" && typeof res.json.network.lan === "object", "catalog network metadata present");
      assert(!/ttyhub_ag_[A-Za-z0-9_-]{8,}/.test(res.text), "catalog contains no real agent token");
      assert(!res.text.includes("tokenHash") && !res.text.includes("includeToken"), "catalog no secret fields");
      assertEq(res.headers.get("cache-control"), "no-store", "catalog Cache-Control no-store");
    }
    assertEq((await api("GET", "/mcp/templates", null)).status, 401, "catalog unauthenticated 401");
    return { targets: targetsExpect.map((t) => `${t.target}:${t.transports.join("+")}:${t.format}`), rolesChecked: 5, cacheControl: "no-store", noSecrets: true };
  });

  await test("H2", "占位渲染（operator 省略 transport → 全部适用变体共 10 个）：JSON.parse / YAML.parse / tomllib 严格解析通过，命令/参数/URL/服务器名/鉴权/env/notes 逐项核对", async () => {
    // target 缺失应 400
    const missingTarget = await api("POST", "/mcp/templates", opTok, {});
    assertEq([missingTarget.status, missingTarget.json.code], [400, "BAD_REQUEST"], "missing target 400");
    const out = {};
    for (const t of targetsExpect) {
      const res = await api("POST", "/mcp/templates", opTok, { target: t.target });
      assertEq(res.status, 200, `render ${t.target} status: ${redact(res.text.slice(0, 200))}`);
      assertEq(res.headers.get("cache-control"), "no-store", `${t.target} Cache-Control no-store`);
      assertEq(Object.keys(res.json), ["templates"], "response wrapper {templates}");
      const list = res.json.templates;
      assertEq(list.map((x) => x.transport), t.transports, `${t.target} variants order`);
      for (const tpl of list) {
        assertEq(tpl.target, t.target, "target echo");
        assertEq(tpl.format, t.format, "format");
        assertEq(tpl.location, t.location, "location");
        assertEq(tpl.includesToken, false, "placeholder includesToken false");
        assert(typeof tpl.content === "string" && tpl.content.endsWith("\n"), "content ends with newline");
        assert(Array.isArray(tpl.notes) && tpl.notes.length > 0, "notes present");
        assert(tpl.notes.some((n) => n.includes(PLACEHOLDER)), "notes mention placeholder usage");
        assert(!tpl.content.includes("ttyhub_ag_"), "placeholder template no real token");
        if (t.format === "json") {
          const parsed = JSON.parse(tpl.content);
          const entry = parsed.mcpServers?.ttyhub;
          assert(entry, `${t.target}/${tpl.transport} mcpServers.ttyhub exists`);
          if (tpl.transport === "stdio") {
            assertEq(entry.command, process.execPath, "stdio command default process.execPath");
            assertEq(entry.args, expectedStdioArgs, "stdio args exact order");
            const expectedKeys = t.target === "claude-code" ? ["args", "command", "type"] : ["args", "command"];
            assertEq(jsonHeaderNames(entry), expectedKeys, `${t.target}/stdio entry keys`);
            if (t.target === "claude-code") assertEq(entry.type, "stdio", "claude-code stdio type");
            assert(tpl.notes.some((n) => n.includes("Node") && n.includes("entry")), "stdio notes mention Node/entry path");
          } else {
            assertEq(entry.url, expectedHttpUrl, `${t.target}/http url`);
            assertEq(entry.headers, { Authorization: `Bearer ${PLACEHOLDER}` }, `${t.target}/http Authorization header`);
            const expectedKeys = t.target === "cursor" ? ["headers", "url"] : ["headers", "type", "url"];
            assertEq(jsonHeaderNames(entry), expectedKeys, `${t.target}/http entry keys`);
            if (t.target !== "cursor") assertEq(entry.type, "http", `${t.target}/http type`);
            assert(tpl.notes.some((n) => n.includes("/mcp") && n.includes("无需安装 CLI Server 或 Node")), "http notes mention /mcp + no local install");
            assert(tpl.notes.some((n) => n.includes("明文")), "http notes mention plaintext");
          }
          assertEq(tpl.env, undefined, "JSON variants no env");
        } else if (t.format === "yaml") {
          assertEq(tpl.transport, "stdio", "dsh only stdio");
          assert(tpl.content.startsWith("# ttyhub-mcp: begin\n# TTYHub MCP（stdio 桥接；需已运行 ttyhub serve）\n"), "dsh begin comment exact");
          assert(tpl.content.endsWith("# ttyhub-mcp: end\n"), "dsh end comment exact");
          const parsed = parseDshYaml(tpl.content);
          assert(Array.isArray(parsed) && parsed.length === 1, "DSH YAML is one insert document");
          const ins = parsed[0].insert;
          assert(Array.isArray(ins) && ins.length === 1, "insert list length 1");
          const item = ins[0];
          assertEq(Object.keys(item).sort(), ["config", "id", "name"], "DSH item keys");
          assertEq([item.id, item.name], ["ttyhub-mcp", "@deepseek-ai/dsh-mcp-client"], "DSH id/plugin name");
          assertEq(item.config, { serverName: "ttyhub", transport: "stdio", command: process.execPath, args: expectedStdioArgs, cwd: REPO, failOnStartupError: false }, "DSH config exact");
          assertEq(Object.keys(item.config).sort(), ["args", "command", "cwd", "failOnStartupError", "serverName", "transport"], "DSH config keys");
          assertEq(parsed, [{ insert: [{ id: "ttyhub-mcp", name: "@deepseek-ai/dsh-mcp-client", config: { serverName: "ttyhub", transport: "stdio", command: process.execPath, args: expectedStdioArgs, cwd: REPO, failOnStartupError: false } }] }], "DSH YAML semantics");
          assert(tpl.notes.some((n) => n.includes("cordis.patch.yml")), "DSH notes location");
          assert(tpl.notes.some((n) => n.includes("仅确认 stdio") && n.includes("不提供 HTTP")), "DSH notes no HTTP variant");
          assertEq(tpl.env, undefined, "DSH no env");
        } else {
          // TOML / codex
          if (tpl.transport === "stdio") {
            const parsed = parseTomlStrict(tpl.content);
            assertEq(Object.keys(parsed), ["mcp_servers"], "codex TOML top-level mcp_servers");
            assertEq(Object.keys(parsed.mcp_servers), ["ttyhub"], "codex server table name");
            assertEq(parsed.mcp_servers.ttyhub, { command: process.execPath, args: expectedStdioArgs }, "codex stdio table exact");
            assertEq(tpl.env, undefined, "codex stdio no env");
            assert(tpl.content.startsWith("[mcp_servers.ttyhub]\ncommand = "), "codex stdio table header/command");
          } else {
            const parsed = parseTomlStrict(tpl.content);
            assertEq(parsed, { mcp_servers: { ttyhub: { url: expectedHttpUrl, bearer_token_env_var: "TTYHUB_TOKEN" } } }, "codex http TOML exact");
            assertEq(tpl.env, { TTYHUB_TOKEN: PLACEHOLDER }, "codex http env placeholder");
            assert(!tpl.content.includes(PLACEHOLDER) && !tpl.content.includes("Bearer") && !tpl.content.includes("Authorization"), "codex http token not in TOML content");
            assert(tpl.notes.some((n) => n.includes("TTYHUB_TOKEN") && n.includes("PowerShell") && n.includes("bash")), "codex http notes env instructions");
            assert(tpl.notes.some((n) => n.includes("环境变量") && n.includes("不写入 TOML 主串")), "codex notes explain env not TOML");
            assert(tpl.notes.some((n) => n.includes("无需安装 CLI Server 或 Node")), "codex http notes remote no Node");
          }
        }
        out[`${t.target}/${tpl.transport}`] = tpl.content;
      }
    }
    assertEq(Object.keys(out).length, 10, "all 10 applicable variants rendered");
    ctx.templatePlaceholders = out;
    return { variants: Object.keys(out), formats: { json: "JSON.parse OK", yaml: "yaml parse OK", toml: `tomllib(${path.basename(findPython())}) OK` }, command: path.basename(process.execPath), entryEndsWithIndexJs: true, cwdIsRepo: true, placeholder: PLACEHOLDER, expectedHttpUrl };
  });

  await test("H3", "模板参数校验与不支持的组合：未知字段/目标/transport/恶意 URL/非法 tokenEnvVar/serverName/sessionId/http 组合 →400；includeToken:false 忽略 token 不回显", async () => {
    const ignored = "should-be-ignored-token-value-9f3a";
    const resIgnored = await api("POST", "/mcp/templates", opTok, { target: "generic", includeToken: false, token: ignored });
    assertEq(resIgnored.status, 200, "includeToken:false with token accepted");
    assert(!resIgnored.text.includes(ignored), "token ignored and not echoed when includeToken:false");
    assert(resIgnored.json.templates.every((t) => t.includesToken === false && !t.content.includes(ignored) && t.content.includes(PLACEHOLDER)), "templates contain placeholder only");
    const badCases = [
      [{ target: "generic", surprise: 1 }, "unknown field"],
      [{ target: "vscode" }, "unsupported target"],
      [{ target: "dsh", transport: "http" }, "dsh http unsupported"],
      [{ target: "claude-desktop", transport: "http" }, "claude-desktop http unsupported"],
      [{ target: "generic", transport: "sse" }, "invalid transport"],
      [{ target: "generic", url: "ftp://127.0.0.1:1234" }, "non-http url"],
      [{ target: "generic", url: "http://127.0.0.1:1234/path" }, "url with path"],
      [{ target: "generic", url: "http://user:pass@127.0.0.1:1234" }, "url with credentials"],
      [{ target: "generic", url: "http://127.0.0.1:1234/?x=1" }, "url with query"],
      [{ target: "generic", url: "not a url" }, "malformed url"],
      [{ target: "codex", transport: "http", tokenEnvVar: "1BAD" }, "invalid tokenEnvVar"],
      [{ target: "generic", serverName: "-bad" }, "invalid serverName"],
      [{ target: "generic", serverName: "x".repeat(33) }, "too long serverName"],
      [{ target: "cursor", transport: "http", sessionId: "abc123" }, "sessionId with explicit http"],
      [{ target: "generic", sessionId: "bad id!" }, "invalid sessionId"],
      [{ target: "generic", includeToken: "yes", token: "abc" }, "includeToken non-boolean"],
      [{ target: "generic", includeToken: true }, "includeToken true missing token"],
      [{ target: "generic", includeToken: true, token: "" }, "empty token"],
      [{ target: "generic", includeToken: true, token: "bad token with space" }, "token whitespace"],
      [{ target: "generic", includeToken: true, token: "line\nbreak" }, "token control char"],
      [{ target: "generic", includeToken: true, token: "x".repeat(513) }, "token >512"],
      [{ target: "generic", token: 123 }, "token non-string"],
    ];
    for (const [body, label] of badCases) {
      const r = await api("POST", "/mcp/templates", opTok, body);
      assertEq(r.status, 400, `${label} status (${redact(r.text.slice(0, 160))})`);
      assertEq(r.json.code, "BAD_REQUEST", `${label} code`);
      if (typeof body.token === "string" && body.token.length > 5) assert(!r.text.includes(body.token), `${label} error must not echo token`);
    }
    // 非 operator 的 includeToken:true →403 FORBIDDEN，错误不回显 token
    for (const [label, tok] of [["static-agent", TOKENS.agent], ["static-viewer", TOKENS.viewer], ["stdioAll-conn", ctx.tokens.stdioAll], ["viewerConn", ctx.tokens.viewerConn]]) {
      const secretTry = `ttyhub_ag_${randomBytes(16).toString("base64url")}`;
      secret("rejectedTemplateTry", secretTry);
      const r = await api("POST", "/mcp/templates", tok, { target: "generic", includeToken: true, token: secretTry });
      assertEq([r.status, r.json.code], [403, "FORBIDDEN"], `${label} includeToken:true forbidden`);
      assert(!r.text.includes(secretTry), `${label} error does not echo token`);
      // 占位模板对非 operator 仍可用
      const ok = await api("POST", "/mcp/templates", tok, { target: "cursor", transport: "http" });
      assertEq(ok.status, 200, `${label} placeholder template allowed`);
      assert(ok.json.templates[0].includesToken === false && ok.json.templates[0].content.includes(PLACEHOLDER), `${label} placeholder only`);
    }
    return { rejectedBadRequests: badCases.length, rejectedNonOperatorRealToken: 4, errorResponsesNeverEchoToken: true, includeTokenFalseIgnoresToken: true };
  });

  await test("H4", "sessionId 仅 stdio：只返回 stdio 变体且 args 在 --url 后插入 --session <id>；自定义 serverName/tokenEnvVar/url 尾斜杠归一；serverName 派生 DSH id / TOML 表名", async () => {
    const anySessionId = ctx.sessions.op.id;
    const expectedArgs = [DIST_INDEX, "mcp", "--url", baseUrl, "--session", anySessionId, "--token", PLACEHOLDER];
    const g = await mustApi("POST", "/mcp/templates", opTok, { target: "generic", sessionId: anySessionId }, 200);
    assertEq(g.templates.map((t) => t.transport), ["stdio"], "sessionId without transport → stdio only");
    const parsed = JSON.parse(g.templates[0].content);
    assertEq(parsed.mcpServers.ttyhub.args, expectedArgs, "stdio args with --session order");
    assert(g.templates[0].notes.some((n) => n.includes(`--session`) && n.includes(anySessionId)), "note explains session default");
    const hhttp = await api("POST", "/mcp/templates", opTok, { target: "claude-code", transport: "http", sessionId: anySessionId });
    assertEq([hhttp.status, hhttp.json.code], [400, "BAD_REQUEST"], "explicit HTTP transport + sessionId rejected");
    const both = await mustApi("POST", "/mcp/templates", opTok, { target: "claude-code" }, 200);
    assertEq(both.templates.map((t) => t.transport), ["stdio", "http"], "without sessionId both variants returned");
    assert(!JSON.stringify(both.templates.find((t) => t.transport === "http")).includes("--session"), "HTTP variant has no --session");
    const dsh = await mustApi("POST", "/mcp/templates", opTok, { target: "dsh", serverName: "ttyhub-alt", sessionId: anySessionId, url: `${baseUrl}/`, command: "C:\\Tools\\node.exe", entry: "C:\\Tools\\cli\\dist\\index.js", cwd: "C:\\Tools\\cli" }, 200);
    const dshTpl = dsh.templates[0];
    assert(dshTpl.content.startsWith("# ttyhub-mcp-ttyhub-alt: begin\n") && dshTpl.content.endsWith("# ttyhub-mcp-ttyhub-alt: end\n"), "DSH id follows serverName");
    const dy = parseDshYaml(dshTpl.content);
    assertEq(dy[0].insert[0].id, "ttyhub-mcp-ttyhub-alt", "DSH custom id");
    assertEq(dy[0].insert[0].config, { serverName: "ttyhub-alt", transport: "stdio", command: "C:\\Tools\\node.exe", args: ["C:\\Tools\\cli\\dist\\index.js", "mcp", "--url", baseUrl, "--session", anySessionId, "--token", PLACEHOLDER], cwd: "C:\\Tools\\cli", failOnStartupError: false }, "DSH custom command/entry/cwd/session args (Windows backslash escaped)");
    assert(dshTpl.content.includes('"C:\\\\Tools\\\\node.exe"') && dshTpl.content.includes('"C:\\\\Tools\\\\cli\\\\dist\\\\index.js"'), "YAML scalar uses JSON escaping for backslashes");
    const cx = await mustApi("POST", "/mcp/templates", opTok, { target: "codex", transport: "http", tokenEnvVar: "MY_TTY_TOKEN", url: `${baseUrl}/`, serverName: "my_srv", includeToken: false, token: "ignored" }, 200);
    assertEq(parseTomlStrict(cx.templates[0].content), { mcp_servers: { my_srv: { url: expectedHttpUrl, bearer_token_env_var: "MY_TTY_TOKEN" } } }, "codex custom env var/table/url normalized");
    assertEq(cx.templates[0].env, { MY_TTY_TOKEN: PLACEHOLDER }, "codex custom env key");
    assert(!cx.templates[0].content.includes("TTYHUB_TOKEN") && !cx.templates[0].env.TTYHUB_TOKEN, "default env var not mixed in");
    assert(!cx.templates[0].content.includes("ignored"), "ignored token not in codex content");
    const cxStdio = await mustApi("POST", "/mcp/templates", opTok, { target: "codex", serverName: "my_srv" }, 200);
    assert(cxStdio.templates[0].content.startsWith("[mcp_servers.my_srv]\n"), "codex stdio table uses serverName");
    const gen = await mustApi("POST", "/mcp/templates", opTok, { target: "generic", serverName: "custom-1", url: `${baseUrl}/`, command: "node-custom", entry: "entry-custom.js", cwd: "/tmp/custom" }, 200);
    const gstd = JSON.parse(gen.templates.find((t) => t.transport === "stdio").content);
    assertEq(gstd.mcpServers["custom-1"], { command: "node-custom", args: ["entry-custom.js", "mcp", "--url", baseUrl, "--token", PLACEHOLDER] }, "generic custom fields + normalized url");
    const ghttp = JSON.parse(gen.templates.find((t) => t.transport === "http").content);
    assertEq(ghttp.mcpServers["custom-1"].url, expectedHttpUrl, "generic custom HTTP url normalized");
    return { sessionIdStdioArgs: expectedArgs, sessionIdOnlyStdio: true, dshCustomId: "ttyhub-mcp-ttyhub-alt", windowsEscaping: "JSON-stringified YAML scalars", codexCustomEnvVar: "MY_TTY_TOKEN", codexTable: "my_srv", urlTrailingSlashNormalized: true, customCommandEntryCwd: true };
  });

  await test("H5", "真实 token 模板（仅实时 operator：静态 OP 与 operator 角色 AgentConnection admin）：10 变体 includesToken/env 正确，token 只出现在约定位置；no-store；审计/日志无明文", async () => {
    const auditBeforeSize = existsSync(auditFile) ? statSync(auditFile).size : 0;
    for (const [whoLabel, whoTok] of [["static-operator", opTok], ["operator-agent-connection-admin", ctx.tokens.admin]]) {
      for (const t of targetsExpect) {
        const res = await api("POST", "/mcp/templates", whoTok, { target: t.target, includeToken: true, token: httpToken });
        assertEq(res.status, 200, `${whoLabel} real-token ${t.target} status: ${redact(res.text.slice(0, 200))}`);
        assertEq(res.headers.get("cache-control"), "no-store", `${whoLabel} ${t.target} no-store`);
        const list = res.json.templates;
        assertEq(list.map((x) => x.transport), t.transports, "variants order");
        for (const tpl of list) {
          assertEq(tpl.includesToken, true, "includesToken true");
          assert(tpl.content.includes(httpToken) || (tpl.env && Object.values(tpl.env).includes(httpToken)), `${tpl.target}/${tpl.transport} carries real token somewhere (${whoLabel}; keys=${Object.keys(tpl).join(",")}; envKeys=${tpl.env ? Object.keys(tpl.env).join(",") : "none"}; envValHashes=${tpl.env ? Object.values(tpl.env).map((v) => sha256(String(v)).slice(0, 8)).join(",") : "none"}; tokenHash=${sha256(httpToken).slice(0, 8)}; contentLen=${tpl.content.length})`);
          if (tpl.target === "codex" && tpl.transport === "http") {
            assertEq(tpl.env, { TTYHUB_TOKEN: httpToken }, "codex http env real token");
            assert(!tpl.content.includes(httpToken), "codex http TOML content never contains real token");
            assert(!tpl.content.includes("Bearer"), "codex http no bearer literal in TOML");
            assert(tpl.notes.some((n) => n.includes("真实 token") && (n.includes("不要提交") || n.includes("妥善保管"))), "real-token secret warning note");
          } else {
            const countToken = tpl.content.split(httpToken).length - 1;
            if (tpl.transport === "stdio") {
              assertEq(countToken, 1, `${tpl.target}/stdio token appears once (args --token)`);
              assert(tpl.content.includes(`"--token"`) || tpl.content.includes("--token"), "stdio token position --token");
            } else {
              assertEq(countToken, 1, `${tpl.target}/http token appears once (Authorization header)`);
              assert(tpl.content.includes(`Bearer ${httpToken}`), `${tpl.target}/http uses Bearer token header`);
            }
            assertEq(tpl.env, undefined, "non-codex-http no env");
          }
        }
        if (whoLabel === "static-operator") realTemplates[t.target] = list;
      }
    }
    ctx.templateReal = realTemplates;
    // 占位与真实模板只在 token 位置不同（结构一致）：抽查 codex/http env 结构、generic/http headers
    const curlReal = JSON.parse(realTemplates.cursor.find((t) => t.transport === "http").content);
    assertEq(curlReal.mcpServers.ttyhub, { url: expectedHttpUrl, headers: { Authorization: `Bearer ${httpToken}` } }, "cursor/http real token only in Authorization");
    const codexReal = parseTomlStrict(realTemplates.codex.find((t) => t.transport === "http").content);
    assertEq(codexReal, { mcp_servers: { ttyhub: { url: expectedHttpUrl, bearer_token_env_var: "TTYHUB_TOKEN" } } }, "codex/http real template structure same as placeholder");
    const dshReal = parseDshYaml(realTemplates.dsh[0].content);
    assertEq(dshReal[0].insert[0].config.args.at(-1), httpToken, "DSH real token at --token last arg");
    // 保密：模板请求/响应不进审计文件、broker stdout/stderr、agents.json
    const auditText = existsSync(auditFile) ? readFileSync(auditFile, "utf8") : "";
    assert(!auditText.includes(httpToken), "audit.jsonl contains no real token from templates");
    assert(!auditText.includes("mcp/templates"), "audit.jsonl has no template request records");
    for (const logInfo of brokerLogs) for (const p of [logInfo.stdout, logInfo.stderr]) {
      const t = existsSync(p) ? readFileSync(p, "utf8") : "";
      assert(!t.includes(httpToken), `broker log ${path.basename(p)} contains no real token`);
    }
    assert(!readFileSync(agentsFile, "utf8").includes(httpToken), "agents.json no real token");
    void auditBeforeSize;
    return { variantsPerOperator: 10, operators: ["static:operator", "agent:admin(op role)"], includesToken: true, codexHttp: { envHasRealToken: true, tomlHasToken: false }, realTokenPositions: { stdio: "--token arg (count=1)", http: "Authorization: Bearer (count=1)" }, cacheControl: "no-store", auditAndLogsClean: true };
  });

  await test("H6", "复制粘贴可用性：生成的真实 token generic/stdio 模板由官方 StdioClientTransport 原样启动连通；生成的 codex/http 与 cursor/http 模板解析后经官方 StreamableHTTPClientTransport 连通并 whoami 正确", async () => {
    const results = {};
    // 1) generic/stdio 模板 → 原样 command/args 启动
    const genStdio = JSON.parse(realTemplates.generic.find((t) => t.transport === "stdio").content).mcpServers.ttyhub;
    {
      const transport = new StdioClientTransport({ command: genStdio.command, args: genStdio.args, cwd: REPO, env: { ...process.env }, stderr: "pipe" });
      const client = new Client({ name: "qa-template-stdio", version: "1.0.0" });
      try {
        await client.connect(transport);
        assertEq(client.getInstructions(), EXPECTED_INSTRUCTIONS, "template stdio launches real stdio MCP");
        const who = await mcpTool(client, "whoami");
        assertEq(who.isError, false, "template stdio whoami ok");
        assertEq([who.json.actor, who.json.connectionId, who.json.client], [`agent:${ctx.agents.httpAll.id}`, ctx.agents.httpAll.id, "cursor"], "template stdio token maps to httpAll connection");
        results.genericStdio = { launched: true, actor: who.json.actor, toolCount: (await client.listTools()).tools.length };
      } finally { try { await client.close(); } catch {} }
    }
    // 2) codex/http 模板：解析 TOML 得 url + bearer_token_env_var；从 env 取值设置 Authorization
    const codexRealTpl = realTemplates.codex.find((t) => t.transport === "http");
    const codexToml = parseTomlStrict(codexRealTpl.content).mcp_servers.ttyhub;
    assertEq(codexToml.bearer_token_env_var, "TTYHUB_TOKEN", "codex bearer_token_env_var");
    const envValue = codexRealTpl.env[codexToml.bearer_token_env_var];
    assertEq(envValue, httpToken, "env value is real token");
    {
      const transport = new StreamableHTTPClientTransport(new URL(codexToml.url), { requestInit: { headers: { Authorization: `Bearer ${envValue}` } } });
      const client = new Client({ name: "qa-template-codex-http", version: "1.0.0" });
      try {
        await client.connect(transport);
        const who = await mcpTool(client, "whoami");
        assertEq([who.isError, who.json.actor, who.json.scope], [false, `agent:${ctx.agents.httpAll.id}`, "all"], "codex/http template connects and authenticates");
        results.codexHttp = { url: codexToml.url, envVar: codexToml.bearer_token_env_var, connected: true, actor: who.json.actor };
      } finally { try { await client.close(); } catch {} }
    }
    // 3) cursor/http 模板：直接解析 headers.Authorization 连接
    const cursorTpl = realTemplates.cursor.find((t) => t.transport === "http");
    const cursorEntry = JSON.parse(cursorTpl.content).mcpServers.ttyhub;
    {
      const transport = new StreamableHTTPClientTransport(new URL(cursorEntry.url), { requestInit: { headers: cursorEntry.headers } });
      const client = new Client({ name: "qa-template-cursor-http", version: "1.0.0" });
      try {
        await client.connect(transport);
        const who = await mcpTool(client, "whoami");
        assertEq([who.isError, who.json.actor, who.json.client], [false, `agent:${ctx.agents.httpAll.id}`, "cursor"], "cursor/http template connects with parsed Authorization header");
        results.cursorHttp = { url: cursorEntry.url, connected: true, actor: who.json.actor };
      } finally { try { await client.close(); } catch {} }
    }
    return results;
  });
}

// ---------------------------------------------------------------------------
// I. 审计：JSONL 覆盖/脱敏/分页/过滤/容错
// ---------------------------------------------------------------------------
function readValidAuditRecords() {
  if (!existsSync(auditFile)) return [];
  const out = [];
  for (const line of readFileSync(auditFile, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r.id === "string" && typeof r.action === "string" && typeof r.ts === "number") out.push(r);
    } catch {}
  }
  return out;
}
async function fetchAllAudit(token, query = "", pageLimit = 200) {
  const pages = [];
  let cursor = null;
  for (let i = 0; i < 100; i++) {
    const p = new URLSearchParams();
    p.set("limit", String(pageLimit));
    if (cursor) p.set("cursor", cursor);
    if (query) for (const [k, v] of new URLSearchParams(query)) p.set(k, v);
    const r = await api("GET", `/audit?${p.toString()}`, token);
    assertEq(r.status, 200, `GET /audit page ${i} status: ${redact(r.text.slice(0, 200))}`);
    assertEq(Object.keys(r.json).sort(), ["next", "records"], "audit response keys");
    pages.push(r.json);
    if (!r.json.next) return { records: pages.flatMap((x) => x.records), pages: pages.length };
    cursor = r.json.next;
  }
  throw new Error("audit pagination did not terminate");
}

async function groupI(ctx) {
  group("I. 审计：JSONL 字段/无明文泄漏/新到旧分页无重无漏/过滤与非法参数/权限/关键动作与 mcp.tool_call 覆盖/写入截断");
  const opTok = TOKENS.operator;
  const validRecords = () => readValidAuditRecords();

  await test("I1", "audit.jsonl 每条字段齐全类型正确；不含任何明文 token/tokenHash/Authorization/cookie/ttyhub_ag_ 片段；模板/审计自身不落盘", async () => {
    const raw = readFileSync(auditFile, "utf8");
    const recs = validRecords();
    assert(recs.length > 100, `audit has many records (${recs.length})`);
    const expectedKeys = ["action", "actor", "connectionId", "connectionName", "detail", "errorCode", "id", "method", "ok", "path", "role", "sessionId", "status", "ts", "via"].sort();
    const actions = new Set(), vias = new Set(), roles = new Set();
    for (const r of recs) {
      assertEq(Object.keys(r).sort(), expectedKeys, `record keys (${r.action})`);
      assert(typeof r.id === "string" && r.id.length > 10, "id string");
      assert(Number.isFinite(r.ts) && r.ts > 0, "ts finite");
      assert(typeof r.action === "string" && r.action.length > 0, "action string");
      assert(r.actor === null || typeof r.actor === "string", "actor");
      assert(r.role === null || ["operator", "agent", "viewer"].includes(r.role), "role");
      assert(["bearer", "cookie", "none"].includes(r.via), "via");
      assert(r.connectionId === null || typeof r.connectionId === "string", "connectionId");
      assert(r.connectionName === null || typeof r.connectionName === "string", "connectionName");
      assert(r.sessionId === null || typeof r.sessionId === "string", "sessionId");
      assert(r.method === null || typeof r.method === "string", "method");
      assert(r.path === null || typeof r.path === "string", "path");
      assert(r.status === null || typeof r.status === "number", "status");
      assertEq(r.ok, r.status !== null && r.status < 400, `ok consistent with status for ${r.action}`);
      assert(r.errorCode === null || typeof r.errorCode === "string", "errorCode");
      assert(r.detail === null || (typeof r.detail === "object" && !Array.isArray(r.detail)), "detail object|null");
      actions.add(r.action); vias.add(r.via); if (r.role) roles.add(r.role);
    }
    for (const [label, token] of [["static-op", TOKENS.operator], ["static-agent", TOKENS.agent], ["static-viewer", TOKENS.viewer], ...issuedTokens]) {
      assert(!raw.includes(token), `audit file contains no plaintext token (${label})`);
    }
    const agentsParsed = JSON.parse(readFileSync(agentsFile, "utf8"));
    for (const a of agentsParsed.agents) assert(!raw.includes(a.tokenHash), "audit file contains no tokenHash value");
    assert(!/ttyhub_ag_[A-Za-z0-9_-]{8,}/.test(raw), "audit raw has no ttyhub_ag_ token-like fragment");
    assert(!/authorization\s*:/i.test(raw) && !raw.includes("ttyhub_session") && !raw.includes("ttyhub_csrf"), "audit raw has no Authorization/cookie material");
    assert(!raw.includes('"tokenHash"'), "audit has no tokenHash key");
    assert(!recs.some((r) => r.path === "/api/v1/mcp/templates" || r.path === "/api/v1/audit"), "templates/audit requests never audited");
    assert(!recs.some((r) => r.action === "mcp.tool_call" && (r.path === "/api/v1/mcp/templates" || r.path === "/api/v1/audit" || r.path === "/api/v1/login")), "excluded MCP paths never mcp.tool_call");
    const required = ["agents.list","agents.create","agents.get","agents.update","agents.revoke","agents.rotate_token","session.create","session.delete","session.rename","session.reconfigure","session.reconnect","session.read","session.write","session.signal","lease.status","lease.claim","lease.renew","lease.release","mcp.tool_call"];
    const missing = required.filter((a) => !actions.has(a));
    assertEq(missing, [], "all required audit actions present");
    return { records: recs.length, actions: [...actions].sort(), roles: [...roles].sort(), vias: [...vias].sort(), tokensChecked: 3 + issuedTokens.size, noPlaintext: true, noTokenHash: true, noAuthMaterial: true, templatesAndAuditNotRecorded: true };
  });

  await test("I2", "GET /audit 新到旧分页（limit=200 与 limit=7）与文件顺序严格互逆：无重、无漏、next 终止正确；limit>500 截到 500", async () => {
    const rawRecs = validRecords();
    const expectedIds = rawRecs.map((r) => r.id).reverse();
    const p200 = await fetchAllAudit(opTok, "", 200);
    assertEq(p200.records.map((r) => r.id), expectedIds, "limit=200 pagination covers every record newest→oldest exactly once");
    assertEq(new Set(p200.records.map((r) => r.id)).size, expectedIds.length, "no duplicate ids across pages");
    const p7 = await fetchAllAudit(opTok, "", 7);
    assertEq(p7.records.map((r) => r.id), expectedIds, "limit=7 pagination identical order/content");
    assert(p7.pages === Math.ceil(expectedIds.length / 7), `limit=7 page count (${p7.pages} vs ${Math.ceil(expectedIds.length / 7)})`);
    const first = await mustApi("GET", "/audit?limit=5", opTok, undefined, 200);
    assertEq(first.records.length, 5, "first page 5 records");
    assertEq(first.next, first.records[4].id, "next equals last returned record id");
    const second = await mustApi("GET", `/audit?limit=5&cursor=${encodeURIComponent(first.next)}`, opTok, undefined, 200);
    assertEq(second.records.map((r) => r.id), expectedIds.slice(5, 10), "second page continues strictly older");
    for (let i = 1; i < p200.records.length; i++) assert(p200.records[i].ts <= p200.records[i - 1].ts, "records ordered newest→oldest by ts");
    const clamped = await mustApi("GET", "/audit?limit=1000", opTok, undefined, 200);
    assert(clamped.records.length <= 500, "limit=1000 clamped to <=500");
    assertEq(clamped.records.length, Math.min(500, expectedIds.length), "limit>500 returns 500 records");
    const empty = await mustApi("GET", "/audit?limit=&cursor=&role=&ok=", opTok, undefined, 200);
    assert(empty.records.length > 0 && empty.records.length <= 100, "empty query params treated as omitted (default limit 100)");
    return { total: expectedIds.length, pagesAt200: p200.pages, pagesAt7: p7.pages, order: "newest→oldest exact reverse of file valid records", clamped500: clamped.records.length, emptyParamsOmitted: true };
  });

  await test("I3", "审计过滤：action/ok/role/actor/sessionId/since/until 与文件真值一致；非法 cursor/limit/role/ok/时间 →400；非 operator 403；查询不新增审计", async () => {
    const rawRecs = validRecords();
    const checkFilter = async (query, pred, label) => {
      const expected = rawRecs.filter(pred).map((r) => r.id).reverse();
      const got = await fetchAllAudit(opTok, query, 200);
      assertEq(got.records.map((r) => r.id), expected, `filter ${label} (${query}) matches raw file filter`);
      assert(got.records.length > 0, `filter ${label} non-empty`);
      for (const r of got.records) assert(pred(r), `filter ${label} predicate holds for every record`);
      return got.records.length;
    };
    const counts = {};
    counts.actionAgentsCreate = await checkFilter("action=agents.create", (r) => r.action === "agents.create", "action=agents.create");
    counts.okFalse = await checkFilter("ok=false", (r) => r.ok === false, "ok=false");
    counts.roleViewer = await checkFilter("role=viewer", (r) => r.role === "viewer", "role=viewer");
    counts.actorHttpAll = await checkFilter(`actor=${encodeURIComponent(`agent:${ctx.agents.httpAll.id}`)}`, (r) => r.actor === `agent:${ctx.agents.httpAll.id}`, "actor=httpAll");
    counts.sessionOp = await checkFilter(`sessionId=${ctx.sessions.op.id}`, (r) => r.sessionId === ctx.sessions.op.id, "sessionId=opSession");
    counts.deniedWrites = await checkFilter(`action=session.write&ok=false&sessionId=${ctx.sessions.excl.id}`, (r) => r.action === "session.write" && !r.ok && r.sessionId === ctx.sessions.excl.id, "denied writes on excl");
    counts.combo = await checkFilter("action=agents.create&role=operator", (r) => r.action === "agents.create" && r.role === "operator", "combo agents.create+role=operator");
    const denied = await fetchAllAudit(opTok, `action=session.write&ok=false&sessionId=${ctx.sessions.excl.id}`, 500);
    const deniedCodes = new Set(denied.records.map((r) => r.errorCode));
    assert(deniedCodes.has("LEASE_REQUIRED") && deniedCodes.has("LEASE_HELD"), `denied excl writes carry LEASE_REQUIRED/LEASE_HELD (${[...deniedCodes]})`);
    const humanDenied = await fetchAllAudit(opTok, `action=session.write&ok=false&sessionId=${ctx.sessions.human.id}`, 500);
    assert(humanDenied.records.some((r) => r.errorCode === "WRITER_POLICY_DENIED"), "human-only denied write audit errorCode WRITER_POLICY_DENIED");
    assert(humanDenied.records.every((r) => r.actor !== null), "failed writes retain actor identity");
    const probe = rawRecs[Math.floor(rawRecs.length / 2)];
    const ts = probe.ts;
    counts.sinceUntilExact = await checkFilter(`since=${ts}&until=${ts}`, (r) => r.ts === ts, `since=until=${ts}`);
    const maxTs = rawRecs.reduce((m, r) => Math.max(m, r.ts), 0);
    const minTs = rawRecs.reduce((m, r) => Math.min(m, r.ts), Infinity);
    assertEq((await fetchAllAudit(opTok, `until=${minTs - 1}`, 200)).records, [], "until before first record → empty");
    assertEq((await fetchAllAudit(opTok, `since=${maxTs + 1}`, 200)).records, [], "since after last record → empty");
    const sinceMax = await fetchAllAudit(opTok, `since=${maxTs}`, 200);
    assert(sinceMax.records.length > 0 && sinceMax.records.every((r) => r.ts >= maxTs), "since max includes boundary records");
    for (const [q, label] of [["cursor=no-such-id", "unknown cursor"], ["limit=0", "limit 0"], ["limit=-1", "limit negative"], ["limit=abc", "limit non-numeric"], ["limit=1.5", "limit float"], ["role=boss", "bad role"], ["ok=yes", "bad ok"], ["since=abc", "bad since"], ["until=Infinity", "bad until"]]) {
      const r = await api("GET", `/audit?${q}`, opTok);
      assertEq([r.status, r.json.code], [400, "BAD_REQUEST"], `invalid audit query ${label}`);
    }
    for (const [label, tok] of [["static-agent", TOKENS.agent], ["static-viewer", TOKENS.viewer], ["httpAll-agent-conn", ctx.tokens.httpAll], ["viewerConn", ctx.tokens.viewerConn]]) {
      const r = await api("GET", "/audit", tok);
      assertEq([r.status, r.json.code], [403, "FORBIDDEN"], `${label} audit forbidden`);
    }
    assertEq((await api("GET", "/audit", null)).status, 401, "audit unauth 401");
    assertEq((await api("GET", "/audit?limit=1", ctx.tokens.admin)).status, 200, "operator-role AgentConnection can read audit");
    const nBefore = validRecords().length;
    await fetchAllAudit(opTok, "action=agents.create", 50);
    await api("GET", "/audit?limit=1", ctx.tokens.admin);
    const nAfter = validRecords().length;
    assertEq(nAfter, nBefore, "audit queries themselves add no audit records");
    return { counts, deniedErrorCodes: [...deniedCodes], humanOnlyDenied: "WRITER_POLICY_DENIED", boundaryFiltersChecked: true, invalidQueriesRejected: 9, nonOperator403: 4, queriesNotAudited: true };
  });

  await test("I4", "mcp.tool_call 覆盖全部 14 个业务工具且身份/restAction/restStatus 正确；get_usage 本地执行不审计；stdio 请求同样带 x-ttyhub-mcp-tool；普通动作与 mcp.tool_call 成对存在", async () => {
    // 真实调用 get_usage（stdio + HTTP）并确认不新增审计记录，避免“从未调用”的空洞断言。
    const auditCountBeforeUsage = validRecords().length;
    const usageStdio = await mcpTool(ctx.stdio.client, "get_usage", {});
    const usageStdioTool = await mcpTool(ctx.stdio.client, "get_usage", { tool: "read_session" });
    const usageHttp = await mcpTool(ctx.http.client, "get_usage", { topic: "lease" });
    assertEq([usageStdio.isError, usageStdioTool.isError, usageHttp.isError], [false, false, false], "get_usage succeeds via stdio and HTTP");
    assertEq(validRecords().length, auditCountBeforeUsage, "get_usage calls add no audit records");
    const recs = validRecords();
    const mcps = recs.filter((r) => r.action === "mcp.tool_call");
    const tools = new Set(mcps.map((r) => r.detail?.tool));
    assertEq([...tools].sort(), [...AUDITED_TOOLS].sort(), "mcp.tool_call covers all 14 audited tools");
    assert(!tools.has("get_usage"), "get_usage does not produce mcp.tool_call audit");
    for (const r of mcps) {
      assert(r.detail && typeof r.detail.tool === "string" && /^[a-z0-9_]{1,64}$/.test(r.detail.tool), "tool header valid");
      assert("restAction" in r.detail && "restStatus" in r.detail, "detail has restAction/restStatus");
      assertEq(r.status, r.detail.restStatus, "status equals restStatus");
      assertEq(r.ok, r.status < 400, "ok consistent");
      assert(r.errorCode === null || typeof r.errorCode === "string", "errorCode");
      if (r.errorCode !== null) assertEq(r.ok, false, "errorCode only on failure");
      assert(r.method === "GET" || r.method === "POST" || r.method === "PATCH" || r.method === "DELETE", "method");
      assert(r.path.startsWith("/api/v1/"), "path under /api/v1");
    }
    const stdioMcps = mcps.filter((r) => r.connectionId === ctx.agents.stdioAll.id);
    const stdioTools = new Set(stdioMcps.map((r) => r.detail.tool));
    assertEq([...stdioTools].sort(), [...AUDITED_TOOLS].sort(), "stdio bridge requests tagged x-ttyhub-mcp-tool for all 14 audited tools");
    for (const r of stdioMcps) assertEq([r.actor, r.role, r.via, r.connectionName], [`agent:${ctx.agents.stdioAll.id}`, "agent", "bearer", "stdio-all"], "stdio mcp audit identity");
    const httpMcps = mcps.filter((r) => r.connectionId === ctx.agents.httpAll.id);
    assertEq([...new Set(httpMcps.map((r) => r.detail.tool))].sort(), [...AUDITED_TOOLS].sort(), "HTTP MCP embedded REST tagged all 14 audited tools");
    for (const r of httpMcps) assertEq([r.actor, r.role, r.via, r.connectionName], [`agent:${ctx.agents.httpAll.id}`, "agent", "bearer", "http-all"], "http mcp audit identity");
    const adminMcps = mcps.filter((r) => r.connectionId === ctx.agents.admin.id && r.role === "operator");
    assert(adminMcps.length > 0 && adminMcps.some((r) => r.detail.tool === "lease_session" && r.detail.restAction === "lease.release" && r.status === 200), "admin MCP lease force release recorded with operator role/restAction");
    const deniedHuman = recs.find((r) => r.action === "session.write" && r.sessionId === ctx.sessions.human.id && r.errorCode === "WRITER_POLICY_DENIED");
    assert(deniedHuman, "session.write denied record exists");
    assert(mcps.some((r) => r.detail.tool === "write_session" && r.detail.restAction === "session.write" && r.sessionId === ctx.sessions.human.id && r.errorCode === "WRITER_POLICY_DENIED" && r.ok === false), "paired mcp.tool_call for denied human-only write");
    for (const toolName of ["whoami", "list_ports", "wait_events", "read_log"]) {
      assert(mcps.some((r) => r.detail.tool === toolName && r.detail.restAction === null), `${toolName}: mcp.tool_call exists with restAction null`);
    }
    const failed = recs.filter((r) => r.action !== "mcp.tool_call" && r.ok === false);
    assert(failed.length > 20, "many failed ordinary actions audited");
    assert(failed.some((r) => r.action === "agents.create" && r.errorCode === "AGENT_NAME_CONFLICT"), "agents.create conflict failed audited");
    assert(failed.some((r) => r.action === "session.write" && r.errorCode === "WRITER_POLICY_DENIED"), "session.write denied audited");
    assert(failed.some((r) => r.action === "lease.renew" && r.errorCode === "LEASE_NOT_HELD"), "lease.renew failure audited");
    assert(failed.some((r) => r.action === "agents.update" && r.errorCode === "AGENT_INACTIVE"), "agents.update inactive audited");
    assert(failed.some((r) => r.action === "agents.rotate_token" && r.errorCode === "AGENT_INACTIVE"), "agents.rotate_token failure audited");
    return { mcpToolCallRecords: mcps.length, toolsCoveredByStdio: [...stdioTools].sort(), toolsCoveredByHttp: [...new Set(httpMcps.map((r) => r.detail.tool))].sort(), adminMcpRecords: adminMcps.length, ordinaryFailedActionsAudited: failed.length, pairedDeniedHumanWrite: true };
  });

  await test("I5", "session.write 审计截断：dataPreview 前 200 码点+省略号、dataTruncated=true、dataBytes=UTF-8 原始字节；完整长内容不落盘；失败写同样记录 mode/preview", async () => {
    const id = ctx.sessions.human.id;
    const longData = "ECHO " + "Z".repeat(240);
    const wr = await api("POST", `/sessions/${id}/write`, opTok, { data: longData, mode: "line" });
    assertEq(wr.status, 200, `operator long write on human-only: ${redact(wr.text.slice(0, 160))}`);
    await waitLogContains(id, "Z".repeat(100));
    const recs = validRecords();
    const matches = recs.filter((r) => r.action === "session.write" && r.sessionId === id && r.ok === true && r.detail?.dataTruncated === true);
    assert(matches.length >= 1, "long successful write audit record exists");
    const rec = matches[matches.length - 1];
    assertEq(rec.actor, "static:operator", "op actor");
    assertEq(rec.detail.mode, "line", "mode recorded");
    assertEq(rec.detail.dataBytes, Buffer.byteLength(longData, "utf8"), "dataBytes = utf8 byte length of raw data (without CR)");
    assertEq(rec.detail.dataPreview, Array.from(longData).slice(0, 200).join("") + "…", "dataPreview = first 200 codepoints + ellipsis");
    assertEq(Array.from(rec.detail.dataPreview).length, 201, "preview 200 codepoints + ellipsis");
    const raw = readFileSync(auditFile, "utf8");
    assert(!raw.includes(longData), "full long write data never persisted in audit file");
    assert(!raw.includes("Z".repeat(201)), "at most 200 Z persisted in preview");
    const shortData = "ECHO short-preview-ok";
    await mustApi("POST", `/sessions/${id}/write`, opTok, { data: shortData, mode: "raw" }, 200);
    const shortRec = validRecords().filter((r) => r.action === "session.write" && r.sessionId === id && r.detail?.dataPreview === shortData).at(-1);
    assert(shortRec, "short successful write audit record exists");
    assertEq([shortRec.detail.mode, shortRec.detail.dataTruncated, shortRec.detail.dataBytes], ["raw", false, Buffer.byteLength(shortData, "utf8")], "short preview fields exact");
    const failRec = recs.find((r) => r.action === "session.write" && r.sessionId === id && r.ok === false && r.detail?.dataPreview === "ECHO human-stdio-hack");
    assert(failRec, "denied write with preview recorded");
    assertEq([failRec.errorCode, failRec.detail.mode, failRec.detail.dataTruncated, failRec.detail.dataBytes], ["WRITER_POLICY_DENIED", "line", false, Buffer.byteLength("ECHO human-stdio-hack", "utf8")], "denied write audit detail");
    const uni = "E".repeat(199) + "😀" + "TAIL-UNI-UNIQUE";
    await mustApi("POST", `/sessions/${id}/write`, opTok, { data: uni, mode: "line" }, 200);
    const uniRec = validRecords().filter((r) => r.action === "session.write" && r.sessionId === id && r.detail?.dataBytes === Buffer.byteLength(uni, "utf8") && r.detail?.dataTruncated === true).at(-1);
    assert(uniRec, "unicode long write audit record exists");
    assertEq(uniRec.detail.dataPreview, Array.from(uni).slice(0, 200).join("") + "…", "preview slices by Unicode codepoint (emoji kept whole)");
    assert(!readFileSync(auditFile, "utf8").includes("TAIL-UNI-UNIQUE"), "suffix beyond preview not persisted");
    return { longDataChars: Array.from(longData).length, dataPreviewChars: Array.from(rec.detail.dataPreview).length, dataBytes: rec.detail.dataBytes, dataTruncated: rec.detail.dataTruncated, shortTruncated: shortRec.detail.dataTruncated, deniedWriteDetailRecorded: true, codepointSlicingEmoji: true, fullDataNotInFile: true };
  });

  await test("I6", "审计文件容错：手工追加损坏行/错误结构行后 API 仍正常（跳过坏行、不重写文件），之后新审计仍可追加；查询/模板/whoami/events/log/export 不产生普通动作记录", async () => {
    const before = validRecords();
    const rawBefore = readFileSync(auditFile, "utf8");
    const hadTrailingNewline = rawBefore.endsWith("\n");
    const corrupt1 = "{this-is-not-json";
    const corrupt2 = JSON.stringify({ hello: "world" });
    appendFileSync(auditFile, `${hadTrailingNewline ? "" : "\n"}${corrupt1}\n${corrupt2}\nBROKEN-TAIL-NO-NEWLINE`, "utf8");
    const got = await fetchAllAudit(opTok, "", 500);
    assertEq(got.records.map((r) => r.id), before.map((r) => r.id).reverse(), "corrupt lines skipped; valid records unchanged and ordered");
    const fileAfterQuery = readFileSync(auditFile, "utf8");
    assert(fileAfterQuery.includes("BROKEN-TAIL-NO-NEWLINE"), "query does not rewrite/clean audit file");
    assertEq((await api("GET", "/agents", opTok)).status, 200, "trigger agents.list audit after corrupt tail");
    const afterNew = validRecords();
    assertEq(afterNew.length, before.length + 1, "new audit record appended as its own line after corrupt tail");
    assertEq(afterNew.at(-1).action, "agents.list", "new record is agents.list");
    const nBefore = validRecords().length;
    await api("GET", "/whoami", opTok);
    await api("GET", "/events?since=0&timeoutMs=0", opTok);
    await api("GET", `/sessions/${ctx.sessions.excl.id}/log?limit=10`, opTok);
    await api("GET", `/sessions/${ctx.sessions.op.id}/export`, opTok);
    await api("GET", `/sessions/${ctx.sessions.op.id}/mcp`, opTok);
    await api("POST", "/mcp/templates", opTok, { target: "generic" });
    await api("GET", "/mcp/templates", opTok);
    await api("GET", "/health", null);
    assertEq(validRecords().length, nBefore, "excluded paths create no ordinary audit records (templates/whoami/events/log/export/legacy-mcp/health)");
    return { corruptLinesInjected: 3, validRecordsStill: before.length, queryDidNotRewriteFile: true, newRecordAppendedAfterCorruptTail: afterNew.at(-1).action, excludedPathsAudited: 0 };
  });
}

// ---------------------------------------------------------------------------
// J. 轮换/吊销立即失效、HTTP MCP 会话生命周期、持久化重启
// ---------------------------------------------------------------------------
async function openSseStream(token, sid) {
  const ac = new AbortController();
  const res = await Promise.race([
    fetch(`${baseUrl}/mcp`, { method: "GET", headers: { authorization: `Bearer ${token}`, "mcp-session-id": sid, accept: "text/event-stream" }, signal: ac.signal }),
    sleep(4000).then(() => { throw new Error("GET /mcp SSE response headers timeout"); }),
  ]);
  const contentType = res.headers.get("content-type") ?? "";
  if (res.status === 200) {
    const reader = res.body.getReader();
    const done = (async () => {
      try {
        for (;;) {
          const { done: d } = await reader.read();
          if (d) return { closedByServer: true, at: Date.now() };
        }
      } catch (err) {
        return { closedByServer: true, error: String(err?.message ?? err).slice(0, 120), at: Date.now() };
      }
    })();
    const doneOrTimeout = (ms = 4000) => Promise.race([done, sleep(ms).then(() => ({ closedByServer: false, timeout: true }))]);
    return { status: res.status, contentType, reader, done, doneOrTimeout, abort: () => { try { ac.abort(); } catch {} try { reader.cancel().catch(() => {}); } catch {} } };
  }
  let body = "";
  try { body = await res.text(); } catch {}
  return { status: res.status, contentType, body, reader: null, done: Promise.resolve({ closedByServer: true, at: Date.now() }), doneOrTimeout: async () => ({ closedByServer: true }), abort: () => { try { ac.abort(); } catch {} } };
}

async function groupJ(ctx) {
  group("J. 轮换/吊销立即失效（含 GET SSE 关闭）、HTTP MCP 生命周期、重启后身份/角色/范围/吊销/审计持久化");
  const opTok = TOKENS.operator;
  const adminTok = ctx.tokens.admin;
  let rotAgent, rotOldTok, rotNewTok, rotNewClient;
  let revAgent, revTok, revClient, revSession;
  const rawInitBody = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw", version: "1" } } };
  const rawAccept = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  async function rawMcp(method, token, sid, body) {
    const headers = { ...rawAccept, authorization: `Bearer ${token}` };
    if (sid) headers["mcp-session-id"] = sid;
    const res = await fetch(`${baseUrl}/mcp`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, json, text: redact(text.slice(0, 200)), wwwAuthenticate: res.headers.get("www-authenticate") };
  }
  // 原始 HTTP 初始化（不经过官方 SDK Client，因而不会自动占用唯一的 GET SSE 流），用于独立验证 GET SSE 连接/关闭。
  async function rawInitialize(token) {
    const res = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: { ...rawAccept, authorization: `Bearer ${token}` }, body: JSON.stringify(rawInitBody) });
    const sid = res.headers.get("mcp-session-id");
    const text = await res.text();
    assertEq(res.status, 200, `raw initialize status (${redact(text.slice(0, 160))})`);
    assert(sid, "raw initialize returns Mcp-Session-Id header");
    assert(text.includes('"serverInfo"') || text.includes('"result"'), "raw initialize returns JSON-RPC result");
    const note = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: { ...rawAccept, authorization: `Bearer ${token}`, "mcp-session-id": sid }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    assertEq(note.status, 202, "notifications/initialized accepted with 202");
    return sid;
  }

  await test("J1", "rotate-token：旧 token 立即 401 UNAUTHORIZED（REST + /mcp）、已打开 GET SSE 立即关闭、新 token 复用旧 session id →404、新 token 重新 initialize 成功、审计无 token", async () => {
    const c = await api("POST", "/agents", opTok, { name: "rotate-conn", role: "agent", scope: "all", client: "generic", limits: { maxSessions: 4 } });
    assertEq(c.status, 201, "create rotate-conn");
    rotAgent = c.json.agent; rotOldTok = c.json.token;
    secret("rotateOld", rotOldTok); issuedTokens.set("rotateOld", rotOldTok);
    ctx.agents.rotate = rotAgent;
    const rc = await connectHttp(rotOldTok, "qa-rotate-old");
    const oldSid = rc.transport.sessionId;
    const before = await mustApi("GET", `/agents/${rotAgent.id}`, opTok, undefined, 200);
    assert(before.agent.lastUsedAt !== null && before.agent.lastUsedAt >= before.agent.createdAt, "lastUsedAt set by successful auth before rotate");
    const who0 = await mcpTool(rc.client, "whoami");
    assertEq(who0.json.actor, `agent:${rotAgent.id}`, "old token works before rotate");
    // 官方 SDK Client 会为会话自动打开 GET SSE；额外用原始 initialize 建立独立会话验证 GET SSE 的建立与吊销关闭。
    const rawSseSid = await rawInitialize(rotOldTok);
    const sse = await openSseStream(rotOldTok, rawSseSid);
    assertEq([sse.status, sse.contentType.includes("text/event-stream")], [200, true], "GET SSE connected before rotate");
    const justBeforeRotate = (await mustApi("GET", `/agents/${rotAgent.id}`, opTok, undefined, 200)).agent;
    assert(justBeforeRotate.lastUsedAt !== null, "lastUsedAt refreshed by SSE auth before rotate");
    const rr = await api("POST", `/agents/${rotAgent.id}/rotate-token`, adminTok, {});
    assertEq(rr.status, 200, `rotate status: ${redact(rr.text.slice(0, 200))}`);
    assertEq(Object.keys(rr.json).sort(), ["agent", "token"], "rotate response keys {agent,token}");
    rotNewTok = rr.json.token; secret("rotateNew", rotNewTok); issuedTokens.set("rotateNew", rotNewTok);
    assert(/^ttyhub_ag_[A-Za-z0-9_-]{43}$/.test(rotNewTok), "new token format");
    assert(rotNewTok !== rotOldTok, "new token differs");
    assertEq(rr.json.agent.id, rotAgent.id, "same agent id");
    assert(rr.json.agent.updatedAt >= before.agent.updatedAt, "updatedAt advanced by rotate");
    assertEq(rr.json.agent.lastUsedAt, justBeforeRotate.lastUsedAt, "rotate preserves lastUsedAt (touch not changed by rotate)");
    const sseClosed = await sse.doneOrTimeout(4000);
    assertEq(sseClosed.closedByServer, true, `GET SSE on rotated session closed by server (${JSON.stringify(sseClosed)})`);
    sse.abort();
    // 旧 token：REST 401 UNAUTHORIZED
    const oldWho = await api("GET", "/whoami", rotOldTok);
    assertEq([oldWho.status, oldWho.json.code], [401, "UNAUTHORIZED"], "old token /whoami 401 UNAUTHORIZED");
    const oldInit = await rawMcp("POST", rotOldTok, null, rawInitBody);
    assertEq([oldInit.status, oldInit.json?.code], [401, "UNAUTHORIZED"], "old token /mcp init 401 UNAUTHORIZED");
    assert((oldInit.wwwAuthenticate ?? "").includes("Bearer"), "401 has WWW-Authenticate");
    const oldGet = await rawMcp("GET", rotOldTok, rawSseSid);
    assertEq(oldGet.status, 401, "old token GET /mcp 401");
    const oldTool = await mcpTool(rc.client, "whoami");
    assert(oldTool.threw || oldTool.isError, "old SDK client tools/call fails after rotate");
    // 新 token + 旧 session id → 404 Session not found；新 token 新 initialize 成功
    const newOldSid = await rawMcp("POST", rotNewTok, oldSid, { jsonrpc: "2.0", id: 9, method: "tools/list", params: {} });
    assertEq([newOldSid.status, newOldSid.json?.error?.code, newOldSid.json?.error?.message], [404, -32001, "Session not found"], "new token with rotated session id → 404 Session not found");
    rotNewClient = await connectHttp(rotNewTok, "qa-rotate-new");
    ctx.rotateNewClient = rotNewClient;
    const newWho = await mcpTool(rotNewClient.client, "whoami");
    assertEq([newWho.isError, newWho.json.actor, newWho.json.role, newWho.json.scope], [false, `agent:${rotAgent.id}`, "agent", "all"], "new token re-initialize and whoami identity");
    // 持久化哈希与响应保密
    const rawAgents = readFileSync(agentsFile, "utf8");
    assert(rawAgents.includes(sha256(rotNewTok)), "agents.json stores new tokenHash");
    assert(!rawAgents.includes(sha256(rotOldTok)), "agents.json no longer stores old tokenHash");
    assert(!rawAgents.includes(rotNewTok) && !rawAgents.includes(rotOldTok), "agents.json contains no plaintext tokens");
    const viewText = JSON.stringify(await mustApi("GET", `/agents/${rotAgent.id}`, opTok, undefined, 200));
    assert(!viewText.includes(rotNewTok) && !viewText.includes("tokenHash") && !viewText.includes('"token"'), "GET agent exposes no token material");
    const auditRaw = readFileSync(auditFile, "utf8");
    assert(!auditRaw.includes(rotOldTok) && !auditRaw.includes(rotNewTok), "audit has no old/new token plaintext");
    const rotAudit = readValidAuditRecords().filter((r) => r.action === "agents.rotate_token" && r.ok === true && r.detail?.agentId === rotAgent.id);
    assert(rotAudit.length >= 1 && rotAudit.every((r) => r.actor === `agent:${ctx.agents.admin.id}`), "successful rotate-token audited with admin actor");
    ctx.rotateSseClosed = sseClosed.closedByServer;
    return { agentId: rotAgent.id, oldToken: "401 UNAUTHORIZED on /whoami,/mcp; old SDK call failed", sseClosedByServer: true, newTokenWithOldSid: { status: 404, code: -32001, message: "Session not found" }, newTokenReinitialized: true, newActor: newWho.json.actor, auditRotateRecords: rotAudit.length, persistedHashRotated: true };
  });

  await test("J2", "吊销 agent 立即生效：已打开 GET SSE 关闭、旧 token /whoami 与 /mcp 401 AGENT_REVOKED + WWW-Authenticate、旧 SDK 会话失效；幂等 DELETE；记录保留/占用名称；已建会话不被销毁且 activeSessions 仍统计", async () => {
    const c = await api("POST", "/agents", opTok, { name: "revoke-conn", role: "agent", scope: "all", client: "cursor", limits: { maxSessions: 4 } });
    assertEq(c.status, 201, "create revoke-conn");
    revAgent = c.json.agent; revTok = c.json.token;
    secret("revokeTok", revTok); issuedTokens.set("revokeTok", revTok);
    ctx.agents.revoke = revAgent;
    revClient = await connectHttp(revTok, "qa-revoke");
    const sid = revClient.transport.sessionId;
    const createdSession = await mcpTool(revClient.client, "create_session", driverBody("revokeOwned", { name: "revoke-owned" }));
    assertEq(createdSession.isError, false, "revoke-conn creates its own session via HTTP MCP");
    revSession = createdSession.json;
    ctx.sessions.revokeOwned = revSession;
    await waitTailContains(revSession.id, opTok, "READY");
    // SDK 已自动占用其会话的 GET SSE；用独立的原始 initialize 会话验证吊销时服务端主动关闭已打开的 GET SSE。
    const rawSseSid = await rawInitialize(revTok);
    const sse = await openSseStream(revTok, rawSseSid);
    assertEq([sse.status, sse.contentType.includes("text/event-stream")], [200, true], "GET SSE connected before revoke");
    const del = await api("DELETE", `/agents/${revAgent.id}`, adminTok);
    assertEq(del.status, 200, `revoke status: ${redact(del.text.slice(0, 200))}`);
    assertEq([del.json.ok, del.json.agent.id, del.json.agent.status], [true, revAgent.id, "revoked"], "DELETE response revoked view");
    assert(del.json.agent.revokedAt > 0 && del.json.agent.updatedAt === del.json.agent.revokedAt, "revokedAt/updatedAt set");
    assert(!("token" in del.json) && !JSON.stringify(del).includes("tokenHash"), "DELETE response no token material");
    const sseClosed = await sse.doneOrTimeout(4000);
    assertEq(sseClosed.closedByServer, true, `GET SSE on revoked session closed by server (${JSON.stringify(sseClosed)})`);
    sse.abort();
    const oldWho = await api("GET", "/whoami", revTok);
    assertEq([oldWho.status, oldWho.json.code], [401, "AGENT_REVOKED"], "revoked token /whoami 401 AGENT_REVOKED");
    const oldInit = await rawMcp("POST", revTok, null, rawInitBody);
    assertEq([oldInit.status, oldInit.json?.code], [401, "AGENT_REVOKED"], "revoked token /mcp init 401 AGENT_REVOKED");
    assert((oldInit.wwwAuthenticate ?? "").includes('Bearer realm="ttyhub"'), "revoked 401 has WWW-Authenticate Bearer realm");
    const oldTool = await mcpTool(revClient.client, "whoami");
    assert(oldTool.threw || oldTool.isError, "revoked SDK client fails on next call");
    const newConnect = await connectHttp(revTok, "qa-revoke-again").then(() => ({ ok: true }), (e) => ({ ok: false, error: String(e?.message ?? e).slice(0, 160) }));
    assertEq(newConnect.ok, false, "new HTTP MCP connect with revoked token fails");
    // 重复 DELETE 幂等
    const del2 = await api("DELETE", `/agents/${revAgent.id}`, adminTok);
    assertEq(del2.status, 200, "second DELETE 200");
    assertEq([del2.json.agent.revokedAt, del2.json.agent.updatedAt], [del.json.agent.revokedAt, del.json.agent.updatedAt], "repeat DELETE idempotent fields unchanged");
    // 吊销记录：GET、includeRevoked、PATCH/rotate 409、名称占用
    const getRev = await mustApi("GET", `/agents/${revAgent.id}`, opTok, undefined, 200);
    assertEq([getRev.agent.status, getRev.agent.revokedAt], ["revoked", del.json.agent.revokedAt], "GET revoked record");
    assertEq(getRev.agent.activeSessions, 1, "revoked connection activeSessions still counts its live session");
    const listDefault = await mustApi("GET", "/agents", opTok, undefined, 200);
    assert(!listDefault.agents.some((a) => a.id === revAgent.id), "revoked omitted from default list");
    const listAll = await mustApi("GET", "/agents?includeRevoked=true", opTok, undefined, 200);
    assert(listAll.agents.some((a) => a.id === revAgent.id && a.status === "revoked"), "includeRevoked=true includes record");
    const patchRev = await api("PATCH", `/agents/${revAgent.id}`, opTok, { role: "operator" });
    assertEq([patchRev.status, patchRev.json.code], [409, "AGENT_INACTIVE"], "PATCH revoked 409 AGENT_INACTIVE");
    const rotRev = await api("POST", `/agents/${revAgent.id}/rotate-token`, opTok, {});
    assertEq([rotRev.status, rotRev.json.code], [409, "AGENT_INACTIVE"], "rotate revoked 409 AGENT_INACTIVE");
    const nameConflict = await api("POST", "/agents", opTok, { name: "  REVOKE-CONN  " });
    assertEq([nameConflict.status, nameConflict.json.code], [409, "AGENT_NAME_CONFLICT"], "revoked name still occupied");
    // 吊销不销毁其已创建会话
    const sess = await mustApi("GET", `/sessions/${revSession.id}`, opTok, undefined, 200);
    assertEq([sess.id, sess.state, sess.createdByConnectionId], [revSession.id, "running", revAgent.id], "revoked connection's session still running");
    const adminWrite = await api("POST", `/sessions/${revSession.id}/write`, adminTok, { data: "ECHO admin-after-revoke", mode: "line", waitFor: { pattern: "ECHO\\[admin-after-revoke\\]" }, timeoutMs: 8000 });
    assertEq(adminWrite.status, 200, "operator can still operate session owned by revoked connection");
    // 审计：吊销记录无 token；旧 token 不在审计
    const revAudit = readValidAuditRecords().filter((r) => r.action === "agents.revoke" && r.ok === true && r.detail?.agentId === revAgent.id);
    assert(revAudit.length >= 1 && revAudit.every((r) => r.actor === `agent:${ctx.agents.admin.id}`), "agents.revoke audited with admin actor");
    const auditRaw = readFileSync(auditFile, "utf8");
    assert(!auditRaw.includes(revTok), "revoked token plaintext absent from audit");
    // 清理吊销连接创建的会话（admin 有权限）
    await mustApi("DELETE", `/sessions/${revSession.id}`, adminTok, undefined, 200);
    assertEq((await mustApi("GET", `/agents/${revAgent.id}`, opTok, undefined, 200)).agent.activeSessions, 0, "activeSessions 0 after session deleted");
    return { agentId: revAgent.id, sessionId: revSession.id, sseClosedByServer: true, revokedToken: { whoami: [401, "AGENT_REVOKED"], mcp: [401, "AGENT_REVOKED"], wwwAuthenticate: oldInit.wwwAuthenticate }, repeatDeleteIdempotent: true, patchRevoked: "AGENT_INACTIVE", rotateRevoked: "AGENT_INACTIVE", nameStillReserved: "AGENT_NAME_CONFLICT", sessionSurvivedRevoke: true, activeSessionsCountedWhileRevoked: 1, auditRevokeRecords: revAudit.length };
  });

  await test("J3", "Streamable HTTP 会话生命周期：GET SSE 可连、客户端取消 SSE 不影响会话；DELETE/terminateSession 后旧 session id 404，重新 initialize 恢复；非绑定会话无串扰", async () => {
    // 原始会话：打开 GET SSE 并取消，验证会话仍可用
    const rawSid = await rawInitialize(ctx.tokens.httpAll);
    const rawSse = await openSseStream(ctx.tokens.httpAll, rawSid);
    assertEq([rawSse.status, rawSse.contentType.includes("text/event-stream")], [200, true], "GET SSE opens with valid bearer+session");
    rawSse.abort();
    await sleep(120);
    const rawAlive = await rawMcp("POST", ctx.tokens.httpAll, rawSid, { jsonrpc: "2.0", id: 21, method: "tools/list", params: {} });
    assertEq([rawAlive.status, rawAlive.json?.result?.tools?.length], [200, EXPECTED_TOOLS.length], "session still usable after SSE client disconnect (tools/list 15 via raw)");
    const rawDel0 = await fetch(`${baseUrl}/mcp`, { method: "DELETE", headers: { authorization: `Bearer ${ctx.tokens.httpAll}`, "mcp-session-id": rawSid } });
    assertEq(rawDel0.status, 200, "raw DELETE /mcp status 200");
    assertEq((await rawDel0.text()).length, 0, "raw DELETE /mcp empty body");
    const rawGone = await rawMcp("POST", ctx.tokens.httpAll, rawSid, { jsonrpc: "2.0", id: 22, method: "tools/list", params: {} });
    assertEq([rawGone.status, rawGone.json?.error?.code], [404, -32001], "old sid after raw DELETE → 404 -32001");
    // 官方 SDK 会话：terminateSession 发送 DELETE；非绑定 token 不串扰
    const lc = await connectHttp(ctx.tokens.httpAll, "qa-lifecycle");
    const sid1 = lc.transport.sessionId;
    const alive1 = await mcpTool(lc.client, "whoami");
    assertEq([alive1.isError, alive1.json?.actor], [false, `agent:${ctx.agents.httpAll.id}`], "SDK session works before terminateSession");
    // 非绑定 token（其他连接/静态）带此 sid →404
    const cross = await rawMcp("POST", ctx.tokens.stdioAll, sid1, { jsonrpc: "2.0", id: 23, method: "tools/list", params: {} });
    assertEq([cross.status, cross.json?.error?.code], [404, -32001], "cross-connection session id → 404");
    // terminateSession 发送 DELETE
    await lc.transport.terminateSession();
    const afterTerminate = await rawMcp("POST", ctx.tokens.httpAll, sid1, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    assertEq([afterTerminate.status, afterTerminate.json?.error?.code], [404, -32001], "old sid after terminateSession → 404 -32001");
    // 新 initialize 同 token 成功（新 sid）
    const lc2 = await connectHttp(ctx.tokens.httpAll, "qa-lifecycle-2");
    assert(lc2.transport.sessionId && lc2.transport.sessionId !== sid1, "reinitialize issues a different session id");
    const who2 = await mcpTool(lc2.client, "whoami");
    assertEq([who2.isError, who2.json.actor], [false, `agent:${ctx.agents.httpAll.id}`], "reinitialized session works");
    // 原始 DELETE 成功 → 200 空体，随后同 id DELETE/POST 404
    const rawDel2 = await fetch(`${baseUrl}/mcp`, { method: "DELETE", headers: { authorization: `Bearer ${ctx.tokens.httpAll}`, "mcp-session-id": lc2.transport.sessionId } });
    assertEq(rawDel2.status, 200, "raw DELETE /mcp status 200");
    assertEq((await rawDel2.text()).length, 0, "raw DELETE /mcp empty body");
    const afterDel = await rawMcp("GET", ctx.tokens.httpAll, lc2.transport.sessionId);
    assertEq(afterDel.status, 404, "GET old sid after DELETE → 404");
    const lc3 = await connectHttp(ctx.tokens.httpAll, "qa-lifecycle-3");
    assertEq((await mcpTool(lc3.client, "whoami")).isError, false, "client can initialize again after DELETE");
    await lc3.client.close();
    return { sseConnected: true, sessionSurvivesSseCancel: true, terminateSessionThenOldSid: 404, reinitializeNewSessionId: true, rawDeleteStatus: 200, deleteEmptyBody: true, oldSidAfterDelete: 404, crossConnectionSid: 404, reinitializeAfterDelete: true };
  });

  await test("J4", "重启持久化：关闭 broker 再以同一临时 config 启动；身份/角色/范围/限额/吊销/审计/lastUsedAt 保留；旧会话与 HTTP MCP 会话清空；重启后各角色 token 语义与历史日志边界符合契约", async () => {
    // 1) 停服前：通过 PATCH 持久化 defaultsConn 的非默认 role/scope/sessionIds/client/limits（token 不轮换）
    const dc = await mustApi("PATCH", `/agents/${ctx.agents.defaultsConn.id}`, opTok, { role: "viewer", scope: "selected", sessionIds: [ctx.sessions.op.id], client: "dsh", limits: { maxSessions: 3 } }, 200);
    ctx.agents.defaultsConn = dc.agent;
    assertEq([dc.agent.role, dc.agent.scope, dc.agent.sessionIds, dc.agent.client, dc.agent.limits], ["viewer", "selected", [ctx.sessions.op.id], "dsh", { maxSessions: 3 }], "defaultsConn patched for persistence test");
    const dcWho = await mustApi("GET", "/whoami", ctx.tokens.defaultsConn, undefined, 200);
    assertEq([dcWho.role, dcWho.scope, dcWho.sessionIds, dcWho.client, dcWho.limits, dcWho.capabilities.write], ["viewer", "selected", [ctx.sessions.op.id], "dsh", { maxSessions: 3 }, false], "defaultsConn token reflects patched identity");
    const oldHttpSid = ctx.http.transport.sessionId;
    // 2) 关闭所有客户端连接（stdio 子进程/MCP HTTP），取停服前快照
    await closeAllClients();
    const beforeAgents = (await mustApi("GET", "/agents?includeRevoked=true", opTok, undefined, 200)).agents;
    const beforeAuditRecs = readValidAuditRecords();
    const beforeAuditCount = beforeAuditRecs.length;
    const beforeNewestAuditId = beforeAuditRecs.at(-1)?.id;
    const beforeAgentsRaw = readFileSync(agentsFile, "utf8");
    const beforeParsedAgents = JSON.parse(beforeAgentsRaw);
    const beforeHttp = beforeAgents.find((a) => a.id === ctx.agents.httpAll.id);
    assert(beforeHttp.lastUsedAt !== null, "httpAll lastUsedAt non-null before restart");
    const beforeByKey = Object.fromEntries(beforeAgents.map((a) => [a.id, a]));
    const httpAllKey = ctx.agents.httpAll.id, stdioAllKey = ctx.agents.stdioAll.id, adminKey = ctx.agents.admin.id, defaultsKey = ctx.agents.defaultsConn.id, selectedKey = ctx.agents.selectedS.id, ownedAKey = ctx.agents.ownedA.id;
    const liveSessions = await mustApi("GET", "/sessions", opTok, undefined, 200);
    assert(liveSessions.sessions.length > 0, "sessions live before restart");
    // 3) 停服并清理旧终端驱动子进程，再以同一 temp configFile 启动新进程
    await stopBroker();
    // stopBroker 结束 broker 进程树后驱动终端即退出；不按历史 PID 发信号，避免 Windows PID 复用误伤。
    await sleep(600);
    await startBroker();
    assert(brokerStartCount === 2, "broker restarted (same temp config, same port)");
    // 4) 重启后首先核对审计文件完整保留（在做任何新操作之前）
    const afterAuditRecs = readValidAuditRecords();
    assertEq(afterAuditRecs.length, beforeAuditCount, "audit record count persisted across restart");
    assertEq(afterAuditRecs.at(-1).id, beforeNewestAuditId, "newest audit id preserved across restart");
    const auditApiImmediate = await fetchAllAudit(opTok, "", 500);
    assertEq(auditApiImmediate.records.length, beforeAuditCount, "GET /audit after restart returns all persisted valid records");
    assertEq(auditApiImmediate.records[0].id, beforeNewestAuditId, "audit API newest record preserved");
    // 5) 重启后、任何 agent token 认证前：AgentView 与停服前逐字段一致（activeSessions 归零；lastUsedAt/token 哈希/吊销/角色/范围均在）
    const afterAgentsImmediate = (await mustApi("GET", "/agents?includeRevoked=true", opTok, undefined, 200)).agents;
    assertEq(afterAgentsImmediate.length, beforeAgents.length, "same number of agents after restart");
    for (const before of beforeAgents) {
      const after = afterAgentsImmediate.find((a) => a.id === before.id);
      assert(after, `agent ${before.name} still exists`);
      const strip = (a) => ({ ...a, activeSessions: 0 });
      assertEq(strip(after), strip(before), `agent fields persisted (${before.name})`);
      assertEq(after.activeSessions, 0, `activeSessions=0 after restart (${before.name})`);
    }
    const afterParsedAgents = JSON.parse(readFileSync(agentsFile, "utf8"));
    assertEq(afterParsedAgents, beforeParsedAgents, "agents.json unchanged by restart");
    assert(!readFileSync(agentsFile, "utf8").includes(rotNewTok) && readFileSync(agentsFile, "utf8").includes(sha256(rotNewTok)), "rotated hash persisted, plaintext never");
    assertEq(afterAgentsImmediate.find((a) => a.id === ctx.agents.revoke.id).status, "revoked", "revoked state persisted");
    // 6) 运行时仅内存状态已清空
    assertEq((await mustApi("GET", "/sessions", opTok, undefined, 200)).sessions, [], "sessions empty after restart (in-memory only)");
    assertEq((await api("GET", `/sessions/${ctx.sessions.op.id}`, opTok)).status, 404, "old session id no longer in registry");
    assertEq((await mustApi("GET", "/events?since=0", opTok, undefined, 200)).events, [], "events buffer cleared after restart");
    const oldHttpSidRes = await rawMcp("POST", ctx.tokens.httpAll, oldHttpSid, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    assertEq([oldHttpSidRes.status, oldHttpSidRes.json?.error?.code], [404, -32001], "HTTP MCP session not restored across restart (old sid 404)");
    // 7) agent tokens 重启后仍有效（REST whoami + lastUsedAt 更新不改 updatedAt）
    const httpWho = await mustApi("GET", "/whoami", ctx.tokens.httpAll, undefined, 200);
    assertEq([httpWho.actor, httpWho.role, httpWho.scope, httpWho.client, httpWho.limits], [`agent:${httpAllKey}`, "agent", "all", "cursor", { maxSessions: 8 }], "httpAll token valid after restart with same identity");
    const httpViewAfterTouch = (await mustApi("GET", `/agents/${httpAllKey}`, opTok, undefined, 200)).agent;
    assert(httpViewAfterTouch.lastUsedAt >= beforeByKey[httpAllKey].lastUsedAt, "lastUsedAt updated after auth post-restart");
    assertEq(httpViewAfterTouch.updatedAt, beforeByKey[httpAllKey].updatedAt, "touch does not change updatedAt");
    const adminWho = await mustApi("GET", "/whoami", adminTok, undefined, 200);
    assertEq([adminWho.actor, adminWho.role, adminWho.capabilities.manageAgents], [`agent:${adminKey}`, "operator", true], "admin operator connection token persisted & privileged after restart");
    // 8) 新 HTTP MCP 会话（官方 SDK）+ 新 stdio MCP 会话（ttyhub mcp）：重启后仍可真实建会话/读写/读旧 journal
    const hAfter = await connectHttp(ctx.tokens.httpAll, "qa-http-after-restart");
    ctx.httpAfter = hAfter;
    assertEq((await hAfter.client.listTools()).tools.map((t) => t.name), EXPECTED_TOOLS, "after-restart HTTP MCP lists 15 tools");
    const created = await mcpTool(hAfter.client, "create_session", driverBody("afterRestart", { name: "after-restart" }));
    assertEq(created.isError, false, `after-restart HTTP MCP create_session: ${created.text.slice(0, 200)}`);
    assertEq([created.json.createdByActor, created.json.createdByConnectionId, created.json.state], [`agent:${httpAllKey}`, httpAllKey, "running"], "after-restart session ownership/state");
    ctx.sessions.afterRestart = created.json;
    await waitTailContains(created.json.id, opTok, "READY");
    const wrAfter = await mcpTool(hAfter.client, "write_session", { id: created.json.id, data: "ECHO after-restart-echo", pattern: "ECHO\\[after-restart-echo\\]", timeoutMs: 8000 });
    assertEq(wrAfter.isError, false, "after-restart HTTP MCP write_session ok");
    assert(wrAfter.json.chunks.some((c) => c.dir === "out" && c.text.includes("ECHO[after-restart-echo]")), "after-restart write output");
    const stdioAfter = await connectStdio(ctx.tokens.stdioAll, [], "qa-stdio-after-restart");
    ctx.stdioAfter = stdioAfter;
    const sw = await mcpTool(stdioAfter.client, "whoami");
    assertEq([sw.isError, sw.json.actor, sw.json.connectionName], [false, `agent:${stdioAllKey}`, "stdio-all"], "after-restart stdio `ttyhub mcp` works with persisted agent token");
    const logOldAll = await mcpTool(stdioAfter.client, "read_log", { id: ctx.sessions.op.id, grep: "READY" });
    assertEq(logOldAll.isError, false, `scope=all connection reads pre-restart journal after restart: ${logOldAll.text.slice(0, 160)}`);
    assert(logOldAll.json.chunks.length > 0 && logOldAll.json.chunks.every((c) => c.text.includes("READY")), "pre-restart journal content readable by scope=all connection after restart");
    // 9) 角色/范围/吊销/token 轮换在重启后的语义
    const dcWho2 = await mustApi("GET", "/whoami", ctx.tokens.defaultsConn, undefined, 200);
    assertEq([dcWho2.role, dcWho2.scope, dcWho2.sessionIds, dcWho2.client, dcWho2.limits, dcWho2.capabilities.write], ["viewer", "selected", [ctx.sessions.op.id], "dsh", { maxSessions: 3 }, false], "patched role/scope/client/limits persisted on token after restart");
    const dcLog = await mustApi("GET", `/sessions/${ctx.sessions.op.id}/log?grep=READY`, ctx.tokens.defaultsConn, undefined, 200);
    assert(dcLog.chunks.length > 0, "persisted selected scope grants old journal after restart (selected id in persisted sessionIds)");
    const selWho2 = await mustApi("GET", "/whoami", ctx.tokens.selectedS, undefined, 200);
    assertEq([selWho2.scope, selWho2.sessionIds], ["selected", [ctx.sessions.op.id]], "selectedS scope/sessionIds persisted");
    assert((await mustApi("GET", `/sessions/${ctx.sessions.op.id}/log?grep=READY`, ctx.tokens.selectedS, undefined, 200)).chunks.length > 0, "selectedS reads old opSession journal after restart");
    const ownedWho2 = await mustApi("GET", "/whoami", ctx.tokens.ownedA, undefined, 200);
    assertEq([ownedWho2.actor, ownedWho2.scope, ownedWho2.limits], [`agent:${ownedAKey}`, "owned", { maxSessions: 2 }], "ownedA identity persisted");
    const ownedOldLog = await api("GET", `/sessions/${ctx.sessions.ownedA1.id}/log`, ctx.tokens.ownedA);
    assertEq([ownedOldLog.status, ownedOldLog.json?.code], [403, "SESSION_OUT_OF_SCOPE"], "owned history not readable after restart (ownerOf in-memory cleared) — contract §9.2.3");
    const revOldWho2 = await api("GET", "/whoami", revTok);
    assertEq([revOldWho2.status, revOldWho2.json.code], [401, "AGENT_REVOKED"], "revocation persisted across restart (AGENT_REVOKED)");
    const revOldMcp2 = await rawMcp("POST", revTok, null, rawInitBody);
    assertEq([revOldMcp2.status, revOldMcp2.json?.code], [401, "AGENT_REVOKED"], "revoked token still rejected by /mcp after restart");
    assertEq((await api("GET", "/whoami", rotOldTok)).json.code, "UNAUTHORIZED", "rotated-away old token still UNAUTHORIZED after restart");
    const rotWho2 = await mustApi("GET", "/whoami", rotNewTok, undefined, 200);
    assertEq([rotWho2.actor, rotWho2.role, rotWho2.scope], [`agent:${ctx.agents.rotate.id}`, "agent", "all"], "rotated new token persists & valid after restart");
    const rotAfterClient = await connectHttp(rotNewTok, "qa-rotate-new-after-restart");
    assertEq((await mcpTool(rotAfterClient.client, "whoami")).isError, false, "rotated new token can re-initialize HTTP MCP after restart");
    // 10) 清理 after-restart 会话（admin operator 连接）
    await mustApi("DELETE", `/sessions/${created.json.id}`, adminTok, undefined, 200);
    return { restarted: true, agentsPersisted: afterAgentsImmediate.length, activeSessionsResetToZero: true, agentsJsonUnchangedByRestart: true, auditRecordsPersisted: afterAuditRecs.length, sessionsEmptyAfterRestart: true, eventsEmptyAfterRestart: true, oldHttpMcpSid: 404, httpAllValidAfterRestart: true, lastUsedAtPersistsAndTouches: true, adminOperatorStillPrivileged: true, afterRestartHttpMcp: { create: created.json.id, writeOk: true, tools: EXPECTED_TOOLS.length }, afterRestartStdioMcp: { whoami: true, readPreRestartJournalByAllScope: logOldAll.json.chunks.length + " chunks" }, defaultsPatchedIdentity: { role: "viewer", scope: "selected", client: "dsh", limits: { maxSessions: 3 }, oldJournalReadable: true }, selectedSJournalAfterRestart: true, ownedARestartBoundary: "403 SESSION_OUT_OF_SCOPE", revokedPersisted: "401 AGENT_REVOKED on REST+/mcp", rotateOld: "401 UNAUTHORIZED", rotateNew: "valid, HTTP MCP reinit ok", auditBeforeAfter: { before: beforeAuditCount, after: afterAuditRecs.length } };
  });
}
