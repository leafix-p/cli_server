# cli_server 多客户端 MCP 接入与多智能体协作设计契约

- 文档版本：v1.0.3（冻结；v1.0.1 收录 T4 的 `registerMcpHttp` `preClose` 清理钩子；v1.0.2 收录 T3 已实现并通过测试的兼容性增量：`core/ring.ts` 淘汰统计归属、`SessionService` 可选事件标记/actor 尾参、`log` 参数严格校验、`PATCH name` 1–64 校验、`write mode` 枚举校验；v1.0.3 仅把示例 IP 与示例路径换成通用占位值，不改变任何接口、字段或行为）
- 冻结日期：2026-12-15
- 适用范围：T2（backend-engineer）、T3（session-engineer）、T4（mcp-engineer）、T5（web-engineer）、T6（tech-lead 主实现）、T7（qa-engineer）、T8（code-reviewer）、T9（tech-lead 集成）
- 效力：本文件是并行实现、测试、审查和验收的唯一接口依据。字段名、错误码、默认值、REST 路径、MCP 工具签名与模板格式写定后，任何成员不得静默偏离；发现不可行时立即消息通知 tech-lead，由 tech-lead 修订本文并通知受影响成员。
- 源材料：现有 `src/`、`web/`、`test/`、`docs/` 实现；本机 DSH desktop profile 的 `@deepseek-ai/dsh-mcp-client` 配置；本机安装的 Codex CLI 0.166.0 与 Claude Code 2.1.318 的 `mcp add --help`。

---

## 1. 目标与非目标

### 1.1 目标

1. 保留现有 stdio MCP 入口 `ttyhub mcp`，并新增 Streamable HTTP MCP 入口：固定在 broker 根路径 `/mcp`（不在 `/api/v1` 下）。
2. 提供持久、可吊销、可限定范围的智能体连接身份 `AgentConnection`：只存 token 的 sha256，明文只在创建/轮换响应出现一次；重启后身份、角色、范围与吊销状态仍有效。
3. 提供管理 REST API、`whoami`、审计查询、客户端接入模板接口，以及网页控制台的「智能体接入」管理面板所需数据。
4. MCP 工具在原有 7 个上扩展到 14 个：保留全部旧工具，新增事件长轮询、会话管理、日志/grep、租约与身份查询；增强 `list_sessions` 与 `read_session`；stdio 与 HTTP 共用同一份工具定义、调度实现和 instructions。
5. 补齐多智能体会话协作：进程内事件总线与长轮询、`tailLines` 最近行读取、三种 `writerPolicy` 的真实执行、显式租约与写等待期间的自动续租、追加式 JSONL 审计。
6. 为 generic、DSH、Claude Desktop、Claude Code、Codex、Cursor 生成可直接使用的接入模板；适用的 HTTP 变体让远程客户端无需在本机安装 cli_server 或 Node。
7. 不新增任何运行时依赖（`@modelcontextprotocol/sdk` 1.32.2 已在依赖中）；不改版本号（保持 `0.1.0`）。

### 1.2 非目标

- 不修改 `release/` 下任何发布物，不改 `package.json` 版本号，不实际安装、登录或改写第三方客户端（DSH profile、Claude、Codex、Cursor 等）的配置；模板只生成文本。
- 不做会话跨重启恢复：会话、ring、PTY/串口连接、租约、事件缓冲、HTTP MCP 会话都只在 broker 进程生命周期内存在。现有 `serve --restore` 行为不变。
- 不新增多租户账户体系、OAuth/OIDC/DCR、TLS、跨机集群、MCP 采样/资源/提示词能力。
- 不实现 `stripEcho`、GBK/binary 会话解码、`idleTimeoutMs` 等本次以外的旧限制；不改变串口/PTY 适配器语义。
- 不把静态三角色 token 改造成 `AgentConnection`；二者并存。

### 1.3 兼容性硬约束

1. **静态三角色 token 不变**：`config.tokens.operator|agent|viewer`、`TTYHUB_TOKEN_*` 环境变量、`token list/rotate`、`/login` 行为保持。静态 token 仍拥有原有全量可见性与角色权限。
2. **现有单会话 MCP 弹窗不变**：`GET /api/v1/sessions/:id/mcp` 的顶层 `url/command/args/config` 与 `local`/`lan` 结构、`PATCH|PUT /api/v1/sessions/:id/mcp` 的 role/permission 行为、会话专属 token 的签发/改权/删除会话失效语义全部保留。该会话专属 token 仍是内存态，不写入 `agents.json`。
3. **防泄露新增限制**：`AgentConnection` 凭据调用 `GET|PATCH|PUT /api/v1/sessions/:id/mcp` 一律 `403 FORBIDDEN`（它无法得知已签发的会话专属 token，也不能拿到静态角色 token）；静态 token 与会话专属 token 的行为不变。
4. **现有 8848 活实例数据**：不迁移、不改写既有 `config.json`（含其中 token、`dataDir` 等）与 `<dataDir>/sessions/<id>/journal.jsonl`。新代码重启后旧历史仍可 `GET /log`、旧配置与 token 仍有效；旧进程内的会话不跨重启恢复是既定行为。`agents.json`、`audit.jsonl` 放在配置文件同目录，首次写入时才创建；不存在视为空，不触碰 `config.json`。
5. **旧测试**：既有 29 个测试文件保持通过；旧导出 `TOOLS`、`callTool`、`startMcpServer`、`LockManager`、`LineGuard`、`view` 的已用行为保持。新增响应字段只增不改，旧字段名称/类型/默认语义不变。
6. **旧路由默认语义不变**：`POST|GET /sessions/:id/read` 的 cursor 默认仍是 `session.next - 1`、等待优先级不变；MCP `read_session` 的 cursor 默认仍是 `0`。未设置 `writerPolicy` 的会话按 `config.defaults.writerPolicy`（默认 `shared`）执行，旧行为不收紧。

---

## 2. 身份模型

### 2.1 三类有效凭据与 actor 标识

凭据解析顺序固定为：静态角色 token → 会话专属 MCP token → `AgentConnection` token（按 token 的 sha256 查表）。token 碰撞时先命中者生效。

| 凭据 | `credentialKind` | `actor` | `role` | `connectionId` | `connectionName` | `client` | `scope` | `sessionIds` | `limits` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 静态 operator/agent/viewer token（Bearer 或 `/login` 后 cookie） | `"static"` | `"static:<role>"`，如 `static:operator` | 对应角色 | `null` | `null` | `"generic"` | `"all"` | `[]` | `null` |
| 会话专属 MCP token（Bearer 或 `/login` 后 cookie） | `"session"` | `"session-mcp:<sessionId>"` | 该连接当前角色 | `null` | `null` | `"generic"` | `"all"` | `[]` | `null` |
| `AgentConnection` token（**仅** `Authorization: Bearer`） | `"agent"` | `"agent:<connection.id>"` | 连接当前 `role` | 连接 `id` | 连接 `name` | 连接 `client` | 连接 `scope` | 连接当前 `sessionIds` | 连接 `limits` |

- `AgentConnection` token 不接受 cookie、`/login`、WebSocket `?token=`。`Auth.roleOf(token)` 仅解析静态 token 与会话专属 token（供 `/login` 与 WS 使用）；`Auth.authenticateBearer(req)` 解析全部三类并拒绝 cookie。
- `via`：Bearer 为 `"bearer"`，cookie 为 `"cookie"`。请求同时带 `Authorization` 头与 cookie 时，只按 `Authorization` 解析，Bearer 无效不会回退到 cookie。
- 成功认证一个处于 active 的 `AgentConnection` 时更新 `lastUsedAt = Date.now()` 并立即原子持久化（不更新 `updatedAt`）。静态 token 与会话专属 token 不写 `lastUsedAt`。
- 凭据属于已吊销连接：`401 AGENT_REVOKED`（`/mcp` 同）。token 无法识别：`401 UNAUTHORIZED`。轮换后的旧 token 等同无法识别：`401 UNAUTHORIZED`。

### 2.2 `Identity`（`src/server/auth.ts`）

```ts
export type CredentialKind = "static" | "session" | "agent";

export interface Identity {
  role: Role;                          // operator | agent | viewer，实时读取
  via: "bearer" | "cookie";
  actor: string;                       // 见 2.1
  credentialKind: CredentialKind;
  connectionId: string | null;
  connectionName: string | null;
  client: AgentClient;                 // static/session 为 "generic"
  scope: AgentScope;                   // static/session 为 "all"
  sessionIds: string[];                // 仅 AgentConnection 的实际列表，其余 []
  limits: AgentLimits | null;          // 仅 AgentConnection 非空
}
```

### 2.3 `AgentConnection`

```ts
export type AgentClient = "generic" | "dsh" | "claude-desktop" | "claude-code" | "codex" | "cursor";
export type AgentScope = "all" | "owned" | "selected";
export interface AgentLimits { maxSessions: number; }

export interface AgentConnection {
  id: string;                 // "ag_" + 12 位小写十六进制，如 ag_3f9a1c2b7d40；全局唯一
  name: string;               // 去首尾空格；1–64 字符；不含控制字符；大小写不敏感唯一
  client: AgentClient;        // 默认 "generic"
  role: Role;                 // 默认 "agent"
  scope: AgentScope;          // 默认 "owned"
  sessionIds: string[];       // scope=selected 时非空；其它 scope 恒为 []
  limits: AgentLimits;        // { maxSessions }；默认 8，整数 1–64
  tokenHash: string;          // sha256(token) 小写十六进制 64 位；仅持久化/内部，永不出现在 API 响应
  createdAt: number;          // epoch ms
  updatedAt: number;          // epoch ms
  lastUsedAt: number | null;  // 默认 null
  revokedAt: number | null;   // 默认 null；非空即已吊销
}
```

**token 规则**：

- 明文格式：`"ttyhub_ag_" + randomBytes(32).toString("base64url")`（前缀 10 字符 + 43 字符 base64url，256 位熵）。生成时确保 sha256 不与现有记录/静态 token 重复。
- 只持久化 `tokenHash = sha256HexUtf8(token)`。明文只允许出现在两处响应：`POST /api/v1/agents` 的 `token`、`POST /api/v1/agents/:id/rotate-token` 的 `token`；以及 operator 显式请求 `includeToken:true` 的模板响应/`env` 中。列表、详情、PATCH、DELETE、审计、日志、错误信息、`agents.json` 均不得出现明文或 `tokenHash`。
- 轮换生成新 token 与新 `tokenHash`，旧 token 立即失效；`role/scope/limits/name/client` 的修改不轮换 token，下一个请求立即按新值生效，已建立的 HTTP MCP 会话在下一次请求也使用新值（见 §5.2）。
- 吊销（DELETE）设置 `revokedAt=now`、`updatedAt=now`；记录保留。重复 DELETE 幂等，不改变字段、不再触发失效事件。
- 吊销记录仍占用 `name`（创建同名返回 `409 AGENT_NAME_CONFLICT`）。对吊销记录 PATCH 或 rotate 返回 `409 AGENT_INACTIVE`。

**校验规则**（创建/修改在存储层抛 `AppError("BAD_REQUEST", ...)`，冲突/状态错误用对应新错误码）：

- `name`：trim 后长度 1–64，不得含 U+0000–U+001F、U+007F；唯一性按 trim + `toLowerCase()` 比较。
- `client`：上述六值之一。
- `role`：`operator`、`agent`、`viewer` 之一。角色是实时权限：`operator` 拥有管理权并豁免写策略（见 §6.5），`agent` 可读可写但非 operator，`viewer` 只读。
- `scope`：`all`、`owned`、`selected` 之一。
- `sessionIds`：只允许在 `scope="selected"` 时非空；元素须匹配 `/^[a-z0-9]{1,24}$/i`、去重、最多 256 个；不要求对应会话当前存在。`scope` 改为 `all|owned` 时自动清空为 `[]`；若同次请求显式传入非空 `sessionIds` 且最终 `scope!=="selected"` 返回 `400 BAD_REQUEST`；`scope="selected"` 最终列表为空返回 `400 BAD_REQUEST`。
- `limits.maxSessions`：整数 1–64，缺省 8；`limits` 只允许 `maxSessions` 一个键。
- 创建默认值：`client="generic"`、`role="agent"`、`scope="owned"`、`sessionIds=[]`、`limits.maxSessions=8`。
- `updatedAt`：任何成功的 PATCH（即使值未变）、首次吊销、轮换 token 都置为 `now`；`touch` 只改 `lastUsedAt`；`createdAt` 不变。

**公开视图 `AgentView`**（所有 agents API 返回的 `agent`；不含 `tokenHash`）：

```ts
export interface AgentView {
  id: string; name: string; client: AgentClient; role: Role;
  scope: AgentScope; sessionIds: string[];
  limits: AgentLimits;
  createdAt: number; updatedAt: number;
  lastUsedAt: number | null; revokedAt: number | null;
  status: "active" | "revoked";   // revokedAt === null ? "active" : "revoked"
  activeSessions: number;         // 实时计算：registry 中 createdByConnectionId===id 且 state ∈ starting|running|reconnecting 的会话数
}
```

### 2.4 持久化 `agents.json`

- 文件位置解析（`AppDeps.agentsFile` / `AppDeps.configFile`）：
  - `agentsFile` 显式字符串 → 用它；显式 `null` → 纯内存。
  - 否则若 `configFile` 存在 → `path.join(path.dirname(configFile), "agents.json")`。真实 `serve` 永远传入 `configFile`（默认 `~/.ttyhub/config.json`），故默认落盘 `~/.ttyhub/agents.json`。
  - 否则（嵌入式/测试未传 `configFile`）→ 纯内存，与现有 `SettingsService` 约定一致，绝不写用户主目录。
- 文件格式（UTF-8 JSON）：

```json
{ "version": 1, "agents": [ { "id": "ag_…", "name": "builder", "client": "codex", "role": "agent", "scope": "owned", "sessionIds": [], "limits": { "maxSessions": 8 }, "tokenHash": "<64 hex>", "createdAt": 0, "updatedAt": 0, "lastUsedAt": null, "revokedAt": null } ] }
```

- 缺失 → 空存储；读取不创建文件。**原子写**：先在同目录写临时文件 `agents.json.<pid>.<random>.tmp`，再 `rename` 覆盖正式文件；仅在第一次变更时 `mkdir -p` 目录。持久化成功后才提交内存态并返回；写失败抛普通 `Error`（HTTP 500 `INTERNAL`），内存态不变。`touch` 的持久化失败忽略错误，不使业务请求失败。
- JSON 损坏、顶层结构不符、`version !== 1`、记录缺必填字段或 `tokenHash` 非法 → 启动时抛错（`buildApp` 失败），绝不把损坏文件当空文件覆盖。已吊销记录照常加载。

### 2.5 AppDeps 与路径

```ts
export interface AppDeps {
  registry?: SessionRegistry;
  config?: Partial<AppConfig>;
  sessions?: SessionService;
  configFile?: string;
  portLister?: PortLister;
  agentsFile?: string | null;   // 新增，规则见 2.4
  auditFile?: string | null;    // 新增；显式字符串用它，null 纯内存；否则 configFile 同目录 audit.jsonl；再否则纯内存
}
```

### 2.6 scope、可见性与所有权

- 会话新增所有权元数据：`createdBy`（旧字段，保持 `role==="agent" ? "agent" : "operator"`）、`createdByActor`（创建者 `identity.actor`）、`createdByConnectionId`（创建者为 `AgentConnection` 时为其 id，否则 `null`）。`SessionRegistry` 额外保留进程内 `ownerOf(sessionId): string | null` 历史映射（`DELETE` 后不擦除，重启清空）。
- `canSeeSession(identity, sessionId, registry)` 判定：
  - `static` / `session` 凭据（`scope="all"`）：任何已存在会话与历史 id 均可。
  - `AgentConnection` 且 `scope="all"`：任何已存在会话；对历史日志 id 也可。
  - `scope="owned"`：仅 `session.createdByConnectionId === identity.connectionId`（活跃会话读 Session 字段，非活跃读 `registry.ownerOf`）。
  - `scope="selected"`：上述 owned 条件成立（自己新建的会话自动可见，无需列入 `sessionIds`），或 `sessionId ∈ identity.sessionIds`。
