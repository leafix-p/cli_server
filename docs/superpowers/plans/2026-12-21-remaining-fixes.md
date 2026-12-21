# 剩余问题收尾实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 补齐剩余可落地的代码缺口：审计异步追加与日志轮转/清理、MCP 工具参数对等、网页/CLI 串口参数与自定义终端、静态检查与文档同步。

**Architecture:** 在现有配置、服务、路由与前端表单上做最小增量：`AuditLog`/`Journal` 增加可选大小上限轮转与异步写盘；MCP 工具只做参数校验与透传；网页表单和 CLI 仅扩展已有会话参数提交；所有行为沿用现有 HTTP/CLI 契约。

**Tech Stack:** Node.js 24、TypeScript、Fastify、Vitest、Vite、vanilla JS/TS 前端、Electron 桌面端（本次不涉及桌面壳）。

**Spec:** 本轮无独立 spec，依据 `docs/configuration.md`、`docs/http-api.md`、`docs/mcp.md` 与既有测试契约；交付前同步这些文档。

## Global Constraints

- 不新增运行时依赖。
- 不破坏现有 API 字段、错误码与兼容行为；新增字段均为可选。
- `npm test`、`npm run typecheck`、`npm run build`、桌面端 `npm test` 必须保持通过。
- 按仓库规则，未经用户明确授权不执行 git add/commit/push。
- 不修复下列明确设计边界/第三方环境问题：TLS/OAuth/CORS、串口 `prompt` 启发式、ConPTY `AttachConsole failed` 抖动、旧单会话 MCP token 的内存态/全局兼容语义、静态 `agent` token 旧全局权限。

## Review Focus

- 大文件轮转发生在追加边界时，查询/导出/恢复是否仍能按顺序读到 `.1` 与当前文件，不丢最后一行。
- 异步审计追加后，HTTP 响应完成前记录是否已落盘；查询是否能读到未落盘记录；写盘失败是否不抛异常且不阻塞业务。
- MCP 新参数省略时请求体必须与旧实现完全一致；非法类型/枚举必须返回 `BAD_REQUEST` 且不调用后端。
- 网页编辑串口高级参数时只提交变化字段；未修改参数不应触发串口重开。
- CLI/MCP 串口参数与 HTTP 取值一致（dataBits 5–8、stopBits 1/2、parity 枚举、rtscts 布尔）。

---

### Task 1: 审计异步追加 + 轮转；Journal 轮转

**Files:**
- Modify: `src/config.ts`（`limits.auditMaxBytes` 默认 10 MiB、`limits.journalMaxBytes` 默认 50 MiB，可 `0` 关闭）
- Modify: `src/server/audit.ts`
- Modify: `src/core/journal.ts`
- Modify: `src/server/app.ts`（构造 AuditLog 传 maxBytes；`onClose` flush/close）
- Modify: `src/server/service.ts`（Journal 构造传 maxBytes，含 restore/queryLog）
- Test: `test/audit.test.ts`、`test/audit-hooks.test.ts`、`test/journal.test.ts`

**Interfaces:**
- `AuditLog` 构造第二参数扩展 `{ now?, newId?, maxBytes?: number }`，新增 `flush(): Promise<void>`、`close(): Promise<void>`；`record()` 仍同步返回记录，后台异步追加。
- `Journal` 构造 `opts` 扩展 `{ subdir?, createDir?, maxBytes?: number }`；`.1` 备份 + 当前 `journal.jsonl`；`query`/`outText`/`readTail` 顺序覆盖旧→新。

- [x] 写失败测试：审计上限轮转、跨 `.1` 分页 cursor、异步延迟、写盘失败不抛、HTTP 完成后文件已含记录。
- [x] 实现异步缓冲（pending/inflight 队列、50ms/批量触发、`flush()` 串行、失败丢弃并记录日志）、轮转（rename 到 `.1`，覆盖旧备份）。
- [x] `AuditLog.query` 同步扫描 `.1` → 当前文件 → inflight → pending，保持 cursor/next 语义。
- [x] Journal 在 flush 前按上限轮转；`query`/`outText` 依次读取 `.1` → 当前；`readTail` 合并尾部历史与最新 `lastSeq`。
- [x] 验证：`npx vitest run test/audit.test.ts test/audit-hooks.test.ts test/journal.test.ts` 通过。
- [x] 更新 `docs/configuration.md`、`docs/http-api.md` 数据落盘/已知限制与配置表。

