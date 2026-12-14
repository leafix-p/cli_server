import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BASE = process.env.TTYHUB_BASE ?? "http://127.0.0.1:18848/api/v1";
const cfgPath = path.join(os.homedir(), ".ttyhub", "config.json");
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const T = cfg.tokens;

async function api(token, method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      authorization: token ? `Bearer ${token}` : "",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const err = new Error(json?.message ?? text);
    err.status = res.status;
    err.code = json?.code;
    throw err;
  }
  return json;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail });
  console.log((cond ? "PASS " : "FAIL ") + name + (detail ? "  " + detail : ""));
}

const s = await api(T.operator, "POST", "/sessions", { kind: "shell", name: "accept" });
check("创建 shell 会话", !!s.id, s.id);
await sleep(1200);

const w = await api(T.agent, "POST", `/sessions/${s.id}/write`, {
  data: "echo marker-42",
  mode: "line",
  cursor: 0,
  waitFor: { silence: 900 },
  timeoutMs: 8000,
});
const wtext = (w.chunks ?? []).map((c) => c.text).join("");
check("agent 写入并拿回输出", wtext.includes("marker-42"), `written=${w.written} timedOut=${w.timedOut}`);

const a = await api(T.agent, "POST", `/sessions/${s.id}/read`, { cursor: 0, until: { idle: true } });
const b = await api(T.viewer, "POST", `/sessions/${s.id}/read`, { cursor: 0, until: { idle: true } });
check("两个客户端从同一游标读到相同历史", a.chunks.length === b.chunks.length && a.chunks.length > 0, `agent=${a.chunks.length} viewer=${b.chunks.length}`);

const a2 = await api(T.agent, "POST", `/sessions/${s.id}/read`, { cursor: a.cursor, until: { idle: true } });
check("agent 续读不重复", a2.chunks.length === 0, `extra=${a2.chunks.length}`);

const b2 = await api(T.viewer, "POST", `/sessions/${s.id}/read`, { cursor: b.cursor, until: { idle: true } });
check("viewer 续读不重复", b2.chunks.length === 0, `extra=${b2.chunks.length}`);

let viewerWriteStatus = 0;
try {
  await api(T.viewer, "POST", `/sessions/${s.id}/write`, { data: "rm -rf /" });
} catch (e) {
  viewerWriteStatus = e.status;
}
check("viewer 写入被拒绝", viewerWriteStatus === 403, "status=" + viewerWriteStatus);

let agentDeleteStatus = 0;
try {
  const s2 = await api(T.operator, "POST", "/sessions", { kind: "shell", name: "owned-by-op" });
  await sleep(500);
  try {
    await api(T.agent, "DELETE", `/sessions/${s2.id}`);
  } catch (e) {
    agentDeleteStatus = e.status;
  }
  await api(T.operator, "DELETE", `/sessions/${s2.id}`);
} catch (e) {
  console.log("setup for delete test failed", e.message);
}
check("agent 不能删除他人会话", agentDeleteStatus === 403, "status=" + agentDeleteStatus);

await api(T.operator, "DELETE", `/sessions/${s.id}`);
const log = await api(T.viewer, "GET", `/sessions/${s.id}/log?sinceSeq=1&grep=marker-42`);
check("会话删除后历史日志仍可查", (log.chunks ?? []).some((c) => (c.text ?? "").includes("marker-42")), `rows=${log.chunks.length}`);

const health = await fetch(BASE + "/health").then((r) => r.json());
check("健康检查可用", health.app === "ttyhub", JSON.stringify(health));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length === 0 ? 0 : 1);