- 所有会话 REST 接口对 `AgentConnection` 应用可见性：`GET /sessions` 只返回可见会话；`GET /sessions/:id`、`GET /sessions/:id/mcp`、`PATCH|DELETE /sessions/:id`、`POST /sessions/:id/reconnect`、`POST|GET /sessions/:id/read`、`POST /sessions/:id/write`、`POST /sessions/:id/signal`、`GET /sessions/:id/export`、租约接口：会话不存在 → `404 SESSION_NOT_FOUND`；存在但不可见 → `403 SESSION_OUT_OF_SCOPE`。`GET /sessions/:id/mcp` 对 `AgentConnection` 无论可见性均先返回 `403 FORBIDDEN`（§1.3.3）。
- `GET /api/v1/events`、`mcp.tool_call` 等对不可见会话的事件静默过滤。`GET /sessions/:id/log` 是日志特例：不要求会话仍在 registry，先校验 id 格式，再按 `canSeeSession`（活跃会话用 Session 字段，非活跃用 `ownerOf`/`sessionIds`/`all`）判定；可见即查 journal（无记录返回 `{chunks:[]}`），不可见一律 `403 SESSION_OUT_OF_SCOPE`（不区分历史日志是否存在，避免泄露）。owned 连接重启后 `ownerOf` 历史为空，旧日志不可见（见 §9.2.3）。
- 删除权限（`DELETE /sessions/:id` 与 `close_session`）：先过 scope；然后 `role==="operator"` 可删任意可见会话；`role==="agent"` 时，若为 `AgentConnection` 必须 `session.createdByConnectionId === identity.connectionId`，否则（static/session 凭据）沿用旧规则 `session.createdBy === "agent"`。否则 `403 FORBIDDEN`。`viewer` 不可写不可删。
- 其它写操作（`PATCH`、`reconnect`、`write`、`signal`、租约 `claim/renew/release`）：`role` 为 `operator|agent` 且会话可见即可；`rename/reconnect/reconfigure` 不受 `writerPolicy` 限制。静态 `agent` 凭据保留历史能力（可操作任意可见的 agent/operator 会话，删除仅 `createdBy==="agent"`）；`AgentConnection` 的能力边界由实时 `role` + `scope` 决定。
- `POST /sessions?reuse=true`：命中已有设备会话时，仅当调用者可看见该会话才 `200` 返回其视图；不可见时按未命中处理并返回 `409 SESSION_EXISTS`（`detail.existingId` 保持旧行为）。不新建即不检查/不消耗 `maxSessions`。

### 2.7 每连接会话配额

- 仅对 `AgentConnection` 生效，包括 `operator` 角色连接。新建会话（不含 `reuse=true` 命中）前统计 `live = registry.list().filter(s => s.createdByConnectionId === identity.connectionId && ["starting","running","reconnecting"].includes(s.state)).length`；`live >= limits.maxSessions` → `429 AGENT_LIMIT_REACHED`，`detail: { connectionId, limit, active: live }`。`closed`/`failed`/`restored-history` 不占名额；`DELETE` 移除或进程退出置 `closed` 后释放名额。
- 静态 token 与会话专属 token 不受每连接限制，只受全局 `QUOTA_EXCEEDED` 限制。检查顺序为身份/参数校验 → 每连接配额 → 全局 registry 配额。

### 2.8 错误码总表（扩展 `ErrorCode` 与 `core/errors.ts` 的映射）

| code | HTTP | 含义 |
| --- | --- | --- |
| `BAD_REQUEST` | 400 | 参数非法 |
| `UNAUTHORIZED` | 401 | 缺 token、无法识别、Bearer 格式错误、登录 token 无效 |
| `AGENT_REVOKED` | 401 | token 属于已吊销 `AgentConnection` |
| `FORBIDDEN` | 403 | viewer 写、非 operator 调管理/审计、agent 删非自有会话、CSRF、禁用模板 |
| `SESSION_OUT_OF_SCOPE` | 403 | 会话存在但不在该连接的 scope 内 |
| `WRITER_POLICY_DENIED` | 403 | `human-only` 会话拒绝 agent 写入/信号 |
| `SESSION_NOT_FOUND` | 404 | 会话不存在/已移除/无该历史日志权限边界见 2.6 |
| `PORT_NOT_FOUND` | 404 | 串口不存在（旧） |
| `AGENT_NOT_FOUND` | 404 | AgentConnection id 不存在 |
| `AGENT_NAME_CONFLICT` | 409 | 名称大小写不敏感冲突（含已吊销记录） |
| `AGENT_INACTIVE` | 409 | 对已吊销连接执行 PATCH/rotate |
| `SESSION_EXISTS` | 409 | 设备已被占用（旧，`detail.existingId`） |
| `PORT_BUSY` | 409 | 串口打开失败/被占用（旧） |
| `LEASE_NOT_HELD` | 409 | renew 时无活跃租约/已过期；release 非持有者且无租约不报此错（见 §6.6） |
| `LEASE_HELD` | 423 | 租约被他人持有；`detail: { holder: "<actor>", expiresAt: number }` |
| `LEASE_REQUIRED` | 423 | `exclusive-lease` 下 agent 当前没有自己的活跃租约；`detail: { sessionId, policy: "exclusive-lease" }` |
| `AGENT_LIMIT_REACHED` | 429 | 超出连接的 `maxSessions` |
| `QUOTA_EXCEEDED` | 429 | 全局会话数/ring 预算（旧） |
| `INTERNAL` | 500 | 非业务异常（框架/持久化错误） |

---

## 3. 管理 REST API

### 3.1 约定

- Base：`/api/v1`；JSON 错误体 `{code, message, detail?}`。除 `GET /health`、`POST /login` 外均需有效身份。
- Bearer 头格式匹配 `^Bearer\s+(.+)$`（方案名大小写不敏感，token 去首尾空白）。REST 接受静态、会话专属、`AgentConnection` 三类 Bearer；cookie 仅来自 `/login` 的静态/会话专属 token。
- cookie 的非 GET/HEAD/OPTIONS 请求继续强制 `X-CSRF-Token` 与同源校验；Bearer 免 CSRF。
- 「operator 权限」= 实时 `identity.role === "operator"`，包含 operator 角色的 `AgentConnection`。角色/范围/吊销修改对下一请求立即生效。
- 除模板外，成功与失败的业务响应都只返回下表冻结字段；未知请求字段一律 `400 BAD_REQUEST`（agents、templates、leases 的请求体做严格字段校验）。

### 3.2 agents 管理（全部仅 operator）

| 方法/路径 | 权限 | 请求 | 成功响应 | 失败 |
| --- | --- | --- | --- | --- |
| `GET /agents` | operator | query `includeRevoked=true\|false`，默认 false | `200 { agents: AgentView[] }`，按 `createdAt` 升序、`id` 升序；默认只含 active，`includeRevoked=true` 含已吊销 | `401`、`403` |
| `POST /agents` | operator | `{ name, client?, role?, scope?, sessionIds?, limits? }`（字段规则 §2.3） | `201 { agent: AgentView, token: "<明文仅此一次>" }` | `400`；`409 AGENT_NAME_CONFLICT` |
| `GET /agents/:id` | operator | 无 | `200 { agent: AgentView }`，可返回已吊销记录 | `404 AGENT_NOT_FOUND` |
| `PATCH /agents/:id` | operator | 下列字段任一及以上：`name?, client?, role?, scope?, sessionIds?, limits?`；`limits` 可只含 `maxSessions`，与当前值合并后校验。空对象或含未知字段 →400。已吊销 →409 `AGENT_INACTIVE` | `200 { agent: AgentView }`；token 不变 | `400`；`404 AGENT_NOT_FOUND`；`409 AGENT_INACTIVE`；`409 AGENT_NAME_CONFLICT` |
| `DELETE /agents/:id` | operator | 无 body | `200 { ok: true, agent: AgentView }`（`revokedAt` 非空；重复调用同结果同状态） | `404 AGENT_NOT_FOUND` |
| `POST /agents/:id/rotate-token` | operator | 无 body 或 `{}`（其它字段 400） | `200 { agent: AgentView, token: "<新明文仅此一次>" }`；`updatedAt=now`，`lastUsedAt` 保留 | `404 AGENT_NOT_FOUND`；`409 AGENT_INACTIVE` |

- 创建/轮换响应里的 `token` 是唯一通过管理 API 返回明文的时机；`GET`/列表/PATCH/DELETE 响应 JSON 中不得含 `token` 或 `tokenHash` 或 token 明文。
- `PATCH` 改 `scope` 而不同时给 `sessionIds`：改为 `selected` 且当前 `sessionIds` 为空 →400；改为 `all|owned` →自动清空 `sessionIds`。仅改 `sessionIds` 不改 `scope` 时按当前 scope 校验。
- 所有管理操作都写审计（§6.7），审计不含 token/tokenHash。吊销或轮换后立即触发 HTTP MCP 会话失效（§5.2）。

### 3.3 `GET /api/v1/whoami`（任意有效身份，含 viewer）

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

- `capabilities.read` 恒 true；`write = role !== "viewer"`；`manageAgents`、`readAudit`、`renderRealTokenTemplates` 均为 `role === "operator"`。
- 静态/session/cookie 身份对应字段取 §2.1：`connectionId=null`、`connectionName=null`、`limits=null`、`client="generic"`、`sessionIds=[]`、`scope="all"`；cookie 的 `via="cookie"`。
- 无有效身份 `401 UNAUTHORIZED`；已吊销 `401 AGENT_REVOKED`。`whoami` 不写审计。

### 3.4 `GET /api/v1/audit`（仅 operator）

查询参数（均为可选；空字符串等同省略）：

| 参数 | 规则 |
| --- | --- |
| `limit` | 整数；默认 100；`<1` 或非整数 →400；`>500` 截到 500 |
| `cursor` | 上一页返回的 `next`（审计记录 id）；返回严格更旧（文件中更早）的记录；找不到该 id →400 `BAD_REQUEST`；首次不传 |
| `actor` | 精确匹配 `record.actor` |
| `role` | `operator\|agent\|viewer`，其它 →400 |
| `action` | 精确匹配 `record.action`（见 §6.7 动作名） |
| `sessionId` | 精确匹配 `record.sessionId` |
| `ok` | `"true"` 或 `"false"`，其它 →400 |
| `since` / `until` | epoch ms 数值；均含边界 `since <= ts <= until`；非有限数 →400 |

响应 `200 { "records": AuditRecord[], "next": string | null }`，按文件顺序**从新到旧**；过滤后满足条件且仍在 `cursor`（若有）之前的记录，取前 `limit` 条；若还有更旧的匹配记录，`next` 为本次最后一条的 `id`，否则 `null`。记录字段与脱敏规则见 §6.7。非 operator（含 viewer、agent、operator 以外角色连接）`403 FORBIDDEN`。审计查询本身不写审计。

### 3.5 对既有 REST 的增强/收紧

| 接口 | 变更 |
| --- | --- |
| `GET /sessions`、`GET /sessions/:id` | 返回增强 `SessionView`（§6.1）；对 `AgentConnection` 按 scope 过滤/鉴权 |
| `POST /sessions` | 写入所有权元数据；`AgentConnection` 配额检查（§2.7）；`writerPolicy` 若提供须为合法枚举否则 400；成功发出 `session_created` |
| `PATCH /sessions/:id` | 对 scope 鉴权；`writerPolicy` 非法 →400 `BAD_REQUEST`，合法则写入 `params.writerPolicy` 并立即生效、发 `session_reconfigured`；`name`（若出现）必须 trim 后 1–64 字符且不含控制字符，否则 400，合法改名发 `session_renamed`；连接参数重配保留旧行为并发 `session_reconfigured` |
| `DELETE /sessions/:id` | scope + 删除权限；清理租约；发 `session_state`/`session_closed` |
| `POST /sessions/:id/reconnect` | scope 鉴权；保留旧行为；状态变化经事件总线发出 |
| `POST|GET /sessions/:id/read` | scope 鉴权；新增 `tailLines`、MCP 暴露 `stripAnsi`；默认 cursor 与等待语义不变（§6.4） |
| `POST /sessions/:id/write`、`POST /sessions/:id/signal` | scope 鉴权、`writerPolicy` 门禁、写等待期间租约续租（§6.5、§6.6）；`signal` 同样受策略限制；`write.mode` 只允许 `"line"|"raw"`（省略默认 `"line"`），其它值 400 `BAD_REQUEST` |
| `GET /sessions/:id/log` | scope 鉴权；`id` 必须匹配 `/^[a-z0-9]{1,24}$/i`（旧规则）；`sinceSeq` 须为 ≥0 整数、`limit` 须为 ≥1 整数（>10000 截到 10000），非法值 400，空字符串按省略；响应字段不变 |
| `GET /sessions/:id/export`、`GET /ports`、`/shells`、`/settings`、`/fs/dirs`、`/login` | 行为与权限不变；`/login` 不识别 `AgentConnection` token（`401 UNAUTHORIZED`） |
| `/ws/sessions/:id` | 鉴权仍只认 cookie 与静态/会话专属 query token；写入 `input` 受 `writerPolicy` 门禁（§6.5） |

---

## 4. MCP 工具最终清单

### 4.1 共享服务与 server instructions

- 工具定义、输入 schema、调度实现集中在 `src/mcp/tools.ts`；stdio（`src/mcp/server.ts`）与 HTTP（`src/mcp/http.ts`）都调用同一份 `TOOLS`、`callTool`、`MCP_INSTRUCTIONS`。旧 `import { callTool, TOOLS } from "../src/mcp/server"` 继续可用（重导出）。
- serverInfo 保持 `name: "ttyhub"`、`version: "0.1.0"`；capabilities `{ tools: {} }`；在初始化结果中设置 `instructions: MCP_INSTRUCTIONS`。stdio 与 HTTP 返回值完全一致。
- `MCP_INSTRUCTIONS` 精确文本如下（实现须逐字使用）：

```text
TTYHub 是终端与串口会话 broker。按以下顺序工作：
1. 发现：list_ports 查看 broker 主机串口与占用；whoami 查看当前角色、scope、limits 与支持能力。
2. 概览：list_sessions 获取可见会话的 id、state、next、writerPolicy、lease；用 next 作为只看新输出的初始 cursor，用 tailLines 查看最近输出。
3. 读写：read_session 用上次返回的 cursor 增量读取；write_session 写入并可选等待；signal_session 发 Ctrl-C 或 break；read_log 按 grep 查历史；wait_events 长轮询协作事件。
4. 建会话并记住新 id：create_session 创建后立即记住返回的 id（不要假设固定 id，也不要复用已关闭会话）；rename_session、reconfigure_session、reconnect_session、close_session 管理它。
5. 租约：writerPolicy=exclusive-lease 的会话，agent 角色写入/信号前先 lease_session claim（必要时 renew），完成后 release；operator 角色可强制释放。human-only 下 agent 角色不可写；shared 无需租约。写等待期间服务端会为持有者自动续租。
6. 所有操作受实时角色、scope、limits 约束；越权返回明确错误码。不要泄露 token；token 仅在创建或轮换响应中出现一次。
```

### 4.2 公共调用约定

- 工具成功返回 `{ content: [{ type: "text", text: JSON.stringify(result, null, 2) }] }`；失败返回 `{ content: [{ type: "text", text: "<错误文本>" }], isError: true }`，不抛 MCP 协议错误、不使服务崩溃。REST 业务错误文本沿用 `ApiError: <CODE>: <message>`（或本地缺 id 的旧固定文本）。
- 需要会话 id 的工具参数为 `id`；省略时用 stdio `--session` 默认会话；没有默认会话且未传 `id` → `isError:true`，文本保持旧版精确值：`missing id：当前 MCP 没有 --session 默认会话，请显式传 id（先 list_sessions 拿会话 id）`。HTTP MCP 没有默认会话，始终要求显式 id（`lease_session`、`read_log`、新工具同样适用；`whoami/list_ports/list_sessions/create_session/wait_events` 不需要 id）。
- 所有工具调用最终都经 REST（stdio 经网络 HTTP，内嵌 HTTP 经 `RestInvoker` 内部复用同一 Fastify 实例的 `/api/v1` 路由），因此 scope、配额、writerPolicy、租约、事件、审计与直接 REST 调用完全一致。每次工具触发的 REST 请求必须带 `x-ttyhub-mcp-tool: <工具名>` 头（小写头名），供审计补记 `mcp.tool_call`。
- 工具入参缺类型错误由 REST 返回 400，最终表现为 `isError:true`。下面「REST 映射」中的路径均相对 `/api/v1`。

### 4.3 逐工具契约

