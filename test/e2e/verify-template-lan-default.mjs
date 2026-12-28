#!/usr/bin/env node
/**
 * 回归：MCP 接入模板的 broker 地址生成（真实 Chrome headless + 隔离 broker，不碰 ~/.ttyhub 与真实 8848）。
 *
 * 覆盖：
 * 1) broker 监听 0.0.0.0，浏览器经本机回环 http://127.0.0.1:<port> 打开：
 *    - 默认自动切到「局域网 / 自定义地址」，输入框留空 → 直接使用当前设备局域网 IP 生成模板；
 *    - 切到 Streamable HTTP：模板 endpoint 与提示都是 http://<设备IP>:<port>/mcp；
 *    - 用生成出来的局域网地址走官方 MCP SDK 真正连通 /mcp（远端视角）；
 *    - 显式点「当前访问地址」保留旧行为（127.0.0.1）并提示远端不可访问；
 *    - 再切回局域网留空自动恢复；手填自定义地址优先；清空/非法地址不会误用旧地址或掉回回环；
 * 2) broker 仅监听 127.0.0.1：
 *    - 目录 lan.available=false 且带原因；默认仍是当前访问地址；
 *    - 选局域网/自定义且留空 → 明确提示无法自动使用 + 如何用 --bind 0.0.0.0，不生成配置、禁用复制。
 *
 * 运行：node test/e2e/verify-template-lan-default.mjs（运行前需 npm run desktop:assets 生成 dist/public）
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ChromeCdp, sleep } from "./lib/cdp.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const DIST = path.join(REPO, "dist", "index.js");
const RUN = path.join(REPO, "tmp", "template-lan-verify", "run-" + Date.now());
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
const brokers = [];
let browser;
let passed = 0;
let failed = 0;
async function step(name, fn) {
  const t0 = Date.now();
  try {
    const info = await fn();
    passed += 1;
    console.log(`PASS ${name} (${Date.now() - t0}ms)${info ? " — " + info : ""}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name} (${Date.now() - t0}ms) — ${err?.message ?? err}`);
    if (process.env.LAN_E2E_DEBUG) console.log(String(err?.stack ?? "").split("\n").slice(0, 5).join("\n"));
  }
}

async function startBroker(label, bind) {
  const dir = path.join(RUN, label);
  mkdirSync(dir, { recursive: true });
  const port = await freePort();
  const tokens = {
    operator: "lan-op-" + randomBytes(12).toString("hex"),
    agent: "lan-ag-" + randomBytes(12).toString("hex"),
    viewer: "lan-vw-" + randomBytes(12).toString("hex"),
  };
  const configFile = path.join(dir, "config.json");
  writeFileSync(
    configFile,
    JSON.stringify(
      {
        bind,
        port,
        dataDir: path.join(dir, "data"),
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
  const proc = spawn(process.execPath, [DIST, "serve", "--config", configFile], { cwd: REPO, env, stdio: "ignore", windowsHide: true });
  brokers.push(proc);
  const baseUrl = `http://127.0.0.1:${port}`;
  let healthy = false;
  for (let i = 0; i < 120; i++) {
    try {
      const j = await (await fetch(`${baseUrl}/api/v1/health`)).json();
      if (j.app === "ttyhub" && j.ok) {
        healthy = true;
        break;
      }
    } catch {}
    await sleep(100);
  }
  if (!healthy) throw new Error(`isolated broker ${label} did not become healthy`);
  return { baseUrl, port, tokens, proc };
}

async function stopBroker(b) {
  if (!b?.proc) return;
  try { b.proc.kill(); } catch {}
  await sleep(350);
  try { if (b.proc.exitCode === null) spawnSync("taskkill", ["/PID", String(b.proc.pid), "/T", "/F"], { windowsHide: true, timeout: 4000 }); } catch {}
}

async function loginAndOpenTemplates(page, broker) {
  await page.navigate(`${broker.baseUrl}/`);
  await page.waitFor("document.getElementById('loginBox') && !document.getElementById('loginBox').hidden", { description: "login form visible" });
  await page.evaluate(`(() => { const el = document.getElementById('tokenInput'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(broker.tokens.operator)}); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await page.send("Runtime.evaluate", { expression: `document.getElementById('loginBtn').click(); 'ok'`, returnByValue: true, userGesture: true });
  await page.waitFor("document.getElementById('loginBox').hidden === true", { description: "operator logged in" });
  await page.send("Runtime.evaluate", { expression: `document.getElementById('openAgents').click(); 'ok'`, returnByValue: true, userGesture: true });
  await page.waitFor("document.getElementById('agentsDialog').open === true", { description: "agents dialog open" });
  await page.waitFor("document.getElementById('agentsTabAudit').hidden === false", { description: "capabilities loaded" });
  await page.send("Runtime.evaluate", { expression: `document.getElementById('agentsTabTemplates').click(); 'ok'`, returnByValue: true, userGesture: true });
  await page.waitFor("document.getElementById('agentsTabTemplates').getAttribute('aria-selected') === 'true' && document.getElementById('agentsTplContent').textContent.includes('mcpServers')", { timeoutMs: 8000, description: "template ready" });
}

const setUrlInput = (page, value) =>
  page.evaluate(`(() => { const el = document.getElementById('agentsTplUrl'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return el.value; })()`);
const clickSel = (page, sel) => page.send("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(sel)}).click(); 'ok'`, returnByValue: true, userGesture: true });
const state = (page) => page.evaluate(`({
  currentPressed: document.querySelector('#agentsTplUrlMode button[data-urlmode="current"]').getAttribute('aria-pressed'),
  customPressed: document.querySelector('#agentsTplUrlMode button[data-urlmode="custom"]').getAttribute('aria-pressed'),
  httpPressed: document.querySelector('#agentsTplTransport button[data-transport="http"]').getAttribute('aria-pressed'),
  stdioPressed: document.querySelector('#agentsTplTransport button[data-transport="stdio"]').getAttribute('aria-pressed'),
  inputHidden: document.getElementById('agentsTplUrl').hidden,
  inputValue: document.getElementById('agentsTplUrl').value,
  inputPlaceholder: document.getElementById('agentsTplUrl').placeholder,
  content: document.getElementById('agentsTplContent').textContent,
  urlHint: document.getElementById('agentsTplUrlHint').textContent,
  urlHintHidden: document.getElementById('agentsTplUrlHint').hidden,
  transportHint: document.getElementById('agentsTplTransportHint').textContent,
  tplErr: document.getElementById('agentsTplErr').textContent,
  copyDisabled: document.getElementById('agentsTplCopy').disabled,
  meta: document.getElementById('agentsTplMeta').textContent,
  status: document.getElementById('agentsTplStatus').textContent
})`);

try {
  // ---------- 场景 A：broker 监听 0.0.0.0，经回环地址访问控制台 ----------
  const wildcard = await startBroker("wildcard", "0.0.0.0");
  const dirRes = await fetch(`${wildcard.baseUrl}/api/v1/mcp/templates`, { headers: { authorization: `Bearer ${wildcard.tokens.operator}` } });
  const catalog = await dirRes.json();
  const lan = catalog.network?.lan;
  assert(lan && lan.available === true && typeof lan.url === "string", "broker bound 0.0.0.0 reports available LAN url: " + JSON.stringify(catalog.network));
  const lanUrl = lan.url;
  assert(lanUrl !== `http://127.0.0.1:${wildcard.port}` && !/localhost|127\.0\.0\.1/.test(lanUrl), "LAN url is not loopback: " + lanUrl);
  assert(!/localhost/.test(lanUrl) && new URL(lanUrl).port === String(wildcard.port), "LAN url is a device address on the listening port: " + lanUrl);
  console.log(`wildcard broker ${wildcard.baseUrl} → detected LAN url ${lanUrl}`);
  assert(lan.addresses[0] === lanUrl, "detected LAN url is primary candidate");

  browser = new ChromeCdp({ port: await freePort(), userDataDir: path.join(RUN, "profile"), shotsDir: path.join(RUN, "shots"), width: 1440, height: 1000 });
  await browser.start();
  await loginAndOpenTemplates(browser, wildcard);

  await step("A1 回环打开控制台：默认自动选「局域网 / 自定义地址」留空、并默认 Streamable HTTP，直接生成当前设备 IP 的 /mcp 配置", async () => {
    const s = await state(browser);
    assert(s.currentPressed === "false" && s.customPressed === "true", `LAN/custom mode selected by default on loopback page (current=${s.currentPressed}, custom=${s.customPressed})`);
    assert(s.httpPressed === "true" && s.stdioPressed === "false", "HTTP-capable client defaults to Streamable HTTP (no Windows stdio paths needed on remote)");
    assert(s.inputHidden === false && s.inputValue === "", "custom URL input visible and blank");
    assert(s.inputPlaceholder === `留空自动使用 ${lanUrl}`, `input placeholder directly shows auto LAN url (${s.inputPlaceholder})`);
    assert(s.urlHintHidden === true && s.urlHint === "", "extra hint row hidden while placeholder carries the auto address (keeps toolbar visible)");
    assert(s.content.includes(`${lanUrl}/mcp`) && s.content.includes('"mcpServers"'), "generated HTTP template contains detected LAN /mcp url");
    assert(!s.content.includes("127.0.0.1") && !s.content.includes("localhost"), "generated template does not contain loopback");
    assert(s.transportHint.includes(`${lanUrl}/mcp`) && s.transportHint.includes("远程客户端无需安装"), "transport hint: HTTP remote needs no local cli_server/Node");
    assert(s.tplErr === "" && s.copyDisabled === false, "template valid and copy enabled");
    return `${lanUrl}/mcp`;
  });

  await step("A2 官方 SDK 经默认生成的 http://<当前设备IP>:<port>/mcp 真实连通；显式切 stdio 仍使用 LAN IP 而非回环", async () => {
    let s = await state(browser);
    assert(s.content.includes(`${lanUrl}/mcp`) && !s.content.includes("127.0.0.1"), "default HTTP template url uses device LAN IP + /mcp");
    assert(s.transportHint.includes(`${lanUrl}/mcp`), "transport hint shows actual LAN endpoint: " + s.transportHint);
    const health = await (await fetch(`${lanUrl}/api/v1/health`)).json();
    assert(health.app === "ttyhub" && health.ok === true, "detected LAN url reaches broker health");
    const client = new Client({ name: "lan-template-e2e", version: "0.0.1" });
    const transport = new StreamableHTTPClientTransport(new URL(`${lanUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${wildcard.tokens.operator}` } } });
    await client.connect(transport);
    const tools = await client.listTools();
    assert(tools.tools.some((t) => t.name === "get_usage") && tools.tools.length === 15, "official MCP SDK connected through detected LAN /mcp and lists 15 tools");
    const usage = await client.callTool({ name: "get_usage", arguments: {} });
    assert(!usage.isError && (usage.content?.[0]?.text ?? "").includes("TTYHub MCP"), "get_usage works over LAN /mcp");
    await client.close();
    // HTTP 客户端仍可显式选择 stdio 桥；URL 同样自动使用 LAN 设备 IP，而不是 127.0.0.1。
    await clickSel(browser, '#agentsTplTransport button[data-transport="stdio"]');
    await browser.waitFor(`document.getElementById('agentsTplContent').textContent.includes('"--url"') && document.getElementById('agentsTplContent').textContent.includes(${JSON.stringify(lanUrl)})`, { timeoutMs: 8000, description: "stdio variant also uses detected LAN url" });
    s = await state(browser);
    assert(s.stdioPressed === "true" && s.httpPressed === "false", "explicit stdio selected");
    assert(s.content.includes(`"--url"`) && s.content.includes(lanUrl) && !s.content.includes("127.0.0.1"), "stdio variant --url is detected LAN IP (no loopback on remote)");
    await clickSel(browser, '#agentsTplTransport button[data-transport="http"]');
    await browser.waitFor(`document.getElementById('agentsTplContent').textContent.includes(${JSON.stringify(lanUrl + "/mcp")})`, { timeoutMs: 8000, description: "back to HTTP LAN /mcp" });
    return `connected ${lanUrl}/mcp, tools=${tools.tools.length}; stdio option keeps LAN URL`;
  });

  await step("A3 显式选「当前访问地址」保持旧行为（回环 127.0.0.1）并警告远端不可访问", async () => {
    await clickSel(browser, '#agentsTplUrlMode button[data-urlmode="current"]');
    await browser.waitFor(`document.getElementById('agentsTplContent').textContent.includes(${JSON.stringify(`http://127.0.0.1:${wildcard.port}/mcp`)})`, { timeoutMs: 8000, description: "current mode template uses 127.0.0.1" });
    const s = await state(browser);
    assert(s.currentPressed === "true" && s.customPressed === "false", "current mode selected");
    assert(s.inputHidden === true, "custom input hidden in current mode");
    assert(s.content.includes(`http://127.0.0.1:${wildcard.port}/mcp`), "explicit current mode keeps 127.0.0.1 URL");
    assert(s.urlHint.includes("本机回环") && s.urlHint.includes("远端会失败") && s.urlHint.includes(lanUrl), "current mode hints loopback is local-only and points to blank-auto LAN option: " + s.urlHint);
    return "explicit current mode preserved with remote warning";
  });

  await step("A4 再切回「局域网 / 自定义地址」留空：自动恢复设备 IP；手填自定义优先；清空/非法地址不会回落到回环或旧地址", async () => {
    await clickSel(browser, '#agentsTplUrlMode button[data-urlmode="custom"]');
    await browser.waitFor(`document.getElementById('agentsTplContent').textContent.includes(${JSON.stringify(lanUrl + "/mcp")})`, { timeoutMs: 8000, description: "custom blank auto restores LAN url" });
    let s = await state(browser);
    assert(s.customPressed === "true" && s.inputValue === "" && s.content.includes(`${lanUrl}/mcp`), "blank custom returns to auto LAN endpoint");

    await setUrlInput(browser, "http://192.168.200.5:9000/");
    await browser.waitFor(`document.getElementById('agentsTplContent').textContent.includes("http://192.168.200.5:9000/mcp")`, { timeoutMs: 8000, description: "custom URL overrides auto" });
    s = await state(browser);
    assert(s.content.includes("http://192.168.200.5:9000/mcp") && !s.content.includes(lanUrl), "typed custom URL overrides detected LAN");
    assert(s.urlHintHidden === true, "valid custom URL needs no extra hint row");

    await setUrlInput(browser, "");
    await browser.waitFor(`document.getElementById('agentsTplContent').textContent.includes(${JSON.stringify(lanUrl + "/mcp")})`, { timeoutMs: 8000, description: "clearing custom URL restores auto LAN" });
    s = await state(browser);
    assert(s.content.includes(`${lanUrl}/mcp`) && !s.content.includes("192.168.200.5"), "clearing custom returns to auto LAN, not old custom/loopback");

    await setUrlInput(browser, "http://192.168.200.5:9000/path");
    await browser.waitFor("document.getElementById('agentsTplContent').textContent === '' && document.getElementById('agentsTplCopy').disabled === true", { timeoutMs: 8000, description: "invalid custom rejected" });
    s = await state(browser);
    assert(s.tplErr.includes("不要带路径") && s.urlHint.includes("不要带路径") && s.urlHint.includes("清空输入框"), "invalid custom URL shows actionable error: err=" + s.tplErr + " hint=" + s.urlHint);
    assert(s.urlHintHidden === false, "invalid custom URL shows hint row");
    assert(!s.content.includes(lanUrl) && !s.content.includes("127.0.0.1") && !s.content.includes("192.168.200.5"), "invalid custom does not silently use another URL");

    await setUrlInput(browser, "   ");
    await browser.waitFor(`document.getElementById('agentsTplContent').textContent.includes(${JSON.stringify(lanUrl + "/mcp")})`, { timeoutMs: 8000, description: "whitespace restores auto LAN" });
    s = await state(browser);
    assert(s.content.includes(`${lanUrl}/mcp`), "whitespace-only treated as blank → auto LAN");
    assert(s.urlHintHidden === true && s.inputPlaceholder === `留空自动使用 ${lanUrl}`, "auto LAN placeholder restored after clearing custom");
    return "auto LAN / custom / clear / invalid / whitespace all behaved";
  });

  await browser.screenshot("template-lan-auto-wildcard");
  await stopBroker(wildcard);

  // ---------- 场景 B：broker 仅监听 127.0.0.1 → 自动 LAN 不可用，必须明确提示 ----------
  const loopback = await startBroker("loopback", "127.0.0.1");
  const loopCatalog = await (await fetch(`${loopback.baseUrl}/api/v1/mcp/templates`, { headers: { authorization: `Bearer ${loopback.tokens.operator}` } })).json();
  assert(loopCatalog.network?.lan?.available === false, "loopback broker reports LAN unavailable");
  await loginAndOpenTemplates(browser, loopback);

  await step("B1 broker 仅监听回环：默认保持当前访问地址，提示当前地址远端不可访问、自动局域网不可用原因", async () => {
    const s = await state(browser);
    assert(s.currentPressed === "true" && s.customPressed === "false", "loopback-only broker keeps current mode default");
    assert(s.content.includes(`http://127.0.0.1:${loopback.port}`), "default template uses current loopback origin");
    assert(s.urlHint.includes("本机回环") && s.urlHint.includes("远端会失败") && s.urlHint.includes("--bind 0.0.0.0"), "hint explains remote failure and how to fix bind: " + s.urlHint);
    return "current mode + actionable warning";
  });

  await step("B2 仅监听回环时选「局域网 / 自定义地址」留空：明确报无法自动使用当前设备地址并提示 --bind 0.0.0.0，不生成配置/不可复制", async () => {
    await clickSel(browser, '#agentsTplUrlMode button[data-urlmode="custom"]');
    await browser.waitFor("document.getElementById('agentsTplContent').textContent === '' && document.getElementById('agentsTplCopy').disabled === true", { timeoutMs: 8000, description: "blank custom LAN unavailable error state" });
    const s = await state(browser);
    assert(s.customPressed === "true" && s.inputValue === "" && s.inputHidden === false, "LAN/custom mode with blank input");
    assert(s.tplErr.includes("留空需要自动使用当前设备的局域网地址") && s.tplErr.includes("仅监听本机地址") && s.tplErr.includes("--bind 0.0.0.0"), "error explains blank auto LAN unavailable & how to fix: " + s.tplErr);
    assert(s.urlHint.includes("留空无法自动使用当前设备的局域网地址") && s.urlHint.includes("--bind 0.0.0.0"), "url hint explains unavailable LAN and --bind: " + s.urlHint);
    assert(s.inputPlaceholder === "http://192.168.1.10:8848", "placeholder falls back to generic example when no auto LAN");
    assert(s.content === "" && s.meta === "", "no config content or metadata generated");
    return "explicit actionable error; no config";
  });

  await step("B3 仅监听回环但手填自定义可达地址（如反代/端口转发）仍可生成配置", async () => {
    await setUrlInput(browser, "http://192.168.50.50:8848");
    await browser.waitFor("document.getElementById('agentsTplContent').textContent.includes('http://192.168.50.50:8848')", { timeoutMs: 8000, description: "manual custom works even if auto LAN unavailable" });
    const s = await state(browser);
    assert(s.copyDisabled === false && s.tplErr === "" && s.meta.includes("JSON") && s.content.includes('"mcpServers"'), "manual custom URL still generates a template");
    assert(s.urlHintHidden === true && s.content.includes("http://192.168.50.50:8848"), "manual override visible in generated template without extra hint row");
    return "manual override allowed";
  });

  await browser.screenshot("template-lan-loopback");
} catch (err) {
  failed += 1;
  console.error("FATAL —", err?.stack ?? err);
} finally {
  try { await browser?.close(); } catch {}
  for (const proc of brokers) {
    try { if (proc.exitCode === null) proc.kill(); } catch {}
  }
  await sleep(350);
  for (const proc of brokers) {
    try { if (proc.exitCode === null) spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true, timeout: 4000 }); } catch {}
  }
  console.log(`===== TEMPLATE LAN DEFAULT: passed=${passed} failed=${failed} =====`);
  if (!process.env.LAN_E2E_KEEP) {
    try { (await import("node:fs")).rmSync(RUN, { recursive: true, force: true }); } catch {}
  } else {
    console.log("runDir=" + path.relative(REPO, RUN));
  }
}
process.exit(failed ? 1 : 0);
