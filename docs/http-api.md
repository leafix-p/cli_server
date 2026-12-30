# HTTP 与 WebSocket API

> [文档索引](README.md) · [项目简介](../README.md) · [桌面端手册](desktop.md) · [AI 与 MCP 接入](mcp.md)

桌面端渲染器、MCP 与外部 HTTP 客户端都通过这套接口访问内嵌引擎。写脚本或自己的客户端时直接按本页调用。

## 基地址与请求约定

- HTTP API：`/api/v1`（下表中的路径都相对于它）。桌面渲染器静态资源在 `/`，WebSocket 在 `/ws/sessions/:id`，**MCP Streamable HTTP 在根路径 `/mcp`**（均**没有** `/api/v1` 前缀）；`/mcp` 的协议与工具见 [AI 与 MCP 接入](mcp.md#mcp-streamable-http-入口-mcp)。
- 请求与响应体都是 JSON（WebSocket 除外）。带请求体的请求必须设 `Content-Type: application/json`；`curl -d` 默认发 `application/x-www-form-urlencoded`，记得手动加头。
- 请求体上限 1 MiB。
- `GET /health` 匿名可用：
  ```bash
  curl -s http://127.0.0.1:8848/api/v1/health
  # {"ok":true,"app":"ttyhub","sessions":2}
  ```

## 鉴权与权限

### 静态三角色与智能体连接

| 角色 | 权限 |
| --- | --- |
| `operator` | 读 + 写 + 关闭/删除**任意**会话；可浏览 broker 主机目录；可管理 `AgentConnection`、查看审计、生成真实 token 模板 |
| `agent` | 读 + 写任意会话；只能删除/关闭**自己创建的**（`createdBy: "agent"`）会话；可浏览目录 |
| `viewer` | 只读；一切写操作 403；不能浏览目录；WebSocket 写入被拒收 |

token 与智能体连接说明见[配置、数据与限制](configuration.md#token智能体连接与权限)。

除静态三角色 token 外，还有三类有效 Bearer 凭据（详见 [AI 与 MCP 接入](mcp.md#先选对凭据静态-token-还是智能体连接)）：

| 凭据 | `credentialKind` | `actor` | 可见性/能力 |
| --- | --- | --- | --- |
| 静态角色 token（Bearer 或 `/login` cookie） | `static` | `static:<role>` | `scope="all"`，全局旧权限 |
| 会话专属 MCP token（旧「MCP 连接」弹窗签发，Bearer 或 cookie） | `session` | `session-mcp:<sessionId>` | `scope="all"`，角色取该连接实时角色；会话删除/重启失效 |
| `AgentConnection` token（**仅** `Authorization: Bearer`） | `agent` | `agent:<id>` | 实时 `role` + `scope`（`all`/`owned`/`selected`）+ `sessionIds` + `limits.maxSessions`；持久化在配置文件同目录 `agents.json`，只存 sha256 |

- 解析顺序：静态 token → 会话专属 token → `AgentConnection` token。`AgentConnection` token 不接受 cookie、`/login`、WebSocket `?token=`；`/login` 仅识别静态与会话专属 token。
- 请求同时带 `Authorization` 头与 cookie 时只按 Bearer 解析，Bearer 无效不会回退到 cookie。Bearer 方案名大小写不敏感，格式 `^Bearer\s+(.+)$`。`/mcp` 永远只认 Bearer、忽略 cookie。
- `AgentConnection` 的 `scope` 对**所有会话接口**生效：`GET /sessions` 只返回可见会话；会话不存在返回 `404 SESSION_NOT_FOUND`，存在但不可见返回 `403 SESSION_OUT_OF_SCOPE`（`/log` 见日志章节特例）。`owned` 仅该连接自己创建的会话；`selected` 为显式 `sessionIds` 加上自己创建的（自动可见）；`all` 全部。`GET /sessions/:id/mcp`、`PATCH|PUT /sessions/:id/mcp` 对 `AgentConnection` 一律 `403 FORBIDDEN`（防泄露静态/会话专属凭据）。
- 角色实时生效：`AgentConnection` 被 PATCH `role/scope/limits` 后下一个请求（含已建立的 HTTP MCP 会话）立即按新值；被降为 `viewer` 即只读；被吊销后 `401 AGENT_REVOKED`。
- 写权限补充：`role==="operator"` 可删任意可见会话；`role==="agent"` 时 `AgentConnection` 只能删自己创建的（`createdByConnectionId` 匹配），静态/会话专属凭据沿用 `createdBy==="agent"`；`viewer` 不可写不可删。`AgentConnection`（含 operator 角色）新建会话还受 `limits.maxSessions` 限制：统计其名下 `starting/running/reconnecting` 会话数，达到上限返回 `429 AGENT_LIMIT_REACHED`（`detail:{connectionId,limit,active}`）；`closed/failed` 不占额，`reuse=true` 命中不占新额。

### 两种携带方式

**1. MCP / HTTP 客户端 / curl / 远程智能体：Bearer token**

```
Authorization: Bearer <静态 token | 会话专属 token | ttyhub_ag_… 智能体连接 token>
```

`/api/v1/whoami` 可随时确认当前身份、角色、`scope`、`limits` 与 `capabilities`（见下文「身份与管理 API」）。

**2. 桌面渲染器或 HTTP 客户端：登录换 cookie**

`POST /login`（匿名）：

```bash
curl -s -X POST http://127.0.0.1:8848/api/v1/login \
  -H "content-type: application/json" -d '{"token":"<token>","remember":true}'
# {"role":"operator","csrfToken":"<随机串>"}
```

- 设置两个 cookie：`ttyhub_session`（HttpOnly、SameSite=Strict、Path=/）与 `ttyhub_csrf`（非 HttpOnly，供页面脚本读取）。
- `remember: true` 时两个 cookie 带 30 天有效期；不传或 false 为会话 cookie。
- **CSRF**：用 cookie 身份发出的所有非 GET/HEAD/OPTIONS 请求（包括 `POST /read`、`POST /write`）都必须带 `X-CSRF-Token: <csrfToken>`，与 `ttyhub_csrf` cookie 一致；请求带 `Origin` 时其 host 必须等于请求的 `Host`。Bearer 请求不做 CSRF 校验。`GET /health` 与 `POST /login` 不走鉴权。
- 无效 token 登录返回 `401 UNAUTHORIZED`。

### WebSocket 身份

- 桌面渲染器：用登录后的 `ttyhub_session` cookie。
- 原生或自动化客户端：在 URL 上带 `?token=<token>`。
- 为了防浏览器页面借用 URL token，`?token=` 只对非浏览器 `User-Agent` 生效（UA 含 `Mozilla` / `Chrome` / `Safari` / `Firefox` / `Edg/` 时忽略 query token）。认证失败以关闭码 `4401` 关闭连接；会话不存在以 `4404` 关闭。WS 只接受静态与会话专属 token（`AgentConnection` 仅 Bearer REST/`/mcp`）；WS `input` 写入受 `writerPolicy` 门禁（见「写策略与租约」）。

## 错误响应

业务错误统一返回 `{ "code": "...", "message": "...", "detail": ... }`（`detail` 可选；`message` 通常以 `CODE:` 开头）。HTTP 状态码映射：

| code | HTTP | 含义 |
| --- | --- | --- |
| `BAD_REQUEST` | 400 | 参数不合法、未知字段/类型错误、非法枚举、正则非法、`tailLines/ttlMs/limit` 非法、路径/目录不可读等 |
| `UNAUTHORIZED` | 401 | token 缺失/格式错误/无法识别（含登录 token 无效、已轮换的旧 token） |
| `AGENT_REVOKED` | 401 | token 属于已吊销的 `AgentConnection` |
| `FORBIDDEN` | 403 | 权限不足：viewer 写、非 operator 调管理/审计、agent 删非自有会话、CSRF 缺失/不匹配、跨源写、禁用真实模板、`force` 非 operator 等 |
| `SESSION_OUT_OF_SCOPE` | 403 | 会话存在但不在该 `AgentConnection` 的 `scope` 内（含 `/log` 可见性不通过） |
| `WRITER_POLICY_DENIED` | 403 | `human-only` 会话拒绝 agent 角色的写入/信号，无字节副作用 |
| `SESSION_NOT_FOUND` | 404 | 会话不存在或已销毁 |
| `PORT_NOT_FOUND` | 404 | 串口设备不存在 |
| `AGENT_NOT_FOUND` | 404 | `AgentConnection` id 不存在 |
| `PORT_BUSY` | 409 | 串口打不开：被占用、无权限或其他打开失败 |
| `SESSION_EXISTS` | 409 | 同一串口已被其他会话持有；`detail.existingId` 给出占用会话的 id |
| `AGENT_NAME_CONFLICT` | 409 | 连接名称大小写不敏感冲突（已吊销记录仍占名） |
| `AGENT_INACTIVE` | 409 | 对已吊销连接执行 PATCH 或 rotate-token |
| `LEASE_NOT_HELD` | 409 | renew 时没有自己的活跃租约（未持有/已过期） |
| `LEASE_HELD` | 423 | 租约被他人持有；`detail: { holder: "<actor>", expiresAt: number }` |
| `LEASE_REQUIRED` | 423 | `exclusive-lease` 下 agent 角色没有自己的活跃租约；`detail: { sessionId, policy: "exclusive-lease" }` |
| `QUOTA_EXCEEDED` | 429 | 超过全局会话数上限或内存环形缓冲预算 |
| `AGENT_LIMIT_REACHED` | 429 | 超过该连接的 `limits.maxSessions`；`detail:{connectionId,limit,active}` |
| `INTERNAL` | 500（或框架自身的状态码） | 非业务异常（含 agents 持久化失败） |

`/mcp` 外层还有 MCP 协议自身的 JSON-RPC 错误（如 `400/-32000` 缺 `Mcp-Session-Id`、`404/-32001 Session not found`、`406`），见 [AI 与 MCP 接入](mcp.md#mcp-streamable-http-入口-mcp)。

## 会话视图与状态

会话对象（列表项、详情、创建/修改的返回值）字段：

| 字段 | 说明 |
| --- | --- |
| `id` | 6 位小写 base32 会话 id（由安全随机数生成） |
| `kind` | `serial` 或 `shell` |
| `name` | 会话名，未设置为 `null` |
| `state` | `starting` / `running` / `reconnecting` / `closed` / `failed` |
| `head` | 当前内存 ring 中仍可用的最早 `seq` |
| `next` | 下一条将分配的 `seq`（= 已分配的最大 seq + 1），可作为“只看新输出”的初始游标 |
| `createdBy` | 旧字段：`role==="agent" ? "agent" : "operator"`，静态/会话专属 agent 仍据此决定删除 |
| `params` | 创建参数（串口参数或 shell 启动参数），修改连接参数后会更新 |
| `shell` | 终端会话为 `{ kind, command, distribution? }`：由服务端解析实际可执行文件后的显示身份（如 `powershell` / `pwsh` / `cmd` / `bash` / `wsl`；WSL 显式指定发行版时带 `distribution`）；串口会话为 `null` |
| `createdAt` | 会话创建时间（epoch ms） |
| `lastActivityAt` | 最近一次任意方向 chunk（`out`/`in`/`sys`）的时间；读取与租约操作不更新 |
| `lastOutputAt` | 最近一次 `out` 输出的时间，尚无输出为 `null` |
| `createdByActor` | 创建者 actor：`static:operator` / `static:agent` / `session-mcp:<sid>` / `agent:<连接id>` |
| `createdByConnectionId` | 创建者为 `AgentConnection` 时为其 id，否则 `null`（决定 owned/selected 归属与 agent 连接删除权限） |
| `writerPolicy` | 当前有效写策略：`shared` / `exclusive-lease` / `human-only`（`params.writerPolicy` 合法时取它，否则取 `config.defaults.writerPolicy`） |
| `lease` | 当前活跃租约快照或 `null`（过期即 `null`），字段见「写策略与租约」 |

状态流转：创建时 `starting`，适配器打开/进程启动成功变为 `running`；手动重连、串口重配或串口意外断开自动重连过程中为 `reconnecting`，成功后回到 `running`，失败或 `serial.reconnect.enabled=false` 时为 `failed`（终端重配失败也置 `failed`）；正常关闭、终端进程退出或空闲超时回收为 `closed`。串口自动重连同时记录 `sys` 事件并广播 `session_state`。

## 接口全表

路径相对 `/api/v1`：

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/health` | 匿名 | 健康检查 |
| POST | `/login` | 匿名 | 静态/会话专属 token 换 cookie + csrf（不接受 `AgentConnection` token） |
| GET | `/whoami` | 任意有效身份 | 当前身份、角色、scope、limits、capabilities |
| GET | `/agents` | operator | 列出智能体连接（`?includeRevoked=true` 含已吊销；默认仅 active） |
| POST | `/agents` | operator | 新建 `AgentConnection`；响应含一次性明文 `token` |
| GET | `/agents/:id` | operator | 连接详情（可返回已吊销记录） |
| PATCH | `/agents/:id` | operator | 修改名称/客户端/角色/范围/配额；不轮换 token，立即生效 |
| DELETE | `/agents/:id` | operator | 吊销连接（软删除，记录保留、名称仍占用；幂等） |
| POST | `/agents/:id/rotate-token` | operator | 轮换 token；响应含新一次性明文，旧 token 与旧 MCP 会话立即失效 |
| GET | `/audit` | operator | 审计 JSONL 查询：过滤、从新到旧分页 |
| GET | `/events` | 读 | 协作事件查询/长轮询（`since/kinds/sessionId/timeoutMs/limit`） |
| GET | `/mcp/templates` | 任意有效身份 | 客户端模板能力目录（目标/transport/格式/位置/占位符），无密钥 |
| POST | `/mcp/templates` | 读；真实 token 仅 operator | 渲染客户端接入模板（默认占位符；`includeToken:true` 仅实时 operator）；不写审计/日志 |
| GET | `/shells` | 读 | broker 主机可用终端预设列表 |
| GET | `/ports` | 读 | broker 主机串口列表（含占用状态） |
| GET | `/fs/dirs?path=` | operator / agent | 浏览 broker 主机目录（viewer 403） |
| GET | `/sessions` | 读 | 会话列表（`AgentConnection` 按 scope 过滤；增强 `SessionView`） |
| POST | `/sessions[?reuse=true]` | operator / agent | 创建会话（写入所有权元数据、每连接配额；`writerPolicy` 若提供须合法） |
| GET | `/sessions/:id` | 读 | 会话详情 |
| GET | `/sessions/:id/mcp` | 读（`AgentConnection` 403） | 生成该会话的本地/局域网旧版 stdio MCP 配置（未配置权限时 token 按调用者角色） |
| PATCH / PUT | `/sessions/:id/mcp` | operator（`AgentConnection` 403） | 配置该会话旧版 MCP 连接的权限（viewer / agent / operator；会话删除或重启失效） |
| GET | `/sessions/:id/export[?name=]` | 读 | 下载完整输出日志（流式） |
| PATCH | `/sessions/:id` | operator / agent | 改名（trim 1–64 无控制字符）/ 修改连接参数（重开串口、重启终端）/ 设置 `writerPolicy` |
| DELETE | `/sessions/:id` | operator；agent 仅自建 | 销毁会话并释放设备 |
| POST | `/sessions/:id/reconnect` | operator / agent | 手动重连 |
| POST | `/sessions/:id/read` | 读 | 增量读取 + 条件等待，或 `tailLines` 尾部读取 |
| GET | `/sessions/:id/read` | 读 | 增量读取（query 参数子集；支持 `tailLines`/`stripAnsi`） |
| POST | `/sessions/:id/write` | operator / agent（受写策略限制） | 写入 + 读取/等待输出；等待期间为租约持有者自动续租 |
| POST | `/sessions/:id/signal` | operator / agent（受写策略限制） | 写入 Ctrl-C / break 字节 |
| GET | `/sessions/:id/lease` | 读 | 查看当前会话租约与有效 `writerPolicy` |
| POST | `/sessions/:id/lease/claim` | operator / agent | 认领或延长自己的租约（`{ttlMs?}`） |
| POST | `/sessions/:id/lease/renew` | operator / agent | 续租（必须自己持有且未过期） |
| POST | `/sessions/:id/lease/release` | operator / agent | 释放自己的租约；`{force:true}` 仅 operator 可强制释放他人租约 |
| GET | `/sessions/:id/log` | 读 | 查询磁盘历史日志（可跨重启；scope 限制；参数严格校验） |
| GET | `/settings` | 读 | 读取系统技术设置、可选值与运行信息 |
| PATCH | `/settings` | operator | 修改并持久化系统技术设置 |
| WS | `/ws/sessions/:id`（无 `/api/v1`） | cookie 或静态/会话专属 query token | 双向实时流；`input` 受 `writerPolicy` 限制 |
| MCP | `POST/GET/DELETE /mcp`（无 `/api/v1`） | 仅 Bearer（静态/会话专属/`AgentConnection`） | Streamable HTTP MCP，有状态，每请求校验；与 stdio 共用 15 个工具与简版 `instructions`。`get_usage` 为纯本地工具（按 `tool`/`topic` 查询参数使用说明），不调用 REST、不产生 `mcp.tool_call` 审计 |

“读”= operator / agent / viewer 均可。除匿名接口外，缺少有效身份一律 `401 UNAUTHORIZED`；写接口遇到 viewer 返回 `403 FORBIDDEN`（`viewer token is read-only`）。

## 身份与管理 API

### `GET /whoami`（任意有效身份）

返回当前有效身份与能力。静态/session 身份 `connectionId/connectionName/limits` 为 `null`、`client="generic"`、`scope="all"`、`sessionIds=[]`；`AgentConnection` 返回其真实字段：

```json
{
  "actor": "agent:ag_3f9a1c2b7d40",
  "role": "agent",
  "via": "bearer",
  "credentialKind": "agent",
  "connectionId": "ag_3f9a1c2b7d40",
  "connectionName": "codex-builder",
  "client": "codex",
  "scope": "selected",
  "sessionIds": ["k2m9qa"],
  "limits": { "maxSessions": 8 },
  "capabilities": {
    "read": true,
    "write": true,
    "manageAgents": false,
    "readAudit": false,
    "renderRealTokenTemplates": false
  }
}
```

`via` 为 `bearer` 或 `cookie`；`write = role !== "viewer"`；`manageAgents/readAudit/renderRealTokenTemplates` 均为实时 `role === "operator"`。`whoami` 不写审计。可随时用它确认某个 token 的真实身份，不要凭客户端配置猜测权限。

### 智能体连接 `AgentConnection`

字段：`id`（`ag_` + 12 位小写十六进制）、`name`（去首尾空格后 1–64 字符、无控制字符、大小写不敏感唯一；已吊销记录也占名）、`client`（`generic|dsh|claude-desktop|claude-code|codex|cursor`，默认 `generic`）、`role`（`operator|agent|viewer`，默认 `agent`）、`scope`（`all|owned|selected`，默认 `owned`）、`sessionIds`（仅 `selected` 时非空；每项 `/^[a-z0-9]{1,24}$/i`、去重、最多 256）、`limits.maxSessions`（整数 1–64，默认 8）、`tokenHash`（仅内部/落盘，永不返回）、`createdAt/updatedAt/lastUsedAt/revokedAt`。

公开 `AgentView`（所有管理接口的 `agent`）：上述字段去掉 `tokenHash`，加 `status: "active"|"revoked"` 与 `activeSessions`（实时统计该连接名下 `starting/running/reconnecting` 会话数），`lastUsedAt/revokedAt` 未发生为 `null`。列表按 `createdAt` 升序、`id` 升序。

| 方法/路径（相对 `/api/v1`） | 权限 | 请求 | 成功响应 | 常见错误 |
| --- | --- | --- | --- | --- |
| `GET /agents` | operator | query `includeRevoked=true\|false` 默认 false | `200 { "agents": AgentView[] }` | 401/403/400（非法 includeRevoked） |
| `POST /agents` | operator | 严格字段 `{ name, client?, role?, scope?, sessionIds?, limits? }`；未知字段 400 | `201 { "agent": AgentView, "token": "ttyhub_ag_…" }` **明文仅此一次** | `400 BAD_REQUEST`、`409 AGENT_NAME_CONFLICT` |
| `GET /agents/:id` | operator | 无 | `200 { "agent": AgentView }`（含已吊销） | `404 AGENT_NOT_FOUND` |
| `PATCH /agents/:id` | operator | `{ name?, client?, role?, scope?, sessionIds?, limits? }` 至少一项；`limits` 可只给 `maxSessions` 与当前合并；未知字段/空对象 400 | `200 { "agent": AgentView }`；token 不变、下一请求立即生效 | `400`、`404 AGENT_NOT_FOUND`、`409 AGENT_INACTIVE`、`409 AGENT_NAME_CONFLICT` |
| `DELETE /agents/:id` | operator | 无 body | `200 { "ok": true, "agent": AgentView }`（软吊销：保留记录、`revokedAt` 非空；重复调用幂等） | `404 AGENT_NOT_FOUND` |
| `POST /agents/:id/rotate-token` | operator | 无 body 或 `{}` | `200 { "agent": AgentView, "token": "ttyhub_ag_…" }` **新明文仅此一次**；`updatedAt` 更新、`lastUsedAt` 保留 | `404 AGENT_NOT_FOUND`、`409 AGENT_INACTIVE` |

- 创建默认：`client="generic"`、`role="agent"`、`scope="owned"`、`sessionIds=[]`、`limits.maxSessions=8`。`sessionIds` 只在最终 `scope="selected"` 时允许非空且必填；改成 `all|owned` 自动清空；同次请求显式传非空 `sessionIds` 但最终 scope 非 selected →400。
- cookie operator 调用非 GET 必须带 `X-CSRF-Token`；Bearer operator 免 CSRF。管理操作写审计（见「审计」），不含 token/tokenHash。
- **token 与失效**：token 格式 `ttyhub_ag_` + 43 位 base64url（32 字节随机，256 位熵），只保存 `sha256` 小写十六进制；明文只在上面两个响应与 operator 请求的真实 token 模板中出现。成功用 active 连接 token 认证会更新 `lastUsedAt`（不改 `updatedAt`），首次使用立即持久化，之后同一连接 30 秒内的认证只更新内存、合并写盘。轮换后旧 token 立即 `401 UNAUTHORIZED`；吊销后 `401 AGENT_REVOKED`；两者都立即关闭该连接的 HTTP MCP 会话。修改角色/范围/配额不轮换 token，已建立的 HTTP MCP 会话下一请求即按新值执行。吊销不销毁该连接已创建的会话。
- **持久化**：`agents.json` 与当前配置文件同目录（`serve -c <path>` 时为该文件同目录，默认 `~/.ttyhub/agents.json`），格式 `{"version":1,"agents":[...含tokenHash...]}`，写临时文件后 rename 原子替换；缺文件视为空且读取不创建文件；内容损坏或版本不对时启动失败（不会当空文件覆盖）。`buildApp` 未传 `configFile`/`agentsFile` 时纯内存。`lastUsedAt` 持久化失败忽略；其它变更持久化失败返回 500 且内存不变。

## 事件长轮询：`GET /api/v1/events`

权限：任意有效身份（含 viewer、`AgentConnection`）。只返回调用者 scope 可见会话的事件；事件只在进程内（缓冲 1000 条，重启 id 从 1 重新开始）。查询参数（空字符串等同省略）：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `since` | 省略：从当前尾部 `lastId` 之后开始，只关注新事件 | 显式非负整数 n：返回 `id > n` 的事件（`since=0` 回放当前缓冲）；`n > lastId` 按 `lastId` 处理；非法 400 |
| `kinds` | 全部 | 逗号分隔事件名；未知/空名 400；重复去重 |
| `sessionId` | 无 | 精确过滤；不可见/不存在只得到空结果不报错 |
| `timeoutMs` | `0` | 非负整数；`>30000` 截到 30000；`0` 立即返回；非法/负数 400 |
| `limit` | `100` | 整数 ≥1；`>500` 截到 500；非法 400 |

响应 `200 { events: HubEvent[], next: number, timedOut: boolean, dropped?: {from:number,to:number} }`：

- `HubEvent = { id, type, ts, sessionId, actor, data }`；`id` 从 1 全局单调递增；`actor` 为触发者 actor，系统/进程退出为 `null`；`data` 为元数据对象。
- `next` 是下次请求的 `since`：有候选时，若候选数超过 `limit` 则 `next` 为最后返回事件的 id，否则为响应决策时的 `lastId`；无匹配时推进到当前 `lastId`（跳过被过滤/不可见事件）。客户端每次把 `next` 当 `since` 续读即不重不漏；多个并发长轮询各自独立。
- `timedOut:true` 且 `events:[]` 表示长轮询等到上限没有匹配事件，不是错误；有事件返回或立即轮询时 `timedOut:false`。
- `dropped` 仅在请求开始时 `since` 与缓冲首之间存在已淘汰事件时出现：`{from: since+1, to: oldestBufferedId}`（半开 id 区间，已永久丢失）。正常按 `next` 续读不会丢；出现缺口后从本次 `events`/`next` 继续，缺口只在本次报告。

事件类型、触发与 `data`：

| type | 触发时机 | `data` |
| --- | --- | --- |
| `session_created` | 创建成功并置 `running` 后（创建失败不发） | `{ kind, name, state:"running", createdBy, createdByConnectionId }` |
| `session_state` | 创建完成后每次实际 `state` 变化（`reconnecting/running/failed/closed` 等） | `{ from, to }` |
| `session_closed` | 每个会话实例恰一次：DELETE/close_session → `deleted`；shell 进程自行退出 → `process_exit`；`limits.idleTimeoutMs` 自动回收 → `idle`（先自行退出后再 DELETE 不重发） | `{ reason: "deleted"\|"process_exit"\|"idle" }` |
| `session_renamed` | 名称实际变化 | `{ oldName, newName }` |
| `session_reconfigured` | 实际应用 `path/baudRate/dataBits/stopBits/parity/rtscts/shell/cwd/args` 或设置了 `writerPolicy`（只改名不发此事件） | `{ changes: string[], writerPolicy }` |
| `lease_claimed` | 租约从无/过期变为活跃的新 claim（同 owner 延长不重发） | `{ owner, role, ttlMs, expiresAt }` |
| `lease_released` | 显式 release、operator force、DELETE 清理活跃租约 | `{ owner, reason: "released"\|"forced"\|"session_closed" }` |

`session_state` 与 `session_closed` 的 actor：由请求触发时为调用者 actor，进程自行退出为 `null`，空闲自动回收为 `system:idle`。租约过期不自动发事件。事件只提供元数据，不包含终端输出正文；`GET /events` 本身不写普通审计，作为 MCP `wait_events` 工具调用时由 `mcp.tool_call` 覆盖。

## 写策略与租约

### `writerPolicy`

有效策略取 `session.params.writerPolicy`（合法枚举时），否则 `config.defaults.writerPolicy`（默认 `shared`）。`POST /sessions` 或 `PATCH /sessions/:id` 提供非法值返回 `400 BAD_REQUEST`；已创建会话的 `writerPolicy` 仅 `operator` 可通过 PATCH 修改（`agent` 返回 `403 FORBIDDEN`），修改后立即生效并存回 `params.writerPolicy`，不清除已有租约；发 `session_reconfigured`（`changes` 含 `writerPolicy`）。

身份按**实时 `identity.role`** 分类：`operator` 角色（静态/cookie/operator 角色 `AgentConnection`）一律豁免；`agent` 角色（静态 `agent`、agent 角色 `AgentConnection`、agent 角色会话专属 token）受限；`viewer` 先被 `403 FORBIDDEN` 拒绝。`AgentConnection` 被 PATCH 改角色后下一请求立即改变分类；请求体写入的 `source` 仍为旧规则：`role==="agent"` → `agent`，否则 `human`。

| 策略 | operator 角色 | agent 角色 |
| --- | --- | --- |
| `shared`（默认） | 写入/信号允许，无需租约 | 写入/信号允许，无需租约；显式租约可管理但不阻塞 |
| `exclusive-lease` | 写入/信号允许，无需租约；不续租、不抢占他人租约；可穿插输出 | 写入/信号必须持有自己（`owner === identity.actor`）的活跃租约：无/过期 `423 LEASE_REQUIRED`；他人持有 `423 LEASE_HELD`（`detail.holder`、`detail.expiresAt`） |
| `human-only` | 写入/信号允许 | 写入/信号一律 `403 WRITER_POLICY_DENIED`（`detail:{policy:"human-only",sessionId}`），不写入任何字节（含信号、半行 CR） |

受策略约束的操作：`POST /sessions/:id/write`、`POST /sessions/:id/signal`、MCP `write_session`/`signal_session`（同一 REST）与 WebSocket `type:"input"`（被拒回 `{"type":"error","message":"..."}` 且不写字节）。改名、重配、重连、关闭、租约管理不受策略限制。门禁在写锁/写字节之前，被拒无 `in` chunk、无 lineGuard 变化。

### 租约 REST 与 `LeaseManager`

租约按会话唯一、进程内保存；`owner` 为调用者 actor（同一 `AgentConnection` 的多个会话/请求共享 owner；静态 `agent` 共享 `static:agent`）。默认 TTL `30000 ms`，显式 `ttlMs` 必须是 5000–300000 的整数，否则 400。过期按 `now >= expiresAt` 惰性判定，视同无租约；无过期事件。TTL 省略：新 claim 用 30000；同 owner 再次 claim 或 renew 沿用现有 `ttlMs`；显式给出则更新 `ttlMs` 并重新计时。

`LeaseRecord = { sessionId, owner, role, ttlMs, claimedAt, expiresAt }`，响应与 `SessionView.lease` 使用同一结构。

| 方法/路径（相对 `/api/v1`） | 权限 | 请求 body | 成功响应 | 错误 |
| --- | --- | --- | --- | --- |
| `GET /sessions/:id/lease` | 读（viewer 可查） | 无 | `200 { sessionId, writerPolicy, lease: LeaseRecord\|null }` | 404/403 |
| `POST /sessions/:id/lease/claim` | operator/agent | `{ ttlMs? }` 严格字段 | `200 { sessionId, writerPolicy, lease }`；新租约或同 owner 延长；新的活跃 claim 发 `lease_claimed` | 423 `LEASE_HELD`、400 |
| `POST /sessions/:id/lease/renew` | operator/agent | `{ ttlMs? }` | `200 { sessionId, writerPolicy, lease }`；仅自己 active 时延长 | 409 `LEASE_NOT_HELD`（无/过期）、423 `LEASE_HELD`（他人）、400 |
| `POST /sessions/:id/lease/release` | operator/agent；`force:true` 仅 operator | `{ force?: boolean }` | `200 { sessionId, writerPolicy, lease:null, released:boolean, releasedOwner:string\|null }`；实际释放发 `lease_released`（reason `released` 或 `forced`） | 423 `LEASE_HELD`（他人持有且未 force）、403（非 operator force）、400 |

- claim 同 owner 对 active 租约再次调用只延长：`claimedAt` 保持、`ttlMs` 可更新、不发新事件；过期后再 claim 视为新租约并重发 `lease_claimed`。release 无活跃租约幂等成功 `released:false, releasedOwner:null`；他人持有且非 force `423 LEASE_HELD`；operator `force:true` 释放任何活跃持有者并记 `forced`。`force:false` 等同普通 release，非 boolean →400。
- **写等待期间自动续租**：`POST /sessions/:id/write` 进入写入路径时若调用者已是该会话活跃租约 owner（不论策略），服务端每 1000 ms 执行一次「仅当当前 active 且 owner 仍为自己」的续租（延长到 `now + 现有 ttlMs`），覆盖写入与 `waitFor` 等待直到请求完成/失败/客户端断开，`finally` 清除定时器。请求结束**不自动释放**租约。若期间租约被 operator force 释放或过期，后续 tick 不会复活它。operator 写入若自己不是 owner 不续租、不触碰他人租约。`signal`/WS 写入同样走续租包装（耗时短）。经 Streamable HTTP `/mcp` 内嵌调用 `write_session`/`wait_events` 时，外层 HTTP 断开也会取消内层 REST 等待并停止续租。
- 会话 `DELETE`/`close_session` 会清掉该会话租约；若有活跃持有者，先发 `lease_released {owner:原owner, reason:"session_closed"}`（actor 为删除者），之后发关闭事件。进程退出但未删除会话时租约只按 TTL 过期。

## 审计：`GET /api/v1/audit`

追加式 JSONL，仅 operator 可查询（实时 `role==="operator"`，含 operator 角色 `AgentConnection`）；非 operator `403 FORBIDDEN`。文件位置与 `agents.json` 同规则：`AppDeps.auditFile` 显式优先，`null` 纯内存，否则与当前配置文件同目录的 `audit.jsonl`，无 `configFile` 时纯内存。当前文件超过 `limits.auditMaxBytes`（默认 10 MiB，`0` 关闭）时轮转为 `audit.jsonl.1`（只保留 1 份备份），查询与分页按顺序覆盖 `.1` 和当前文件。每行一条 `AuditRecord`：

```ts
interface AuditRecord {
  id: string;                 // UUID
  ts: number;                 // epoch ms
  actor: string | null;       // identity.actor；未认证失败为 null
  role: "operator"|"agent"|"viewer" | null;
  via: "bearer" | "cookie" | "none";
  connectionId: string | null;
  connectionName: string | null;
  action: string;             // 见下表
  sessionId: string | null;
  method: string | null;      // HTTP 方法
  path: string | null;        // 实际请求路径（不含 query）
  status: number | null;      // HTTP 状态码
  ok: boolean;                // status < 400
  errorCode: string | null;   // 业务错误码，成功 null
  detail: Record<string, unknown> | null;
}
```

动作：`agents.list/create/get/update/revoke/rotate_token`；`session.create/delete/rename/reconfigure/reconnect/read/write/signal`；`lease.status/claim/renew/release`；以及经由 MCP 工具调用产生的 `mcp.tool_call`。`PATCH /sessions/:id` 只含 `name` 记 `session.rename`，含 `path/baudRate/dataBits/stopBits/parity/rtscts/shell/cwd/args/writerPolicy` 记 `session.reconfigure`。`session.write.detail = { mode, dataBytes, dataPreview, dataTruncated }`：`dataBytes` 为原始字符串 UTF-8 字节数；`dataPreview` 为前 200 个 Unicode 码点，超长时追加 `…` 且 `dataTruncated:true`，否则为完整内容；不记录组合后的写入字节。`agents.create` 成功 detail 含 `agentId/name/role/scope/client/maxSessions`；失败只含可用的 name；`agents.update` 记 `agentId/fields`；rotate 只记 `agentId`。所有失败请求（含认证失败 actor=null）也记录，`ok:false`、`errorCode` 为业务码或 `INTERNAL`/`BAD_REQUEST`。

`mcp.tool_call`：任何已认证 `/api/v1/*` 请求带 `x-ttyhub-mcp-tool: <tool>`（`^[a-z0-9_]{1,64}$`）时，在该请求的普通动作记录（若有）之外额外追加一条 `action:"mcp.tool_call"`，`detail:{ tool, restAction, restStatus }`，`sessionId` 取普通动作的会话 id（无则 null）。stdio `ApiClient` 与 HTTP MCP 内嵌客户端都会带该头。因此一次 `write_session` 可产生 `session.write` + `mcp.tool_call` 两条；`list_ports`/`whoami`/`wait_events`/`read_log` 等没有普通动作的请求仍产生 `mcp.tool_call`。工具在本地校验阶段就失败（如缺 id、未知工具）未触达 REST 时无审计。

**脱敏与排除**：绝不记录 `Authorization`/cookie/请求头原文、静态或连接 token、`tokenHash`、模板内容；`detail` 递归把键名 `token`、`tokenHash`、`authorization`、`cookie`、`password`、`secret` 的值替换为 `"[REDACTED]"`，字符串中出现 `ttyhub_ag_…` 片段替换为 `"[REDACTED_TOKEN]"`。`detail.dataPreview` 按上文保留写入内容前 200 码点，仍可能含敏感业务内容，请保护审计文件。不写审计：`/health`、`/login`、`GET /audit` 自身、`GET|POST /mcp/templates`、`GET /whoami`、`GET /events`（仅 MCP 头产生 `mcp.tool_call`）、`/settings`、`/ports`、`/shells`、`/fs/*`、`/sessions/:id/log`、`/sessions/:id/export`、`/sessions/:id/mcp`、`/ws/*` 以及 `/mcp` 外层 HTTP 请求本身。追加采用异步缓冲落盘（请求响应发出前等待本请求记录落盘，不阻塞事件循环）+ 自动补换行（若旧文件末尾损坏缺换行）；写盘失败静默忽略并记日志，不影响业务响应。达到 `limits.auditMaxBytes` 时轮转为 `.1` 并只保留 1 份备份。

查询参数（空字符串等同省略）：`limit` 默认 100（整数 ≥1，>500 截到 500）；`cursor` 上一页 `next`（记录 id，返回更旧记录；未知 id →400）；`actor`、`action`、`sessionId` 精确匹配；`role` = `operator|agent|viewer`；`ok` = `"true"|"false"`；`since`/`until` 为 epoch ms 数值且**均含边界**。响应 `200 { records: AuditRecord[], next: string | null }`，按文件顺序**从新到旧**分页；`next` 非空表示还有更旧的匹配记录。读取时逐行解析，跳过空行、损坏的尾行/中间行与缺必要字段的行（不重写文件）；文件不存在/空返回 `{records:[],next:null}`。

## 客户端接入模板：`GET|POST /api/v1/mcp/templates`

- `GET /mcp/templates`：任意有效身份。返回 `{ targets: [{ target, transports, format, location }], tokenPlaceholder: "<YOUR_TTYHUB_TOKEN>", tokenEnvVar: "TTYHUB_TOKEN", network: { bind, port, lan: { available, url, addresses, reason? } } }`，目标顺序 `generic,dsh,claude-desktop,claude-code,codex,cursor`，无任何密钥。`network.port` 为实际监听端口（`req.socket.localPort || config.port`）；`network.lan` 按 `config.bind` 与当前设备网卡探测（不依赖请求 Host）：通配监听时为排序后的设备 IPv4 候选（实体网卡私有 IPv4 优先，虚拟/VPN/代理靠后；`url=addresses[0]`）；具体非回环监听时为 `http://<bind>:<port>`；回环监听或未探测到 IPv4 时 `{available:false,url:null,addresses:[],reason:"…"}`。桌面端模板「局域网 / 自定义地址」留空时即使用该 `lan.url`；目录响应仍 `Cache-Control: no-store`、不写审计。
- `POST /mcp/templates`：`auth.requireRead`；body 严格字段（未知字段 400）：`target`（必填）、`transport?`、`url?`、`command?`、`entry?`、`cwd?`、`serverName?`、`sessionId?`、`includeToken?`、`token?`、`tokenEnvVar?`。默认 `url` 取 `${req.protocol}://${req.headers.host}`，否则 `http://127.0.0.1:${config.port}`；`command=process.execPath`、`entry=process.argv[1] ?? "dist/index.js"`、`cwd=process.cwd()`。成功率 `200 { "templates": RenderedTemplate[] }`，`Content-Type: application/json`，`Cache-Control: no-store`。错误为 `400 BAD_REQUEST` / `403 FORBIDDEN`，消息不回显 token。
- 默认 `includeToken:false`：输出占位符 `<YOUR_TTYHUB_TOKEN>`、`includesToken:false`；请求若带 `token` 被忽略且不回显。`includeToken:true`：必须实时 `role==="operator"`（否则 403），且 `token` 为非空、≤512 字符、不含空白/控制字符的字符串（否则 400）；输出真实 token 并 `includesToken:true`。对已有连接服务端无法找回明文，只能重新轮换或用占位符。
- 该接口的请求/响应完全不写审计与普通日志，不落任何持久文件；响应含真实 token 时只应在内存展示/复制。模板的适用 transport 与完整片段见 [AI 与 MCP 接入](mcp.md#客户端接入模板)。

## 创建会话

`POST /sessions`，可能需要 `?reuse=true`，权限 operator / agent，成功返回 `201` 与会话视图；`reuse=true` 命中已有会话时返回 `200` 与已有会话视图。

| 字段 | 类型 | 适用 | 说明 |
| --- | --- | --- | --- |
| `kind` | `"serial"` \| `"shell"` | 必填 | 会话类型 |
| `name` | string | 两者 | 可选会话名称；规则同改名（trim 后 1–64 字符且不含控制字符，否则 400） |
| `path` | string | serial 必填 | 串口设备节点，如 `COM11`、`/dev/ttyUSB0` |
| `baudRate` | number | serial | 波特率，默认 115200 |
| `dataBits` | number | serial | 默认 8（5–8） |
| `stopBits` | number | serial | 默认 1（1 或 2） |
| `parity` | string | serial | 默认 `none`（serialport 支持的校验方式） |
| `rtscts` | boolean | serial | 硬件流控，默认 false |
| `shell` | string | shell | 预设名（`powershell` / `pwsh` / `cmd` / `bash` / `wsl` 等，Linux 还支持 `sh` / `zsh`）或可执行文件绝对路径；缺省用配置 `shell.default` |
| `args` | string[] | shell | 追加传给 shell 的参数 |
| `cwd` | string | shell | 工作目录；未传或为空串时使用默认工作目录（`workspace.defaultDir` / `TTYHUB_WORKDIR`，均未设置时为 `<项目根>/tmp_cli`，自动创建），显式路径原样使用 |
| `cols` / `rows` | number | shell | PTY 初始列/行数，默认 120 / 30 |
| `encoding` | string | 两者 | 可选：`utf8` / `gbk` / `binary`，缺省用 `defaults.encoding`；其他值 `400 BAD_REQUEST` |
| `writerPolicy` | string | 两者 | 可选：`shared` / `exclusive-lease` / `human-only`；其它值 `400 BAD_REQUEST`；写入 `params.writerPolicy` 并立即生效 |
| `elevated` | boolean | shell | 可选，默认 false；仅 Windows 上的 `operator` 可设为 true，提交后由 UAC 启动高权限终端宿主。管理员会话强制 `human-only`，对非 operator 隐藏且禁止 MCP 接入；非法类型/串口使用/非 operator 均拒绝 |

- **所有权**：新会话记录 `createdBy`（旧规则 `role==="agent" ? "agent" : "operator"`）、`createdByActor`（创建者 actor）与 `createdByConnectionId`（`AgentConnection` 的 id，否则 `null`）。`GET /sessions`、会话详情及各操作对 `AgentConnection` 按 scope 限制（不可见 `403 SESSION_OUT_OF_SCOPE`）。
- **设备独占**：同一串口同一时刻只允许一个会话持有。重复创建返回 `409 SESSION_EXISTS`（`detail.existingId` 为已有会话 id）。`?reuse=true` 时若同一 `path` 已有会话且调用者可见，直接返回已有会话（200）而不新建、不占配额；若已有会话不可见则按未命中处理返回 `409 SESSION_EXISTS`。复用只对 serial 的 `path` 生效，终端会话不复用。
- 串口打开失败会被映射为 `PORT_BUSY`（409）或 `PORT_NOT_FOUND`（404）；创建失败不会在列表中留下残留会话。
- 终端预设解析失败或进程启动失败返回错误；`shell.default` 默认 Windows 为 `powershell`、Linux 为 `bash`。
- **管理员终端**：`elevated:true` 通过 UAC 启动独立高权限 Node 宿主，宿主只持有该会话的 ConPTY；普通权限管道桥用 Windows 进程令牌确认客户端已提权后才转发流量，broker、串口和其他会话不提权。`PATCH /sessions/:id` 也可修改 `elevated`，会重启终端并重新请求 UAC，并立即撤销该会话旧 MCP 凭据。列表/详情/日志/导出/WS/MCP 对非 operator 静态凭据（包括 operator 角色 AgentConnection 与 MCP 会话 token）不可见；有效 `writerPolicy` 恒为 `human-only`，不能被改成其他策略。
- **配额**：全局：会话数达到 `config.limits.maxSessions`（默认 16），或按当前会话数估算的 ring 内存超出 `limits.ringBytesTotal`，返回 `429 QUOTA_EXCEEDED`。每连接：`AgentConnection`（含 operator 角色）的活跃（`starting/running/reconnecting`）自建会话达到 `limits.maxSessions`（默认 8）→ `429 AGENT_LIMIT_REACHED`（先于全局检查，`detail:{connectionId,limit,active}`）；`closed/failed` 不占额。
- `params` 保存创建参数；`encoding` 会接入会话流式解码；`match` 等未接入字段不会生效（见 [已知限制](configuration.md#已知限制)）。

```bash
# 终端会话，带工作目录与启动参数
curl -s -X POST http://127.0.0.1:8848/api/v1/sessions \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"kind":"shell","shell":"pwsh","args":["-NoProfile"],"cwd":"D:/work/demo","name":"构建"}'

# 串口，显式指定非 8N1 参数
curl -s -X POST http://127.0.0.1:8848/api/v1/sessions \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"kind":"serial","path":"COM11","baudRate":115200,"dataBits":8,"stopBits":1,"parity":"none","rtscts":false}'
```

## 查询、销毁与重连

### 会话列表与详情

- `GET /sessions` → `{ "sessions": [视图...] }`，按创建顺序；`AgentConnection` 只看到 scope 可见会话。
- `GET /sessions/:id` → 会话视图；不存在 `404 SESSION_NOT_FOUND`；存在但对 `AgentConnection` 不可见 `403 SESSION_OUT_OF_SCOPE`。

### 销毁会话

`DELETE /sessions/:id`：

- 必须先通过 scope。`operator` 角色可删任意可见会话；`agent` 角色：`AgentConnection` 只能删自己创建的（`createdByConnectionId` 匹配），静态/会话专属凭据沿用 `createdBy: "agent"`；否则 `403 FORBIDDEN`，viewer `403`。
- 关闭串口/结束 PTY、flush 并关闭 journal、从注册表移除并释放设备占用，返回 `{ "ok": true }`。
- 删除后会话的 journal 文件仍留在 `dataDir`，`GET /sessions/:id/log` 依然能查询这段历史。
- 副作用：清理该会话租约（若有活跃租约先发 `lease_released reason:"session_closed"`），发 `session_state`（若状态变化）与一次 `session_closed {reason:"deleted"}`，并移除该会话的旧版 MCP 专属 token。

### 手动重连

`POST /sessions/:id/reconnect`，权限 operator / agent（cookie 需 CSRF），成功返回会话视图：

- **串口**：记 `sys` 事件 `reconnect`，状态置 `reconnecting`，关闭当前端口并按 `params` 重新打开；成功回 `running`，失败置 `failed` 并返回错误。串口意外断开时适配器本身会自动重连，此接口用于手动重开。
- **本地终端**：只记录 `sys` 事件 `reconnect`，**不重启进程**；返回当前视图。终端进程已退出时不会靠这个接口复活，可改用会话设置重新保存终端配置来重启进程，或新建会话。

## 修改会话设置

`PATCH /sessions/:id`，权限 operator / agent（cookie 需 CSRF），成功返回更新后的会话视图。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `name` | string | 改名，去首尾空格后 1–64 字符且不含控制字符（否则 400），随时生效，只记元数据与 `sys` 事件；名称实际变化发 `session_renamed` |
| `path` | string | serial：新端口，不能为空且会被 trim；空字符串报 `BAD_REQUEST` |
| `baudRate` | number | serial：新波特率，必须是正安全整数，否则 `BAD_REQUEST` |
| `dataBits` | number | serial：数据位 5/6/7/8，否则 `BAD_REQUEST` |
| `stopBits` | number | serial：停止位 1/2，否则 `BAD_REQUEST` |
| `parity` | string | serial：`none` / `even` / `odd` / `mark` / `space`，否则 `BAD_REQUEST` |
| `rtscts` | boolean | serial：硬件流控，非布尔值 `BAD_REQUEST` |
| `shell` | string | shell：新的终端预设或可执行路径 |
| `cwd` | string | shell：新的工作目录 |
| `args` | string[] | shell：新的启动参数数组；非字符串数组 `BAD_REQUEST` |
| `writerPolicy` | string | `shared` / `exclusive-lease` / `human-only`；其它值 `400 BAD_REQUEST`；仅 `operator` 可修改，`agent` 调用返回 `403 FORBIDDEN`。写入 `params.writerPolicy` 并**立即实际生效**（见「写策略与租约」），不清除已有租约；发 `session_reconfigured`（`changes` 含 `writerPolicy`） |

只处理与当前会话类型匹配的连接参数字段（serial 看 `path`/`baudRate`/`dataBits`/`stopBits`/`parity`/`rtscts`，shell 看 `shell`/`cwd`/`args`），其他字段忽略。**是否重开/重启只看字段有没有出现在请求体里，不看数值是否变化**：只发 `name` 不会重开；带了任一 serial 连接字段就会重开串口（即使和当前值相同），带了 `shell`/`cwd`/`args` 任一字段就会重启终端。调用方应只发送真正要改的字段（桌面端的会话设置就是这样做的）。

- **只改名称**：不重开设备，不重启进程。
- **改串口连接参数**（`path`/`baudRate`/`dataBits`/`stopBits`/`parity`/`rtscts` 任一出现）：先校验新端口未被其他会话占用（被占用 → `409 SESSION_EXISTS`，`detail.existingId`，原参数不变）；记 `sys` 事件 `reconfigure`，状态 `reconnecting`，关闭旧端口，按新参数打开。成功后更新 `params` 并把设备占用映射重绑到新端口，状态 `running`。**失败时**保留原参数，并按旧参数尝试重新打开原端口：恢复成功状态回 `running`，恢复失败置 `failed`；无论恢复与否都把新参数导致的错误返回给调用方。
- **改终端配置**（`shell`/`cwd`/`args` 任一出现）：记 `sys` 事件 `reconfigure`，关闭旧 PTY（等待退出，最多约 2 秒）并用新配置启动新进程；正在运行的命令会被结束。成功后更新 `params` 并回 `running`；启动失败置 `failed` 并返回错误（没有旧进程回退）。
- 重配不会换会话 id，journal 继续写入同一会话，历史日志保留。
- 成功应用连接参数重配发 `session_reconfigured`（`changes` 为实际生效的 `path/baudRate/dataBits/stopBits/parity/rtscts/shell/cwd/args` 子集，按该顺序，并带当前有效 `writerPolicy`）；只改名不发 `session_reconfigured`；同时改名+重配两者都发。`PATCH` 对 `AgentConnection` 需要会话可见且非 viewer。

```bash
curl -s -X PATCH http://127.0.0.1:8848/api/v1/sessions/<id> \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"name":"板子1","baudRate":921600}'
```

## 读取：`POST /sessions/:id/read`

权限为读。增量读取会话输出，可带条件等待。请求体字段：

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `cursor` | number \| string | `session.next - 1` | 上次响应返回的游标；默认值表示只看之后的新数据。`0` 表示从头读取 ring 中仍保留的数据 |
| `until` | object | 无 | 等待条件，满足任一即返回，见下表 |
| `timeout` | number(ms) | `defaults.readTimeoutMs`（25000） | 等待超时，服务端上限 120000；超时返回 `timedOut: true` |
| `maxBytes` | number | `defaults.maxBytes`（256 KB） | 单次读字节上限，服务端上限 4 MiB；`more: true` 表示被截断，应带返回的 `cursor` 立即续读 |
| `stripAnsi` | boolean | `false` | 只影响返回的 `text`（去掉 ANSI 转义），不改存储与 `seq` |
| `tailLines` | number | 无（不进入 tail 模式） | 提供时切换为**尾部读取**：整数 1–5000，忽略 `cursor/until/timeout/maxBytes`，立即返回 `TailView`（见下） |

### `until` 条件（满足任一即返回）

| 条件 | 语义 | 建议用途 |
| --- | --- | --- |
| `silence: 800` | 最后一个 `out` 数据块之后静默 800 ms；进入等待时如果一直没有新数据，计时从请求到达时开始 | 串口、通用 |
| `pattern: "done"` | 输出文本命中正则（JavaScript `RegExp` 语法；非法正则 400；单次匹配在隔离上下文执行并限制约 50ms，超时返回 400 `BAD_REQUEST`） | 找特定日志、等结束标记 |
| `bytes: 4096` | `out` 原始字节数累计达到阈值：有未读 `out` 时按立即返回的这批数据累计，进入等待时从 0 开始累计新收到的 `out` | 分页拉大段 |
| `idle: true` | 没有未读的 `out` 数据时立即返回，不等待 | 探测有没有新东西 |
| `prompt: true` | 文本行尾像提示符（`PS ...>`、`X:\...>` 或行尾 `$`/`#`/`>`） | **仅 shell 会话**；串口不可靠 |

- 多个条件可同时给出，先满足哪个就按哪个返回。匹配顺序是 `pattern` → `bytes` → `prompt`，`silence` 由独立计时器触发。
- `pattern` 与 `prompt` 始终在**去除 ANSI 后的文本**上匹配；`pattern` 保留尾部约 4 KB 的滑动窗口与后续输出拼接，能匹配跨 chunk 的内容。
- 注意：只要已有未读的 `out` 输出就会立即返回，不会空等到超时；只有在没有未读 `out` 数据时才进入等待（此时 `until.idle` 立即返回，其它条件开始生效）。

### 返回优先级

1. 先取 `cursor` 之后已有的数据。只要其中有 `dir: "out"` 的未读输出 → **立即返回**（即使给了 `silence` 也不等待）；此时 `matched` 只按 `pattern` / `bytes` / `prompt` 对已有 `out` 求值，可能是 `null`。
2. 没有已有 `out` 且 `until.idle` 为真 → 立即返回已有数据和 `matched: { kind: "idle" }`。
3. 否则订阅新的 `out` 数据块：命中条件立即返回；`silence` 计时到期返回；到达 `timeout` 则以 `timedOut: true, matched: null` 返回（已收到的数据仍在 `chunks` 里）。

### 响应字段

| 字段 | 说明 |
| --- | --- |
| `chunks` | 数据块数组，见下表；可能同时包含 `out` / `in` / `sys` |
| `cursor` | 本次已读到的位置，下次请求原样传回；通常是最后返回 chunk 的 `seq` |
| `dropped` | `null`，或 `{ "from": N, "to": M }`：半开区间 `[from, to)` 的 `seq` 已被内存环形缓冲淘汰，应从 `to`（或返回的 `cursor`）继续 |
| `more` | `true` 表示还有数据被 `maxBytes` 截断，应立即从返回的 `cursor` 续读 |
| `matched` | `null` 或 `{ kind: "silence"\|"pattern"\|"bytes"\|"idle"\|"prompt", value?, seq? }`；`pattern` 会带 `value`（正则原文） |
| `timedOut` | 是否等待超时 |
| `state` | 会话当前状态 |

`chunks` 每一项：

| 字段 | 说明 |
| --- | --- |
| `seq` | 会话内单调递增序号，从 1 开始 |
| `ts` | 毫秒时间戳 |
| `dir` | `out`：设备/进程输出；`in`：写入会话的数据（人类、AI、信号字节）；`sys`：系统事件，`text` 是形如 `{"event":"connected","detail":{...}}` 的 JSON 文本 |
| `source` | `device`（串口输出）/ `process`（PTY 输出）/ `human` / `agent`（写入）/ `system`（sys 事件） |
| `text` | 派生文本。`out` 是流式解码后的文本；`in`/`sys` 是 UTF-8 解码文本。默认保留 ANSI 转义，`stripAnsi: true` 时去除 |
| `binary` | 仅 `out` 可能出现 `true`：解码结果含替换字符 U+FFFD 的启发式判定（原始字节恰为 U+FFFD 时可能误判） |
| `data` | 仅当 `binary: true` 时附带：原始字节的 base64。二进制内容以它为准 |

- 每个客户端各自持有游标，互不影响：一个人读走多少字节，不影响另一个人从同一游标读到相同历史。
- **游标只在当前 broker 进程生命周期内有效**：ring 在内存里，服务重启后清空、`seq` 从 1 重新计数。跨重启查历史请用 `GET /log`。
- 分页不会切坏数据块：API 返回的是整块 chunk，单块超过 `maxBytes` 时也会整块返回（随后 `more: true` 指示还有后续），因此不会把多字节字符切断。
- 权限与 scope：读身份即可（含 viewer）；`AgentConnection` 只能读 scope 可见会话，不存在 `404 SESSION_NOT_FOUND`，存在但不可见 `403 SESSION_OUT_OF_SCOPE`。

### 尾部读取 `tailLines`（`TailView`）

POST body 或 `GET /sessions/:id/read?tailLines=N&stripAnsi=true` 都可进入 tail 模式。`tailLines` 非整数或不在 1–5000 → `400 BAD_REQUEST`。语义：

- 只统计 ring 中仍保留的 `dir:"out"` chunk；按 seq 升序对各 chunk 的派生文本应用 `stripAnsi`（可选）后拼接为 `C`，再按 `\n` 切行。`\n` 是分隔符，紧邻的 `\r\n` 作为一个行结束符（保留在返回文本中但不算额外分隔）；单独的 `\r` 不切行；末尾未换行的提示符片段也算一行；结尾换行不产生额外空行。`in`/`sys` 不参与 tail 文本。
- 取 `C` 的最后 N 行，`tail.text=C.slice(G)`（G 为所选首行起点，保留原始换行/末尾片段）。`chunks` 只含覆盖该段落的 out chunk：首个相交 chunk 的 `text` 可能被裁剪，其余保持原字段；`binary:true` 时 `data` 仍为原 chunk 完整原始字节 base64。恒有 `tail.text === chunks.map(c=>c.text).join("")`。
- 返回字段：标准 `ReadView` 的 `chunks/cursor/dropped/more/matched/timedOut/state`，外加：

| 字段 | 说明 |
| --- | --- |
| `tail.lines` | 请求的 N |
| `tail.returnedLines` | 实际返回行数 `min(N, ring 中保留的 out 总行数)` |
| `tail.text` | 最近 N 行文本 |
| `tail.truncated` | 保留的输出多于 N 行，被 tailLines 主动截取（`true`） |
| `tail.evicted` | ring 曾淘汰过至少一个 out chunk（`firstEvictedOutSeq !== null`） |

- `cursor = 响应时刻 session.lastSeq`；之后用这个 cursor 做普通增量读取只会得到 tail 之后的新块，不重读旧块。`more:false`、`matched:null`、`timedOut:false`、`state` 为当前状态。
- `dropped`：仅当 `tail.evicted === true` 且 `tail.returnedLines < N` 时为 `{ from: ring.firstEvictedSeq, to: session.head }`，提示请求的最近 N 行可能因 ring 淘汰不完整（可用 `GET /sessions/:id/log` 查磁盘完整历史）；否则 `null`。`truncated` 与 `dropped` 独立：前者是主动截取，后者是淘汰损失。
- tail 模式不应用 `maxBytes` 上限；最多 5000 行且受会话 ring 容量约束。没有 out 输出时 `chunks=[]`、`tail.text=""`、`returnedLines=0`、`truncated=false`，`cursor` 仍为当前 `lastSeq`。

```bash
# 从 seq 0 开始，等同一次“看全部已有输出”：idle 让它在没有已有输出时立即返回
curl -s -X POST http://127.0.0.1:8848/api/v1/sessions/<id>/read \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"cursor":0,"until":{"idle":true}}'
```

### `GET /sessions/:id/read`

读权限，参数走查询字符串，是上面接口的简化版：

| 查询参数 | 说明 |
| --- | --- |
| `cursor` | 数字游标；省略时同 POST 默认（`session.next - 1`）。注意 query 里的 `cursor=0` 会被当成未提供而回退到默认值：要读取全部已有数据请用 POST 并传数字 `0` |
| `silence` | 静默毫秒数，等价 `until.silence` |
| `pattern` | 正则，等价 `until.pattern`（与 `silence` 同时给出时只取 `silence`） |
| `timeout` | 超时毫秒数 |
| `maxBytes` | 字节上限 |
| `stripAnsi` | 仅 `true` 时生效 |
| `tailLines` | 整数 1–5000；出现即进入 tail 模式，`stripAnsi=true` 同时生效，返回与 POST 相同的 `TailView`（空值/非法 400） |

GET 形式不支持 `bytes`、`idle`、`prompt` 条件；需要这些或复杂组合请用 POST。响应结构相同。

## 写入：`POST /sessions/:id/write`

权限 operator / agent。一次调用完成写入并可选地等待输出。请求体字段：

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `data` | string | **必填** | 要写入的内容（按 UTF-8 编码为字节）；不是字符串或缺失返回 `BAD_REQUEST` |
| `mode` | `"line"` \| `"raw"` | `"line"` | `line`：追加行结束符 `defaults.lineEnding`（默认 `cr`，即 `0x0D`），并启用半行保护；`raw`：原样写入，两者都不做；其它值（含 null/非字符串）`400 BAD_REQUEST` |
| `cursor` | number \| string | `session.next - 1` | 返回数据从哪之后开始读；默认即只返回这次写入之后的新数据 |
| `waitFor` | object | 无 | 与 `read` 的 `until` 相同的等待条件（如 `{ "silence": 600 }`、`{ "pattern": "done" }`、`{ "prompt": true }`）。不传则写完立即返回当前已可读的数据 |
| `timeoutMs` | number(ms) | `defaults.readTimeoutMs`（25000） | 等待上限，服务端上限 120000（CLI `send` 与 MCP `write_session` 各自默认 10000） |
| `maxBytes` | number | `defaults.maxBytes` | 单次返回字节上限（上限 4 MiB） |
| `stripAnsi` | boolean | `false` | 只影响返回 `text` |
| `stripEcho` | boolean | `false` | 为 `true` 时，若写入后 200ms 内到达的首段输出以本次写入内容开头，会从返回文本剔除该回显及紧跟的一个换行；只影响返回视图，不改 ring/journal 存储；非布尔值返回 `400 BAD_REQUEST` |

写入流程与保护：

- 角色为 `agent` 的写入记 `source: "agent"`，其余（operator 经 API/桌面端）记 `source: "human"`。
- **半行保护**：如果人类正在这个会话里输入到一半（例如在终端里已键入字符但未回车），此时 AI 以 `mode: "line"` 写入，服务端会先补一个回车（`0x0D`）收尾人类那一行，再发送正文与行结束符，避免 `ps -ef` 和 `ls` 拼成 `ps -efls`。`raw` 模式不做保护。
- 同一会话的写入经服务端串行锁按顺序执行；不同会话互不影响。
- 写入数据会作为 `in` chunk 进入 ring 并写进 journal，然后送到串口或 PTY。
- 收到 `waitFor` 时按与 `read` 相同的语义等待（已有未读 `out` 会立即返回，不等待；`pattern` 匹配等待期间的新输出）；不收到则写完立即返回。
- **写策略/租约门禁**：在取得写锁和写入任何字节之前调用统一门禁（见「写策略与租约」）。`exclusive-lease` 下 agent 角色没有自己的活跃租约 `423 LEASE_REQUIRED`、他人持有 `423 LEASE_HELD`；`human-only` 下 agent 角色 `403 WRITER_POLICY_DENIED`；`operator` 角色始终豁免。被拒时无 `in` chunk、无半行保护副作用、不返回 `written`。`viewer` 先被 `403 FORBIDDEN` 拒绝。
- **等待期间续租**：若调用者是该会话活跃租约 owner，写入与等待期间每 1000 ms 自动续租；不自动释放；直连 REST 或经 HTTP Streamable `/mcp` 外层断开都会取消等待并清理续租定时器（返回已收到的部分或连接关闭）。

响应字段：`written`（实际写入的字节数，包含半行保护补的回车与行结束符），以及读取视图的 `chunks`、`cursor`、`dropped`、`more`、`matched`、`timedOut`、`state`。无 `waitFor` 时 `matched: null, timedOut: false`。`waitFor` 超时返回 `timedOut:true` 不报错，已收到数据在 `chunks`。

```bash
# 写命令并等提示符，一次拿回输出
curl -s -X POST http://127.0.0.1:8848/api/v1/sessions/<id>/write \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"data":"ls -l","mode":"line","waitFor":{"prompt":true},"timeoutMs":10000}'

# 串口：写入并等 600 ms 静默
curl -s -X POST http://127.0.0.1:8848/api/v1/sessions/<id>/write \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"data":"show version","mode":"raw","waitFor":{"silence":600},"timeoutMs":10000}'
```

## 信号：`POST /sessions/:id/signal`

权限 operator / agent（`viewer` 403）。请求体 `{ "kind": "int" | "break" }`，其他值返回 `BAD_REQUEST`。与写入共用 `writerPolicy` 门禁：`human-only` 下 agent 角色 `403 WRITER_POLICY_DENIED`；`exclusive-lease` 下 agent 角色需持有自己的活跃租约（`423 LEASE_REQUIRED`/`423 LEASE_HELD`）；operator 角色豁免。被拒时不写入任何字节。

- `int`：向会话写入字节 `0x03`（终端 Ctrl-C）。
- `break`：向会话写入字节 `0x00`。注意这只是往设备/进程写一个零字节，不是串口的线路 BREAK 信号；对本地终端通常没有效果。
- 返回 `{ "ok": true, "seq": <会话最后分配的 seq> }`。这两个字节同样会记为 `in` chunk（`source: "agent"`）。

## 查询历史日志

`GET /sessions/:id/log?sinceSeq=&limit=&grep=`，读权限。直接读取磁盘 journal，**会话删除后或 broker 重启后仍可查**（不要求会话还在内存里）。

| 查询参数 | 默认 | 说明 |
| --- | --- | --- |
| `sinceSeq` | `1` | 只返回 `seq >= sinceSeq` 的记录；必须为 ≥0 的整数，否则 400 |
| `limit` | `2000` | 必须为 ≥1 的整数（否则 400）；最多返回条数，`>10000` 截到 10000 |
| `grep` | 无 | 子串过滤：对每个 chunk 按 UTF-8 解码后的文本做 `includes`，不是正则，区分大小写 |

- `:id` 必须匹配 `^[a-z0-9]{1,24}$`（忽略大小写），否则 `BAD_REQUEST`。
- **scope**：日志不要求会话仍在内存，但可见性仍要过：`all` 可查任意合法 id；`selected` 可查显式列表中的 id 或自己创建的；`owned` 只能查自己创建的（含已删除，归属历史只在当前进程记得）。不可见一律 `403 SESSION_OUT_OF_SCOPE`（不区分该历史日志是否存在）。
- 返回 `{ "chunks": [ { seq, ts, dir, source, text } ] }`：包含 `out` / `in` / `sys` 三种方向；`text` 由 journal 中保存的原始字节按 UTF-8 直接解码，不转换 GBK、不剥离 ANSI。
- 没有 `cursor` / `more`；要翻页时把最后一条的 `seq + 1` 作为下一轮 `sinceSeq`。
- 示例：`/api/v1/sessions/<id>/log?sinceSeq=0&grep=panic`。

## 导出完整输出日志

`GET /sessions/:id/export[?name=]`，读权限（`AgentConnection` 需 scope 可见，否则 `403 SESSION_OUT_OF_SCOPE`）。会话必须仍在当前进程中（否则 `404 SESSION_NOT_FOUND`）。

- 响应 `Content-Type: text/plain; charset=utf-8`，`Content-Disposition: attachment; filename="<名字>"`。
- 内容是服务端 journal 中所有 `dir: "out"` 的 chunk 按 `seq` 顺序拼接并用 UTF-8 解码后的文本（流式输出）；不包含 `in` / `sys`。
- 默认文件名 `ttyhub-<id>-<YYYYMMDD-HHmmss>.log`（服务器本地时间）。`?name=` 只接受 `[A-Za-z0-9._-]{1,80}`，不符合（例如中文或空格）就回退默认文件名。
- 这是一次性快照；持续保存到本地文件由桌面端的「实时保存」完成。

## MCP 连接信息

`GET /sessions/:id/mcp`，读权限，返回针对该会话生成的旧版 stdio MCP 客户端配置。未手动配置过连接权限时，token 使用**调用者自己的角色**对应的静态配置 token（保持原有行为）；通过下面的权限接口配置后，使用该会话 MCP 连接的独立 token，并按配置的角色返回。低权限调用者不会拿到高于自身角色的连接凭据（此时回退到调用者自己角色的静态 token）。

> **多智能体请优先使用「智能体接入」/`AgentConnection` 与 `/mcp`。** `AgentConnection` 凭据调用本节的 `GET|PATCH|PUT /sessions/:id/mcp` 一律 `403 FORBIDDEN`（不能读取/签发静态或会话专属凭据）；本节的会话专属 token 仍是内存态、随会话删除或重启失效，没有持久化、scope、配额、独立 `lastUsedAt` 或 HTTP 模板。

| 字段 | 说明 |
| --- | --- |
| `session` | 会话视图 |
| `label` | 给人看的名字：串口 `串口 COM3 @115200 · <name>`；终端 `终端 <params.shell 或会话 id> · <name>`（无名称时省略 ` · <name>` 部分） |
| `role` / `permission` | 本次返回配置实际生效的连接角色（`operator` / `agent` / `viewer`） |
| `configured` | 是否已使用为该会话配置的专属连接 token |
| `permissions` | 当前调用者可分配的权限数组；仅 `operator` 为 `["viewer","agent","operator"]`，其他角色为空数组 |
| `url` | 兼容旧客户端：由请求 `Host` 推导的 broker 地址，对应顶层 `command` / `args` / `config` |
| `command` | 运行当前进程的 Node 可执行文件路径 |
| `args` / `config` | 顶层向后兼容的默认配置；`args` 为 `[<入口脚本>, "mcp", "--url", <url>, "--session", <id>, "--token", <token>]`，`config` 为 `mcpServers` 片段 |
| `local` | 本地配置：`{ available: true, url: "http://127.0.0.1:<port>", args, config }`，始终指向本机回环地址 |
| `lan` | 局域网配置：可用时 `{ available: true, url, addresses, args, config }`（`addresses` 是探测/推导出的候选地址，`url` 为首选）；不可用时 `{ available: false, url: null, args: [], config: null, addresses: [], reason }` |

局域网地址规则：`bind=127.0.0.1`（或其他回环地址）时不可用；监听具体非回环地址时使用该地址；监听 `0.0.0.0` / `::` 时优先使用请求的非回环 `Host`，否则探测实体网卡的私有 IPv4（实体网卡优先，VMware/Hyper-V/VPN/代理等虚拟网卡靠后）。`local` 与 `lan` 只有 `--url` 不同。

桌面端的「MCP 连接」弹窗就是调用此接口，默认把 token 显示为 `<token>` 打码；「复制本地配置」「复制局域网配置」分别使用 `local.config`、`lan.config` 的明文。注意响应本身包含真实 token，请只在可信环境传输和保存。

### 配置会话 MCP 连接权限

`PATCH /sessions/:id/mcp` 或 `PUT /sessions/:id/mcp`，仅 **operator** 可调用（cookie 需 CSRF）。请求体 `{ "role": "viewer" | "agent" | "operator" }`（也接受同值的 `permission` 字段；其他值 `400`，`agent`/`viewer` 调用 `403`，会话不存在 `404`，匿名 `401`）。

- 首次调用为该会话签发一条独立的连接 token；响应结构与 `GET` 相同，`role` 为新角色、`configured: true`。
- 后续修改角色沿用同一 token，不轮换；已复制出去的配置立即按新角色生效。
- 连接 token 可在 `Authorization: Bearer <token>`、WebSocket `?token=` 等所有接受静态 token 的位置使用，`/login` 也认可；会话被 `DELETE` 后立即失效。连接凭据仅保存在服务进程内存中，服务重启即失效。

### 系统设置

`GET /api/v1/settings`（任意已登录角色可读）返回：

```json
{
  "groups": [{ "id": "terminal", "title": "终端与读写", "description": "...", "items": [{ "key": "defaults.lineEnding", "label": "默认行结束符", "description": "...", "type": "select", "value": "cr", "options": [{ "value": "cr", "label": "CR · \\r（回车）" }] }] }],
  "values": { "shell.default": "powershell", "defaults.lineEnding": "cr", "defaults.readTimeoutMs": 25000, "defaults.maxBytes": 262144, "workspace.defaultDir": "<当前默认工作目录>" },
  "runtime": { "projectRoot": "<项目根绝对路径>", "defaultWorkdir": "<当前生效的默认工作目录>" }
}
```

`PATCH /api/v1/settings`，仅 **operator**（cookie 需 CSRF）。请求体 `{ "values": { "<key>": <value>, ... } }`，也支持单键 `{ "key": "<key>", "value": <value> }`。先全量校验，任一项未知/非法返回 `400` 且不应用任何修改；通过后立即更新运行时配置并写回当前 `serve` 的配置文件，返回新的完整设置视图。

| key | 类型 / 范围 | 运行时作用 |
| --- | --- | --- |
| `shell.default` | 可解析的终端预设名或可执行路径 | 新建未指定 shell 的终端会话时的默认值 |
| `defaults.lineEnding` | `cr` / `crlf` / `lf` | `mode:"line"` 写入追加的结束符 |
| `defaults.readTimeoutMs` | 整数 1000–120000 | 未指定 `timeout` 的读取等待上限 |
| `defaults.maxBytes` | 整数 1024–4194304 | 未指定 `maxBytes` 的单次读取上限 |
| `workspace.defaultDir` | 空字符串或本机可写的绝对目录 | 未指定 `cwd` 的新终端/目录选择器默认目录；保存时自动建目录并立即生效、写回配置 `workspace.defaultDir`，留空清除覆盖并回退 `TTYHUB_WORKDIR` 或 `<项目根>/tmp_cli`；已有终端不变 |

## 终端、串口与目录

### `GET /shells`（读）

返回 `{ "shells": [ { "name": "powershell", "command": "<解析到的可执行文件或空串>", "args": [], "available": true } ] }`。

- Windows 预设：`powershell`、`pwsh`、`cmd`、`bash`、`wsl`。其中 `bash` 优先 Git Bash，找不到再回退 PATH 中的 `bash.exe`。
- Linux 预设：`bash`、`sh`、`zsh`、`powershell`、`pwsh`、`cmd`、`wsl`（`cmd`、`wsl` 在 Linux 恒为不可用）。
- 列表只反映 broker 主机；未安装的项 `available: false`、`command: ""`。

### `GET /ports`（读）

返回 `{ "ports": [...] }`，按自然序排列（`COM3` 在 `COM11` 前）。每项包含 `path`、`label`（展示名，如 `USB-SERIAL CH340 (COM3)`）、`busy`（是否已被 CLI Server 会话持有）、`sessionId`（占用会话 id 或 `null`），以及 serialport 能提供的 `manufacturer`、`serialNumber`、`vendorId`、`productId`、`friendlyName` 等字段。`busy` 只反映 CLI Server 自己的占用；被其他程序占用的端口会显示空闲，直到你打开时得到 `PORT_BUSY`。

### `GET /fs/dirs?path=`（operator / agent）

浏览 **broker 主机**的目录，用于桌面端选择终端工作目录。viewer 调用返回 `403`，匿名 `401`。GET 请求不要求 CSRF。

| 查询参数 | 说明 |
| --- | --- |
| `path` | 省略或空字符串 `""` 时使用当前默认工作目录（`workspace.defaultDir` 或 `TTYHUB_WORKDIR`，均未设置时为 `<项目根>/tmp_cli`）；相对路径相对该默认目录解析；支持绝对路径。Windows 下单独的 `"C:"` 视作 `C:\`。非空路径原样处理（包括首尾空格）；含 NUL 字节返回 `BAD_REQUEST`；`path` 不是单个字符串返回 `BAD_REQUEST` |

响应：

```json
{
  "path": "D:\\work\\demo",
  "parent": "D:\\work",
  "roots": [{ "name": "C:", "path": "C:\\" }, { "name": "D:", "path": "D:\\" }],
  "directories": [{ "name": "src", "path": "D:\\work\\demo\\src" }]
}
```

- `path` 是解析后的绝对路径；`parent` 是上一级目录，已是根时为 `null`。
- `directories` 只列**直接子目录**（包含隐藏目录，不列普通文件；符号链接/目录联接若指向目录则当作目录，坏链接跳过），按自然顺序排序（大小写不敏感、数字按自然序）。
- `roots`：Windows 为实际探测到可访问的根入口（候选 A:–Z:，每个探测超时 1 秒、最多 6 个并发、结果含失败缓存 5 秒；不可达的不返回，因此断开的网络盘、空光驱不会拖住接口）；非 Windows 固定为 `[{ "name": "/", "path": "/" }]`。
- 目录不存在、不是目录、无权限、路径过长、符号链接层级过多等统一返回 `400 BAD_REQUEST`，`message` 为可读中文说明（如 `目录不存在：<路径>`），不泄露底层原始错误。

> 这个接口把 broker 主机的目录结构暴露给 `operator` / `agent`，请保护好这两种 token。详见 [安全提示](configuration.md#安全提示)。

## WebSocket 协议

`ws://<host>:<port>/ws/sessions/:id`（HTTPS 下为 `wss://`）。连接成功即订阅：先推最近输出快照，再持续推送实时数据块。

### 鉴权与关闭

- 浏览器用 `ttyhub_session` cookie；非浏览器客户端可用 `?token=<token>`（只对非浏览器 UA 生效）。只接受静态与会话专属 token；`AgentConnection` token 只用于 Bearer REST 与 `/mcp`，不能用于 WS。
- 未认证：服务端关闭连接，关闭码 `4401`（`unauthorized`）。会话不存在：关闭码 `4404`（`session not found`）。

### 服务端 → 客户端消息（JSON）

| type | 字段 | 说明 |
| --- | --- | --- |
| `init` | `state`、`head`、`next`、`snapshot`、`role` | 连接后的第一条消息。`snapshot` 是最近输出的 base64（最多取尾部约 8 KB，**只回放 `out` 输出**，不混入 `sys`/`in`） |
| `state` | `state` | 订阅期间会话状态变化时实时推送（`reconnecting` / `running` / `failed` / `closed` 等），渲染器据此更新会话顶部状态徽标、断开原因与侧栏状态点 |
| `chunk` | `seq`、`dir`、`source`、`data` | 实时新数据块；`data` 为原始字节 base64。订阅从连接时的 `lastSeq` 之后开始，不会与 `init.snapshot` 之外的旧块重复。注意 `dir` 可能是 `out`/`in`/`sys`，客户端应按需过滤（桌面渲染器把 `out` 写进终端，并从 `sys` 的 disconnected/reconnecting/connected/restore_failed 事件提取连接详情显示在标题栏） |
| `ack` | `seq` | 成功处理客户端 `input` 后返回，`seq` 为会话最后分配的序号 |
| `pong` | — | 响应 `ping` |
| `error` | `message` | 例如 `invalid json`、`viewer is read-only`，或写入失败原因 |

### 客户端 → 服务端消息（JSON）

| type | 字段 | 说明 |
| --- | --- | --- |
| `input` | `data`（base64 编码的原始输入字节；桌面渲染器把键入的文本按 UTF-8 编码） | 向会话写入。`viewer` 发送会被拒绝并收到 `error: "viewer is read-only"`（不写入任何字节）。受 `writerPolicy` 门禁：`human-only` 下 agent 角色写被拒（回 `error` 含 `WRITER_POLICY_DENIED`）；`exclusive-lease` 下 agent 角色需持有自己的活跃租约；operator 角色豁免。`agent` 角色的写入记 `source: "agent"`，其余记 `human`；同时标记“人类正在输入”以供半行保护。成功回 `ack` |
| `resize` | `cols`、`rows` | 调整终端窗口大小；仅 operator/agent 可用（viewer 回 `error`），`cols`/`rows` 必须为 1–2000 / 1–1000 的整数；只对 shell 会话的 PTY 生效，串口会话忽略；非法值返回 `error: "invalid resize dimensions"`，不会断开连接 |
| `ping` | — | 心跳，服务端回 `pong` |

- 无法解析为 JSON 的消息忽略并返回 `error: "invalid json"`；未知 `type` 忽略。
- WebSocket 只推最近约 8 KB 的 `out` 快照和连接后的新块，不提供完整历史回放。完整历史用 `GET /log`，完整输出下载用 `GET /export`。
- 桌面渲染器订阅断开后会自动按 500ms 起、上限 10 秒的指数退避重连；重连成功回放快照前会清屏，也可点界面上的「重新连接」手动触发（或重新打开标签）。

## 配额与资源限制

| 项 | 默认 | 说明 |
| --- | --- | --- |
| 会话数上限 | 16 | 超出创建返回 `QUOTA_EXCEEDED` |
| 每连接会话上限 | 8（可在 1–64 调整） | 仅 `AgentConnection`：名下 `starting/running/reconnecting` 的自建会话数达到 `limits.maxSessions` 时新建返回 `AGENT_LIMIT_REACHED`；`closed/failed` 不占额，`reuse=true` 命中不占新额；全局 16 仍同时约束 |
| ring 内存预算 | 256 MB | 创建时按 `(当前会话数 + 1) × ringBytes` 估算，超出返回 `QUOTA_EXCEEDED` |
| 每会话 ring | 8 MB | 超过后最旧的 chunk 从内存淘汰，读时返回 `dropped`；journal 不受影响 |
| 单次读取超时上限 | 120000 ms | `timeout` / `timeoutMs` 超过会被截到上限 |
| 单次读取字节上限 | 4 MiB | `maxBytes` 超过会被截到上限；单块超限整块返回 |
| 请求体上限 | 1 MiB | 由 Fastify 限制 |
| 事件缓冲 | 1000 条 | 进程内 FIFO；淘汰后 `GET /events` 以 `dropped:{from,to}` 标注；不持久化 |
| 事件长轮询 | 默认 0，上限 30000 ms | `timeoutMs` 超过 30000 截到上限；`limit` 默认 100，上限 500 |
| 租约 TTL | 默认 30000 ms，范围 5000–300000 ms | 进程内、过期惰性判定；写等待每 1000 ms 自动续租；`maxSessions` 等不跨重启 |
| MCP HTTP 会话 | 内存态、默认空闲 10 分钟回收 | 每会话独立 Server+Transport；DELETE、吊销、轮换、空闲超时或 broker 关闭时销毁；请求体同样受 1 MiB 限制；单凭据默认每 60 秒最多 600 次请求（`limits.mcpRequestsPerMinute`，超限 429 `Retry-After: 60`） |