#### 1) `create_session`
- 参数：`kind`（必填，`serial|shell`）；`path?` string；`baudRate?` number；`name?` string；`reuse?` boolean（默认 false，仅 serial `path` 生效）；`cwd?` string；`shell?` string；`args?` string[]；`cols?` number；`rows?` number。
- REST：`POST /sessions`（`reuse===true` 时 `?reuse=true`），body 只带已提供的上述创建字段；`reuse` 不进 body。
- 返回：新会话（或 reuse 命中会话）的增强 `SessionView`。新会话 `id` 由服务端生成，调用方须记住。`createdBy`/`createdByActor`/`createdByConnectionId` 按调用者身份写入。
- 错误：`SESSION_EXISTS`（409，可带 `existingId`）、`PORT_BUSY`、`PORT_NOT_FOUND`、`QUOTA_EXCEEDED`、`AGENT_LIMIT_REACHED`、`BAD_REQUEST` 等，全部 `isError:true`。默认值：串口 `baudRate=115200`，shell 用 `shell.default`，`cwd` 缺省为项目根 `tmp_cli`，`cols=120`、`rows=30`。

#### 2) `list_ports`
- 参数：无。
- REST：`GET /ports`。返回 `{ ports: [...] }` 原样（含 `path/label/busy/sessionId/...`）。
- 错误：身份失效等 `isError:true`。

#### 3) `list_sessions`
- 参数：无。
- REST：`GET /sessions`。返回 `{ sessions: SessionView[] }`；只含调用者 scope 可见会话。字段：旧 `id/kind/name/state/head/next/createdBy/params` + 新 `createdAt/lastActivityAt/lastOutputAt/createdByActor/createdByConnectionId/writerPolicy/lease`（§6.1）。`next` 可直接作 `read_session` 初始 cursor（只看新输出）。
- 错误：无会话也返回 200；身份错误 `isError:true`。

#### 4) `read_session`
- 参数：`id?` string；`cursor?` number|string（MCP 默认 `0`，读 ring 中保留历史）；`silence?` number；`pattern?` string；`timeout?` number（默认 25000，服务端上限 120000）；`maxBytes?` number（默认 256KiB，上限 4MiB）；`stripAnsi?` boolean（默认 false）；`tailLines?` number（整数 1–5000）。
- 非 tail 模式：`until = {silence?, pattern?}`；两者都未给时默认 `{silence: 800}`；若给了任一则只用给出的条件。MCP body：`{cursor: args.cursor ?? 0, until, timeout: args.timeout ?? 25000, maxBytes?, stripAnsi: args.stripAnsi===true}`。REST：`POST /sessions/:id/read`。
- tail 模式（`tailLines` 提供）：body `{ tailLines, stripAnsi: args.stripAnsi===true }`，忽略 cursor/until/timeout/maxBytes；返回 §6.4 的 `TailView`（标准 ReadView 字段 + `tail`，`chunks` 仅 out 且首块可裁剪，`cursor=session.lastSeq`，`matched:null`，`timedOut:false`，`more:false`）。`tailLines` 非整数或不在 1–5000 → `400 BAD_REQUEST`。
- 返回 JSON 即 REST 视图：非 tail 含 `chunks/cursor/dropped/more/matched/timedOut/state`；文本默认保留 ANSI，`stripAnsi:true` 仅影响返回 `text`；`README`/用户文档的旧描述由 T6 同步。
- 错误：`SESSION_NOT_FOUND`、`SESSION_OUT_OF_SCOPE`、非法 pattern→`BAD_REQUEST`、`timedOut:true` 不算错误。

#### 5) `write_session`
- 参数：`data`（必填 string）；`id?`；`mode?` `"line"|"raw"` 默认 `"line"`；`waitPrompt?` boolean；`pattern?` string；`timeoutMs?` number 默认 10000。
- REST：`POST /sessions/:id/write`，body `{ data, mode, waitFor?, timeoutMs }`；`waitFor`：`pattern` 非空时 `{pattern}`，否则 `waitPrompt===true` 时 `{prompt:true}`，否则不传。不传 `cursor`（REST 默认 `session.next-1`）、不传 `stripAnsi`。保持旧行为（`pattern` 优先于 `waitPrompt`）。
- 返回：`WriteView`（`written/chunks/cursor/dropped/more/matched/timedOut/state`），`written` 含半行保护补的 CR 与行结束符。
- 错误：`WRITER_POLICY_DENIED`（human-only 且 agent 角色）、`LEASE_HELD`/`LEASE_REQUIRED`（exclusive-lease 且 agent 角色）、`SESSION_NOT_FOUND`、`SESSION_OUT_OF_SCOPE`、`FORBIDDEN`（viewer），全部 `isError:true`。等待期间服务自动续租（§6.6）；超时返回 `timedOut:true` 非 `isError`。

#### 6) `signal_session`
- 参数：`kind`（必填，`"int"|"break"`）；`id?`。
- REST：`POST /sessions/:id/signal`，body `{kind}`。返回 `{ok:true, seq}`。
- 错误：`WRITER_POLICY_DENIED`、`LEASE_HELD`/`LEASE_REQUIRED`（agent 角色在 exclusive-lease）、`BAD_REQUEST`、`FORBIDDEN`、`SESSION_*`。信号产生的字节写入同样受写策略约束（operator 角色豁免，见 §6.5）。

#### 7) `close_session`
- 参数：`id?`。
- REST：`DELETE /sessions/:id`。返回 `{ok:true}`。发出 `session_state`（若状态变化）与一次 `session_closed`，清理租约。
- 错误：agent 删除非自有会话 `FORBIDDEN`，scope 外 `SESSION_OUT_OF_SCOPE`，不存在 `SESSION_NOT_FOUND`，viewer `FORBIDDEN`。

#### 8) `wait_events`
- 参数：`since?` number（事件 id 游标；省略按 §6.3 从当前尾部开始）；`kinds?` string[]（只能取 §6.2 事件名）；`sessionId?` string；`timeoutMs?` number 默认 `25000`（REST 夹到 30000）；`limit?` number（REST 默认 100，上限 500）。
- REST：`GET /events`，query 仅带已提供项；`kinds` 以逗号连接；`timeoutMs` 默认发送 25000。
- 返回：`{events, next, timedOut, dropped?}` 原样（§6.3）。长轮询最多约 30 秒；超时返回 `timedOut:true` 非 `isError`。viewer 允许调用；只返回可见事件。
- 错误：未知 kind→`BAD_REQUEST`；非法数值→`BAD_REQUEST`；其余 `isError:true`。

#### 9) `rename_session`
- 参数：`id?`；`name`（必填 string，trim 后 1–64 字符，不含控制字符）。
- REST：`PATCH /sessions/:id`，body `{name: trimmed}`。返回更新后的 `SessionView`。成功且名称实际变化时发 `session_renamed`（`oldName`,`newName`）。空白/超长/缺失→`BAD_REQUEST`；不存在/越权按规则。

#### 10) `reconnect_session`
- 参数：`id?`。
- REST：`POST /sessions/:id/reconnect`。返回更新后的 `SessionView`。串口重开、shell 只记 sys 事件不重启进程的旧语义保持；状态变化发 `session_state`。
- 错误：`SESSION_NOT_FOUND`、`SESSION_OUT_OF_SCOPE`、`FORBIDDEN`、设备错误原样 `isError:true`。

#### 11) `reconfigure_session`
- 参数：`id?`；以下至少一项：`path?` string（serial，非空）、`baudRate?` positive safe integer（serial）、`shell?` string（shell）、`cwd?` string（shell）、`writerPolicy?` `"shared"|"exclusive-lease"|"human-only"`。不接受 `name`（改名请用 `rename_session`）；没有任何可重配字段 →`BAD_REQUEST`。
- REST：`PATCH /sessions/:id`，body 只含给出的字段。返回更新后的 `SessionView`。不改会话 id；连接参数重配失败沿用旧回退语义；`writerPolicy` 修改立即生效并清理/保留租约规则见 §6.6。成功发 `session_reconfigured`（`changes` 为实际生效的字段名数组，`writerPolicy` 为生效值；若同时改了名称还会发 `session_renamed`）。
- 错误：`BAD_REQUEST`、`SESSION_NOT_FOUND`、`SESSION_OUT_OF_SCOPE`、`FORBIDDEN`、`SESSION_EXISTS`、`PORT_*`、重配失败等 `isError:true`。

#### 12) `read_log`
- 参数：`id?`；`sinceSeq?` integer ≥0 默认 1；`limit?` integer 默认 2000（服务端上限 10000，超过截到 10000）；`grep?` string（区分大小写子串，UTF-8 解码文本 includes，不是正则）。
- REST：`GET /sessions/:id/log?sinceSeq=&limit=&grep=`（只带有值的参数；`grep` 作 URL query 编码）。返回 `{chunks:[{seq,ts,dir,source,text}]}` 原样，读磁盘 journal，可跨重启、会话删除后仍可读（受 scope 约束，owner 历史仅进程内保留）。不剥离 ANSI、不转 GBK。
- 错误：非法 id/参数（含 `sinceSeq` 非整数或 <0、`limit` 非整数或 <1）→`BAD_REQUEST`；可见性不通过（含重启后 owned 无法判定归属的历史 id）→`403 SESSION_OUT_OF_SCOPE`；其余 `isError:true`。`limit > 10000` 截到 10000。

#### 13) `lease_session`
- 参数：`id?`；`action`（必填，`"claim"|"renew"|"release"|"status"`）；`ttlMs?` number；`force?` boolean 默认 false。`force:true` 只允许配合 `release` 且调用者实时角色为 operator，否则 `FORBIDDEN`（非 release 的 force→`BAD_REQUEST`）。
- REST 映射：
  - `status` → `GET /sessions/:id/lease`
  - `claim` → `POST /sessions/:id/lease/claim`，body 仅有 `ttlMs` 时 `{ttlMs}`
  - `renew` → `POST /sessions/:id/lease/renew`，body 仅有 `ttlMs` 时 `{ttlMs}`
  - `release` → `POST /sessions/:id/lease/release`，body 仅 `force===true` 时 `{force:true}`，否则 `{}`
- 返回：上述 REST 的 JSON（§6.6）。`status` 只读（viewer 可调用）；`claim/renew/release` 需写角色且会话可见；viewer→`FORBIDDEN`。
- 错误：`LEASE_HELD`（423）、`LEASE_REQUIRED` 不会由工具产生、`LEASE_NOT_HELD`（409 renew）、`BAD_REQUEST`（TTL 非整数或越界、未知 action、force 非法）、`FORBIDDEN`、`SESSION_*`。

#### 14) `whoami`
- 参数：无。
- REST：`GET /whoami`。返回 §3.3 的完整 JSON 原样。
- 错误：身份失效 `isError:true`；任何有效角色均成功。

### 4.4 工具 → REST 总表

| 工具 | REST |
| --- | --- |
| create_session | POST /sessions[?reuse=true] |
| list_ports | GET /ports |
| list_sessions | GET /sessions |
| read_session | POST /sessions/:id/read |
| write_session | POST /sessions/:id/write |
| signal_session | POST /sessions/:id/signal |
| close_session | DELETE /sessions/:id |
| wait_events | GET /events |
| rename_session | PATCH /sessions/:id（仅 name） |
| reconnect_session | POST /sessions/:id/reconnect |
| reconfigure_session | PATCH /sessions/:id |
| read_log | GET /sessions/:id/log |
| lease_session | GET `/sessions/:id/lease`；POST `/sessions/:id/lease/{claim,renew,release}` |
| whoami | GET /whoami |

---

## 5. Streamable HTTP MCP

### 5.1 端点与传输策略

- 固定 broker 根路径 `/mcp`，方法 `POST`、`GET`、`DELETE`，无 `/api/v1` 前缀、无 CORS 放行、**永不读取 cookie**。
- 使用已有依赖 `@modelcontextprotocol/sdk/server/streamableHttp.js` 的 `StreamableHTTPServerTransport`（Node 版）。**冻结为有状态（stateful）模式**：
  - `sessionIdGenerator: () => <randomUUID>`，初始化响应带 `Mcp-Session-Id` 响应头；不采用无状态模式。
  - `enableJsonResponse: true`：POST 的 JSON-RPC 响应以 `application/json` 返回；JSON-RPC 通知/响应型消息按 SDK 返回 `202` 空体。GET 仍按 SDK 打开 SSE 独立流（需 `Accept: text/event-stream`），用于协议兼容；broker 不主动推送 MCP 通知，协作事件由 `wait_events`/REST 长轮询获取。DELETE 成功按 SDK 返回 `200` 空体并终止会话。
  - 实现以 Fastify 路由接收后 `reply.hijack()`，把 `req.raw`/`reply.raw` 与已解析的 `req.body` 交给 `transport.handleRequest(req.raw, reply.raw, req.body)`；GET/DELETE 无 body。请求体受 Fastify 现有 1 MiB `bodyLimit` 限制。
- 每个 MCP 会话 = 独立 `Server` 实例 + 独立 `StreamableHTTPServerTransport`；工具处理函数使用本次请求 `AuthInfo.extra.identity`（由每个 HTTP 请求重新认证后附到 `req.raw.auth`），不缓存初始化时的角色/scope。进程不设空闲超时；会话在 DELETE、吊销、轮换、失效或 broker 关闭时销毁。同一连接可并发建立多个 HTTP MCP 会话，不同连接的会话互不共享状态。所有会话共享 broker 的同一份工具定义与同一套 REST 实现；并发安全由既有按会话写锁 + 租约保证，长轮询工具只挂起其自身请求。

### 5.2 仅 Bearer 的每请求认证与失效

1. 每个 `POST`/`GET`/`DELETE /mcp` 首先调用 `auth.authenticateBearer(req)`：只读 `Authorization: Bearer`，忽略 `ttyhub_session`/`ttyhub_csrf` cookie 与 query token。缺失/格式错误/未知 token → `401` JSON `{code:"UNAUTHORIZED", message:...}`；已吊销连接 token → `401 {code:"AGENT_REVOKED", ...}`；两种 401 都带 `WWW-Authenticate: Bearer realm="ttyhub"`。
2. 每个 MCP 会话绑定**初始化时使用的凭据哈希** `tokenHash = sha256(presentedToken)` 及 `connectionId`（若有）。后续任何 POST/GET/DELETE 必须同时满足：Bearer 当前有效；`Mcp-Session-Id` 存在且登记；当前 token 的 sha256 等于会话绑定的 `tokenHash`。绑定不匹配视同会话不存在（`404` JSON-RPC，不关闭原会话）。
3. 每次认证成功重新调用 `agents.touch`（更新 `lastUsedAt`）并按当前 `AgentConnection` 重新生成 `Identity`。PATCH 改 `role/scope/limits/name/client` 后无需重建 MCP 会话：下一次 `tools/call` 立即按新角色/scope/limits 由 REST 执行；降为 viewer 后写工具得到 `isError:true`（来自 REST 403），列表立即按新 scope 过滤。
4. **吊销/轮换立即失效**：`AgentConnectionStore` 在吊销或轮换后同步调用 `onInvalidate(connectionId, reason)` 监听器。`registerMcpHttp` 注册监听器，立即从登记表移除该连接的所有 MCP 会话并 `transport.close()`（含挂起的 GET SSE 流）。同时每请求重新认证使旧 token 即使到达也立即 401。轮换后旧 token → `401 UNAUTHORIZED`；用新 token 携带旧 `Mcp-Session-Id` → `404 Session not found`，必须重新 initialize。DELETE 路由或客户端 DELETE /mcp 经 `onsessionclosed` 清理登记；broker 关闭时 `registerMcpHttp` 注册 Fastify `preClose` 钩子先 `closeAll()`（关闭所有 transport/SSE 流并清空登记），并保留 `onClose` 兜底：Fastify 的 `onClose` 在内置 `server.close()` 之后才运行，若仍有未结束的 GET SSE 会等待连接而无法退出，因此必须在 `preClose` 先关闭（T4 实测联调通过的加性实现细节）。

### 5.3 请求分支与错误响应

