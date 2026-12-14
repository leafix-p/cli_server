import { spawn } from "node:child_process";

const p = spawn(process.execPath, ["dist/index.js", "mcp"], { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"] });
let buf = "";
const seen = [];
function send(obj) { p.stdin.write(JSON.stringify(obj) + "\n"); }
p.stdout.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    try { seen.push(JSON.parse(line)); } catch { /* ignore */ }
  }
});
p.stderr.on("data", (d) => process.stderr.write("[stderr] " + d.toString()));

send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "probe", version: "1" } } });
setTimeout(() => send({ jsonrpc: "2.0", method: "notifications/initialized" }), 300);
setTimeout(() => send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }), 500);
setTimeout(() => send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_sessions", arguments: {} } }), 800);
setTimeout(() => send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_ports", arguments: {} } }), 1100);

setTimeout(() => {
  for (const m of seen) {
    if (m.id === 1) console.log("initialize:", m.result?.serverInfo?.name, m.result?.protocolVersion);
    if (m.id === 2) console.log("tools:", (m.result?.tools ?? []).map((t) => t.name).join(", "));
    if (m.id === 3) console.log("list_sessions:", (m.result?.content?.[0]?.text ?? "").slice(0, 200).replace(/\s+/g, " "));
    if (m.id === 4) console.log("list_ports:", (m.result?.content?.[0]?.text ?? "").slice(0, 300).replace(/\s+/g, " "));
  }
  p.kill();
  process.exit(0);
}, 3000);