### Task 2: MCP 工具参数补齐

**Files:**
- Modify: `src/mcp/tools.ts`
- Modify: `src/mcp/usage.ts`
- Test: `test/mcp-tools.test.ts`、`test/mcp-http.test.ts`

**Interfaces:**
- `create_session` 新增可选参数：`dataBits`（5/6/7/8）、`stopBits`（1/2）、`parity`（none/even/odd/mark/space）、`rtscts`（boolean）、`encoding`（utf8/gbk/binary）、`writerPolicy`（shared/exclusive-lease/human-only），校验后原样写入 `POST /sessions` body；未传时 body 与旧实现一致。
- `write_session` 新增可选参数：`cursor`（number|string）、`silence`（非负 number）、`stripAnsi`（boolean）；`waitFor` 优先级保持 `pattern` > `waitPrompt` > `silence`；`cursor`/`stripAnsi` 透传到 `POST /write`。

- [x] 写失败测试：schema 属性、创建/写入透传、非法类型与枚举拒绝且不调用后端、默认 body 保持原样。
- [x] 实现参数校验与透传，更新 `get_usage` 说明。
- [x] 验证：`npx vitest run test/mcp-tools.test.ts test/mcp-http.test.ts` 通过。
- [x] 更新 `docs/mcp.md`、`docs/configuration.md` 中 MCP 暴露参数行与已知限制。

### Task 3: 串口高级参数与自定义终端（HTTP PATCH、网页、CLI）

**Files:**
- Modify: `src/server/routes/sessions.ts`（PATCH 接受 `dataBits/stopBits/parity/rtscts`；shell `args`）
- Modify: `src/server/service.ts`（`ReconfigureRequest` 与 `reconfigureNow` 处理新字段）
- Modify: `src/index.ts`（`create`/`open` 串口参数选项）
- Modify: `web/index.html`、`web/main.ts`（串口高级参数、自定义终端路径与参数）
- Test: `test/api-reconfigure.test.ts`、`test/api-shell.test.ts`、`test/mcp-tools.test.ts`（新增参数）

**Interfaces:**
- `PATCH /sessions/:id` 串口支持 `dataBits`、`stopBits`、`parity`、`rtscts`；shell 支持 `args: string[]`；任一出现即重开串口/重启终端，非法返回 400。
- 网页会话表单串口区新增数据位/停止位/校验/流控字段；终端下拉新增“自定义…”选项，显示可执行路径与参数输入；编辑时回填并仅提交变化字段。
- CLI `create`/`open` 新增 `--data-bits --stop-bits --parity --rtscts`。

- [x] 写失败测试：PATCH 串口新字段校验/透传、shell args 透传、MCP 参数透传相关回归。
- [x] 实现后端校验/reconfigure 更新；实现 CLI 选项与请求体。
- [x] 实现网页表单字段、回填、校验、差异提交、自定义终端解析与本地记忆（localStorage 仅新增可选值）。
- [x] 验证：`npx vitest run test/api-reconfigure.test.ts test/api-shell.test.ts`、`npm run typecheck`、`npm run build:web`。
- [x] 更新 `docs/http-api.md`、`docs/cli.md`、`docs/web-console.md`、`docs/configuration.md` 对应已知限制行。

### Task 4: 全量验证与文档收尾

- [x] 运行 `npm run typecheck`、`npm run build`、`npm test`、桌面端 `npm test`，确认全部通过。
- [x] 检查文档中 `未实现/未接入/未固定/需要HTTP/只列服务端预设` 等已解决条目是否已更新，保留真正设计边界说明。
- [x] 汇总所有改动文件与遗留设计边界，等待用户决定是否提交 Git。