- `POST /mcp`：
  - 认证通过且 **无** `Mcp-Session-Id` 头、body 是 `initialize` 请求（含 JSON 可识别 `method:"initialize"` 且有 id）：创建新 transport/server，`await server.connect(transport)`，附上本次 identity，调用 `transport.handleRequest`；成功初始化后 SDK 发 `Mcp-Session-Id` 头并由 `onsessioninitialized` 登记会话。初始化的 `Accept` 必须同时含 `application/json` 与 `text/event-stream`，否则 SDK 返回 `406` JSON-RPC 错误（`-32000`）。
  - 无 `Mcp-Session-Id` 且不是 initialize：HTTP `400`，`application/json`，body `{"jsonrpc":"2.0","error":{"code":-32000,"message":"Bad Request: Mcp-Session-Id header is required"},"id":null}`。
  - 有 `Mcp-Session-Id`：查登记并校验绑定后，把 `transport.handleRequest(req.raw, reply.raw, req.body)` 交给该会话 transport；未知 id/不匹配 → HTTP `404`，body `{"jsonrpc":"2.0","error":{"code":-32001,"message":"Session not found"},"id":null}`。`Mcp-Session-Id` 是最终 JSON-RPC 响应头（初始化响应产生，之后请求必须回带）；SDK 的 `MCP-Protocol-Version` 校验、通知 `202`、批量/解析错误、`406 Not Acceptable` 原样透传。
- `GET /mcp`：要求有效 bearer + 有效绑定会话 + `Accept: text/event-stream`；按 SDK 打开 SSE，缺失头/会话按 5.2/5.3 POST 规则返回 400/404，`Accept` 不含 `text/event-stream` SDK 返回 406 JSON-RPC。
- `DELETE /mcp`：要求有效 bearer + 有效绑定会话；SDK 调 `onsessionclosed`、关闭 transport、回 `200` 空体；随后同 id 请求为 `404`。
- 业务工具错误不改变 HTTP 状态：`tools/call` 成功执行到工具层后，即使结果 `isError:true` 仍是 HTTP `200` + 正常 JSON-RPC result。认证/会话/协议层失败才使用上述 400/401/404/406/202。
- `tools/list` 返回与 stdio 相同的 14 个工具；`initialize` 结果含同一 `instructions` 与 `serverInfo {name:"ttyhub",version:"0.1.0"}`。

### 5.4 内嵌工具复用 REST

- `registerMcpHttp` 从 `McpHttpDeps.invokeRest` 获得进程内 REST 调用器（由 `app.ts` 实现为：对根 Fastify 实例 `app.inject({ method, url: "/api/v1"+path, headers: { authorization: "Bearer "+token, ...(body!==undefined?{"content-type":"application/json"}:{}) , ...(mcpTool?{"x-ttyhub-mcp-tool":mcpTool}:{}) }, payload: body })`），并把它交给 `createLocalApiClient(invokeRest, rawToken, mcpTool)` 构造与网络 `ApiClient` 同形的客户端。工具调度 `callTool` 对客户端发 REST 请求即内部 `inject`，完全复用会话路由的权限、scope、配额、写策略、租约、事件与审计，不直接调用 `SessionService`/`SessionRegistry` 绕过校验。
- 内嵌工具调用的嵌套 REST 请求与普通外部 REST 使用同一 `Auth` 与 hooks；`mcpTool` 头触发额外 `mcp.tool_call` 审计记录。stdio 进程的 `ApiClient` 同样为每次工具请求附加 `x-ttyhub-mcp-tool` 头；两者审计表现一致。
- `callTool` 错误文本：REST 非 2xx 经 `ApiClient` 抛 `ApiError(status, code, message)`，工具层捕获返回 `isError:true` 文本；不把 token 或请求头写入文本。

### 5.5 stdio 与远程接入

- stdio：`ttyhub mcp [--url] [--token] [--ensure-server] [--session]` 保持旧启动逻辑（默认 `http://127.0.0.1:<config.port>`、默认 `config.tokens.agent`）。新增工具自动可用；`--session` 仍只做缺省 id。stdio 是 broker 的 HTTP 客户端，所以本机仍需 Node + cli_server 文件，且 broker 已运行（或显式 `--ensure-server` 走旧本机拉起路径）。
- HTTP：任意 MCP Streamable HTTP 客户端直接访问 `http://<broker-host>:<port>/mcp`，请求头 `Authorization: Bearer ttyhub_ag_…`（或静态 token）。远程机器**无需安装 cli_server 或 Node**。已确认可用的 HTTP 模板目标：generic、claude-code、codex、cursor；DSH 与 Claude Desktop 的配置格式仅确认 stdio，不提供 HTTP 变体。HTTP 为明文、无 OAuth，仅用于本机/可信局域网。

---

## 6. 会话协作

### 6.1 会话元数据与 `SessionView`

`Session`（`src/core/session.ts`）新增/保留字段：

```ts
interface SessionOptions {
  id: string; kind: "serial"|"shell"; name?: string; params: Record<string, unknown>;
  createdBy: "operator"|"agent"; ringBytes: number; startSeq?: number; encoding?: Encoding;
  createdAt?: number;                         // 默认 Date.now()
  createdByActor?: string;                    // 默认 createdBy==="operator" ? "static:operator" : "static:agent"
  createdByConnectionId?: string | null;      // 默认 null
}
class Session {
  readonly createdAt: number;
  readonly createdByActor: string;
  readonly createdByConnectionId: string | null;
  lastActivityAt: number;   // 最近一次任意 dir chunk 的 ts；初始 = createdAt
  lastOutputAt: number | null; // 最近一次 dir==="out" chunk 的 ts；初始 null
  // RingBuffer 额外记录：evictedCount、firstEvictedSeq、firstEvictedOutSeq（只增）
}
```

- 创建时 `createdByActor=identity.actor`、`createdByConnectionId=identity.connectionId`；旧测试直接 `new Session`/`registry.create` 不传时用默认值，保证兼容。
- `SessionView`（列表/详情/创建、PATCH、reconnect 返回值及 `list_sessions` 工具内容）：

```json
{
  "id": "k2m9qa", "kind": "shell", "name": "build", "state": "running",
  "head": 1, "next": 42, "createdBy": "agent", "params": { "shell": "pwsh", "writerPolicy": "exclusive-lease" },
  "createdAt": 1765800000000, "lastActivityAt": 1765800123456, "lastOutputAt": 1765800123400,
  "createdByActor": "agent:ag_3f9a1c2b7d40", "createdByConnectionId": "ag_3f9a1c2b7d40",
  "writerPolicy": "shared",
  "lease": null
}
```

- `name` 保持未设置 `null`；`params` 原样；`createdBy` 旧值不变。`lastActivityAt` 在 `appendOut/appendIn/appendSys` 时更新为 chunk ts，包括 sys；读取不更新，租约操作不更新（不产生 chunk）。`lastOutputAt` 只在 `dir==="out"` 更新。`head/next` 同旧。
- `writerPolicy` = `params.writerPolicy` 若为合法枚举，否则 `config.defaults.writerPolicy`。`lease` = `LeaseManager.status(session.id)` 实时快照（`LeaseView | null`，过期即 null）。
- `GET /sessions` 保持 `{sessions:[...]}` 自然插入顺序（按创建顺序），过滤不可见。`GET /sessions/:id` 返回单个视图。旧断言只增字段不破坏。

### 6.2 事件总线 `EventHub`

事件只在进程内，重启后 id 从 1 重新开始，不持久化。

**事件信封**：

```ts
export type EventType =
  | "session_created" | "session_closed" | "session_state"
  | "session_renamed" | "session_reconfigured"
  | "lease_claimed" | "lease_released";
export interface HubEvent {
  id: number;            // 从 1 开始全局单调递增，+1 分配，不复用
  type: EventType;
  ts: number;            // epoch ms
  sessionId: string;     // 必为非空会话 id
  actor: string | null;  // 触发者 identity.actor；系统/进程自发为 null
  data: Record<string, unknown>;
}
```

**类型、触发时机与 `data` 精确字段**：

| type | 触发时机 | `actor` | `data` |
| --- | --- | --- | --- |
| `session_created` | `DefaultSessionService.create` 成功且状态置 `running` 后、返回前，恰一次 | 创建者 actor | `{ kind, name: string\|null, state: "running", createdBy, createdByConnectionId }` |
| `session_state` | 创建完成之后，`Session.state` 每次实际变化（新值≠旧值）时立即发一次；初始 `starting→running` 的创建过程不发 | 请求导致的转换用该请求 identity.actor；进程退出/适配器系统触发为 `null` | `{ from: SessionState, to: SessionState }` |
| `session_closed` | 每个会话实例生命期内恰一次，发生在其终结原因首次出现时：`DELETE`/`close_session` 销毁活跃会话 → `reason:"deleted"`；shell 进程自行退出 → `reason:"process_exit"`。先自行退出后又被 DELETE 不再发第二次 | deleted 为删除者 actor；process_exit 为 `null` | `{ reason: "deleted" \| "process_exit" }` |
| `session_renamed` | `PATCH`/`rename_session` 成功且名称实际变化（`oldName !== newName`）后一次；仅名称变化或与其他参数同时变化都发 | 调用者 | `{ oldName: string\|null, newName: string\|null }` |
| `session_reconfigured` | 成功应用 `path/baudRate/shell/cwd` 中至少一项，或成功设置/变更 `writerPolicy` 后一次；只改名不发此事件 | 调用者 | `{ changes: string[], writerPolicy: WriterPolicy }`；`changes` 为实际生效字段名（`"path"|"baudRate"|"shell"|"cwd"|"writerPolicy"` 的子集，按该顺序） |
| `lease_claimed` | 租约从无/已过期变为 active 的新 claim 成功时一次（同 owner 对 active 租约再次 claim 只延长、不发事件） | 认领者 actor | `{ owner, role, ttlMs, expiresAt }` |
| `lease_released` | 持有者显式 release（`reason:"released"`）、operator `force` 释放他人/自身（`reason:"forced"`）、会话被 DELETE 时清理活跃租约（`reason:"session_closed"`）。过期不自动发事件 | 操作者 actor；会话清理为删除者 | `{ owner: "被释放租约的 holder actor", reason }` |

- `session_state` 覆盖：reconnect/reconfigure 的 `reconnecting/running/failed`、DELETE 或进程退出的 `closed`；`session_closed.reason:"deleted"` 时若状态由活跃变 `closed`，先发 `session_state` 再发 `session_closed`；`process_exit` 同样先 `session_state` 后 `session_closed`。创建失败不发任何会话事件。
- 所有事件在对应操作成功状态变更后、HTTP 成功响应返回前同步 `emit`（进程退出在 onExit 回调同步发）。`EventHub.emit({type, sessionId, actor, data})` 返回带 id/ts 的不可变事件对象。`EventHub.emit` 内部写入容量 1000 的 FIFO 缓冲并唤醒长轮询等待者。

### 6.3 `GET /api/v1/events` 长轮询

- 权限：任意有效身份可读（含 viewer、AgentConnection）；只返回调用者 scope 可见的事件（不可见会话的事件在扫描时被跳过，等同过滤）。会话可见性用 `registry.ownerOf` 处理已删除会话的 owned/selected 判定。
- 请求 query（空字符串等同未提供）：

| 参数 | 默认 | 校验/语义 |
| --- | --- | --- |
| `since` | 省略：基线 `effectiveSince = EventHub.lastId`（只关注请求之后的新事件）；显式非负整数 n：`effectiveSince = min(n, lastId)`，返回 id > n 的事件 | 非整数/负数/NaN →400 `BAD_REQUEST` |
| `kinds` | 省略或空：全部类型 | 逗号分隔事件名（去空白）；含未知/空名称 →400 `BAD_REQUEST`；重复去重 |
| `sessionId` | 无 | 精确字符串过滤；可与 scope 叠加；不因不可见/不存在报错，只得到空结果 |
| `timeoutMs` | `0` | 整数毫秒；负数/非整数→400；`>30000` 截到 `30000`。0 表示不挂起，立即返回 |
| `limit` | `100` | 整数；`<1`/非整数→400；`>500` 截到 `500` |

- 缓冲容量固定 `1000` 条（构造可注入用于测试，生产默认 1000）；淘汰最旧事件，`oldestBufferedId` 为缓冲首事件 id。事件内容不持久化。
- 响应 `200 application/json`：

```ts
interface EventBatch {
  events: HubEvent[];            // 按 id 升序；已应用 kinds、sessionId、scope 过滤
  next: number;                  // 下次请求的 since
  timedOut: boolean;
  dropped?: { from: number; to: number }; // 仅当本次 since 到缓冲首之间已有事件被淘汰时出现
}
```

- **评估算法（冻结）**：
  1. 请求开始取基线。若 `effectiveSince + 1 < oldestBufferedId` 且 `effectiveSince < lastId`，则发生缺口：`dropped = { from: effectiveSince + 1, to: oldestBufferedId }`（半开 id 区间，表示这一段已不在缓冲）。从当前缓冲中所有 `id > effectiveSince` 的事件开始评估。
  2. 取候选 = 缓冲中 `id > effectiveSince`、匹配 `kinds`、匹配 `sessionId`、调用者可见的事件，按 id 升序。若候选非空：`scannedThrough = EventHub.lastId`（本次决策快照）；若候选数 > `limit`，`events = 前 limit 条`，`next = 最后一条返回事件的 id`；否则 `events = 全部候选`，`next = scannedThrough`。`timedOut=false`，立即返回。缺口 `dropped` 仅本次报告，`next` 已越过缓冲首。
  3. 候选为空且 `timeoutMs === 0`：`events=[]`，`next=EventHub.lastId`（若没有新事件即等于 `effectiveSince`），`timedOut=false`，`dropped` 若有缺口仍返回（此时 `next` 已推进，客户端记录后不再重复报告）。
  4. 候选为空且 `timeoutMs > 0`：挂起等待，直到出现第一条匹配且可见的新事件，或计时到 `timeoutMs`（上限 30000）。出现匹配事件后按步骤 2 的同一规则取本次快照的全部候选（最多 limit），`timedOut=false`；等待期间只有非匹配/不可见事件不唤醒，超时返回 `events=[]`、`timedOut=true`、`next=EventHub.lastId`（推进越过被过滤事件）。`dropped` 按步骤 1 在请求开始计算，挂起期间新增淘汰不追溯修改本次 `dropped`（`since` 已被本次 `next` 推进，下一次调用会自然报告新缺口）。
- **不掉事件续读规则**：客户端每次把响应 `next` 作为下次 `since`。正常无缺口时相邻批次覆盖全部缓冲内匹配事件且不重复；`dropped` 出现表示 `[from,to)` 已永久丢失，客户端应将其展示为缺口（可提示刷新列表）并从 `events`/`next` 继续。多个并发长轮询互相独立，各自游标不互相消费事件。
- 客户端断开连接（请求关闭）时移除等待者，不保留占位；`timeoutMs=0` 方便短轮询；单次长轮询不超过 30 秒以低于常见客户端超时。
- 审计：`GET /events` 本身不写普通 REST 审计；经由 MCP `wait_events` 的调用由 `mcp.tool_call` 记录。

### 6.4 `tailLines` 精确语义

- 合法值：整数 `1..5000`；否则 `400 BAD_REQUEST`。REST 支持 `POST /sessions/:id/read` body `tailLines` 与 `GET /sessions/:id/read?tailLines=&stripAnsi=true`；MCP `read_session` 同。提供 `tailLines` 即进入 tail 模式：忽略 `cursor/until/silence/pattern/timeout/maxBytes`，同步立即返回，不挂起、不订阅。
- 取数：从 ring 中仍保留的全部 `dir === "out"` chunk 按 `seq` 升序。对每个 chunk 先按 `chunkView(chunk, stripAnsi)` 得到派生文本 `S_i`（`stripAnsi:true` 时对每个 chunk 文本应用现有 `stripAnsi`，否则原样；`stripAnsi` 仅影响文本，不改存储/seq）。拼接 `C = S_1 + S_2 + ...`。不包含 `in` 或 `sys` 文本。
- 行定义：行分隔符是 `\n`；紧邻 `\n` 前的单个 `\r` 属于 `\r\n` 行结束符（不计入行内容），单独的 `\r` 不是分隔符。`lines = C.split("\n")`，若末尾元素为 `""` 且 `C` 以 `\n` 结尾则去掉该末尾空元素（结尾换行不产生额外空行）。例如 `""→0 行`、`"a\nb\n"→["a","b"]`、`"a\nb"→["a","b"]`、`"a\n\nb"→["a","","b"]`，最后一段未换行的文本（如提示符）计为一行。跨 chunk 的行自然成立（因先拼接再切行）。
- 选择：取 `lines` 的最后 `N = tailLines` 行（`N >= lines.length` 时全取）。`G` = 所选第一行在 `C` 中的 UTF-16 起始下标（`N>=总行数` 时 `G=0`）。`tail.text = C.slice(G)`，保留所选内容原始 `\r\n`/`\n`/末尾未换行部分；`returnedLines = min(N, lines.length)`；`truncated = lines.length > N`（因 N 丢弃了更新的 ring 中更早的行）。
- 返回（`TailView`）：

