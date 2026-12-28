// T7 独立验收 K 组：文档抽查、环境安全与最终凭据卫生（由 test/e2e/verify-mcp-multi-client.mjs 调用）
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseDshYaml } from "./dsh-yaml.mjs";

function snapshotTree(root) {
  const entries = [];
  const walk = (dir, rel) => {
    let list;
    try {
      list = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of list) {
      const full = path.join(dir, entry.name);
      const key = rel ? `${rel}/${entry.name}` : entry.name;
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (entry.isDirectory()) {
        entries.push({ path: key, type: "dir" });
        walk(full, key);
      } else if (entry.isFile()) {
        let hash = null;
        if (st.size <= 1024 * 1024) {
          try {
            hash = createHash("sha256").update(readFileSync(full)).digest("hex").toUpperCase();
          } catch {
            /* 读取失败则只依赖 size/mtime */
          }
        }
        entries.push({ path: key, type: "file", size: st.size, mtimeMs: Math.round(st.mtimeMs), hash });
      } else if (entry.isSymbolicLink()) {
        entries.push({ path: key, type: "link" });
      }
    }
  };
  walk(root, "");
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return { entries };
}

/** 记录真实 ~/.ttyhub 的递归只读快照（路径、大小、mtime 与小文件内容哈希），用于隔离断言。 */
export function snapshotHomeTtyhub() {
  const dir = path.join(os.homedir(), ".ttyhub");
  if (!existsSync(dir)) return null;
  return snapshotTree(dir);
}

