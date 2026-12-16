# cli_server 多客户端 MCP 接入与多智能体协作 · 最终验收交付报告

- 验收日期：2026-12-15（Asia/Shanghai）
- 验收对象：工作区最终状态（相对 `HEAD` `a580c18` 的全部实现、测试、前端、文档与构建产物）
- 对应契约：[多客户端 MCP 接入与多智能体协作设计契约](2026-12-15-mcp-multi-client-design.md) v1.0.3
- 验收角色：tech-lead（T9 最终集成验收）；独立验证：qa-engineer（T7）；独立代码审查：code-reviewer（T8）
- **最终结论：通过（PASS），可交付。** T8 代码审查 `verdict=pass`（无 blocker/high/medium）；T7 独立 E2E 57/57、真实 Chrome 面板验收 11/11；T9 在最终状态复跑 typecheck / test / build 全部退出码 0（53 测试文件、408 项测试全过）。审查后的增量仅为 LOW-2 文案修复、LOW-1 已知边界文档措辞与本验收报告，未改动服务端/协议/鉴权/租约行为。

---

## 1. 交付摘要

本次把 cli_server 从单机、单一静态 token 的终端/串口共享 broker，补齐为面向多智能体客户端的标准 MCP 服务端：

- **MCP 双入口、同一套实现**：保留 `ttyhub mcp`（stdio），新增 broker 根路径 `POST/GET/DELETE /mcp` 的 Streamable HTTP（有状态、仅 Bearer、每请求重新认证、凭据哈希与连接 id 双绑定）。两个入口共用 `src/mcp/tools.ts` 的 14 个工具定义、调度与同一份 `instructions`。
- **持久化智能体身份**：`AgentConnection` 支持唯一名称、客户端类型、实时角色、`all/owned/selected` 会话范围、每连接 `maxSessions`（默认 8，1–64）、`createdAt/updatedAt/lastUsedAt/revokedAt`。token 为 `ttyhub_ag_` + 43 位 base64url（256 位熵），服务端只在同目录 `agents.json` 保存 sha256，明文只出现在创建/轮换响应一次。改权/范围/配额下一请求立即生效；轮换使旧 token 立即失效；吊销立即断开该连接全部 HTTP MCP 会话（含 GET SSE）并使旧 token 得 `401 AGENT_REVOKED`；重启后身份、角色、范围、配额、吊销、`lastUsedAt` 仍有效。
- **管理 API 与审计**：`/api/v1/agents` CRUD、`rotate-token`、`/whoami`、`/audit`（operator 过滤分页）、`/mcp/templates`（占位符任意身份；真实 token 模板仅实时 operator，不入审计/日志）；追加式 `audit.jsonl` 覆盖连接管理、会话 create/delete/rename/reconfigure/reconnect/read/write/signal、租约与 MCP 工具调用，写入内容截断前 200 码点、token/敏感键脱敏、坏行容忍。
- **协作原语**：`EventHub` + `GET /api/v1/events` 长轮询（7 类事件、1000 条缓冲、`since/next/dropped/timedOut`）；`read_session` / read 接口的 `tailLines` 最近行（跨 chunk、CRLF、ANSI、淘汰标注、续读 cursor）与 `stripAnsi`；`writerPolicy` 的 `shared/exclusive-lease/human-only` 真实执行；显式 `LeaseManager`（默认 30s、5–300s、claim/renew/release/status、operator force、写等待 1s 自动续租且不自动释放）。
- **网页控制台**：侧栏「智能体接入」面板提供连接列表/新建/编辑/轮换/吊销、一次性明文 token 仅内存展示与清除、6 类客户端接入模板（含 Codex HTTP 环境变量与真实 token 打码复制）、operator 审计筛选与「加载更早的记录」分页；`agent/viewer` 只读提示与占位符模板。原多标签终端、主题、设置、单会话 MCP 弹窗等保持不变。
- **客户端模板**：`generic`（stdio+http）、`dsh`（stdio）、`claude-desktop`（stdio）、`claude-code`（stdio+http）、`codex`（TOML stdio+http，HTTP 用 `bearer_token_env_var` 与环境变量）、`cursor`（stdio+http），JSON/YAML/TOML 经实际解析与连接验证。
- **文档**：根 README 与 `docs/` 下 10 个主题页、文档索引全面同步；新增冻结契约 v1.0.3 与本验收报告。文档本地链接/锚点检查 0 坏链；清除实际内网 IP、开发机绝对路径及明文凭据示例。
- **约束**：`release/` 未改；版本保持 `0.1.0`；未新增运行时依赖；未 commit/push；未部署；未修改现有 8848 活实例及其 `~/.ttyhub` 数据（T7 只读基线/事后哈希核对一致）。

---

## 2. 可用入口与用法