```ts
interface TailInfo {
  lines: number;          // 请求的 N
  returnedLines: number;  // 实际返回行数
  text: string;           // 最近 N 行文本（= 返回 chunks 的 text 拼接）
  truncated: boolean;     // ring 保留的输出多于 N 行而被 tailLines 截取
  evicted: boolean;       // ring 曾经淘汰过至少一个 out chunk（firstEvictedOutSeq !== null）
}
interface TailView {
  chunks: ChunkView[];    // 只含 out chunk：覆盖 G 之后的文本；首个相交 chunk 的 text = S_j.slice(offset)（可能为部分），之后各 chunk 的 text = S_i；其余字段 seq/ts/dir/source/binary 保持原值；binary===true 时 data 仍为该原 chunk 的完整原始字节 base64
  cursor: number;         // = 响应时刻 session.lastSeq（已消费到最新）；下次普通读取用该 cursor 增量续读，不会重读 tail 之前的块
  dropped: { from: number; to: number } | null;
  more: false;
  matched: null;
  timedOut: false;
  state: SessionState;
  tail: TailInfo;
}
```

- `chunks` 构成规则：从第一个包含 `G` 的 out chunk（或 `G=0` 时的第一个 out chunk）开始，到最后一个 out chunk；若某个中间 out chunk 的 `S_i` 为空，可跳过它但不得影响 `tail.text`。首个被裁剪的 chunk 只截 `text`，不伪造 seq/ts。若没有任何 out chunk 或 `C===""`：`chunks=[]`、`tail.text=""`、`returnedLines=0`、`truncated=false`、`tail.evicted=(firstEvictedOutSeq!==null)`。
- **ring 淘汰标注**：`tail.evicted` 只要 ring 曾淘汰过 out chunk 即为 true。`dropped` 仅在「`tail.evicted === true` 且 `returnedLines < N`」时为 `{ from: ring.firstEvictedSeq, to: session.head }`（表示请求的最近 N 行可能因淘汰不完整，提醒用 `read_log` 查磁盘历史）；否则 `dropped=null`。仅当会话本来产出不足 N 行且无淘汰时也 `dropped=null` 且 `returnedLines < N`。`tail.truncated` 与 `dropped` 独立：前者是主动只取 N 行的省略，后者是 ring 淘汰损失。
- `tail.text` 必须等于返回 `chunks.map(c=>c.text).join("")`。不应用 `maxBytes` 上限（输出最多受 5000 行与每会话 ring 容量约束）。tail 模式不要求先 list_sessions 的 cursor。

### 6.5 `writerPolicy`

有效策略 `effectiveWriterPolicy = session.params.writerPolicy`（合法枚举时）否则 `config.defaults.writerPolicy`。合法枚举仅 `"shared" | "exclusive-lease" | "human-only"`。`POST /sessions` 若 body 带 `writerPolicy`、`PATCH /sessions/:id` 若带 `writerPolicy`，非法值 `400 BAD_REQUEST`；合法则写入 `session.params.writerPolicy` 并立即生效（重配事件 `changes` 含 `"writerPolicy"`）。修改策略不清除已有租约；新策略立即作用于后续写入/信号门禁。默认配置 `shared` 保持旧行为。

**身份分类（实时按 `identity.role`，不按 actor 前缀）**：

- `viewer`：一切写入/信号均 `403 FORBIDDEN`（由 `requireWrite` 既有逻辑拒绝，先于策略）。
- `agent` 角色：`static:agent`、任何 `role==="agent"` 的 `AgentConnection`、任何 `role==="agent"` 的会话专属 token。称为「agent 类写入者」。
- `operator` 角色：静态/cookie operator、会话专属 operator token、任何 `role==="operator"` 的 `AgentConnection`。**operator 角色一律豁免**本节策略与租约要求（但仍受 scope 与角色其它规则约束）。
- 写入 chunk 的 `source` 与半行保护规则保持旧实现：`role==="agent"` → `source:"agent"` 并 `noteAgentWrite`；`operator` → `source:"human"`。实时角色修改立即改变分类。

**受策略约束的操作**：`POST /sessions/:id/write`、`POST /sessions/:id/signal`、MCP `write_session`/`signal_session`（最终走同一 REST）、WebSocket `input` 写入（`ws.ts` 对非 viewer 输入应用同一门禁；被拒时发 `{"type":"error","message":"..."}` 且不写入任何字节）。`rename/reconnect/reconfigure/close`、租约管理本身、其他 REST 不受 `writerPolicy` 限制。

| 有效策略 | operator 角色（含 operator 连接的写入与 cookie 输入） | agent 类写入者 |
| --- | --- | --- |
| `shared` | 允许；无需租约 | 允许；无需租约。显式租约仍可管理但不阻止写入 |
| `exclusive-lease` | 允许，无需持有租约，不检查也不续租他人租约；其写入不释放/不抢占租约 | 必须持有该会话一个活跃（未过期）且 `owner === identity.actor` 的租约：无/已过期/属于他人时分别 `423 LEASE_REQUIRED` / `423 LEASE_HELD`（`detail.holder=他人 actor`, `detail.expiresAt`）；有则允许。仅 `exclusive-lease` 下强制 |
| `human-only` | 允许 | 一律拒绝：`403 WRITER_POLICY_DENIED`，`detail: { policy:"human-only", sessionId }`，不写入任何字节（包括 signal 字节、半行保护 CR） |

- `signal` 是写入字节的操作，与 `write` 完全同等受策略约束（`human-only` 拒绝 agent 信号；`exclusive-lease` 下 agent 需持有租约，operator 豁免）。`viewer` 的 signal 先被角色拒绝 `FORBIDDEN`。
- 门禁在取得该会话写锁/调用 `SessionService.write` 之前执行，被拒时不产生 `in` chunk、不改 `lineGuard`、不发写入副作用。写入开始后在途请求即使租约随后被 operator 强制释放也继续完成（见 6.6 边界）。
- 实现入口 `assertWriteAllowed({session, config, identity, kind:"write"|"signal", leases})`；写入路由/信号路由/WS 与测试共用，禁止在别处复制简化判断。

### 6.6 租约（`LeaseManager` + REST）

租约按 `sessionId` 唯一、进程内存储、默认每个会话最多一个活跃持有者。

```ts
export const LEASE_TTL_DEFAULT_MS = 30000;   // 30 s
export const LEASE_TTL_MIN_MS = 5000;        // 5 s
export const LEASE_TTL_MAX_MS = 300000;      // 5 min
export const LEASE_RENEW_INTERVAL_MS = 1000; // 服务端写等待自动续租节拍
interface LeaseRecord { sessionId: string; owner: string; role: Role; ttlMs: number; claimedAt: number; expiresAt: number; }
```

- `owner` = 持有者 `identity.actor`（同一 `AgentConnection` 的多个 MCP 会话/请求共享同一 owner；静态 agent 全程同一 `static:agent`）。`role` 为 claim 时实时角色。过期判定统一用注入时钟（默认 `Date.now`）：`now >= expiresAt` 即过期，惰性删除，读取时视同不存在；不产生过期事件或定时器。
- TTL：`ttlMs` 若提供必须为整数且 `5000 <= ttlMs <= 300000`，否则 `400 BAD_REQUEST`；新 claim 省略用 `30000`；同 owner 对 active 租约再次 claim、或 renew 省略 ttlMs 时沿用该租约现有 `ttlMs`；显式 ttlMs 则更新 `ttlMs` 并令 `expiresAt = now + ttlMs`。

**语义**：

| 操作 | 无活跃租约/已过期 | active 且 owner==调用者 actor | active 且 owner!=调用者 |
| --- | --- | --- | --- |
| `claim(sessionId, actor, role, ttlMs?)` | 新建：`claimedAt=now, ttlMs=传入或30000, expiresAt=now+ttlMs, owner=actor, role=role`；发 `lease_claimed`（data 含 owner/role/ttlMs/expiresAt） | 延长：`expiresAt=now+ttlMs`（省略沿用），`ttlMs` 可更新，`claimedAt` 保持；不发事件 | `423 LEASE_HELD`，`detail:{holder:cur.owner, expiresAt:cur.expiresAt}` |
| `renew(sessionId, actor, ttlMs?)` | `409 LEASE_NOT_HELD`，`detail:{sessionId}` | `expiresAt=now+ttlMs`；沿用/更新 ttlMs；`claimedAt` 不变；不发事件 | `423 LEASE_HELD` 同上 |
| `release(sessionId, actor, {force?})` | `released:false, releasedOwner:null`（幂等成功） | 删除租约；`released:true, releasedOwner:actor`；发 `lease_released`，`reason:"released"` | 非 force：`423 LEASE_HELD`；`force:true`：删除并 `released:true, releasedOwner=原 owner`，发 `lease_released reason:"forced"` |
| `status(sessionId)` | `null` | 返回 `LeaseRecord` 副本 | 返回 `LeaseRecord` 副本 |

- `force:true` 的权限检查在路由层：仅 `identity.role === "operator"` 可用，非 operator 即使租约空闲也 `403 FORBIDDEN`；`force` 必须是 boolean（`true|false`），其它类型 `400 BAD_REQUEST`。`force:false` 等同普通 release。operator 释放无人租约 `released:false`。
- `requireHolder(sessionId, actor)` 供 `exclusive-lease` 门禁：无/过期抛 `423 LEASE_REQUIRED`，他人持有抛 `423 LEASE_HELD`，自己有则返回记录。`extendIfOwner(sessionId, actor)`：仅当当前 active 且 owner==actor 时把 `expiresAt` 延长到 `now+现有ttlMs` 并返回；否则返回 `null`，绝不重新创建已过期/被释放/被抢走的租约。
- **写等待期间续租**：每次 `POST /write`（经 MCP 或 REST）与 WS/其他写入调用进入写入路径时，若调用者 `identity.actor` 当时已是该会话活跃租约 owner（不论策略），启动每 `1000ms` 一次的续租定时器调用 `extendIfOwner(sessionId, actor)`；覆盖整个写入 + `waitFor` 等待直至请求完成/失败/客户端断开，`finally` 清除定时器；不自动释放显式租约（租约继续按 TTL 存在，由持有者 release 或过期）。若期间租约被 operator `force` 释放或过期，后续 tick 的 `extendIfOwner` 返回 null，不会复活租约。`signal` 耗时短不要求定时器但同样可走统一写入包装。
- **REST**（均在 `/api/v1/sessions/:id/lease` 下，均要求会话可见且存在否则 404/403）：
  - `GET /sessions/:id/lease`：读权限任意有效身份（viewer 可查）。响应 `{ sessionId, writerPolicy, lease: LeaseRecord | null }`。
  - `POST /sessions/:id/lease/claim`：写角色（viewer→403）。body `{ttlMs?}`（未知字段 400）。响应 `200 { sessionId, writerPolicy, lease }`。
  - `POST /sessions/:id/lease/renew`：写角色。body `{ttlMs?}`。响应 `200 { sessionId, writerPolicy, lease }`。
  - `POST /sessions/:id/lease/release`：写角色。body `{force?:boolean}`。响应 `200 { sessionId, writerPolicy, lease: null, released: boolean, releasedOwner: string | null }`。
  - 所有响应中 `writerPolicy` 为当前有效策略。claim/renew/release 触发的事件见 6.2 与上表；REST 审计见 6.7。
- 会话被 `DELETE`/`close_session` 销毁时路由调用 `leases.remove(sessionId)`；若存在活跃租约，先发 `lease_released {owner:原owner, reason:"session_closed"}`（actor 为删除者）。进程退出但不销毁会话时租约不被主动清理，按 TTL 自然过期。

### 6.7 审计 JSONL（`AuditLog`）

- 文件位置解析规则同 §2.4：`AppDeps.auditFile` 字符串优先；`null` 纯内存；否则 `configFile` 同目录 `audit.jsonl`；否则纯内存。纯内存模式仍提供 `record`/`query`（进程内数组），不写盘。文件模式目录首次写入时 `mkdir -p`，以同步追加 `JSON.stringify(record) + "\n"` 写入 UTF-8；追加前若已有文件非空且不以 `\n` 结尾，先补写一个 `\n`，防止将新记录拼接到损坏尾行。追加失败忽略（不影响业务响应）。
- **`AuditRecord` 字段**（每行一条）：

```ts
export type AuditVia = "bearer" | "cookie" | "none";
export interface AuditRecord {
  id: string;                 // crypto.randomUUID()
  ts: number;                 // 写入时 epoch ms
  actor: string | null;       // identity.actor；未认证失败为 null
  role: Role | null;
  via: AuditVia;
  connectionId: string | null;
  connectionName: string | null;
  action: string;             // 下表动作名
  sessionId: string | null;   // 受影响会话 id；无则 null
  method: string | null;      // HTTP 方法，如 "POST"
  path: string | null;        // 实际请求路径（不含 query），如 "/api/v1/sessions/k2m9qa/write"
  status: number | null;      // 最终 HTTP 状态码
  ok: boolean;                // status !== null && status < 400
  errorCode: string | null;   // 业务错误码（如 "FORBIDDEN"），成功为 null
  detail: Record<string, unknown> | null; // 白名单详情，见下
}
```

- **动作名与触发范围**（每个匹配的请求处理完成时记录一条普通动作，成功失败都记；失败时 `ok:false`、`errorCode` 为 AppError.code 或 `"INTERNAL"`/`"BAD_REQUEST"`）：

| method + 路径模式（相对 `/api/v1`） | action | `detail` 白名单 |
| --- | --- | --- |
| `GET /agents` | `agents.list` | `{ includeRevoked }` |
| `POST /agents` | `agents.create` | `{ agentId, name, role, scope, client, maxSessions }`（成功时；失败仅 `{ name? }` 不记 token） |
| `GET /agents/:id` | `agents.get` | `{ agentId }` |
| `PATCH /agents/:id` | `agents.update` | `{ agentId, fields: string[] }`（不含值也可；绝不含 token） |
| `DELETE /agents/:id` | `agents.revoke` | `{ agentId }` |
| `POST /agents/:id/rotate-token` | `agents.rotate_token` | `{ agentId }`（成功失败都不含新旧 token） |
| `POST /sessions` | `session.create` | `{ kind, name: string\|null, reuse: boolean, sessionId: string\|null }` |
| `DELETE /sessions/:id` | `session.delete` | `{}` |
| `PATCH /sessions/:id` | 请求体只有 `name`（无 path/baudRate/shell/cwd/writerPolicy）→ `session.rename`；否则 → `session.reconfigure` | rename:`{ name }`；reconfigure:`{ fields: string[] }`（实际请求中出现的重配字段名） |
| `POST /sessions/:id/reconnect` | `session.reconnect` | `{}` |
| `POST /sessions/:id/read`、`GET /sessions/:id/read` | `session.read` | `{}` |
| `POST /sessions/:id/write` | `session.write` | `{ mode, dataBytes, dataPreview, dataTruncated }`；见下 |
| `POST /sessions/:id/signal` | `session.signal` | `{ kind }` |
| `GET /sessions/:id/lease` | `lease.status` | `{}` |
| `POST /sessions/:id/lease/claim` | `lease.claim` | `{ ttlMs? }` |
| `POST /sessions/:id/lease/renew` | `lease.renew` | `{ ttlMs? }` |
| `POST /sessions/:id/lease/release` | `lease.release` | `{ force: boolean }` |

