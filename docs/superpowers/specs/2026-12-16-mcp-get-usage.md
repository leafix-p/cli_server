# MCP 参数用法查询增量（2026-12-16）

> [文档索引](../../README.md) · [AI 与 MCP 接入](../../mcp.md) · [MCP 详细用法手册](../../mcp-manual.md) · [2026-12-15 冻结契约](2026-12-15-mcp-multi-client-design.md)

## 1. 背景与目标

2026-12-15 的冻结契约把 MCP 工具扩展到 14 个，并在 `initialize.instructions` 中返回固定工作流。实际接入时智能体只知道流程、不知道各工具的参数/默认值/示例，容易凭猜测调用或需要人类翻文档。

本次增量在冻结基线之上（接口向后兼容，仅加性修改）：

1. `initialize.result.instructions`（`MCP_INSTRUCTIONS`）改为**简版参数使用说明**：主动查询方式、通用 `id`/默认会话/身份/错误约定，以及常用工具的参数名、默认值与关键边界；开头明确提示调用 `get_usage`。
2. 新增第 15 个 MCP 工具 **`get_usage`**：纯本地、无副作用，让智能体主动按工具或主题查询完整使用方法。stdio 与 Streamable HTTP `/mcp` 共用同一实现。

非目标：不改任何业务工具的参数/返回/错误行为；不改 REST API、身份/作用域/租约/事件/审计/模板；不新增运行时依赖；不改变 version `0.1.0` 与 `release/`。

## 2. `instructions`（简版参数使用说明）

- 位置：`src/mcp/tools.ts` 的 `MCP_INSTRUCTIONS`，由 `createMcpServer` 传入 `Server` 的 `instructions`，在 `initialize` 响应的 `result.instructions` 返回；stdio 与 HTTP `/mcp` 逐字相同。
- 内容结构：`TTYHub 是终端与串口会话 broker 的 MCP 服务…`；【主动查询】get_usage 的三种调用与主题列表；【通用规则】`id`/默认会话/新 id/身份/错误/不泄露 token；【常用工具与参数】`list_sessions`、`list_ports`、`read_session`、`write_session`、`signal_session`、`create_session`、`rename_session`、`reconfigure_session`、`reconnect_session`、`close_session`、`wait_events`、`read_log`、`lease_session`；【更多】指向 `get_usage` 具体调用。
- 保持简洁（约 2.5K 字符），完整说明由 `get_usage` 按需返回，不把整本手册塞进初始化响应。

## 3. `get_usage` 工具契约

- 名称：`get_usage`；顺序：追加在原 14 个工具之后；无需 `id`，任何有效 MCP 凭据可调用（HTTP `/mcp` 仍走传输层每请求 Bearer 鉴权）。
- 输入 schema（`type:"object"`，无 required）：
  - `tool?: string`：工具名（15 个工具任意一个，含 `get_usage` 自身）；省略则回退到总览或 `topic`。
  - `topic?: string`：枚举 `quickstart`、`sessions`、`reading`、`writing`、`lease`、`events`、`access`、`errors`。
- 语义：
  - `get_usage({})` → 总览文本：工具简介、当前调用环境（stdio 默认会话 / 无默认会话提示）、通用约定、全部 15 个工具速查（签名 + 一句话用途）、详细查询入口。
  - `get_usage({tool})` → 该工具的 `# 名称 — 摘要`、完整原 description、`调用形式`、参数表（每个 inputSchema property：必填/可选、类型/枚举、description）、示例、注意事项、当前调用环境。文本带 `undefined` 视为缺陷。
  - `get_usage({topic})` → 对应主题说明文本 + 当前调用环境 + 指针。
  - 错误：`tool`/`topic` 同时给出 → `isError:true` `ApiError: BAD_REQUEST: tool and topic cannot both be provided; pass at most one`；非字符串（含 null/数字/布尔）→ `BAD_REQUEST`；未知工具/主题 → `BAD_REQUEST` 并在 message 列出全部可选项；不访问 broker API。
- 返回：MCP `content:[{type:"text",text:"<Markdown 说明>"}]`（不是 JSON 对象）；无副作用。
- 本地性：不调用任何 `ApiClient` 方法、不发 REST、不消耗配额、不产生 `mcp.tool_call`/会话审计；经 stdio 桥调用时即使 broker 不可达也能返回说明（stdio 进程本身仍需被客户端启动）；HTTP `/mcp` 本身依赖 broker 与已建立的 MCP 会话。任何输出都不包含 token/凭据。
- 运行时环境：`defaultSession` 来自 stdio `--session`（或旧默认会话行为）；HTTP 内嵌调用不传，显示“没有默认会话”。总览与单工具/主题文本末尾会反映默认会话 id（若有）。
- 实现拆分：`src/mcp/usage.ts` 提供：`USAGE_TOPICS`、`renderUsage(tools,{tool?,topic?,defaultSession?})`、摘要/示例/注意事项/主题文本；`tools.ts` 定义 `get_usage` schema、参数校验并调度 `renderUsage`；`server.ts` 重导出的 `TOOLS`/`MCP_INSTRUCTIONS` 自动包含新内容。

## 4. 文档同步

- README：MCP 基础用法工具计数 15、新增“让智能体主动查用法”说明与 `get_usage` 调用示例。
- `docs/mcp.md`：工具总览 15、`get_usage` 行 + 专门小节（本地性/参数/主题表/错误/示例）、AI 使用建议。
- `docs/mcp-manual.md`：接入验证、15 工具表、新增 5.8 主动查用法。
- `docs/cli.md`、`docs/architecture.md`、`docs/development.md`、`docs/http-api.md`、`docs/README.md` 同步。
- 2026-12-15 设计契约与验收报告作为历史基线保留原貌（14 工具时期）；新行为以本文及现行主题文档为准。

## 5. 测试与验收

- `test/mcp-tools.test.ts`：工具清单 15/顺序/`get_usage` schema；新 instructions 内容与长度边界；`get_usage` 总览/默认会话/逐工具参数表/逐主题/错误路径；所有 `get_usage` 调用不产生 `ApiClient` 调用。
- `test/mcp-http.test.ts`：官方 SDK 经 Streamable HTTP 验证 instructions 含 get_usage、tools/list 与 15 工具一致、`get_usage` 的 `{}`/`{tool}`/`{topic}` 正常、未知工具 `isError`、审计无 `get_usage` 的 `mcp.tool_call`。
- `test/mcp-stdio.test.ts`：真实 `ttyhub mcp` 子进程验证 initialize、tools/list 15、`get_usage` 三类查询、`--session` 反映到说明、不产生 `mcp.tool_call`。
- 全量 `npm run typecheck`、`npm test`、`npm run build` 通过；构建后 dist/public 更新。旧业务工具 14 个的行为测试保持不变通过。