export async function registerGroupK(ctx, h) {
  const { test, group, api, mustApi, readValidAuditRecords, TOKENS, EXPECTED_TOOLS, PLACEHOLDER, REPO, brokerLogs, agentsFile, auditFile, issuedTokens, brokerPort, configFile, dataDir, runDir, homeTtyhubBefore } = h;
  const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
  group("K. 文档抽查与实现一致、环境隔离与最终凭据卫生");
  const opTok = TOKENS.operator;

  await test("K1", "文档抽查：docs/mcp.md 的 15 工具/模板规则/DSH 示例/Codex env/Cursor/Claude Code/通用 JSON 与实现一致；README、http-api、desktop、mcp-manual、configuration 索引与关键字一致", async () => {
    const mcpDoc = readFileSync(path.join(REPO, "docs", "mcp.md"), "utf8");
    const readme = readFileSync(path.join(REPO, "README.md"), "utf8");
    const httpDoc = readFileSync(path.join(REPO, "docs", "http-api.md"), "utf8");
    const desktopDoc = readFileSync(path.join(REPO, "docs", "desktop.md"), "utf8");
    const mcpManual = readFileSync(path.join(REPO, "docs", "mcp-manual.md"), "utf8");
    const cfgDoc = readFileSync(path.join(REPO, "docs", "configuration.md"), "utf8");
    for (const t of EXPECTED_TOOLS) if (!mcpDoc.includes("`" + t + "`")) throw new Error(`docs/mcp.md does not document tool ${t}`);
    for (const needle of ["## MCP Streamable HTTP 入口 `/mcp`", "只接受 `Authorization: Bearer <token>`", "## MCP stdio 入口", "`--ensure-server`", "missing id：当前 MCP 没有 --session 默认会话", "writerPolicy", "exclusive-lease", "human-only", "lease_session", "wait_events", "read_log", "## 客户端接入模板", "GET /api/v1/mcp/templates", "POST /api/v1/mcp/templates"]) {
      if (!mcpDoc.includes(needle)) throw new Error(`docs/mcp.md missing "${needle.slice(0, 60)}"`);
    }
    // DSH 文档示例 YAML 与实现生成占位模板的结构/常量一致（文档只把真实路径/地址/凭据换成占位说明）
    const dshMatch = /```yaml\r?\n(# ttyhub-mcp: begin[\s\S]*?# ttyhub-mcp: end)\r?\n```/.exec(mcpDoc);
    if (!dshMatch) throw new Error("docs/mcp.md DSH YAML sample block not found");
    const docDsh = parseDshYaml(dshMatch[1]);
    const realDsh = parseDshYaml(ctx.templatePlaceholders["dsh/stdio"]);
    const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`); };
    eq(Object.keys(docDsh[0]), Object.keys(realDsh[0]), "DSH doc top-level keys vs generated");
    const dItem = docDsh[0].insert[0], rItem = realDsh[0].insert[0];
    eq([dItem.id, dItem.name, Object.keys(dItem.config).sort()], [rItem.id, rItem.name, Object.keys(rItem.config).sort()], "DSH doc id/plugin/config keys vs generated");
    eq([dItem.config.serverName, dItem.config.transport, dItem.config.failOnStartupError], [rItem.config.serverName, rItem.config.transport, rItem.config.failOnStartupError], "DSH doc constants vs generated");
    const normalizedDocArgs = dItem.config.args.map((a) => (a.includes("<项目目录>") || a.includes("<broker-host>") || a === PLACEHOLDER ? "<placeholder>" : a));
    const normalizedRealArgs = rItem.config.args.map((a, i) => (i === 0 || i === 3 || a === PLACEHOLDER ? "<placeholder>" : a));
    eq(normalizedDocArgs, normalizedRealArgs, "DSH doc args shape/order vs generated");
    eq(dItem.config.args.slice(1, 3), ["mcp", "--url"], "DSH doc args[1..2]");
    eq(dItem.config.args.slice(-2), ["--token", PLACEHOLDER], "DSH doc token placeholder last");
    for (const needle of ['"mcpServers": {', '"Authorization": "Bearer <YOUR_TTYHUB_TOKEN>"', '"type": "http"', 'bearer_token_env_var = "TTYHUB_TOKEN"', 'url = "http://<broker-host>:8848/mcp"', '[mcp_servers.ttyhub]', 'claude_desktop_config.json', '.cursor/mcp.json', '.mcp.json', '@deepseek-ai/dsh-mcp-client']) {
      if (!mcpDoc.includes(needle)) throw new Error(`docs/mcp.md template snippet missing ${needle}`);
    }
    if (!(mcpDoc.includes('"type":"stdio"') || mcpDoc.includes('"type": "stdio"') || mcpDoc.includes('type:"stdio"'))) throw new Error("docs/mcp.md does not document claude-code stdio type");
    if (!(mcpDoc.includes("TTYHUB_TOKEN") && mcpDoc.includes("$env:TTYHUB_TOKEN") && mcpDoc.includes("export TTYHUB_TOKEN"))) throw new Error("docs Codex env PowerShell/bash instructions missing");
    if (!(mcpDoc.includes("含真实 token") && mcpDoc.includes("不写审计") && mcpDoc.includes('实时 `role==="operator"`'))) throw new Error("docs real-token template permission/audit secrecy statement missing");
    for (const needle of ["docs/mcp.md", "docs/http-api.md", "docs/desktop.md", "docs/configuration.md", "AgentConnection", "/mcp", "15 个工具", "智能体接入"]) if (!readme.includes(needle)) throw new Error(`README missing ${needle}`);
    for (const needle of ["`GET /agents`", "`POST /agents`", "rotate-token", "### `GET /whoami`", "`GET /api/v1/audit`", "`GET /api/v1/events`", "POST /sessions/:id/lease/claim", "`GET|POST /api/v1/mcp/templates`", "SESSION_OUT_OF_SCOPE", "AGENT_LIMIT_REACHED", "LEASE_REQUIRED", "WRITER_POLICY_DENIED", "AGENT_REVOKED"]) {
      if (!httpDoc.includes(needle)) throw new Error(`docs/http-api.md missing ${needle}`);
    }
    if (!desktopDoc.includes("智能体接入")) throw new Error("docs/desktop.md agents panel entry docs incomplete");
    if (!(mcpManual.includes("审计") && mcpManual.includes("吊销"))) throw new Error("docs/mcp-manual.md agent connection audit/revocation docs incomplete");
    if (!(cfgDoc.includes("agents.json") && cfgDoc.includes("audit.jsonl") && cfgDoc.includes("maxSessions"))) throw new Error("docs/configuration.md agents/audit/limits docs incomplete");
    return { toolsDocumented: EXPECTED_TOOLS.length, dshSampleParsedMatchesGenerated: true, httpTemplateSnippetsChecked: 10, codexEnvInstructions: true, docsChecked: ["README.md", "docs/mcp.md", "docs/http-api.md", "docs/desktop.md", "docs/mcp-manual.md", "docs/configuration.md"] };
  });

  await test("K2", "环境隔离：临时 config/data 位于本次运行目录；隔离 broker 端口非 8848；真实 ~/.ttyhub 自脚本启动前未变化；package.json 版本维持 0.1.0", async () => {
    const insideRunDir = (p) => {
      const rel = path.relative(runDir, p);
      return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
    };
    if (!insideRunDir(configFile)) throw new Error(`configFile not inside isolated run dir: ${configFile}`);
    if (!insideRunDir(dataDir)) throw new Error(`dataDir not inside isolated run dir: ${dataDir}`);
    const cfg = JSON.parse(readFileSync(configFile, "utf8"));
    if (path.resolve(cfg.dataDir) !== path.resolve(dataDir)) throw new Error(`broker dataDir mismatch: ${cfg.dataDir} vs ${dataDir}`);
    if (cfg.port !== brokerPort) throw new Error(`broker config port mismatch: ${cfg.port} vs ${brokerPort}`);
    if (brokerPort === 8848) throw new Error("test broker port must not be 8848");
    const nowHome = snapshotHomeTtyhub();
    if (JSON.stringify(nowHome) !== JSON.stringify(homeTtyhubBefore)) {
      throw new Error("real ~/.ttyhub changed during isolated tests");
    }
    const pkg = JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf8"));
    if (pkg.version !== "0.1.0") throw new Error(`package version changed: ${pkg.version}`);
    return {
      isolatedConfig: path.relative(runDir, configFile),
      isolatedDataDir: path.relative(runDir, dataDir),
      isolatedBrokerPort: brokerPort,
      homeTtyhubUnchanged: true,
      homeTtyhubSnapshot: nowHome ? { entries: nowHome.entries.length } : null,
      packageVersion: pkg.version,
    };
  });

  await test("K3", "最终凭据卫生：全部 agent token（含轮换新旧/吊销/模板拒绝用 token）不出现在 agents.json、audit.jsonl、broker stdout/stderr；静态 token 不在 agents/audit；日志无 ttyhub_ag_ 明文", async () => {
    const agentsRaw = readFileSync(agentsFile, "utf8");
    const auditRaw = readFileSync(auditFile, "utf8");
    const logs = brokerLogs.map((l) => ({ stdout: readFileSync(l.stdout, "utf8"), stderr: readFileSync(l.stderr, "utf8") }));
    let checked = 0;
    for (const [label, token] of issuedTokens) {
      checked += 1;
      if (agentsRaw.includes(token)) throw new Error(`agents.json contains plaintext token (${label})`);
      if (auditRaw.includes(token)) throw new Error(`audit.jsonl contains plaintext token (${label})`);
      for (const [i, lg] of logs.entries()) {
        if (lg.stdout.includes(token) || lg.stderr.includes(token)) throw new Error(`broker-${i + 1} logs contain agent token plaintext (${label})`);
      }
    }
    for (const [label, token] of [["static-op", TOKENS.operator], ["static-agent", TOKENS.agent], ["static-viewer", TOKENS.viewer]]) {
      if (agentsRaw.includes(token) || auditRaw.includes(token)) throw new Error(`static token present in agents/audit (${label})`);
    }
    if (/ttyhub_ag_[A-Za-z0-9_-]{8,}/.test(agentsRaw)) throw new Error("agents.json has ttyhub_ag_ plaintext fragment");
    if (/ttyhub_ag_[A-Za-z0-9_-]{8,}/.test(auditRaw)) throw new Error("audit.jsonl has ttyhub_ag_ plaintext fragment");
    for (const [i, lg] of logs.entries()) if (/ttyhub_ag_[A-Za-z0-9_-]{8,}/.test(lg.stdout + lg.stderr)) throw new Error(`broker-${i + 1} logs have ttyhub_ag_ plaintext fragment`);
    const parsed = JSON.parse(agentsRaw);
    if (parsed.version !== 1) throw new Error("agents.json version not 1");
    const hashes = parsed.agents.map((a) => a.tokenHash);
    if (!hashes.every((x) => /^[0-9a-f]{64}$/.test(x))) throw new Error("tokenHash format invalid");
    if (new Set(hashes).size !== hashes.length) throw new Error("tokenHash not unique");
    for (const a of parsed.agents) if (auditRaw.includes(a.tokenHash)) throw new Error("audit contains tokenHash value");
    if (!auditRaw.includes('"action":"agents.rotate_token"')) throw new Error("audit missing rotate_token action");
    if (!auditRaw.includes('"action":"agents.revoke"')) throw new Error("audit missing revoke action");
    const rotateId = ctx.agents.rotate?.id;
    if (rotateId && !readValidAuditRecords().some((r) => r.action === "agents.rotate_token" && r.ok === true && r.detail?.agentId === rotateId)) throw new Error("audit missing successful rotate_token record for rotated agent");
    return { agentTokensScanned: checked, staticTokensScanned: 3, agentsFileNoPlaintext: true, auditFileNoPlaintext: true, brokerLogsNoAgentTokenPlaintext: true, tokenHashesAll64HexUnique: true, note: "broker stdout 仅按既有 serve 启动行为打印静态三角色 token；AgentConnection token 与任何 ttyhub_ag_ 明文均不出现在日志/审计/agents.json" };
  });
}