- **写入内容截断**：`session.write` 的 `detail.dataBytes = Buffer.byteLength(data, "utf8")`（原始请求 data 字符串字节数，additive CR 不计）；`dataPreview` = data 的前 200 个 Unicode 码点（按 `Array.from(data)` 取前 200 个再 join）；若超长 `dataTruncated:true` 并追加省略号 `"…"`，否则 `false` 且 preview 完整。绝不记录完整超长内容、写入后的组合字节、或任何 Authorization/cookie/token。
- **MCP 工具调用覆盖**：任何已认证的 `/api/v1/*` 请求若带 `x-ttyhub-mcp-tool` 头且值匹配 `/^[a-z0-9_]{1,64}$/`，在该请求处理完成后**额外**追加一条 `action:"mcp.tool_call"` 记录：`actor/role/via/connectionId/connectionName` 同请求身份，`method/path/status/ok/errorCode` 同该 REST 调用，`sessionId` 取该次 REST 动作的 sessionId（无则 null），`detail:{ tool: "<头值>", restAction: "<普通动作名或 null>", restStatus: <status> }`。普通动作记录仍照常写入（例如一次 `write_session` 产生 `session.write` + `mcp.tool_call` 两条）。由本仓库 stdio `ApiClient` 与内嵌 `createLocalApiClient` 发出的所有工具 REST 请求都必须带此头；`list_ports`、`whoami`、`wait_events`、`read_log` 等没有普通动作的请求仍因此产生 `mcp.tool_call`。
- **不写审计的请求**：`/health`、`/login`、`GET /api/v1/audit`、`GET|POST /api/v1/mcp/templates`（模板内容含明文 token 的响应绝不进审计/日志）、`GET /api/v1/whoami`、`GET /api/v1/events`（MCP `wait_events` 的 `mcp.tool_call` 除外）、`/settings`、`/ports`、`/shells`、`/fs/*`、`/sessions/:id/log`、`/sessions/:id/export`、`/sessions/:id/mcp`、`/ws/*`、`/mcp` 外层 HTTP 请求本身（其工具效果由内嵌 REST 的 `mcp.tool_call` 覆盖）。
- **脱敏硬规则**：`AuditLog.record` 在序列化前对 `detail` 递归清理：键名（大小写不敏感）为 `token`、`tokenHash`、`authorization`、`cookie`、`password`、`secret` 的值替换为 `"[REDACTED]"`；字符串值中若包含 `"ttyhub_ag_"` 前缀片段替换为 `"[REDACTED_TOKEN]"`；不接收、不记录请求头/cookie/query/token 原文。`dataPreview` 允许保存写入内容前 200 码点（需求要求的截断内容）。`agents.create/rotate-token` 的明文 token 只存在于响应，不进 `detail`。模板请求/响应完全不记录。
- **查询与损坏容忍**：`query(filter)` 读取文件所有行，逐行 `JSON.parse`；空行、解析失败的行、缺 `id/ts/action/actor/role/...` 必要类型的行一律跳过，**不因损坏尾行或中间损坏行失败**；不重写/清理文件。按文件顺序（最旧→最新）应用 `actor/role/action/sessionId/ok/since/until` 过滤，再从新到旧取页，按 §3.4 计算 `cursor/next/limit`。文件不存在/为空返回 `{records:[],next:null}`。未知 cursor →抛 `400 BAD_REQUEST`。审计不轮转、不设容量上限，文件随操作增长（已知边界）。

---

## 7. 客户端接入模板

### 7.1 目标矩阵（冻结）

| target | 文件位置（`location` 语义） | 格式 | 适用 transport | 说明 |
| --- | --- | --- | --- | --- |
| `generic` | 任意支持 `mcpServers` JSON 的 MCP 客户端配置（无固定文件） | `json` | `stdio`、`http` | 通用 JSON 片段 |
| `dsh` | `~/.dsh/profiles/<profile>/cordis.patch.yml`（Windows 为 `C:\Users\<user>\.dsh\profiles\<profile>\cordis.patch.yml`） | `yaml` | `stdio` | 以本机 desktop profile 的 `@deepseek-ai/dsh-mcp-client` 条目为基准；仅 stdio，HTTP 传输未确认，不提供 HTTP 变体 |
| `claude-desktop` | `claude_desktop_config.json`（Windows `%APPDATA%\Claude\claude_desktop_config.json`；macOS `~/Library/Application Support/Claude/claude_desktop_config.json`；Linux `~/.config/Claude/claude_desktop_config.json`） | `json` | `stdio` | 该文件格式仅确认 stdio；不提供 HTTP 变体，不臆造远程 connectors 配置 |
| `claude-code` | 项目根 `.mcp.json`（项目作用域）或用户级 `~/.claude.json` 的 `mcpServers` 字段 | `json` | `stdio`、`http` | Claude Code 支持 `type:"http"` + `url` + `headers` |
| `codex` | `~/.codex/config.toml`（或 `$CODEX_HOME/config.toml`） | `toml` | `stdio`、`http` | HTTP 使用已确认的 `url` + `bearer_token_env_var`（凭据放环境变量 `TTYHUB_TOKEN`） |
| `cursor` | 项目 `.cursor/mcp.json` 或用户级 `~/.cursor/mcp.json` | `json` | `stdio`、`http` | HTTP 使用 `url` + `headers` |

`targets` 的适用 transport 映射固定为：

```ts
export const TEMPLATE_TRANSPORTS: Record<TemplateTarget, TemplateTransport[]> = {
  "generic": ["stdio", "http"],
  "dsh": ["stdio"],
  "claude-desktop": ["stdio"],
  "claude-code": ["stdio", "http"],
  "codex": ["stdio", "http"],
  "cursor": ["stdio", "http"],
};
export const TEMPLATE_TOKEN_PLACEHOLDER = "<YOUR_TTYHUB_TOKEN>";
export const DEFAULT_TOKEN_ENV_VAR = "TTYHUB_TOKEN";
```

### 7.2 渲染器输入/输出（`src/mcp/templates.ts`）

```ts
export type TemplateTarget = "generic" | "dsh" | "claude-desktop" | "claude-code" | "codex" | "cursor";
export type TemplateTransport = "stdio" | "http";
export type TemplateFormat = "json" | "yaml" | "toml";

export interface TemplateRenderInput {
  target: TemplateTarget;            // 必填
  transport?: TemplateTransport;     // 省略：返回该 target 的全部适用变体（按 TEMPLATE_TRANSPORTS 顺序）；指定不支持的组合抛 BAD_REQUEST
  url: string;                       // 必填，broker 基地址（http/https，仅 origin，可带尾部 /）；归一化去掉尾部 /
  command?: string;                  // stdio 可执行文件；纯函数默认 "ttyhub"；路由默认 process.execPath
  entry?: string;                    // stdio 入口脚本；纯函数默认 "dist/index.js"；路由默认 process.argv[1] ?? "dist/index.js"
  cwd?: string;                      // DSH stdio 的 cwd；纯函数默认 path.dirname(entry)；路由默认 process.cwd()
  serverName?: string;               // 默认 "ttyhub"；^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$
  sessionId?: string;                // 可选，仅 stdio；/^[a-z0-9]{1,24}$/i；提供且未指定 transport 时只返回 stdio 变体
  includeToken?: boolean;            // 默认 false
  token?: string;                    // includeToken:true 时必填：非空、≤512 字符、不含控制字符/空白；includeToken:false 时忽略
  tokenEnvVar?: string;              // 仅 Codex HTTP 使用；默认 "TTYHUB_TOKEN"；^[A-Za-z_][A-Za-z0-9_]*$
}

export interface RenderedTemplate {
  target: TemplateTarget;
  transport: TemplateTransport;
  format: TemplateFormat;
  location: string;                  // §7.1 语义的固定常量字符串（实现导出 TEMPLATE_LOCATIONS 常量）
  content: string;                   // 可直接粘贴的完整片段，以 "\n" 结尾
  includesToken: boolean;            // true 当且仅当真实 token 被写入了 content 或 env
  env?: Record<string, string>;      // 仅 Codex HTTP 存在：{ [tokenEnvVar]: 真实 token 或 TEMPLATE_TOKEN_PLACEHOLDER }
  notes: string[];
}

/** 对单个 target 渲染指定/全部适用 transport 的变体；不读写文件、不记录日志。 */
export function renderClientTemplates(input: TemplateRenderInput): RenderedTemplate[];
```

- 参数校验失败抛 `AppError("BAD_REQUEST", ...)`；错误消息不得包含 token。纯函数不修改入参、不访问网络/文件系统/进程环境（默认值仅用常量与 `path.dirname`）。
- 占位策略：`includeToken !== true` 时，所有原本放 token 的位置写 `TEMPLATE_TOKEN_PLACEHOLDER`（`<YOUR_TTYHUB_TOKEN>`），`includesToken:false`；`includeToken === true` 时写入真实 `token`，`includesToken:true`。Codex HTTP 的凭据只在 `env[tokenEnvVar]` 中给真实值/占位符，`content` 始终是引用环境变量的 TOML。
- 转义：JSON 片段用 `JSON.stringify(obj, null, 2) + "\n"`；YAML 的每个字符串标量用 `JSON.stringify(s)` 双引号形式（YAML 双引号标量兼容 JSON 转义，Windows 反斜杠写成 `\\`）；TOML 字符串同样用 `JSON.stringify(s)` 的转义结果加双引号。所有目标换行统一 `\n`。
- stdio 统一参数数组：`const args = [entry, "mcp", "--url", normalizedUrl, ...(sessionId ? ["--session", sessionId] : []), "--token", tokenOrPlaceholder]`。不添加 `--ensure-server`（模板显式携带 url/token，假定 broker 已运行；避免本地拉起时忽略自定义连接）。`serverName` 默认 `ttyhub`。

### 7.3 各目标完整片段格式

以下示例用 `CMD`=Node 可执行文件绝对路径（Windows `C:\Program Files\nodejs\node.exe`）、`ENTRY`=cli_server `dist/index.js` 绝对路径、`URL`=`http://192.168.1.10:8848`、`TOKEN`=真实 token 或 `<YOUR_TTYHUB_TOKEN>`；实际输出按 §7.2 转义。

**generic / stdio**（JSON）：
```json
{
  "mcpServers": {
    "ttyhub": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\ttyhub\\dist\\index.js",
        "mcp",
        "--url",
        "http://192.168.1.10:8848",
        "--token",
        "<YOUR_TTYHUB_TOKEN>"
      ]
    }
  }
}
```
**generic / http**（JSON；`mcpServers` 通用 HTTP 描述）：
```json
{
  "mcpServers": {
    "ttyhub": {
      "type": "http",
      "url": "http://192.168.1.10:8848/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TTYHUB_TOKEN>"
      }
    }
  }
}
```

**dsh / stdio**（YAML，追加到 `cordis.patch.yml`；`id = serverName==="ttyhub" ? "ttyhub-mcp" : "ttyhub-mcp-"+serverName`，注释标记中的 `ttyhub-mcp` 随 id 替换）：
```yaml
# ttyhub-mcp: begin
# TTYHub MCP（stdio 桥接；需已运行 ttyhub serve）
- insert:
    - id: ttyhub-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: "ttyhub"
        transport: "stdio"
        command: "C:\\Program Files\\nodejs\\node.exe"
        args:
          - "C:\\ttyhub\\dist\\index.js"
          - "mcp"
          - "--url"
          - "http://192.168.1.10:8848"
          - "--token"
          - "<YOUR_TTYHUB_TOKEN>"
        cwd: "C:\\ttyhub"
        failOnStartupError: false
# ttyhub-mcp: end
```
（若提供 `sessionId`，在 `"--url"` 的值之后插入 `"--session"` 与其值两项。DSH 字段名/缩进与现有 desktop profile 的 `dsh-mcp-client` 条目一致；仅 `--ensure-server` 被显式 `--url/--token` 取代。DSH 不生成 http 变体；notes 说明远程 DSH 若不在 broker 机器运行，stdio 桥仍需本机有 Node 与 cli_server 源码/发布包，或改用已支持 HTTP 的客户端。）

**claude-desktop / stdio**（JSON，文件即 `claude_desktop_config.json` 的完整内容或合并到已有 `mcpServers`）：
```json
{
  "mcpServers": {
    "ttyhub": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\ttyhub\\dist\\index.js",
        "mcp",
        "--url",
        "http://192.168.1.10:8848",
        "--token",
        "<YOUR_TTYHUB_TOKEN>"
      ]
    }
  }
}
```

**claude-code / stdio**（JSON，项目 `.mcp.json`）：
```json
{
  "mcpServers": {
    "ttyhub": {
      "type": "stdio",
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\ttyhub\\dist\\index.js",
        "mcp",
        "--url",
        "http://192.168.1.10:8848",
        "--token",
        "<YOUR_TTYHUB_TOKEN>"
      ]
    }
  }
}
```
**claude-code / http**（JSON，项目 `.mcp.json`）：
```json
{
  "mcpServers": {
    "ttyhub": {
      "type": "http",
      "url": "http://192.168.1.10:8848/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TTYHUB_TOKEN>"
      }
    }
  }
}
```

**codex / stdio**（TOML，追加到 `config.toml`；`<name>` 为去引号的 `serverName`）：
```toml
[mcp_servers.ttyhub]
command = "C:\\Program Files\\nodejs\\node.exe"
args = ["C:\\ttyhub\\dist\\index.js", "mcp", "--url", "http://192.168.1.10:8848", "--token", "<YOUR_TTYHUB_TOKEN>"]
```
**codex / http**（TOML，`env` 另给出环境变量值，不写入 TOML 主串）：
```toml
[mcp_servers.ttyhub]
url = "http://192.168.1.10:8848/mcp"
bearer_token_env_var = "TTYHUB_TOKEN"
```
对应 `RenderedTemplate.env = { "TTYHUB_TOKEN": "<YOUR_TTYHUB_TOKEN>" }`（`includeToken:true` 时为真实 token）；`includesToken` 与 env 的值一致。`notes` 明示在运行客户端的机器上设置该环境变量（如 PowerShell `$env:TTYHUB_TOKEN = "..."`、bash `export TTYHUB_TOKEN=...`），以及 HTTP 客户端无需本机 Node/cli_server。

**cursor / stdio**（JSON，`.cursor/mcp.json`）：
```json
{
  "mcpServers": {
    "ttyhub": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\ttyhub\\dist\\index.js",
        "mcp",
        "--url",
        "http://192.168.1.10:8848",
        "--token",
        "<YOUR_TTYHUB_TOKEN>"
      ]
    }
  }
}
```
**cursor / http**（JSON，`.cursor/mcp.json`）：
```json
{
  "mcpServers": {
    "ttyhub": {
      "url": "http://192.168.1.10:8848/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TTYHUB_TOKEN>"
      }
    }
  }
}
```

所有 stdio 变体 notes 说明：运行 MCP 客户端的机器必须能执行 `command` 且 `entry` 路径存在、有 Node，且模板中的绝对路径由渲染时 broker 进程的 `process.execPath`/`process.argv[1]`/`process.cwd()` 生成，复制到其它机器时须改成该机实际路径；HTTP 变体 notes 说明直接访问 `${URL}/mcp`，远程客户端无需 cli_server/Node，凭据用 `Authorization: Bearer`，HTTP 为明文适合可信局域网。

### 7.4 模板 REST 接口（`src/server/routes/templates.ts`）

```ts
export interface TemplateRouteCtx { auth: Auth; config: AppConfig; }
export function registerTemplateRoutes(app: FastifyInstance, ctx: TemplateRouteCtx): void;
```

- `GET /api/v1/mcp/templates`：任意有效身份（含 viewer/AgentConnection）。返回无密钥的能力目录：
  `{ targets: [{ target, transports, format, location }], tokenPlaceholder: "<YOUR_TTYHUB_TOKEN>", tokenEnvVar: "TTYHUB_TOKEN" }`（按 generic,dsh,claude-desktop,claude-code,codex,cursor 顺序）。
- `POST /api/v1/mcp/templates`：
  - 鉴权：`auth.requireRead(req)`。若 body `includeToken === true`：必须实时 `role === "operator"`，否则 `403 FORBIDDEN`，并且 `token` 必须为非空合法字符串否则 `400 BAD_REQUEST`。`includeToken` 若提供必须 boolean；`token` 若提供必须 string（`includeToken:false` 时忽略其值且不回显）。
  - 请求体字段（严格，未知字段 400）：`target`（必填）、`transport?`、`url?`、`command?`、`entry?`、`cwd?`、`serverName?`、`sessionId?`、`includeToken?`、`token?`、`tokenEnvVar?`。
  - 路由默认：`url = 请求协议://请求 Host`（`${req.protocol}://${req.headers.host}`，无 Host 时 `http://127.0.0.1:${config.port}`）；`command = process.execPath`；`entry = process.argv[1] ?? "dist/index.js"`；`cwd = process.cwd()`。用户显式提供的字段覆盖默认。
  - 调用 `renderClientTemplates({...})`；成功 `200 { templates: RenderedTemplate[] }`。目标不支持/参数非法抛 `BAD_REQUEST`；错误不包含 token。
  - **保密**：POST/GET 模板请求完全不写审计 JSONL 与普通日志；响应头 `Cache-Control: no-store` 建议设置；不得把含真实 token 的 body/响应写入任何持久文件。含真实 token 的模板只返回给实时 operator。