| 入口 | 地址/命令 | 说明 |
| --- | --- | --- |
| Web 控制台 | `http://<broker-host>:<port>/` | 静态 token 登录；侧栏「智能体接入」管理多智能体连接、模板、审计 |
| REST API | `http://<broker-host>:<port>/api/v1/...` | 既有会话/读写/日志/设置等 + `agents`、`whoami`、`audit`、`events`、`sessions/:id/lease*`、`mcp/templates` |
| MCP Streamable HTTP | `http://<broker-host>:<port>/mcp`（POST/GET/DELETE） | 仅 `Authorization: Bearer <token>`；初始化返回 `Mcp-Session-Id`，后续请求回带；远程客户端无需 Node/cli_server |
| MCP stdio | `node dist/index.js mcp [--url ...] [--token ...] [--session ...] [--ensure-server]` | 本机 stdio 桥，与 `/mcp` 同一份 14 工具与 instructions；`--token` 可传 `AgentConnection` token |
| 命令行 | `node dist/index.js serve/create/open/ls/read/send/signal/attach/rm/token/doctor/mcp` | 既有 CLI 未破坏；静态 token 由 `token` 命令查看/轮换 |
| 隔离验收脚本 | `node test/e2e/verify-mcp-multi-client.mjs`、`node test/e2e/verify-web-agents-panel.mjs` | T7 端到端/Chrome 脚本；自行启动隔离 broker，运行产物写入 `tmp/t7-verify/` |

### 2.1 MCP 工具（14）

`create_session`、`list_ports`、`list_sessions`、`read_session`、`write_session`、`signal_session`、`close_session`（旧 7 个保留并兼容默认会话/missing id 文本）；`wait_events`、`rename_session`、`reconnect_session`、`reconfigure_session`、`read_log`、`lease_session`、`whoami`（新增）。`list_sessions`/`read_session` 增强 `createdAt/lastActivityAt/lastOutputAt/createdByActor/createdByConnectionId/writerPolicy/lease`、`tailLines`、`stripAnsi`。详见 [AI 与 MCP 接入](../../mcp.md) 与 [HTTP 与 WebSocket API](../../http-api.md)。

### 2.2 各客户端接入

| 客户端 | 推荐方式 | 文件/要点 |
| --- | --- | --- |
| DeepSeek Harness（DSH） | stdio | 追加 `~/.dsh/profiles/<profile>/cordis.patch.yml` 的 `insert` 条目（`@deepseek-ai/dsh-mcp-client`，`transport:"stdio"`，`command`/`args` 指向本机 Node 与 cli_server，`--url/--token`，`serverName:"ttyhub"`）；仅 stdio |
| Claude Desktop | stdio | `claude_desktop_config.json` 的 `mcpServers.ttyhub.command/args`；仅 stdio，配置文件格式未确认 HTTP，不臆造 |
| Claude Code | HTTP（远程推荐）/ stdio | `.mcp.json`：`{"type":"http","url":"http://<broker-host>:8848/mcp","headers":{"Authorization":"Bearer <token>"}}`，或 `claude mcp add --transport http ... --header`；stdio 用 `type:"stdio"` + command/args |
| Codex | HTTP（远程推荐）/ stdio | `~/.codex/config.toml`：`[mcp_servers.ttyhub] url="http://<broker-host>:8848/mcp" bearer_token_env_var="TTYHUB_TOKEN"`，在运行环境设置 `TTYHUB_TOKEN`；或 stdio 的 `command`/`args` TOML |
| Cursor | HTTP（远程推荐）/ stdio | `.cursor/mcp.json` 的 `mcpServers.ttyhub.url/headers`；或 `command`/`args` |
| 通用 | HTTP/stdio | `mcpServers` JSON：HTTP 用 `type:"http",url:".../mcp",headers.Authorization`；stdio 用 `command/args` |

