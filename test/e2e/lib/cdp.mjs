// 最小真实 Chrome（headless=new）+ 原生 CDP 驱动，用于 T7 网页面板独立验收；仅连接本机临时端口。
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { WebSocket } from "ws";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 优先使用显式路径/环境变量，否则在常见安装位置中查找 Chrome；找不到时返回最后一个候选供错误提示。 */
function resolveChromePath(explicit) {
  const candidates = [
    explicit,
    process.env.CLI_SERVER_E2E_CHROME,
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe") : "",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

function httpJson(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: urlPath, timeout: 2000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { body += d; });
      res.on("end", () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(new Error("timeout")); });
  });
}

export class ChromeCdp {
  constructor({ port, userDataDir, shotsDir, width = 1440, height = 900, chromePath }) {
    this.port = port;
    this.userDataDir = userDataDir;
    this.shotsDir = shotsDir;
    this.width = width;
    this.height = height;
    this.chromePath = resolveChromePath(chromePath);
    this.chromeError = null;
    this.seq = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.console = [];
    this.exceptions = [];
    this.requests = [];
  }
  async start() {
    this.chrome = spawn(this.chromePath, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
      "--force-device-scale-factor=1", `--window-size=${this.width},${this.height}`, `--user-data-dir=${this.userDataDir}`,
      `--remote-debugging-port=${this.port}`, "about:blank",
    ], { stdio: "ignore", windowsHide: true });
    this.chrome.once("error", (err) => {
      this.chromeError = err;
    });
    for (let i = 0; i < 100; i++) {
      if (this.chromeError) throw new Error(`无法启动 Chrome（${this.chromePath}）：${this.chromeError.message}。可通过 CLI_SERVER_E2E_CHROME 指定浏览器路径`);
      try { const v = await httpJson(this.port, "/json/version"); if (v?.webSocketDebuggerUrl) break; } catch {}
      await sleep(100);
    }
    if (this.chromeError) throw new Error(`无法启动 Chrome（${this.chromePath}）：${this.chromeError.message}`);
    let page = null;
    for (let i = 0; i < 50 && !page; i++) {
      try { const list = await httpJson(this.port, "/json/list"); page = list.find((t) => t.type === "page"); } catch {}
      if (!page) await sleep(100);
    }
    if (!page) throw new Error("Chrome page target not found");
    this.ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
    await new Promise((res, rej) => { this.ws.once("open", res); this.ws.once("error", rej); });
    this.ws.on("message", (raw) => {
      let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error))); else resolve(msg.result);
      } else if (msg.method) {
        const list = this.handlers.get(msg.method);
        if (list) for (const fn of list) { try { fn(msg.params); } catch {} }
      }
    });
    this.on("Runtime.consoleAPICalled", (p) => {
      this.console.push({ type: p.type, text: (p.args || []).map((a) => String(a.value ?? a.description ?? "")).join(" ").slice(0, 800) });
    });
    this.on("Runtime.exceptionThrown", (p) => {
      this.exceptions.push({ text: p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? "unknown" });
    });
    this.on("Network.requestWillBeSent", (p) => {
      if (this.requests.length < 1000) this.requests.push({ url: p.request.url, method: p.request.method, type: p.type });
    });
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await this.send("Log.enable");
    await this.send("Network.enable");
    await this.send("Emulation.setDeviceMetricsOverride", { width: this.width, height: this.height, deviceScaleFactor: 1, mobile: false });
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  async addInitScript(source) {
    return this.send("Page.addScriptToEvaluateOnNewDocument", { source });
  }
  async evaluate(expression) {
    const res = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(`evaluate failed: ${JSON.stringify(res.exceptionDetails).slice(0, 1200)}`);
    return res.result?.value;
  }
  async navigate(url) {
    await this.send("Page.navigate", { url });
    for (let i = 0; i < 120; i++) {
      await sleep(80);
      try { if ((await this.evaluate("document.readyState")) === "complete") break; } catch {}
    }
    await sleep(300);
  }
  async reload() {
    await this.send("Page.reload", { ignoreCache: true });
    for (let i = 0; i < 120; i++) {
      await sleep(80);
      try { if ((await this.evaluate("document.readyState")) === "complete") break; } catch {}
    }
    await sleep(300);
  }
  async waitFor(expression, { timeoutMs = 8000, intervalMs = 80, description = "" } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      try {
        const v = await this.evaluate(`(() => { try { return (${expression}); } catch (e) { return "__ERR__:" + e.message; } })()`);
        last = v;
        if (v && typeof v === "string" && v.startsWith("__ERR__:")) {
          // transient during navigation/DOM rebuild
        } else if (v) return v;
      } catch (err) { last = String(err?.message ?? err); }
      await sleep(intervalMs);
    }
    throw new Error(`timeout waiting for ${description || expression} (last=${JSON.stringify(last).slice(0, 300)})`);
  }
  async setViewport(width, height) {
    this.width = width; this.height = height;
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width <= 480 });
    await sleep(180);
  }
  async screenshot(name) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false, fromSurface: true });
    const file = path.join(this.shotsDir, `${name}.png`);
    writeFileSync(file, Buffer.from(data, "base64"));
    return file;
  }
  async close() {
    try { this.ws.close(); } catch {}
    if (this.chrome?.pid) {
      try { spawnSync("taskkill", ["/PID", String(this.chrome.pid), "/T", "/F"], { windowsHide: true, timeout: 5000 }); } catch {}
    }
  }
}