- 前端（T5）在新建/轮换连接拿到一次性明文 token 后，可在内存中把该 token 作为 `token` + `includeToken:true` 调 POST 生成真实模板供复制；默认展示占位版本。刷新/重开面板后服务端无法恢复明文，只能重新轮换或使用占位符。

---

## 8. 模块、导出签名与写域

### 8.1 新文件/关键导出（实现可按此签名落地）

**backend-engineer（T2）**

- `src/server/agents.ts`
```ts
export type AgentClient = "generic"|"dsh"|"claude-desktop"|"claude-code"|"codex"|"cursor";
export type AgentScope = "all"|"owned"|"selected";
export interface AgentLimits { maxSessions: number; }
export interface AgentConnection { /* §2.3 */ }
export interface AgentView { /* §2.3 */ }
export interface CreateAgentInput { name: string; client?: AgentClient; role?: Role; scope?: AgentScope; sessionIds?: string[]; limits?: { maxSessions?: number }; }
export interface UpdateAgentInput { name?: string; client?: AgentClient; role?: Role; scope?: AgentScope; sessionIds?: string[]; limits?: { maxSessions?: number }; }
export type AgentTokenResolution = { status: "active"; agent: AgentConnection } | { status: "revoked"; agent: AgentConnection };
export function hashAgentToken(token: string): string;
export function agentView(agent: AgentConnection, activeSessions: number): AgentView;
export class AgentConnectionStore {
  constructor(file: string | null, opts?: { now?: () => number });
  list(opts?: { includeRevoked?: boolean }): AgentConnection[];
  get(id: string): AgentConnection | undefined;
  getByName(name: string): AgentConnection | undefined;
  create(input: CreateAgentInput): { agent: AgentConnection; token: string };
  update(id: string, patch: UpdateAgentInput): AgentConnection;
  rotateToken(id: string): { agent: AgentConnection; token: string };
  revoke(id: string): AgentConnection;
  resolveToken(token: string): AgentTokenResolution | null;
  touch(id: string): void;
  onInvalidate(listener: (connectionId: string, reason: "revoked" | "rotated") => void): () => void;
}
```
- `src/server/audit.ts`
```ts
export type AuditVia = "bearer" | "cookie" | "none";
export interface AuditInput { actor: string | null; role: Role | null; via: AuditVia; connectionId: string | null; connectionName: string | null; action: string; sessionId?: string | null; method?: string | null; path?: string | null; status?: number | null; ok: boolean; errorCode?: string | null; detail?: Record<string, unknown> | null; }
export interface AuditRecord { /* §6.7 */ }
export interface AuditQuery { cursor?: string; limit?: number; actor?: string; role?: Role; action?: string; sessionId?: string; ok?: boolean; since?: number; until?: number; }
export class AuditLog {
  constructor(file: string | null, opts?: { now?: () => number; newId?: () => string });
  record(input: AuditInput): AuditRecord;
  query(q?: AuditQuery): { records: AuditRecord[]; next: string | null };
}
export function registerAuditHooks(app: FastifyInstance, deps: { audit: AuditLog; auth: Auth }): void;
```
- `src/server/auth.ts`：`export interface Identity`（§2.2）、`export type CredentialKind`；`export class Auth` 构造改为 `constructor(cfg: AppConfig, deps: { mcpConnections?: McpConnectionStore; agents?: AgentConnectionStore })`（如保留旧二参调用可做兼容重载）；方法 `roleOf(token): Role|null`（仅 legacy）、`resolveLegacy(token)`（静态/会话专属，供 cookie/WS）、`authenticateBearer(req): Identity`（抛 `UNAUTHORIZED`/`AGENT_REVOKED`，忽略 cookie/query）、`identity(req): Identity|null`、`requireRead/requireWrite/requireOperator(req): Identity`、`assertCsrf(req,reply)`。
- `src/server/mcp-connections.ts`：保留现有方法；可增加按 token 返回记录的方法供 Auth 构造 session actor。
- `src/server/routes/agents.ts`
```ts
export interface AgentRouteCtx { auth: Auth; agents: AgentConnectionStore; registry: SessionRegistry; audit: AuditLog; }
export function registerAgentRoutes(app: FastifyInstance, ctx: AgentRouteCtx): void; // GET/POST /agents, GET/PATCH/DELETE /agents/:id, POST /agents/:id/rotate-token, GET /whoami
```
- `src/server/routes/audit.ts`
```ts
export interface AuditRouteCtx { auth: Auth; audit: AuditLog; }
export function registerAuditRoutes(app: FastifyInstance, ctx: AuditRouteCtx): void; // GET /audit
```
- `src/server/app.ts`：仅 backend-engineer 最终接线；`AppDeps` 增加 `agentsFile?`、`auditFile?`（§2.5）；`src/core/errors.ts` 与 `src/core/types.ts` 的 `ErrorCode` 并集只由 backend-engineer 增加 §2.8 新码。

**session-engineer（T3）**

- `src/server/events.ts`
```ts
export type EventType = "session_created"|"session_closed"|"session_state"|"session_renamed"|"session_reconfigured"|"lease_claimed"|"lease_released";
export const EVENT_TYPES: readonly EventType[];
export const EVENT_BUFFER_CAPACITY = 1000;
export interface HubEvent { id: number; type: EventType; ts: number; sessionId: string; actor: string | null; data: Record<string, unknown>; }
export interface EventBatch { events: HubEvent[]; next: number; timedOut: boolean; dropped?: { from: number; to: number }; }
export interface EventWaitOptions { since?: number; kinds?: EventType[]; sessionId?: string; timeoutMs?: number; limit?: number; identity: Identity; canSee: (sessionId: string) => boolean; signal?: AbortSignal; }
export class EventHub {
  constructor(opts?: { capacity?: number; now?: () => number });
  get lastId(): number;
  emit(input: { type: EventType; sessionId: string; actor?: string | null; data?: Record<string, unknown> }): HubEvent;
  wait(opts: EventWaitOptions): Promise<EventBatch>;
  close(): void;
}
```
- `src/core/leases.ts`
```ts
export const LEASE_TTL_DEFAULT_MS = 30000;
export const LEASE_TTL_MIN_MS = 5000;
export const LEASE_TTL_MAX_MS = 300000;
export const LEASE_RENEW_INTERVAL_MS = 1000;
export interface LeaseRecord { sessionId: string; owner: string; role: Role; ttlMs: number; claimedAt: number; expiresAt: number; }
export class LeaseManager {
  constructor(opts?: { now?: () => number });
  claim(sessionId: string, actor: string, role: Role, ttlMs?: number): LeaseRecord;
  renew(sessionId: string, actor: string, ttlMs?: number): LeaseRecord;
  release(sessionId: string, actor: string, opts?: { force?: boolean }): { released: boolean; previousOwner: string | null };
  status(sessionId: string): LeaseRecord | null;
  requireHolder(sessionId: string, actor: string): LeaseRecord;
  extendIfOwner(sessionId: string, actor: string): LeaseRecord | null;
  withRenewal<T>(sessionId: string, actor: string, fn: () => Promise<T>): Promise<T>;
  remove(sessionId: string): void;
}
```
- `src/server/policy.ts`
```ts
export function isLiveSession(session: Session): boolean;
export function liveSessionCountForConnection(registry: SessionRegistry, connectionId: string): number;
export function effectiveWriterPolicy(session: Session, config: AppConfig): WriterPolicy;
export function canSeeSession(identity: Identity, sessionId: string, registry: SessionRegistry): boolean;
export function assertSessionVisible(identity: Identity, session: Session): void; // throws SESSION_OUT_OF_SCOPE
export function assertCanDeleteSession(identity: Identity, session: Session): void; // throws FORBIDDEN
export function assertWriteAllowed(input: { session: Session; config: AppConfig; identity: Identity; kind: "write" | "signal"; leases: LeaseManager }): WriterPolicy;
export function createdByFieldsFor(identity: Identity): { createdBy: "operator" | "agent"; createdByActor: string; createdByConnectionId: string | null };
```
- `src/server/routes/events.ts`：`export interface EventRouteCtx { auth: Auth; events: EventHub; registry: SessionRegistry; }`；`export function registerEventRoutes(app: FastifyInstance, ctx: EventRouteCtx): void;`（GET `/events`）。
- `src/server/routes/leases.ts`：`export interface LeaseRouteCtx { auth: Auth; registry: SessionRegistry; leases: LeaseManager; events: EventHub; config: AppConfig; }`；`export function registerLeaseRoutes(app: FastifyInstance, ctx: LeaseRouteCtx): void;`（GET lease + POST claim/renew/release）。
- 修改：`src/server/routes/sessions.ts`（仅 session-engineer）：`SessionRouteCtx` 冻结为 `{ auth; registry; sessions; config; mcpConnections; events: EventHub; leases: LeaseManager }`；`view` 保持导出。修改 `src/server/routes/read.ts`（TailView/tailLines）、`write.ts`（`WriteCtx` 增加 `leases: LeaseManager`）、`log.ts`（`LogCtx` 增加 `registry: SessionRegistry`）、`ws.ts`（`WsCtx` 增加 `leases: LeaseManager; config: AppConfig`）、`service.ts`（可选第三参 `events?: EventHub`；创建/退出/状态事件）、`core/session.ts`、`core/registry.ts`、`core/ring.ts`（仅新增淘汰统计）。T3 落地的内部兼容增量：`SessionService` 增加可选 `emitsSessionEvents?: boolean`，`DefaultSessionService` 置 `true` 并负责 `session_created`/`session_state`/自然退出与主动删除的 `session_closed` 等生命周期事件；其 `reconfigure/reconnect/close` 可带可选 actor 尾参供事件使用；测试用假服务未实现该标记时由路由兜底发创建/删除生命周期事件以避免重复。`core/ring.ts` 增加只增的 `evictedCount/firstEvictedSeq/firstEvictedOutSeq` 及快照能力，支撑 §6.4。不得改 `app.ts`、`auth.ts`、`core/errors.ts`、`mcp/**`、`web/**`。

**mcp-engineer（T4）**

- `src/mcp/tools.ts`
```ts
export interface ToolDef { name: string; description: string; inputSchema: Record<string, unknown>; }
export const TOOLS: ToolDef[];            // 14 个，§4
export const MCP_INSTRUCTIONS: string;    // §4.1 精确文本
export type ToolApi = ApiClient;          // 网络或内嵌本地客户端同形
export function callTool(client: ToolApi, name: string, args: Record<string, unknown>, defaultSession?: string): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>;
export function createMcpServer(api: ToolApi, opts?: { defaultSession?: string }): Server; // name ttyhub, version 0.1.0, instructions, tools handlers
```
- `src/mcp/server.ts`：保留 `McpOptions`、`startMcpServer(opts)`、`TOOLS`/`callTool` 重导出；使用 `createMcpServer` + `StdioServerTransport`；旧 `test/mcp-tools.test.ts` 保持通过。
- `src/mcp/local-api.ts`
```ts
export interface RestInvokeInput { method: "GET"|"POST"|"PATCH"|"DELETE"; path: string; token: string; body?: unknown; mcpTool?: string; }
export interface RestInvokeResult { statusCode: number; body: string; json(): any; }
export type RestInvoker = (input: RestInvokeInput) => Promise<RestInvokeResult>;
export function createLocalApiClient(invoke: RestInvoker, token: string, mcpTool?: string): ApiClient;
```
- `src/mcp/http.ts`
```ts
export interface McpHttpDeps { auth: Auth; config: AppConfig; agents: AgentConnectionStore; audit: AuditLog; invokeRest: RestInvoker; }
export function registerMcpHttp(app: FastifyInstance, deps: McpHttpDeps): void; // 根路径 /mcp，POST/GET/DELETE；内部订阅 agents.onInvalidate；preClose 先 closeAll() 关闭 transport/SSE，onClose 兜底
```
- `src/mcp/templates.ts`：§7.2 的 `TemplateRenderInput`、`RenderedTemplate`、`renderClientTemplates`、`TEMPLATE_TRANSPORTS`、`TEMPLATE_TOKEN_PLACEHOLDER`、`DEFAULT_TOKEN_ENV_VAR`、`TEMPLATE_LOCATIONS`。
- `src/server/routes/templates.ts`：`TemplateRouteCtx`、`registerTemplateRoutes`（§7.4）。
- `src/cli/client.ts`：`ApiClient` 保持旧方法并新增 `getSession(id)`、`patchSession(id, body)`、`reconnect(id)`、`events(query)`、`lease(id, action, body)`、`whoami()`（以及 `log` 旧方法复用）；所有工具调用请求追加 `x-ttyhub-mcp-tool` 头。`src/index.ts` 仅在确需 CLI mcp 选项时由 mcp-engineer 小改，不改版本号。

**web-engineer（T5）**：仅 `web/**`（`main.ts`、`settings.ts`、`style.css`、`index.html` 等）；新建管理面板消费 §3、§6.3、§6.7、§7.4 接口；不编辑服务端/测试/release。真实 token 只在新建/轮换成功的内存状态中展示一次并可复制模板；不得写入 localStorage/URL/日志。`public/` 构建产物由 T6 集成统一重建。

### 8.2 写域边界

| 角色/任务 | 独占写域 | 禁止修改 |
| --- | --- | --- |
| tech-lead（t1） | 仅本文档 `docs/superpowers/specs/2026-12-15-mcp-multi-client-design.md` | 其余全部 |
| backend-engineer（t2） | `src/server/agents.ts`、`src/server/audit.ts`、`src/server/auth.ts`、`src/server/routes/agents.ts`、`src/server/routes/audit.ts`、`src/server/mcp-connections.ts`、`src/core/errors.ts`、`src/core/types.ts`（仅 ErrorCode）、`src/server/app.ts`（最终接线）、`test/agents*.test.ts`、`test/audit*.test.ts`、`test/auth*.test.ts` | `web/**`、`src/mcp/**`、`src/server/routes/sessions.ts`、`read.ts`、`write.ts`、`log.ts`、`ws.ts`、`src/core/session.ts`、`registry.ts`、`service.ts`、`release/` |
| session-engineer（t3） | `src/server/events.ts`、`src/core/leases.ts`、`src/server/policy.ts`、`src/server/routes/events.ts`、`src/server/routes/leases.ts`、`src/server/routes/sessions.ts`（独占）、`read.ts`、`write.ts`、`log.ts`、`ws.ts`、`src/server/service.ts`、`src/core/session.ts`、`src/core/registry.ts`、`src/core/ring.ts`、新增 `test/events*.test.ts`、`test/leases*.test.ts`、`test/tail*.test.ts`、`test/policy*.test.ts` 及必要调整既有 read/write/ws 测试 | `app.ts`、`auth.ts`、`core/errors.ts`、`core/types.ts`、`mcp/**`、`web/**`、`release/` |
| mcp-engineer（t4） | `src/mcp/**`（新增 tools/http/local-api/templates，改 server.ts）、`src/cli/client.ts`、`src/server/routes/templates.ts`、`src/index.ts`（仅 mcp 选项，可选）、`test/mcp*.test.ts`、`test/templates*.test.ts`、`scripts/mcp-*.mjs` | `app.ts`、`routes/sessions.ts`、`routes/read.ts`、`write.ts`、`events.ts`、`leases.ts`、`web/**`、`release/`、`package.json` |
| web-engineer（t5） | `web/**` | 全部服务端源码、`test/**`、`release/`、`package.json`、`public/`（由 T6 构建） |
| qa-engineer（t7） | 只读实现；仅在验证报告路径写报告；临时 broker 配置/日志/agents/audit 放独立临时目录 | 所有 `src/**`、`web/**`、既有测试、用户主目录 `~/.ttyhub`、运行中的 8848 实例及其数据 |
| code-reviewer（t8） | 只读；在审查任务输出 findings | 所有实现/测试/文档/发布物 |
| tech-lead（t6/t9） | 集成阶段可修正任何源码与文档（含 `app.ts` 最终接线、`README.md`、`docs/*.md` 同步；重建 `dist/`、`public/` 若纳入交付）；不改 `release/`、版本号、运行时依赖 | `release/`、版本号、新增运行时依赖、`.agent-teams/` 直接编辑 |

### 8.3 `app.ts` 最终接线顺序（backend-engineer，冻结依赖形态）