网页「智能体接入 → 接入模板」会按当前 broker 地址生成完整片段并带逐目标说明；占位符 `<YOUR_TTYHUB_TOKEN>` 需替换，只有新建/轮换后的一次性明文可生成含真实 token 的模板（默认打码显示、复制真值）。完整步骤与格式见 [AI 与 MCP 接入](../../mcp.md#客户端接入模板)。

### 2.3 快速上手

```bash
npm install
npm run build
node dist/index.js serve --bind 0.0.0.0 --port 8848
# 浏览器打开 http://<broker-host>:8848 ，用 operator 静态 token 登录
# 侧栏「智能体接入」→ 新建连接（建议 role=agent、scope=owned/selected、maxSessions 按需）
# 复制一次性 token → 「用此 token 生成并复制接入配置」→ 粘贴到对应客户端
```

已有静态 `operator/agent/viewer` token、会话专属旧 MCP 弹窗、旧 REST/CLI/网页继续可用；静态 token 轮换仍需重启 serve，`AgentConnection` 改权/轮换/吊销即时生效无需重启。升级必须重启 serve 才加载新版本；会话/租约/事件/HTTP MCP 会话不跨重启，`agents.json`/`audit.jsonl`/journal 保留。

---

## 3. 文件变更清单

相对 `HEAD` `a580c18`（未提交/未推送；`release/`、版本、依赖声明未变）。`??` 表示工作区新增未跟踪文件；收尾提交时只应纳入下列源码、测试、前端、文档与有意保留的验收脚本，**绝不要 `git add tmp/ .agent-teams/`**。

### 3.1 后端源码（`src/`）

- 新增：`src/core/leases.ts`；`src/mcp/tools.ts`、`src/mcp/http.ts`、`src/mcp/local-api.ts`、`src/mcp/templates.ts`；`src/server/agents.ts`、`src/server/audit.ts`、`src/server/events.ts`、`src/server/policy.ts`；`src/server/routes/agents.ts`、`routes/audit.ts`、`routes/events.ts`、`routes/leases.ts`、`routes/templates.ts`。
- 修改：`src/cli/client.ts`；`src/core/errors.ts`、`types.ts`、`registry.ts`、`ring.ts`、`session.ts`；`src/mcp/server.ts`；`src/server/app.ts`、`auth.ts`、`mcp-connections.ts`、`service.ts`、`ws.ts`；`src/server/routes/log.ts`、`read.ts`、`sessions.ts`、`write.ts`。
- 未改：`package.json`/`package-lock.json`（版本 `0.1.0`，运行时依赖未增）、`tsconfig.json`、`vite.config.ts`、`vitest.config.ts`、`release/**`。

### 3.2 前端（`web/`）

- 新增 `web/agents.ts`（智能体接入面板，约 2700 行）。
- 修改 `web/index.html`、`web/main.ts`、`web/style.css`（侧栏入口、面板挂载、样式；原主题/会话/设置/旧 MCP 弹窗逻辑保持）。
- 验收后增量：`web/agents.ts` HTTP 传输提示改为按所选 broker origin 插值的实际 `/mcp` 地址（LOW-2），并重建 `public/`。

### 3.3 测试与验收脚本（`test/`）

- 修改既有：`test/mcp-tools.test.ts`（扩展至 40 项）；`test/network.test.ts`（仅把测试夹具 IP 从实际内网值换成通用文档值，断言等价）。
- 新增 24 个 Vitest 文件：`agents-store`、`api-agents`、`api-agents-scope`、`audit`、`audit-hooks`、`events`、`events-service`、`events-api`、`leases`、`leases-api`、`leases-renewal`、`leases-auto-renewal`、`policy`、`policy-api`、`policy-ws`、`policy-scope`、`policy-metadata`、`policy-log`、`tail`、`tail-api`、`mcp-client`、`mcp-http`、`mcp-stdio`、`mcp-templates`（均 `test/*.test.ts`）。
- T7 独立验收脚本（`test/e2e/`，不参与 Vitest 收集/打包，未跟踪）：`verify-mcp-multi-client.mjs`、`verify-web-agents-panel.mjs`、`lib/verify-k.mjs`、`lib/cdp.mjs`。保留为可复现验收资产；是否随功能提交由 captain 决定。

### 3.4 文档（`docs/` 与根 README）

- `README.md`、`docs/README.md`、`docs/mcp.md`、`docs/http-api.md`、`docs/web-console.md`、`docs/configuration.md`、`docs/architecture.md`、`docs/troubleshooting.md`、`docs/development.md`、`docs/getting-started.md`、`docs/cli.md`。
- 新增 `docs/superpowers/specs/2026-12-15-mcp-multi-client-design.md`（v1.0.3 冻结契约）。
- 新增本文件 `docs/superpowers/specs/2026-12-15-mcp-multi-client-acceptance.md`。
- `docs/superpowers/specs/2026-12-11-ttyhub-terminal-broker-design.md`：仅把历史示例中的实际内网 IP/主机名换成通用示例值。

### 3.5 构建产物（被 `.gitignore` 忽略，不提交但已生成）

- `dist/index.js`、`dist/chunk-I6ETLST2.js`、`dist/chunk-T7NTKCL7.js`、`dist/server-6SWNYOPE.js`、`dist/shells-2Q6XYINA.js`（tsup ESM，2026-12-15 18:38 重建）。
- `public/index.html`、`public/assets/index-DWVb7ufp.css`、`public/assets/index-DXjtlmPt.js`（vite，LOW-2 修复后新 JS 哈希，2026-12-15 18:38 重建）。

### 3.6 工作区诊断/非交付物（不得提交）

- `tmp/`：本地 QA/审查/构建日志与截图（含 `tmp/verification-mcp-multi-client.md`、`tmp/review-mcp-multi-client.md`、`tmp/t7-verify/`）。**`tmp/` 当前并未被 `.gitignore` 忽略**，只是未跟踪；不要 `git add tmp/`。
- `.agent-teams/`：团队调度状态，只读诊断，不得提交。
- 隔离 E2E 的临时 broker 配置只含测试用一次性 token/临时目录，位于 `tmp/t7-verify/`；真实 `~/.ttyhub` 未被测试写入。
- 本仓库交付物不含真实 token；测试文件里的 `ttyhub_ag_...` 均为明显伪造的 fixture。除测试 fixture 外，仓库文本中已无实际内网 IP、本机用户目录/开发机绝对路径。

---

## 4. 验证命令与结果

### 4.1 T9 最终状态复跑（LOW-2 修复后、文档/构建最终状态）

| 命令 | 退出码 | 最终实测结果 |
| --- | --- | --- |
| `npm run typecheck` | 0 | `tsc --noEmit` 无诊断输出 |
| `npm test` | 0 | **Test Files 53 passed (53) / Tests 408 passed (408)**，Duration 9.93s（2026-12-15 18:38 启动）；含真实时钟租约自动续租、真实 HTTP 断开、官方 SDK HTTP MCP 与 stdio 子进程测试 |
| `npm run build` | 0 | tsup `Build success`：`dist/index.js` 198,566B 等 5 文件；vite `10 modules transformed` / `built in 132ms`：`public/index.html` 34,503B、`public/assets/index-DWVb7ufp.css` 84,518B、`public/assets/index-DXjtlmPt.js` 445,482B；仅既有 `vite.config.ts` 的 `configLoader: 'native'` 下 `__dirname` 弃用提示，非错误 |

补充核验：产物 mtime 均晚于最新源码/网页修改；重建后的 JS bundle 不再包含旧字符串 `直接访问 ${url}/mcp`，实际含按 `normalizeBrokerUrl(所选 origin)` 插值的 `/mcp` 地址模板；`public/index.html` 含「智能体接入」入口；源码扫描无 TODO/FIXME/stub/debugger（`console.log` 仅既有 CLI 正常输出）；`git diff --check HEAD` 无空白错误。T9 文档更新后对 README 与 `docs/` 递归（含 specs，历史 plans 除外）重新做本地链接/锚点检查：20 个 Markdown 文件、0 坏链。

### 4.2 T6 生产构建冒烟（依赖结果，已执行）

构建后的 `node dist/index.js serve --config <隔离临时配置>`（随机/独立端口、临时 dataDir/agents/audit，不碰 `~/.ttyhub`/8848）经官方 MCP SDK `StreamableHTTPClientTransport` 实测：initialize `instructions` 含租约工作流、`tools/list=14`、`whoami` 返回 `agent:<id>`、DSH 占位模板、Codex HTTP 真实 token 只在 `env` 不写入 TOML、审计含 `agents.create`/`mcp.tool_call` 且响应/`agents.json`/`audit.jsonl` 零明文泄漏、吊销后旧 token `401 AGENT_REVOKED`、`/` 页面 200 且含「智能体接入」。临时 smoke 文件已清理。

### 4.3 T7 独立端到端验证（qa-engineer，依赖结果）

- 报告：`tmp/verification-mcp-multi-client.md`（未跟踪诊断，不随仓库提交）；证据：`tmp/t7-verify/evidence/{e2e-summary,web-summary,baseline,post-check,release-compare,leftovers}.json` 与 `tmp/t7-verify/logs/`。
- 复验命令均退出码 0：typecheck、vitest（53 文件/408 项）、build。
- **独立 E2E 57/57 passed**（全部唯一 id、无失败）。分组为：A 隔离环境与 AgentConnection 管理 API（5/5）、B 官方 MCP SDK 双入口（4/4）、C 全量接管与自动建会话（6/6）、D wait_events / tailLines / stripAnsi / 独立游标（6/6）、E 14 个工具在 stdio 与 HTTP 的完整覆盖（3/3）、F 治理矩阵（7/7）、G 写协作与租约（7/7）、H 客户端接入模板（6/6）、I 审计（6/6）、J 轮换/吊销即时失效、HTTP MCP 生命周期与重启持久化（4/4）、K 文档抽查、环境安全与最终凭据卫生（3/3）。使用真实官方 SDK `StdioClientTransport`（`node dist/index.js mcp`）与 `StreamableHTTPClientTransport`（`/mcp`），不是 fake client。
- **真实 Chrome headless + CDP 面板验收 11/11**：operator 新建→一次性 token→模板复制→编辑→轮换→吊销→审计；viewer/agent 受限不请求管理接口；1440..380 响应式无溢出；剪贴板通过页面注入探针验证传给 `navigator.clipboard.writeText` 的文本（未做 OS 级粘贴到第三方应用）。
- 环境安全：`~/.ttyhub/config.json` sha256/大小/mtime 前后一致；8848 健康且 PID 保持；`package` 0.1.0；`release/` 6800 个基线哈希文件全部匹配（1 个 null-hash 基线伪像复核未变）；无残留测试进程。
- T7 环境使用确定性 PTY 驱动（临时目录 Node 作为 shell，仅输出固定标记），未打开真实串口、未向 8848 发写请求；实际 PowerShell/ConPTY 兼容性由既有适配器/生命周期/自动续租单测与 T6 构建冒烟补充。

### 4.4 T8 独立代码审查（code-reviewer，依赖结果）

- 报告：`tmp/review-mcp-multi-client.md`（未跟踪诊断）。
- **Verdict：PASS（通过）**：无阻断、高危、中危缺陷；认证/授权绕过、明文 token 落盘、跨连接串扰、高危竞态均未发现。独立核验 typecheck exit 0、vitest 53 文件/408 项全过、`instructions` 与契约逐字一致（719 字符、14 工具）、`tailView` 600 组随机模糊 0 失败、T7 证据 57/57+11/11 一致、构建产物晚于源码且包含面板代码。
- T8 提出 3 条 **low 非阻断**，T9 处置如下：

  | Finding | 处置 | 证据/说明 |
  | --- | --- | --- |
  | LOW-1：HTTP `/mcp` 外层请求断开不会取消内嵌 REST 等待，写等待可能持续到工具 `timeoutMs` 并继续续租；`wait_events` 等待者同理（≤30s） | **不修改行为，按已知边界如实入档**（经评估需改取消信号跨 `/mcp`→SDK→LocalApiClient→app.inject→路由的链路，风险/范围超出收口；现 `app.inject` 的 AbortSignal 不会向内层路由传播 `aborted/close`，局部改无法真正停止续租）。已在 `docs/mcp.md`、`docs/http-api.md`、`docs/troubleshooting.md`、`docs/configuration.md` 的已知限制中收窄措辞：直连 REST/WS/stdio 断开可取消等待并停止续租；HTTP MCP 外层断开可能等到内嵌 `timeoutMs`（write 最长 120s、wait_events 最长 30s），期间按原逻辑续租，掉线后由 operator `release {force:true}` 或等 TTL。未声称已修复 | 本报告 §6、文档已知限制；现有 `test/leases-auto-renewal.test.ts` 仅保证直连 REST 断开；T8 已将其定为 low 非阻断 |
  | LOW-2：`web/agents.ts` HTTP 传输提示为普通双引号字符串，页面原样显示 `${url}/mcp` | **已修复**：`web/agents.ts` 的 `syncTemplateControls()` 现对所选 origin（当前页面或自定义 `tpl.customUrl`）调用 `normalizeBrokerUrl`，正常时显示实际 `${origin}/mcp`，自定义地址尚未合法/为空时显示「所选 broker 地址下的 /mcp」的通用提示；已扫描 `web/agents.ts`/`main.ts`/`settings.ts` 普通字符串无其它同类 `${...}` 误用；`npm run typecheck`、`npm test`、`npm run build` 全部复跑通过，新 bundle `index-DXjtlmPt.js` 已含插值模板且无旧字面量 | 仅前端提示文案，不改 API、模板生成、URL 校验/复制或安全边界；已向 captain 报告，由 captain 决定是否需 code-reviewer 做聚焦 delta 复核 |
  | LOW-3：T7 报告中「`tmp/` 被 .gitignore 忽略」表述不准确；W0 的 `*Bytes` 为 UTF-16 长度；`test/e2e/` 是否纳入需明确 | **提交卫生已澄清**：`tmp/`、`.agent-teams/`、`test/e2e/` 当前均未被忽略，只是 untracked；本报告不重复错误说法；验收交付清单明确 `tmp/`/`.agent-teams/` 不属于交付、绝不 `git add`；`test/e2e/` 被列为有意保留的独立验收脚本，是否随功能提交由 captain 决策；QA 历史证据字段命名不在交付物内，未修改 | 本报告 §3.4–3.6；`git check-ignore` 验证 |

> T8 审查针对最终源码状态；审查后增量仅 `web/agents.ts` LOW-2 文案、上述 4 个文档的 LOW-1 边界说明、验收报告及对应重建的 `public/` JS。服务端 `src/`、测试、API 行为、安全边界与审查时一致。T9 未绕过复审：未做任何服务端/协议行为改动。

---

## 5. 验收矩阵对应（T1 §9.1 逐项签名）

| # | 契约验收项 | 最终证据 | 结论 |
| --- | --- | --- | --- |
| 1 | 既有测试/旧接口兼容 | 原 29 测试文件 139 项保持通过；`api-auth`、`api-mcp`、旧 `mcp-tools` 默认会话等回归；静态三角色、会话专属 token、旧 `/sessions/:id/mcp` 行为保留 | 通过 |
| 2 | AgentConnection 持久/字段/校验/默认值 | `test/agents-store.test.ts`、`api-agents.test.ts`；T7 A2–A4、J 重启持久化、K 凭据卫生；生产 smoke `agents.json` 仅哈希 | 通过 |
| 3 | token 只出现一次与立即生效 | `agents-store`/`api-agents`/`mcp-http` 吊销轮换套件；T7 J 组（HTTP MCP 会话/SSE 立即失效、重启仍吊销）；审计/响应零明文 | 通过 |
| 4 | 管理 API 权限与错误码 | `api-agents.test.ts`（CRUD/错误码 400/403/404/409/CSRF/whoami/cookie 边界）；T7 A/B 组；模板真实 token 仅实时 operator | 通过 |
| 5 | scope 与所有权 | `api-agents-scope.test.ts`、`policy-scope`、`policy-log`；T7 F 治理矩阵与 C 组的 owned/selected/all、越界 `SESSION_OUT_OF_SCOPE`、删除规则、历史日志；旧静态 token 全量保留 | 通过 |
| 6 | maxSessions 配额 | `agents-store`、`api-agents-scope`（默认 8/自定义/边界/operator 角色连接/先于全局检查/reuse 不占额）；T7 F 治理矩阵的 `AGENT_LIMIT_REACHED` 与释放、C 组自动建会话 | 通过 |
| 7 | MCP 工具定义统一与 14 工具 | `mcp-tools` 40、`mcp-client` 8、`mcp-http` 15、`mcp-stdio` 1；官方 SDK 两入口 tools/list=14、instructions 逐字一致（T8 独立比对） | 通过 |
| 8 | read/list 增强 | `tail.test.ts` 12、`tail-api.test.ts` 7、`policy-metadata`；T7 D 组跨 chunk/CRLF/ANSI/evicted/cursor/边界；T8 600 组模糊 0 失败；`stripAnsi` 不改存储 | 通过 |
| 9 | 会话管理新工具 | `mcp-tools`、`mcp-http`、`mcp-client`；T7 D/其它组经 stdio 与 HTTP 实测 rename/reconnect/reconfigure/read_log/close；REST PATCH 仅 name 不重开、writerPolicy 即时 | 通过 |
| 10 | 事件总线与长轮询 | `events.test`、`events-service`、`events-api`（17 项 API 断言组）；T7 D/事件组：since 省略/0、next、kinds/sessionId/limit、timeout=0/挂起/超时、多等待者、scope、1000 淘汰 dropped 续读、断开清理 | 通过 |
| 11 | writerPolicy 三态完整矩阵 | `policy.test` 12、`policy-api` 6、`policy-ws`、`policy-scope`；T7 G 写协作与租约、F 治理矩阵；operator 豁免、human-only 403 无副作用、exclusive-lease 423 语义 | 通过 |
| 12 | 租约 API/TTL/续租/强制释放 | `leases.test` 12、`leases-api`、`leases-renewal`、`leases-auto-renewal`（真实时钟 5s TTL 跨 6.2s 等待续租、断开清定时器）；T7 G 组 force/过期/删除事件；已知 LOW-1 仅 HTTP MCP 外层断开边界 | 通过（LOW-1 入档） |
| 13 | 审计覆盖/脱敏/分页/容错 | `audit.test` 15、`audit-hooks.test`；T7 I 组各动作、dataPreview 截断、token/哈希零泄漏、新到旧分页、过滤、坏行、重启；模板无审计 | 通过 |
| 14 | Streamable HTTP 状态机与 SDK 兼容 | `mcp-http.test` 15 官方 SDK；T7 B 双入口/J HTTP MCP 生命周期、真实协议流；生产 smoke | 通过 |
| 15 | 吊销/轮换对旧 MCP 会话立即生效 | `mcp-http`、`agents-store` onInvalidate；T7 J 组旧 token 401 `AGENT_REVOKED`、旧 id 404、GET SSE 关闭、rotate 新 token 可重新 initialize、PATCH 实时降权 | 通过 |
| 16 | 内嵌工具即调用者 REST 语义 | `mcp-http` 内嵌 owned scope/audit `mcp.tool_call`、`mcp-stdio` 审计头；生产 smoke whoami/audit；T7 E/F/G 工具与治理矩阵、I 审计 actor 核对 | 通过 |
| 17 | 多客户端并发与验收场景 | T7 57/57：独立临时 broker、随机端口、临时 config/data；stdio+HTTP 多连接、自动建会话、全量/受限接管、45 并发写入零丢字节、事件唤醒、租约串行、吊销隔离、审计、模板、重启持久化；Chrome 11/11 | 通过 |
| 18 | 客户端模板与保密 | `mcp-templates.test` 27（JSON/YAML/TOML 实际解析、6 targets×适用 transport、占位/真实 token、Codex env、`includesToken`、非法组合）；`mcp-http` 路由权限/无审计/无回显；T7 H 组 6 targets×10 变体解析与实际连通；生产 smoke | 通过 |
| 19 | 文档同步与不发散 | README + docs 同步核对；本地链接/锚点 0 坏链；`release/`、版本、依赖未变；typecheck/test/build 全过；已知 LOW-2 修复并重建、LOW-1 如实入档、LOW-3 提交卫生澄清 | 通过 |

---

## 6. 已知限制与未覆盖风险（如实披露）

### 6.1 本次新增能力的边界

1. **HTTP MCP 外层断开不取消内嵌等待（LOW-1，未修复）**：详见 §4.4 表。直连 REST/WS/stdio 断开已有取消；经 `/mcp` 调 `write_session` 在等待中断开时内嵌 REST 可能继续到 `timeoutMs`（最长 120s）并持续每 1s 续租，`wait_events` 可能继续到 `timeoutMs`（≤30s）。调用方应设置合理超时；掉线后用 operator `lease_session release {force:true}` 或等 TTL 过期。该边界可能使其他 agent 在租约被续期期间得到 `423 LEASE_HELD`，租约最终随请求结束停止续租并按 TTL 释放；不影响权限/数据完整性。
2. **进程内状态不持久化**：会话、ring、租约、事件缓冲/游标、会话 `ownerOf` 历史、HTTP MCP 会话都只在当前 broker 进程存在，重启清空（客户端重新 initialize；事件 id 从 1；租约需重 claim；owned 连接重启后无法按归属查旧历史日志，用 all/selected/operator）。持久化的只有配置/静态 token、`agents.json`（含吊销/角色/范围/配额/`lastUsedAt`）、`audit.jsonl`、各会话 journal。
3. **身份权限边界**：`operator` 角色（含 operator 角色的 `AgentConnection`）是管理员并豁免 `writerPolicy`，可穿插输出或 `force` 释放租约，不是对管理员的硬隔离；不要将 operator 角色发给不受信智能体。静态 `agent` token 保留旧全局权限（可读写任意会话、删除 `createdBy:"agent"` 的会话），严格多智能体隔离需每智能体独立 `AgentConnection`；共享 token 会共享 actor/owner 租约/配额。吊销/轮换不销毁该连接已创建的会话。`AgentConnection` token 只支持 Bearer，不能用于 `/login` cookie、WS、旧 `/sessions/:id/mcp`。
4. **写策略范围**：只作用于 `write`/`signal`/WS `input` 的字节写入；不限制 rename/reconfigure/reconnect/close 与租约管理；`human-only`/`exclusive-lease` 仅限制 agent 角色。`force` 释放/断开不会取消已在途写入；自动续租为 1s 节拍最佳努力；过期无事件。
5. **审计**：只追加不轮转/不清空，长期运行文件增长；查询整文件读取，适合本地规模；追加失败静默忽略可能缺条；损坏行跳过不修复。被排除的读请求（`/events` 普通轮询、`/whoami`、模板、`/audit` 自身、日志/导出、旧 MCP 弹窗、设置等）无普通审计，仅 MCP 工具触达 REST 的调用记 `mcp.tool_call`；本地参数校验失败未触达 REST 不记；`mcp.tool_call.ok` 取底层 HTTP 状态。`session.write.dataPreview` 保留写入前 200 码点，可能含业务敏感内容，需保护审计文件。`lastUsedAt` 每次成功认证同步原子写 `agents.json`，高请求量下有写放大成本。
6. **HTTP MCP**：明文、无内置 TLS/OAuth/CORS/DCR、仅可信局域网；有状态内存会话无空闲超时，进程重启/吊销/轮换需重新 initialize；未认证/已认证客户端可反复 initialize（未做速率限制），运维应限制来源/防火墙。外层畸形 JSON/非 JSON Content-Type 由 Fastify 错误处理，错误体可能非 JSON-RPC。GET SSE 仅协议兼容，不推送 MCP 通知。
7. **模板与第三方客户端**：只生成文本并做语法解析/SDK 实际连通，不自动安装/改写 DSH、Claude、Codex、Cursor 等客户端配置，也未实际启动这些桌面/CLI 客户端；DSH 与 Claude Desktop 仅提供 stdio（HTTP 配置能力未确认，不臆造），远程使用它们时需在客户端所在机有 Node+cli_server 并调整绝对路径；Codex HTTP 通过环境变量 `TTYHUB_TOKEN` 注入 bearer；模板 `command/entry/cwd` 取 broker 进程真实路径，只适用于能访问这些路径的机器；模板不包含 `--ensure-server`，假定 broker 已启动。
8. **旧单会话 MCP**：会话专属 token 仍是内存态，随会话删除/重启失效；不支持范围/配额/持久化/HTTP 模板；重启后旧弹窗配置失效需重新配置。静态 token 轮换仍需重启 serve。
9. **队列/硬件/客户端环境**：真实串口/COM 设备、真实 PowerShell/串口提示符识别不在本轮自动化实测（T7 用确定性 PTY 驱动与既有适配器单测；真实 node-pty/shell 生命周期测试在 Vitest 中通过）；Windows ConPTY 高并发下既有 `shell.test` 等曾偶发原生抖动，单跑/全量重跑通过，非本次逻辑回归。`stripEcho`、会话级 GBK/binary 编码、`--restore`、`idleTimeoutMs`、`serial.reconnect` 配置仍未实现（既有边界，见 `docs/configuration.md#已知限制`）。Chrome 验收验证了传给剪贴板 API 的文本，未做 OS 级粘贴到外部程序；真实第三方客户端接入按契约非目标。
10. **单实例/诊断**：`agents.json`/`audit.jsonl` 同目录被多 broker 进程共用会互相覆盖（单 broker 设计）；T7/T8 的 `tmp/` 报告/证据是本地未跟踪诊断，不属于产品交付；`tmp/`、`test/e2e/`、`.agent-teams/` 当前未被 `.gitignore` 忽略，提交时由 captain 明确范围。

### 6.2 LOW 级遗留一览

| ID | 状态 | 影响 |
| --- | --- | --- |
| LOW-1 | 未修复，文档+验收报告登记 | HTTP MCP 外层断开的续租/等待边界（见上） |
| LOW-2 | 已修复（前端提示文案），复跑 build | 无遗留；已确认无其它普通字符串误用 `${...}` |
| LOW-3 | 提交卫生已在验收报告澄清；T7 历史报告字段未改（非交付物） | 仅需 captain 提交时只纳入预期文件；绝不提交 `tmp/`、`.agent-teams/` |

---

## 7. 升级与使用提示

1. **升级**：拉取/合入本次改动后执行 `npm install`（依赖声明未变，无需新包）、`npm run build`，然后重启 `serve`。新代码首次运行不会改写既有 `config.json` 的 token/dataDir，也不会迁移 journal；`agents.json` 与 `audit.jsonl` 在配置同目录按需创建。现有 8848 活实例在重启前仍是旧进程行为；重启后旧进程内存会话丢失（既定非目标），历史 journal 仍可通过 `/log` 查询。
2. **兼容**：静态 `operator/agent/viewer` token、`TTYHUB_TOKEN_*`、`/login` cookie+CSRF、WebSocket cookie/query token、旧 `/sessions/:id/mcp` 配置与权限弹窗、旧 7 个 MCP 工具的参数/默认会话/缺 id 错误文本、既有 REST/CLI/网页保持。旧单会话 token 仍在删除会话/重启后失效。
3. **推荐接入顺序**：以 operator 登录网页 →「智能体接入」新建每个智能体独立连接（最小权限：一般 `role:"agent"`、`scope:"owned"` 或 `"selected"`、合理 `maxSessions`；仅确需全局管理/豁免写策略才给 operator）→ 立即保存一次性明文或直接生成真实模板 → 远程客户端用 Claude Code / Codex / Cursor / generic 的 HTTP `/mcp` 模板，远程本地桥/DSH/Claude Desktop 用 stdio 模板并调整本机绝对路径 → 之后改角色/范围/配额即时生效，异常/离职轮换或吊销即可。
4. **多智能体写同一终端**：设会话 `writerPolicy:"exclusive-lease"`（通过 PATCH/`reconfigure_session`），agent 写前 `lease_session claim`，长等待由服务端自动续租但请求结束不自动释放，写后 `release`；HTTP MCP 客户端务必设置合理 `timeoutMs`，外层掉线需要立刻让出租约时由 operator `lease_session release {force:true}`。需要严格只允许人工输入用 `human-only`，但 operator 角色始终可写。
5. **安全**：`/mcp` 与 REST 均为明文，默认 `--bind 0.0.0.0` 仅可信局域网；对外请加 TLS 反向代理/来源限制，不建议把 operator 角色连接给第三方。真实 token 只经一次性响应/模板内存传递，不写入仓库、共享文档、日志或浏览器存储；关闭/刷新面板后只能轮换获得新明文。审计 `dataPreview` 可能含业务敏感内容，请保护/定期归档 `audit.jsonl`。
6. **提交/发布**：本次未 commit/push、未部署、未更新 `release/`；若后续发布，需按既有发布流程由负责人另行构建/更新发布物（本次 `release/` 与版本号保持原样）。提交时仅加入源码、测试（含由 captain 决定是否纳入的 `test/e2e/`）、web、docs、README；不要提交 `tmp/`、`.agent-teams/`、`.ttyhub/`、`tmp_cli/` 或被忽略的 `dist/`、`public/`（除非发布流程另行处理）。

---

## 8. 签署

| 环节 | 角色 | 结论 |
| --- | --- | --- |
| 需求契约 | tech-lead（T1） | 冻结 v1.0.3，`pass` |
| 身份治理/会话协作/MCP/前端实现 | backend-engineer / session-engineer / mcp-engineer / web-engineer（T2–T5） | 完成 |
| 主实现整合与文档同步 | tech-lead（T6） | 完成 |
| 独立端到端验证 | qa-engineer（T7） | 通过：57/57 E2E、11/11 Chrome、三命令 exit 0 |
| 独立代码审查 | code-reviewer（T8） | **PASS**，无 blocker/high/medium，3 low 已处置（LOW-2 修复，LOW-1/LOW-3 入档） |
| 最终集成验收 | tech-lead（T9） | **通过**：最终 typecheck/test/build exit 0（53 文件 408 项），交付报告完成 |