1. `config = mergeConfig(deps.config)`；`registry`；`events = new EventHub()`；`sessions = deps.sessions ?? new DefaultSessionService(registry, config, events)`。
2. 解析 `agentsFile`/`auditFile`（§2.5/§2.4）→ `agents = new AgentConnectionStore(agentsFile)`（可能抛损坏错误）→ `audit = new AuditLog(auditFile)` → `mcpConnections = new McpConnectionStore()` → `auth = new Auth(config, { mcpConnections, agents })` → `settings` → `locks = new LockManager()` → `leases = new LeaseManager()`。
3. Fastify 实例、cookie、静态资源、errorHandler 保持；注册 `/api/v1` 前缀插件：health、`registerSessionRoutes(api,{auth,registry,sessions,config,mcpConnections,events,leases})`、`registerReadRoutes(api,{auth,registry,config})`、`registerWriteRoutes(api,{auth,registry,sessions,config,locks,leases})`、`registerLogRoutes(api,{auth,registry,config})`、`registerPortRoutes`、`registerFsRoutes`、`registerSettingsRoutes`、`registerAgentRoutes(api,{auth,agents,registry,audit})`、`registerAuditRoutes(api,{auth,audit})`、`registerEventRoutes(api,{auth,events,registry})`、`registerLeaseRoutes(api,{auth,registry,leases,events,config})`、`registerTemplateRoutes(api,{auth,config})`。
4. `registerWs(app,{auth,registry,sessions,leases,config})`；`registerAuditHooks(app,{audit,auth})`（必须在路由注册前/后皆可，作用于根实例的 onResponse；确保覆盖所有 `/api/v1` 路由）；`registerMcpHttp(app,{auth,config,agents,audit,invokeRest})`，其中 `invokeRest` 用根 `app.inject` 调 `/api/v1` + 头（§5.4）。
5. 保留全局 onRequest：health/login 跳过，cookie 非只读 `/api/v1` CSRF 校验（使用 `auth.identity(req)`）；`/mcp` 不在 `/api/v1` 前缀，CSRF/ cookie 不适用。
6. 若某模块签名在实现中必须偏离本契约，由该模块负责人在编码后立即 `agent_teams_send_message` 通知 backend-engineer 与 tech-lead，tech-lead 更新契约，不得静默改接口。

---

## 9. 验收矩阵与已知边界

### 9.1 需求 → 验证方法

| # | 需求 | 验证方法（自动化优先；E2E 用隔离临时配置，不碰 8848 实机数据） |
| --- | --- | --- |
| 1 | 既有测试/旧接口兼容 | `npm test` 全量既有 29 文件通过；`npm run typecheck`；旧 `GET /sessions/:id/mcp`、`PATCH` 权限、静态 token 角色矩阵回归测试；`docs` 旧示例仍成立（T6 更新后） |
| 2 | AgentConnection 持久/字段/校验/默认值 | `AgentConnectionStore` 单元测试：默认值、name 唯一大小写/trim、selected 规则、limits 1–64、id/token 格式、`agents.json` 原子写、重新实例化后状态一致、损坏文件抛错；`agents.json`/API 响应永不含明文或 `tokenHash`（除哈希本身在文件） |
| 3 | token 只出现一次与立即生效 | API 测试：创建/轮换响应有明文，GET/list/PATCH/DELETE 无；旧 token 轮换后下一次 REST/MCP 即 401；吊销后 401 `AGENT_REVOKED`；角色/scope 修改后下一请求按新值；重启（新 store/新 app 同文件）后 token/角色/吊销仍有效 |
| 4 | 管理 API 权限与错误码 | `fastify.inject`：未认证 401、viewer/agent 调 agents/audit 403、operator 成功；名称冲突409、不存在404、吊销 PATCH/rotate 409；whoami 对 static/session/agent/viewer 字段与 capabilities；`/login` 与 WS 拒绝 AgentConnection token；会话专属 token 访问 `/sessions/:id/mcp` 旧行为仍过 |
| 5 | scope 与所有权 | AgentConnection owned/selected/all 分别 list_sessions 仅见可见；owned 新建自动可见；selected 显式列表 + 自建；越界操作 403 `SESSION_OUT_OF_SCOPE`，不存在 404；selected 外历史日志拒绝；关闭后 owned 仍可读自己的日志；静态/session token 仍全量 |
| 6 | maxSessions 配额 | AgentConnection 默认8/自定义边界；连续新建第 N+1 个 429 `AGENT_LIMIT_REACHED`；DELETE 或 shell 退出后释放；`reuse=true` 命中不占新名额；静态 token 不受该限制 |
| 7 | MCP 工具定义统一与 14 工具 | `TOOLS` 名称/schema 快照；stdio `scripts/mcp-probe`（或官方 MCP Client）tools/list 与 HTTP /mcp tools/list 完全一致；`initialize.instructions` 等于 `MCP_INSTRUCTIONS`；旧 fake client 测试通过 |
| 8 | read/list 增强 | `read_session` cursor 默认0/等待行为旧测试通过；`stripAnsi` 去色；`tailLines` 单元+API：多 chunk 跨行、`\r\n`、末尾提示符、空文本、N>行数、首块裁剪、`cursor` 续读无重读、ring 淘汰后 `evicted/dropped`、5000 上限/非法值400；`list_sessions` 时间字段随 out/in/sys 更新、`createdByConnectionId` 正确 |
| 9 | 会话管理新工具 | `rename_session`、`reconnect_session`、`reconfigure_session`、`read_log`、`close_session` 经 stdio 与 HTTP 各调用一次，结果与直接 REST 相同；PATCH 仅 name 不重开；writerPolicy 修改即时表现于 view/events；grep 区分大小写；非法参数 `isError:true` |
| 10 | 事件总线与长轮询 | 单元/API：每类事件触发（创建、改名、重配、状态转换、DELETE、shell 退出、租约 claim/release/force/session_closed）；信封 id 单调/data 字段；`since` 省略=仅新、`since=0` 回放、`next` 续读无重无漏、kinds 多值、sessionId、limit 截断、timeout=0 与长轮询挂起/超时 `timedOut:true`、30s 上限、scope 过滤不可见事件、缓冲注入小容量触发 `dropped {from,to}` 后续读恢复；断开的长轮询不泄漏等待者 |
| 11 | writerPolicy 三态完整矩阵 | 参数化测试（operator 静态/cookie/operator AgentConnection；agent 静态/agent AgentConnection/session-mcp agent；viewer） × shared/exclusive-lease/human-only × write/signal/WS input：human-only 下 agent 403 且无字节；exclusive-lease 无租约 423 `LEASE_REQUIRED`、他人 423 `LEASE_HELD`、自己有租约成功；operator 全豁免且不续租/不释放他人租约；shared 旧行为；被拒无 sys/in 副作用 |
| 12 | 租约 API/TTL/续租/强制释放 | `LeaseManager` 假时钟：默认30s、边界5000/300000、越界400、同 owner claim/renew 延长、过期后可抢占、renew过期409、release 幂等、force；REST/MCP 映射与错误 detail；`lease_held`/`released` 事件；写+`waitFor` 跨 >TTL（如 TTL5s 等待6s）仍成功且过期时间被续、完成后不自动释放；operator force 后原持有者下次写入 423 且租约不被旧定时器复活；DELETE 清理并发 `lease_released session_closed` |
| 13 | 审计覆盖/脱敏/分页/容错 | API/MCP 全动作后读 JSONL：每条含 §6.7 字段，动作名匹配；agents.create/rotate 无 token/tokenHash；session.write `dataPreview`≤200码点+`dataTruncated`/`dataBytes` 正确且长内容未完整落盘；模板请求/响应不产生审计；文件无 `Authorization`/cookie/明文 token；伪造 `token` 键被 `[REDACTED]`；新到旧分页 `cursor/next` 无重漏；actor/role/action/sessionId/ok/since/until 过滤；手工追加坏尾行/坏中间行仍能查询；非 operator 403；重启后文件记录可查 |
| 14 | Streamable HTTP 状态机与 SDK 兼容 | 用 `@modelcontextprotocol/sdk` 官方 `Client` + `StreamableHTTPClientTransport` 对临时 broker `/mcp`：Bearer 初始化拿 `Mcp-Session-Id`，tools/list（14），tools/call 成功；GET SSE 可连（带 session/Accept）并正常关闭；DELETE 后 404/再初始化可恢复；缺少/错误 session 头 400/404 JSON-RPC；401 含 `WWW-Authenticate`；cookie-only 401；viewer 可读工具、写工具 `isError` |
| 15 | 吊销/轮换对旧 MCP 会话立即生效 | 建立 HTTP MCP 会话并完成调用；operator DELETE 连接后旧 token 请求立即 401 `AGENT_REVOKED`，同会话旧 id 不再可用，已打开的 GET SSE 被关闭；rotate 后旧 token 401 `UNAUTHORIZED`，新 token 复用旧 id 得 404，新 token 重新 initialize 成功；PATCH 改 viewer 后同一会话写工具立即 `isError` 403；重启后 AgentConnection token 可重新 initialize |
| 16 | 内嵌工具即调用者 REST 语义 | 两个不同 AgentConnection（不同 scope 角色）并发 HTTP MCP tools/call 与直接 REST 对照：结果/错误码/事件/审计 actor 一致；HTTP tools/call 经内部 inject 不改用 broker 的 operator 身份；写策略/租约在 MCP HTTP 与 stdio 上同样生效；stdio 请求带 `x-ttyhub-mcp-tool` 产生 mcp.tool_call |
| 17 | 多客户端并发与验收场景 | 临时 broker（随机端口、临时 configFile/agentsFile/auditFile）：创建 operator 静态、admin agent 连接（scope all, role operator 或 scope all agent）、受 scoped agent 连接（owned/selected, agent role, maxSessions 小值）；DSH/Claude/Codex/Cursor 模板配置字段校验；官方 MCP 客户端 stdio 与 HTTP 同时连接，各自用不同连接 token：自动创建会话（记住新 id）、全量接管/受限接管、并发读互不吞、事件长轮询唤醒、独占租约串行、吊销隔离、审计核查、模板真实 token 仅 operator。QA 不得改 `~/.ttyhub` 或打 8848 活实例 |
| 18 | 客户端模板与保密 | 单元测试 6 targets × 适用 transports：格式（JSON.parse 成功、TOML 解析/关键表与转义、YAML 字段/转义/缩进）、文件名/location、args 顺序、session/ensure 规则、占位/真实 token、Codex HTTP env、includesToken；不支持组合400；POST 模板 placeholder 任意角色、includeToken 非 operator 403、token 缺失400；审计文件/内存记录与响应错误不含真实 token；GET 目录无密钥 |
| 19 | 文档同步与不发散 | T6 同步 README/docs/mcp/http-api/configuration 等，移除「writerPolicy 未生效/租约未接入」等过时描述；`git diff` 确认 `release/` 与版本号未动、`package.json` 依赖未增（无新增运行时依赖）；`npm run typecheck`、`npm test`、`npm run build` 通过 |

### 9.2 已知边界（实现与文档必须如实说明）

1. **进程内易失状态**：会话、租约、事件、HTTP MCP 会话只在当前 broker 进程存在；重启后全部清空，事件 id 从 1 重新编号，HTTP MCP 客户端须重新 initialize；AgentConnection 身份/角色/scope/吊销/`lastUsedAt` 持久化，旧 token 重启后仍有效或仍被吊销。静态 token 轮换仍需重启生效（旧限制）；会话专属 MCP token 仍为内存态并在重启后失效。
2. **吊销不等于销毁会话**：删除连接只吊销凭据并关闭其 MCP HTTP 会话；它已创建的终端/串口会话继续运行，由 operator 或其它有权连接管理。`activeSessions` 仍计入这些会话（若其状态 live）。
3. **scope 与静态 legacy 差异**：静态 `agent` token 保留历史全量读写与 `createdBy==="agent"` 删除规则，甚至可操作 AgentConnection 创建的 agent 会话；要严格隔离多智能体必须给每个智能体独立 AgentConnection 并限制 scope。`ownerOf` 所有权历史只在进程内，重启后 owned 连接无法再按所有权访问旧历史日志（用 all/selected 或 operator 查）。
4. **权限模型**：角色与 actor 分离；`role==="operator"` 的 AgentConnection 拥有管理/审计/真实模板权限并豁免写策略，应谨慎签发。`AgentConnection` token 只支持 Bearer；Web UI 用静态/cookie 登录。无 OAuth、无 TLS、无速率限制新增；默认 `0.0.0.0` 明文仅适合可信局域网。
5. **写策略不是硬隔离**：`exclusive-lease` 仅约束 agent 角色写入/信号，operator 角色（含 cookie 人类与 operator 连接）始终可写入并可穿插输出，也可强制释放；`writerPolicy` 只作用于字节写入/信号，不限制改名/重配/重连/关闭/租约管理。`force` 释放不取消已经在途的写入；同一连接多会话共享同一 owner 租约。租约为进程内，过期惰性判定，无 `lease_expired` 事件；进程退出但未销毁的会话租约只按 TTL 过期。写等待续租节拍 1000ms 为最佳努力，极短 TTL 下限 5s 足以覆盖。
6. **`tailLines`**：只统计 ring 中保留的 `out` 文本，不含 `in/sys`，不模拟终端光标/退格/覆盖行，仅按 `\n`/`\r\n` 行分隔；`stripAnsi` 按 chunk 应用（跨 chunk ANSI 序列边界属极端情况）；忽略 `maxBytes`，最多 5000 行且受每会话 ring 容量约束；`binary:true` 的 out 仍按派生文本计行，精确原始字节用普通 read 的 `data` 或 `read_log`。tail 的 `dropped` 是保守提示（曾淘汰 out 且返回行数不足 N），不表示恰好丢失 N 行。
7. **事件长轮询**：缓冲 1000 条、进程内；只保留最近事件，客户端长时间落后会得到 `dropped` 丢失区间，无法从事件总线补回旧事件。`since` 大于当前 lastId 被夹为 lastId（不能预读未来 id）；`dropped` 在请求开始计算，不追溯挂起期间的新淘汰。单次挂起上限 30000ms，客户端应循环续读。不可见事件被跳过并推进游标，不向调用者暴露其存在。事件 `data` 仅元数据，不含输出正文。
8. **审计**：只追加不轮转/不清理，文件随运行增长；查询每次读取整个文件，适合本地规模。追加失败静默忽略（可能缺条）；只容忍/跳过损坏行，不自动修复文件。被排除的读请求（events、whoami、templates、audit、log/export、mcp 弹窗等）不产生普通动作记录，其中仅通过 MCP 工具发起的调用会由 `mcp.tool_call` 覆盖；`/mcp` 外层 initialize/tools/list 不审计，仅工具实际触发的 REST 与 mcp.tool_call 被记录。工具本地校验失败（如缺 id、未知工具）未触达 REST 时无审计。`mcp.tool_call` 的 `ok` 取底层 REST HTTP 状态（REST 200 但工具文本逻辑错误的情况按 HTTP 成功记录）。`dataPreview` 保存写入内容前 200 码点，仍可能含敏感业务数据，需保护审计文件。审计文件脱敏为白名单+键名兜底，不记录任意请求头。
9. **HTTP MCP**：有状态会话只在单个 broker 进程内存在，不可跨节点/重启恢复；`enableJsonResponse:true` 下 POST 返回普通 JSON（SSE 仅 GET 兼容流），依赖官方 Streamable HTTP 客户端；`/mcp` 外层的畸形 JSON/非 JSON Content-Type 等由 Fastify 原有错误处理返回，错误体可能不是 JSON-RPC。无内置 TLS/OAuth/CORS。同一连接 token 被多个客户端同时使用共享 owner 租约与配额，需自行分连接。模板 HTTP targets 仅 generic/claude-code/codex/cursor；DSH 与 Claude Desktop 仅提供 stdio，远程使用需客户端本机具备 Node+cli_server 桥或改用已确认支持 HTTP 的客户端；Codex HTTP 通过环境变量注入 bearer，不把 token 写入 TOML；渲染不自动安装或改写客户端文件。
10. **数据与构建**：不迁移 8848 活实例；新二进制需重启 broker 才生效，重启丢失旧进程内存会话但保留 config/token/journal；`agents.json`/`audit.jsonl` 首次写才创建，损坏的 agents 文件使启动失败而不覆盖。`release/` 与版本 `0.1.0` 不变；`dist/`、`public/` 仅在交付构建时由工具链重建（不手改发布物）。旧限制（`stripEcho` 未实现、GBK 未接通、`--restore` 无操作、`idleTimeoutMs` 无自动回收等）保持不变，T6 文档如实同步新增能力与仍存限制。
