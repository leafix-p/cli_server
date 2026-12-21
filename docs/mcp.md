# AI 与 MCP 接入

> [文档索引](README.md) · [项目简介](../README.md) · [MCP 详细用法手册](mcp-manual.md) · [HTTP 与 WebSocket API](http-api.md) · [配置、数据与限制](configuration.md)

CLI Server 让 AI 与多个智能体、人看同一条设备流。AI 有两类接入方式：

> 第一次接入或想按步骤学会常用操作，请先读 **[MCP 详细用法手册](mcp-manual.md)**（五步跑通、逐客户端配置、工具调用示例、多智能体协作与场景提示词）。本文是接口与行为参考：逐项列出参数、默认值、错误码与模板字段；也可从 [根 README 的 MCP 基础用法](../README.md#mcp-基础用法) 快速开始。

1. **MCP Streamable HTTP（推荐给远程/多智能体）**：客户端直接访问 broker 的 `http://<broker-host>:<port>/mcp`，只需 `Authorization: Bearer <token>`，远程机器无需安装 cli_server 或 Node。
2. **MCP stdio server（本机兼容）**：`node dist/index.js mcp` 由客户端拉起为子进程，内部通过 HTTP 访问 broker。适合只支持 stdio 的客户端（DSH、Claude Desktop 等）。
3. **直接 HTTP / WebSocket**：适合脚本、自定义 Agent 或现有工具链，接口见 [HTTP 与 WebSocket API](http-api.md)。

两种 MCP 入口共用**同一份** 15 个工具定义、调度实现与 `instructions`；stdio 与 HTTP 的差别只在传输与凭据载体。两者都要求 broker 已在运行（stdio 可加 `--ensure-server` 让本机自动拉起 serve）。连接时 `initialize` 返回的 `instructions` 是简版参数使用说明（含通用规则、常用工具参数与默认值）；智能体可随时调用纯本地工具 `get_usage` 主动查询全部工具速查、单工具完整参数/示例或主题说明（见下文「get_usage：主动查询使用方法」）。

## 先选对凭据：静态 token 还是智能体连接

| 凭据 | 适用场景 | 关键点 |
| --- | --- | --- |
| 静态 `operator` / `agent` / `viewer` token | 单机快速试用、旧配置兼容、浏览器登录 | 长期有效，保存在 `config.json`；静态 token 轮换后需重启 serve；`agent` 是全局旧权限，不适合区分多个智能体 |
| `AgentConnection` token（`ttyhub_ag_…`） | **多智能体、远程客户端、需要隔离/配额/审计/吊销** | 网页「智能体接入」或 `/api/v1/agents` 创建；只存 sha256，明文仅创建/轮换响应出现一次；角色/范围/配额即时生效；吊销与轮换立即断开该连接的 HTTP MCP 会话；持久化在 `agents.json` |
| 会话专属 MCP token | 旧「MCP 连接」弹窗的只读/读写快速配置 | 仅内存；随会话删除或 serve 重启失效；不是 `AgentConnection`，不能管理连接/审计；`AgentConnection` 无法读取该接口 |

`AgentConnection` 字段与默认值：`id`（`ag_` + 12 位十六进制）、唯一 `name`（trim 后 1–64 字符，大小写不敏感，已吊销也占名）、`client`（`generic` / `dsh` / `claude-desktop` / `claude-code` / `codex` / `cursor`，默认 `generic`）、`role`（默认 `agent`）、`scope`（默认 `owned`）、`sessionIds`（仅 `selected`）、`limits.maxSessions`（默认 8，1–64）、`createdAt/updatedAt/lastUsedAt/revokedAt`。

- `scope`：`all` 可见全部会话；`owned` 只可见该连接自己创建的会话；`selected` 可见显式 `sessionIds` 列表中的会话**以及**自己新建的会话（自动可见）。列表/详情/读写/信号/租约/日志均按范围过滤；越过范围返回 `403 SESSION_OUT_OF_SCOPE`。`/events` 只返回可见会话的事件。
- `role`：`viewer` 只读；`agent` 读写但 `AgentConnection` 只能删除自己创建的会话；`operator` 可管理连接、查看审计、生成含真实 token 的模板，并豁免 `writerPolicy`（谨慎授予）。**注意**：静态 `agent` token 仍是旧的全局权限，要严格隔离请给每个智能体独立连接。
- 配额：`AgentConnection`（含 operator 角色连接）新建会话时统计该连接名下仍处于 `starting/running/reconnecting` 的会话数，达到 `limits.maxSessions` 返回 `429 AGENT_LIMIT_REACHED`；`closed/failed` 不占额；`reuse=true` 命中不占新额；静态 token 不受此限制。
- 修改角色/范围/配额**不轮换 token**，下一个请求立即生效（已建立的 HTTP MCP 会话同样实时）；轮换后旧 token 立即失效；吊销后旧 token 得 `401 AGENT_REVOKED` 且已建立的 HTTP MCP 会话（含 GET SSE）立即关闭；已吊销记录保留、名称仍占用、不可 PATCH/rotate。吊销连接不会销毁它已创建的会话。
- token 格式 `ttyhub_ag_` + 43 位 base64url（256 位熵），只存 sha256；`agents.json` 与当前配置文件同目录，原子写；列表/详情/PATCH/DELETE/审计均不含明文或哈希。`lastUsedAt` 在成功认证时更新，首次立即持久化，之后 30 秒内的认证合并写盘。

## MCP Streamable HTTP 入口 `/mcp`

- 地址固定在 **broker 根路径 `/mcp`**（不在 `/api/v1` 下），支持 `POST`、`GET`、`DELETE`，无 CORS 放行。示例：`http://<broker-host>:8848/mcp`。
- **只接受 `Authorization: Bearer <token>`**：静态 token、会话专属 token、有效的 `AgentConnection` token 均可；不读取 cookie、不接受 query token、不支持 `/login` 下发 `AgentConnection` cookie。每个请求重新认证；缺失/格式错误/无法识别 `401 UNAUTHORIZED`，已吊销连接 `401 AGENT_REVOKED`，均带 `WWW-Authenticate: Bearer realm="ttyhub"`。
- **有状态模式**：`initialize` 请求（`Accept` 需同时含 `application/json` 与 `text/event-stream`）成功后响应头返回 `Mcp-Session-Id`；之后每个 `POST`/`GET`/`DELETE` 都必须带该头，并继续使用初始化时的同一个 token。每个 MCP 会话绑定初始化凭据的 sha256 与连接 id；换 token 不会继承旧会话。
- 响应为普通 JSON（`enableJsonResponse`）；JSON-RPC 通知返回 `202` 空体。`GET /mcp` 可选地打开 SSE 独立流（需 `Accept: text/event-stream`）用于协议兼容，broker 不主动推送 MCP 通知；协作事件用 `wait_events` 或 REST 长轮询。`DELETE /mcp` 关闭并移除会话（返回 `200` 空体）。
- 错误：缺 `Mcp-Session-Id` 的非初始化请求 → HTTP `400` JSON-RPC `-32000`；未知/已关闭/绑定不匹配的会话 → HTTP `404` JSON-RPC `-32001 Session not found`；`Accept` 不满足 → SDK 返回 `406`。这些是协议/认证错误；工具业务错误仍是 HTTP `200` 的 JSON-RPC result，其中 `isError: true`。
- 会话内存态，不跨 broker 重启；重启或连接被吊销/轮换后客户端需重新 `initialize`。同一连接可并发建立多个 MCP 会话；不同连接互不共享状态。所有工具通过进程内 REST 以**当前调用者 token** 执行，不绕过范围、配额、写策略、租约、事件与审计。
- 修改 `role/scope/limits` 后无需重建 MCP 会话，下一次 `tools/call` 立即按新身份由 REST 执行（降为 viewer 后写工具立即得到 `isError`）；轮换/吊销由失效监听立即关闭该连接全部会话。
- 远程机器无需安装 Node/cli_server；只需客户端支持 Streamable HTTP 并填写 URL 与 Bearer token。HTTP 明文且无 OAuth/TLS，仅用于本机或可信局域网。

最小协议流（任何 Streamable HTTP MCP 客户端会自动完成；手工调试时注意 `Accept` 与 session 头）：

```text
POST /mcp   Authorization: Bearer <token>  Accept: application/json, text/event-stream
  {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"…","capabilities":{},"clientInfo":{...}}}
  → 响应头 Mcp-Session-Id: <sid>
POST /mcp   Authorization: Bearer <token>  Mcp-Session-Id: <sid>  （notifications/initialized、tools/list、tools/call）
GET  /mcp   Authorization: Bearer <token>  Mcp-Session-Id: <sid>  Accept: text/event-stream   （可选 SSE）
DELETE /mcp Authorization: Bearer <token>  Mcp-Session-Id: <sid>
```

## MCP stdio 入口

```bash
node dist/index.js mcp                         # 连接默认地址，使用配置里的 agent token
node dist/index.js mcp --ensure-server         # 服务未运行时后台拉起 serve，最多等约 5 秒健康检查
node dist/index.js mcp --session <会话id>      # 设默认会话：read/write/signal/close 等省略 id 时作用于它
node dist/index.js mcp --url http://<broker-host>:8848 --token <token>   # 显式指定 broker 与凭据
```

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `--url <url>` | `http://127.0.0.1:<配置里的端口>` | broker 的 HTTP 地址（stdio 桥用 REST；MCP 本身仍走 stdio） |
| `--token <token>` | 配置里的静态 `agent` token | 调 broker 的凭据；建议传 `AgentConnection` token；同时给 `--url` 与 `--token` 时不会读写本机配置 |
| `--session <id>` | 无 | 默认会话 id；HTTP `/mcp` 没有默认会话，需显式传 id |
| `--ensure-server` | 关 | 先探测 `<url>/api/v1/health`，不是 CLI Server 就用当前 Node 入口后台拉起 `serve`（使用本机配置的端口与 token）；约 5 秒起不来报 `无法启动 ttyhub serve，请手动运行` |

stdio 由客户端以子进程拉起，通过标准输入输出通信，不向 stdout 打印日志。每条工具请求的 REST 调用会带 `x-ttyhub-mcp-tool` 头供服务端补记审计。stdio 进程在本机运行，所以本机仍需 Node 与 cli_server 文件且路径正确；支持 HTTP 的客户端在远程场景应优先用 `/mcp`。

## 工具总览（15 个）

下表是 MCP 协议里的裸工具名；在客户端中通常带服务器前缀，例如服务器名为 `ttyhub` 时是 `mcp__ttyhub__create_session`。初始化结果的 `instructions` 会返回简版参数使用说明：主动用 `get_usage` 查用法、`id`/默认会话规则、身份与错误约定，以及 `list_sessions/read_session/write_session/create_session/lease_session/wait_events/read_log/whoami` 等常用工具的参数、默认值与租约流程；需要完整参数表或主题说明时，再调用 `get_usage({tool})` / `get_usage({topic})`。

| 工具 | 作用 | 关键参数（省略 `id` 时 stdio 用 `--session` 默认会话；HTTP 必须显式） |
| --- | --- | --- |
| `create_session` | 创建串口或终端会话 | `kind`（必填，`serial` / `shell`）；串口 `path`、`baudRate`、`dataBits?`（5/6/7/8）、`stopBits?`（1/2）、`parity?`（none/even/odd/mark/space）、`rtscts?`、`encoding?`（utf8/gbk/binary）、`writerPolicy?`（shared/exclusive-lease/human-only）、`name`、`reuse`；终端 `shell`、`args`、`cwd`、`cols`、`rows`、`encoding?`、`writerPolicy?`、`name` |
| `list_ports` | 列出 broker 主机串口及占用 | 无 |
| `list_sessions` | 列出**调用者可见**的会话，含 `id/state/head/next/createdBy/createdByConnectionId/createdAt/lastActivityAt/lastOutputAt/writerPolicy/lease` 等 | 无 |
| `read_session` | 增量读或尾部读最近 N 行，返回 JSON 文本 | `id?`、`cursor?`（默认 0）、`silence?`、`pattern?`、`timeout?`（默认 25000）、`maxBytes?`、`stripAnsi?`（默认 false）、`tailLines?`（1–5000） |
| `write_session` | 写入并可选等待输出 | `data`（必填）、`id?`、`mode?`（`line` 默认 / `raw`）、`waitPrompt?`、`pattern?`、`silence?`（毫秒，>0 生效）、`timeoutMs?`（默认 10000）、`cursor?`、`stripAnsi?`、`stripEcho?`（剔除 200ms 内以写入内容开头的回显，仅影响返回文本） |
| `signal_session` | 发送 Ctrl-C（`0x03`）或 break（`0x00`） | `kind`（必填，`int` / `break`）、`id?` |
| `close_session` | 关闭并销毁会话，释放设备 | `id?` |
| `wait_events` | 事件长轮询 | `since?`、`kinds?`（事件名数组，见下）、`sessionId?`、`timeoutMs?`（默认 25000，REST 上限 30000）、`limit?`（默认 100，上限 500） |
| `rename_session` | 改名（不重开设备/不重启进程） | `id?`、`name`（必填，trim 后 1–64 字符、无控制字符） |
| `reconnect_session` | 手动重连：串口重开；终端只记 sys 事件不重启进程 | `id?` |
| `reconfigure_session` | 重配连接参数或 `writerPolicy`；串口字段重开串口，`shell`/`cwd`/`args` 重启终端 | `id?` + `path?`/`baudRate?`/`dataBits?`/`stopBits?`/`parity?`/`rtscts?`/`shell?`/`cwd?`/`args?`/`writerPolicy?` 至少一项（不接受 `name`） |
| `read_log` | 查询磁盘历史日志（可跨重启/删除会话后仍可读，受范围约束） | `id?`、`sinceSeq?`（默认 1，≥0 整数）、`limit?`（默认 2000，REST 上限 10000）、`grep?`（区分大小写子串） |
| `lease_session` | 会话租约：`claim`/`renew`/`release`/`status`；`force:true` 仅 operator 且仅用于 `release` | `id?`、`action`（必填）、`ttlMs?`（5000–300000，默认 30000）、`force?` |
| `whoami` | 当前身份、角色、连接、scope、limits 与 capabilities | 无 |
| `get_usage` | 主动查询本 MCP 的参数使用说明（纯本地工具，不访问 broker） | `tool?`（工具名，如 `read_session`）、`topic?`（主题：`quickstart` / `sessions` / `reading` / `writing` / `lease` / `events` / `access` / `errors`）；两者最多传一个，都不传返回全部工具速查 |

工具调用出错时返回 `isError: true` 的文本结果（例如 `ApiError: FORBIDDEN: …`、`WRITER_POLICY_DENIED`、`LEASE_REQUIRED`、`AGENT_LIMIT_REACHED`、`SESSION_OUT_OF_SCOPE`），不会让服务崩溃。成功时业务工具返回格式化 JSON；`get_usage` 返回供智能体直接阅读的 Markdown 参数说明文本。

### 默认会话与 `id`

`read_session`、`write_session`、`signal_session`、`close_session`、`rename_session`、`reconnect_session`、`reconfigure_session`、`read_log`、`lease_session` 的 `id` 可省略——此时用 stdio 启动参数 `--session` 指定的默认会话；既没传 `id` 也没默认会话时返回 `isError:true` 的固定文本 `missing id：当前 MCP 没有 --session 默认会话，请显式传 id（先 list_sessions 拿会话 id）`。HTTP `/mcp` 没有默认会话。`create_session`、`list_ports`、`list_sessions`、`wait_events`、`whoami`、`get_usage` 不需要 `id`。

### create_session / list_sessions / list_ports

- `create_session` 返回新建会话的完整 `SessionView`，**新建的 `id` 由服务端随机生成，调用后请立即记住返回的 id，不要假设固定 id 或复用已关闭会话**。默认：串口 `baudRate=115200`；终端 `shell` 未传用配置 `shell.default`，`cwd` 缺省为默认工作目录（`workspace.defaultDir` / `TTYHUB_WORKDIR`，默认 broker 项目根下 `tmp_cli`），`cols=120`、`rows=30`。`reuse:true` 仅对 serial 的 `path` 生效，同一设备已有会话且调用者可见时直接返回已有会话（200），不占新配额；不可见时返回 `SESSION_EXISTS`。
- 创建时可直接传串口细参数 `dataBits`（5/6/7/8，默认 8）、`stopBits`（1/2，默认 1）、`parity`（none/even/odd/mark/space，默认 none）、`rtscts`（默认 false），以及 `encoding`（utf8/gbk/binary，省略取 `defaults.encoding`）和 `writerPolicy`（shared/exclusive-lease/human-only，省略取 `defaults.writerPolicy`）；已创建会话的 `writerPolicy` 仅 `operator` 可用 HTTP PATCH 或 `reconfigure_session` 修改。
- `list_sessions {sessions:[...]}` 已按调用者 scope 过滤。`next` 可作为 `read_session` 只看新输出的初始 cursor。新时间字段：`createdAt`；`lastActivityAt` 最近任意 `out/in/sys` chunk 时间（读取/租约操作不更新）；`lastOutputAt` 最近 `out` 时间或 `null`。`writerPolicy` 为当前有效策略，`lease` 为当前租约快照或 `null`。
- `list_ports` 返回 `{ports:[...]}`，`busy/sessionId` 只反映 CLI Server 自己的占用。

### read_session、stripAnsi 与 tailLines

- `cursor` 默认 **0**（MCP 与 HTTP POST 不同：REST POST 省略时默认 `session.next-1` 只看新数据；MCP 默认 0 会读出 ring 中保留的历史）。只想看新输出请传 `list_sessions` 的 `next` 或上次响应 `cursor`。`more:true` 应立即带返回的 `cursor` 续读；`dropped:{from,to}` 表示区间已被内存 ring 淘汰，从 `to`/返回的 `cursor` 继续。返回 `text` 默认保留原始 ANSI；`stripAnsi:true` 只影响返回 `text`，不改存储与 `seq`。
- 非 tail 模式：默认等待条件 `{silence:800}`；给了 `silence` 和/或 `pattern` 时按给出的条件先满足任一返回；`pattern` 是正则、在去 ANSI 文本的尾部约 4KB 滑动窗口上跨 chunk 匹配；`timeout` 默认 25000（服务端上限 120000），`maxBytes` 默认 256KiB（上限 4MiB），超时不报错而是 `timedOut:true`。已有未读 `out` 时立即返回并优先求值匹配。
- **tail 模式**（提供 `tailLines`，整数 1–5000）：忽略 `cursor/until/timeout/maxBytes`，同步立即返回标准 ReadView 字段外加 `tail`：
  - 只统计 ring 中仍保留的 `out` chunk 文本（不含 `in/sys`），按 chunk 顺序拼接后按 `\n` 切行（`\r\n` 视为一个行结束符，单独的 `\r` 不切行；末尾未换行的提示符也算一行）；`stripAnsi` 按 chunk 先剥离再切行/返回。
  - `chunks` 只含覆盖最近 N 行的 `out` chunk，首个相交 chunk 的 `text` 可能被裁剪；`tail.text === chunks.map(c=>c.text).join("")`。
  - `tail = { lines, returnedLines, text, truncated, evicted }`：`lines` 为请求 N；`returnedLines=min(N,保留总行数)`；`truncated=true` 表示保留的输出多于 N 行而被 tail 截取；`evicted=true` 表示 ring 曾淘汰过 out chunk。
  - `dropped`：仅当 `evicted=true` 且 `returnedLines < N` 时为 `{from: firstEvictedSeq, to: head}`（提示请求的最近 N 行可能因淘汰不完整，可改用 `read_log` 查磁盘历史）；否则 `null`。
  - `cursor = 当前 session.lastSeq`：之后用该 cursor 做普通增量读取只会拿到 tail 之后的新块，不重读旧块。`more:false`、`timedOut:false`、`matched:null`。

### write_session 与 signal_session：写策略和租约

- `write_session`：`mode` 默认 `line`（追加行结束符并启用半行保护）；`raw` 原样写入。等待条件优先级：`pattern`（非空正则）> `waitPrompt:true`（提示符）> `silence`（>0 毫秒静默；0 等同不等待）；都不给则写完立即返回当前可读输出。`cursor` 可选 number/string，指定返回起始游标（默认从写入前最新 seq 起，只看本次写入后的输出）；`stripAnsi:true` 仅剥离返回文本中的 ANSI。`timeoutMs` 默认 10000；超时返回 `timedOut:true` 不报错。返回 `WriteView`：`written`（实际写入字节数，含半行保护补的 CR 与行结束符）、`chunks/cursor/dropped/more/matched/timedOut/state`。人类正在终端输入到一半时，`line` 写会先补回车，避免 `ps -ef` 与 `ls` 拼成 `ps -efls`。
- `signal_session`：`int` 写 `0x03`，`break` 写 `0x00`（不是串口线路 BREAK）；返回 `{ok:true,seq}`。它和写入一样产生设备/进程输入，因此同样受写策略门禁。
- **`writerPolicy`**（会话 `params.writerPolicy`，缺省取 `config.defaults.writerPolicy`，默认 `shared`；仅 `operator` 可通过 `reconfigure_session({writerPolicy})` 或 REST PATCH 修改，`agent` 修改返回 `403 FORBIDDEN`；修改后立即生效）：

| 策略 | operator 角色（静态/cookie/operator 角色连接） | agent 角色（静态 agent、agent 角色 `AgentConnection`、agent 角色会话 token） |
| --- | --- | --- |
| `shared`（默认） | 允许，无需租约 | 允许，无需租约 |
| `exclusive-lease` | 允许，无需租约、不续租也不抢占他人租约 | 必须持有该会话自己的活跃租约：没有/已过期 → `423 LEASE_REQUIRED`；被他人持有 → `423 LEASE_HELD`（detail 含 `holder`/`expiresAt`）；持有则允许 |
| `human-only` | 允许 | 写入与信号一律 `403 WRITER_POLICY_DENIED`，不写入任何字节、无副作用 |

- 角色实时判定：同一个 `AgentConnection` 被 PATCH 为 `operator` 后立即豁免策略并获管理权限，降回 `agent` 立即受限，降为 `viewer` 一律只读。被策略拒绝时不产生 `in` chunk、不改变半行保护。策略只约束字节写入（write/signal/WS input），不限制改名、重配、重连、关闭与租约管理；`writerPolicy` 变更本身仅 operator 可做。
- **租约**：默认 TTL 30000 ms，允许显式 `ttlMs` 5000–300000 的整数；同一会话仅一个活跃持有者，`owner` 为调用者 `actor`（`agent:<id>`、`static:agent` 等；同一连接的多个 MCP 会话共享 owner）。过期惰性判定，无过期事件。
  - `lease_session({action:"claim"})`：无租约/已过期则新建（默认 30s），发 `lease_claimed`；自己是持有者则延长（`claimedAt` 不变，不重发事件）；他人持有 → `423 LEASE_HELD`。
  - `renew`：必须自己持有且未过期，否则 `409 LEASE_NOT_HELD`；他人持有 `423 LEASE_HELD`。省略 `ttlMs` 沿用现有值。
  - `release`：自己持有则释放并发 `lease_released`（`reason:"released"`）；无活跃租约返回 `released:false`（幂等）；他人持有 → `423 LEASE_HELD`。`force:true` 只有实时 `operator` 角色能用（否则 `403 FORBIDDEN`），可释放任何人的租约并发 `lease_released`（`reason:"forced"`）。
  - `status`：任意有效身份可查（viewer 可读），返回 `{sessionId,writerPolicy,lease:LeaseRecord|null}`；claim/renew 返回同形 `lease` 非空；release 额外返回 `released`、`releasedOwner`、`lease:null`。
  - **写等待期间自动续租**：写入（`write_session`/REST write/WS input）期间，若调用者当时已是该会话活跃租约的 owner，服务端每 1000 ms 自动把 `expiresAt` 延长 `now + 现有 ttlMs`，覆盖写入与 `waitFor` 等待直至请求完成/失败/客户端断开；完成后**不自动释放**显式租约。若期间被 operator 强制释放或过期，后续续租不会复活租约。operator 写入若自己恰为 active owner 也按其 TTL 续租，否则完全不触碰他人租约。直连 REST、WebSocket、stdio 的 REST 请求以及 Streamable HTTP `/mcp` 调用的工具，在外层请求断开后都会取消内嵌等待并停止续租。
  - 服务器重启后租约清空；会话被 DELETE/close_session 时清理活跃租约并发 `lease_released`（`reason:"session_closed"`）。

### wait_events 与事件类型

`wait_events` 长轮询返回 `{events, next, timedOut, dropped?}`。事件类型：`session_created`、`session_closed`、`session_state`、`session_renamed`、`session_reconfigured`、`lease_claimed`、`lease_released`。每条事件：`{id, type, ts, sessionId, actor, data}`，`id` 进程内从 1 单调递增。事件只在内存（缓冲 1000 条、重启清空）。

- `since` 省略：只看调用之后的新事件；显式 `since`（≥0 整数）返回 `id > since` 的事件，`since=0` 可回放当前缓冲。**每次把响应 `next` 作为下一次 `since`** 即可不重不漏；`next` 可能因过滤/不可见而跨过未返回的事件。
- `kinds` 数组（或 REST 逗号分隔）过滤；`sessionId` 过滤；只返回调用者 scope 可见的事件。
- `timedOut:true` + `events:[]` 表示等待到上限没有匹配事件，不是错误；`timeoutMs` 默认 25000，上限 30000；`limit` 默认 100、上限 500。
- `dropped:{from,to}`（可选）表示 `[from,to)` 的事件 id 已被缓冲淘汰，客户端应展示缺口并从 `events`/`next` 继续（缓冲容量 1000，长时间落后才会出现）。`next` 在无匹配时推进到当前 `lastId`，避免重复扫描被过滤的事件。
- 事件 `data` 摘要：`session_created {kind,name,state,createdBy,createdByConnectionId}`；`session_closed {reason:"deleted"|"process_exit"}`；`session_state {from,to}`；`session_renamed {oldName,newName}`；`session_reconfigured {changes,writerPolicy}`；`lease_claimed {owner,role,ttlMs,expiresAt}`；`lease_released {owner,reason:"released"|"forced"|"session_closed"}`。shell 进程自行退出会触发 `session_state` 到 `closed` 与 `session_closed reason:"process_exit"`；DELETE/close_session 触发 `session_state`（若状态变化）与 `session_closed reason:"deleted"`，会话实例生命期内 `session_closed` 只发一次。

### rename / reconnect / reconfigure / read_log / whoami

- `rename_session` 只改名，发 `session_renamed`（名称实际变化时），不重开设备/不重启进程。REST PATCH 的 `name` 同样要求 trim 后 1–64 字符无控制字符。
- `reconnect_session`：串口关闭并按当前参数重新打开；本地终端只记 `sys reconnect`，不重启进程、不会靠它复活已退出终端（可用 `reconfigure_session` 改 `shell`/`cwd` 重新启动或新建会话）；状态变化发 `session_state`。
- `reconfigure_session`：`path`/`baudRate`/`dataBits`/`stopBits`/`parity`/`rtscts` 触发串口重开（失败保留原参数并尝试恢复原端口，错误仍返回给调用方）；`shell`/`cwd`/`args` 重启终端进程（正在执行的命令会被结束）；`writerPolicy` 仅 operator 可设置，立即生效且不清除现有租约。不接受 `name`；没有任何可重配字段报 `BAD_REQUEST`。成功发 `session_reconfigured`（`changes` 为实际生效字段，`writerPolicy` 为生效值）。重配不换会话 id，journal 延续。
- `read_log`：`GET /sessions/:id/log` 的映射，读磁盘 journal（含 `out/in/sys`，UTF-8 文本、不剥 ANSI、不转 GBK）；`grep` 是区分大小写子串不是正则；返回 `{chunks:[{seq,ts,dir,source,text}]}`；翻页用最后一条 `seq + 1` 作为 `sinceSeq`。会话删除或重启后仍可查，但范围规则仍生效：`owned` 的历史归属只在进程内记得，重启后用 all/selected 或 operator 查。
- `whoami`：返回 `{actor, role, via, credentialKind, connectionId, connectionName, client, scope, sessionIds, limits, capabilities:{read,write,manageAgents,readAudit,renderRealTokenTemplates}}`。`actor` 规则：静态 token `static:<role>`；会话专属 `session-mcp:<sessionId>`；`AgentConnection` `agent:<id>`。`capabilities` 中管理/审计/真实模板均仅实时 `role==="operator"`；`write = role!=="viewer"`。

### get_usage：连接时的简版说明与主动查询

- **连接即可见**：`initialize` 的 `instructions` 由 `MCP_INSTRUCTIONS` 提供，是简版参数使用说明——开头即提示「需要参数说明时调用 get_usage」，并给出通用规则（`id`/默认会话、`whoami`、错误处理）、常用工具的参数与默认值（`read_session` 的 `tailLines/cursor/silence/timeout/maxBytes`、`write_session` 的 `mode/waitPrompt/pattern/timeoutMs`、`create_session`、`lease_session` 的 `action/ttlMs/force`、`wait_events`、`read_log` 等）与主题清单。stdio 与 HTTP `/mcp` 返回逐字相同的文本；新增 `get_usage` 后不再要求智能体一次背诵全部细节，按需查询即可。
- **纯本地工具**：`get_usage` 不调用任何 REST、不访问 broker 会话、不消耗配额、不产生 `mcp.tool_call` 或其他会话审计；经 stdio 桥调用时即使 broker 不可达也能返回说明。仍走 MCP 传输自身的认证（HTTP `/mcp` 本身依赖 broker 与已建立的 MCP 会话，且需要有效 Bearer），任何有效角色（含 viewer）可调用。
- **调用形式**：`get_usage({})` 返回总览：当前调用环境（stdio 是否设置 `--session` 默认会话及其 id；HTTP 提示显式传 `id`）、通用约定、15 个工具速查（签名 + 一句话用途）与主动查询入口。
- `get_usage({tool:"<工具名>"})`：返回该工具的完整参数表（必填/可选、类型、枚举、参数说明）、工具描述、调用形式、示例与注意事项；所有工具名（含 `get_usage` 本身）都可查询。参数说明/默认值示例：`read_session` 的 `tailLines` 1–5000 与 `cursor` 默认 0、`write_session` 的 `timeoutMs` 默认 10000、`lease_session` 的 `ttlMs` 5000–300000 默认 30000、`create_session` 的 `baudRate` 默认 115200 / `cwd` 默认使用服务端默认工作目录（`workspace.defaultDir` / `TTYHUB_WORKDIR`，未设置时为 `tmp_cli`） / `cols` 默认 120 / `rows` 默认 30。
- `get_usage({topic:"<主题名>"})`：返回主题说明文本。可用主题固定为：

| 主题 | 内容 |
| --- | --- |
| `quickstart` | 从 whoami/list_sessions 到读取、写入、建会话、领取租约的最短流程与示例 |
| `sessions` | 会话列表/串口枚举/创建参数默认值、改名、重配、重连、关闭与权限规则 |
| `reading` | `read_session` 两种模式（`tailLines` 最近行 / `cursor` 增量等待）、`stripAnsi`、超时与续读、`read_log` 磁盘历史与 `grep` |
| `writing` | `write_session` 参数、等待提示符/`pattern` 用法、`signal_session`、`writerPolicy` 三态、写等待自动续租与断开取消 |
| `lease` | `claim/renew/release/status` 行为、TTL/owner、`force` 权限、失效与自动续租完整语义 |
| `events` | `wait_events` 参数/默认值/上限、7 种事件、`since/next/dropped` 语义与接管新会话说明 |
| `access` | `whoami` 字段、viewer/agent/operator 权限、all/owned/selected 范围、maxSessions 配额与凭据生效规则 |
| `errors` | 失败返回结构（`isError:true`、`ApiError: CODE: message`、missing id 文本）、各错误码含义与处理建议 |

- **参数与错误**：`tool` 与 `topic` 最多传一个（同时传 → `BAD_REQUEST`）；类型必须为字符串；未知工具名/主题名 → `BAD_REQUEST` 并在错误文本列出全部可选值；不传参数返回总览。`tool` 在 JSON Schema 中是普通字符串，服务端运行时校验工具名（可用工具以 `tools/list` 为准）。
- **返回格式**：成功时是 `content:[{type:"text",text:"<Markdown 说明>"}]`（不是 JSON 对象）；错误遵循统一 `isError:true` 文本。`get_usage({tool})` 末尾同样带当前调用环境说明（stdio 默认会话 / 无默认会话）。
- **示例**：`get_usage({})`、`get_usage({"tool":"write_session"})`、`get_usage({"tool":"lease_session"})`、`get_usage({"topic":"lease"})`。完整参数契约与实现见 `src/mcp/usage.ts`、`src/mcp/tools.ts` 的 `get_usage` 条目；增量记录见 [2026-12-16 MCP 参数用法查询增量](superpowers/specs/2026-12-16-mcp-get-usage.md)。

### 工具错误速查

| 返回文本里的 code | HTTP 等价 | 典型原因/处理 |
| --- | --- | --- |
| `UNAUTHORIZED` / `AGENT_REVOKED` | 401 | token 错/已轮换，或连接被吊销；换有效 token 或新建连接 |
| `FORBIDDEN` | 403 | viewer 写、非 operator 干管理/审计、agent 删非自有或静态 agent 删非 `createdBy:agent`、模板真实 token 权限不足 |
| `SESSION_OUT_OF_SCOPE` | 403 | 会话存在但不在该连接的 `scope`；改用 `owned/selected/all` 合适的连接或 operator |
| `WRITER_POLICY_DENIED` | 403 | `human-only` 会话拒绝了 agent 角色的写入/信号；用 operator 角色或改策略 |
| `LEASE_REQUIRED` / `LEASE_HELD` | 423 | `exclusive-lease` 下 agent 未持有租约 / 租约被他人持有；先 `lease_session claim` 或等过期/让 operator force |
| `LEASE_NOT_HELD` | 409 | renew 时自己没有活跃租约（已过期/被释放）→ 重新 claim |
| `SESSION_NOT_FOUND` / `AGENT_NOT_FOUND` | 404 | 会话/连接不存在或已删除/已销毁 |
| `SESSION_EXISTS` / `PORT_BUSY` / `PORT_NOT_FOUND` | 409/409/404 | 设备占用/打开失败/设备不存在 |
| `AGENT_NAME_CONFLICT` / `AGENT_INACTIVE` | 409 | 名称重复（含已吊销） / 对已吊销连接编辑或轮换 |
| `AGENT_LIMIT_REACHED` | 429 | 超出该连接的 `maxSessions`；删除/等待其会话结束或调高上限 |
| `QUOTA_EXCEEDED` | 429 | 全局会话数或 ring 内存预算超限（默认最多 16 个会话） |
| `BAD_REQUEST` | 400 | 参数不合法（非法枚举、tailLines/ttlMs/limit、正则、未知字段等） |

完整错误码表与细节见 [HTTP 与 WebSocket API](http-api.md#错误响应)。

## 客户端接入模板

用 operator 登录网页后打开侧栏「智能体接入」→「接入模板」，或在创建/轮换连接后点「用此 token 生成并复制接入配置」。模板由服务端 `POST /api/v1/mcp/templates` 生成，也可用 `GET /api/v1/mcp/templates` 查看目标/适用 transport。所有模板不自动安装或改写客户端文件，只生成可粘贴文本。

| target | 适用 transport | 典型文件位置 | 说明 |
| --- | --- | --- | --- |
| `generic` | `stdio`、`http` | 任意支持 `mcpServers` JSON 的客户端 | 通用片段 |
| `dsh` | 仅 `stdio` | `~/.dsh/profiles/<profile>/cordis.patch.yml`（Windows 为 `C:\Users\<user>\.dsh\profiles\<profile>\cordis.patch.yml`） | 以 `@deepseek-ai/dsh-mcp-client` 的 stdio 条目为基准，追加到 `insert` 列表 |
| `claude-desktop` | 仅 `stdio` | Windows `%APPDATA%\Claude\claude_desktop_config.json`；macOS `~/Library/Application Support/Claude/claude_desktop_config.json`；Linux `~/.config/Claude/claude_desktop_config.json` | 配置文件格式仅确认 stdio；不臆造远程 connectors 配置 |
| `claude-code` | `stdio`、`http` | 项目根 `.mcp.json`（项目作用域）或用户级 `~/.claude.json` 的 `mcpServers` | stdio 带 `type:"stdio"`；HTTP 带 `type:"http"` + `url` + `headers` |
| `codex` | `stdio`、`http` | `~/.codex/config.toml`（或 `$CODEX_HOME/config.toml`） | TOML；HTTP 用 `url` + `bearer_token_env_var`，token 放环境变量 |
| `cursor` | `stdio`、`http` | 项目 `.cursor/mcp.json` 或用户级 `~/.cursor/mcp.json` | stdio `command/args`；HTTP `url` + `headers` |

**占位符与真实 token**：已有连接无法找回明文（服务端只存哈希）。模板默认用占位符 `<YOUR_TTYHUB_TOKEN>`，粘贴前替换；刚创建/轮换连接后，面板内存中有一次性明文，可生成并复制**含真实 token** 的模板（默认打码显示，点「显示 token」查看）。真实 token 模板只有实时 `role==="operator"` 可请求；模板请求/响应不写审计与日志，不落任何持久文件；关闭面板、隐藏、轮换、吊销或刷新页面后内存明文清除。Codex HTTP 的凭据在 `env`（环境变量 `TTYHUB_TOKEN`，可自定义 `tokenEnvVar`）中单独给出，支持复制 PowerShell/Bash 设置命令。模板请求完全不计入审计，也不要手动把真实 token 贴进文档或仓库。

模板规则：`serverName` 默认 `ttyhub`（字母/数字开头，允许 `-`、`_`，最长 32）；`url` 只填 broker 的 `http(s)` origin（不带路径/查询/凭据，可带尾部 `/`）；stdio 参数为 `[entry,"mcp","--url",<url>,("--session",<id>)?,"--token",<token>]`；`sessionId` 只对 stdio 有效，提供后只生成 stdio 变体（HTTP 没有默认会话）。模板不添加 `--ensure-server`，假定 broker 已运行且显式使用给出的 URL/token。stdio 的 `command`/`entry`/`cwd` 默认取自渲染时 broker 进程的真实路径，**复制到另一台机器做 stdio 桥时必须改成那台机器的实际路径**；HTTP 变体不需要本地安装。

**broker 地址来源与远端连接**（界面「broker 地址」）：

- **当前访问地址**：使用 `window.location.origin`。若经 `http://localhost:8848`、`http://127.0.0.1:8848` 打开，这个地址只在本机可用，复制给远端智能体会连接失败；界面会明确警告并引导改用局域网模式。显式选择它仍会按原样生成（本机/本地调试）。
- **局域网 / 自定义地址（输入留空 = 自动使用当前设备 IP）**：留空或只填空格时，前端使用模板目录 `GET /api/v1/mcp/templates` 返回的 `network.lan.url`，即 broker 按**实际监听端口 + 当前设备网卡**探测到的局域网基地址（如 `http://192.168.1.33:8848`）；HTTP 模板的 `url` 为 `${lan.url}/mcp`。探测优先实体网卡的私有 IPv4，虚拟网卡/VPN/代理网段靠后；监听具体非回环地址时使用该绑定地址；**不依赖浏览器访问时的 Host**，所以经回环打开也能得到远端可达的设备 IP。输入框的 placeholder 直接显示自动地址（`留空自动使用 http://…`）；合法地址时不再额外占一行提示（保证复制工具栏在 900px 高度内无需滚动即可点击），仅局域网不可用或手填格式非法时显示错误/指引提示。
- **回环页面自动兜底**：当控制台经 `localhost/127.0.0.1` 打开且 `network.lan.available=true` 时，模板默认自动切到「局域网 / 自定义地址」且输入留空，直接生成设备 IP 的配置，避免用户忘记改地址导致远端失败。手动点过地址来源后不再覆盖。
- **手填地址优先**：在局域网/自定义模式填了非空 origin 时使用手填值（归一化为 origin）；格式非法（带路径/查询/非 http(s) 等）会即时提示、清空模板并禁用复制，**不会静默回退到自动地址或回环地址**。清空输入则恢复自动设备 IP。
- **仅监听回环或探测失败**：`--bind 127.0.0.1` 等回环监听时 `network.lan.available=false`，`url=null` 且带原因（如「仅监听本机地址…可用 --bind 0.0.0.0 启动」）；无可探测 IPv4 时为「未检测到可用的局域网 IPv4 地址」。此时选局域网/自定义且留空会明确报错并提示 `--bind 0.0.0.0` 或手填可达地址（例如反代/端口转发），不会猜测错误 IP。远端接入前请确认 broker 以 `--bind 0.0.0.0`（或具体局域网网卡地址）启动，并放行防火墙端口。

**默认传输方式（远端/Linux 无需本机路径）**：`generic`、`claude-code`、`codex`、`cursor` 支持 Streamable HTTP，模板**默认选中 HTTP**；生成的配置只有 URL（`http://<当前设备IP>:<端口>/mcp`）与 `Authorization: Bearer <token>`（Codex 用 `bearer_token_env_var` 环境变量），**不会出现 Node 路径、Windows `E:\...`/`C:\Program Files\...` 路径或 `command`**，因此远端 Linux/macOS 客户端可直接连接。只有明确需要本机 stdio 桥（客户端与 broker 同机且能访问同一 Node 与 cli_server 路径）时才点「stdio 桥接」；`dsh` 与 `claude-desktop` 仅确认支持 stdio，选它们时会自动切到 stdio 并提示路径限制。用户手动点选过传输方式后，切换目标客户端不会覆盖其选择；未手选时从仅 stdio 的目标切回支持 HTTP 的目标会恢复默认 HTTP。

### DeepSeek Harness（DSH）

模板/手工片段追加到 `~/.dsh/profiles/<profile>/cordis.patch.yml` 的 `insert` 列表（保留现有 id 与注释），重载 profile 后生效：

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
          - "<项目目录>/dist/index.js"
          - "mcp"
          - "--url"
          - "http://<broker-host>:8848"
          - "--token"
          - "<YOUR_TTYHUB_TOKEN>"
        cwd: "<项目目录>"
        failOnStartupError: false
# ttyhub-mcp: end
```

- DSH 的 `@deepseek-ai/dsh-mcp-client` 当前只按 stdio 配置使用；若 DSH 不在 broker 机器上运行，stdio 桥所在机器仍需 Node 与 cli_server 代码/发布包，需把 `command`/入口路径/`cwd` 改成该机实际路径，并确保 `--url` 指向可达的 broker。要完全免本机安装请改用下面支持 HTTP 的客户端。
- `serverName` 为 `ttyhub` 时工具前缀是 `mcp__ttyhub__<tool>`；若在模板中改成其他 serverName，工具前缀随之变化。旧版只有 `--ensure-server` 的配置仍可用；`--ensure-server` 使用本机默认配置/端口/token，跨机或自定义 token 时请像上面一样显式给 `--url/--token` 并先启动 broker。

### Claude Desktop（stdio）

把下面 JSON 合并进 `claude_desktop_config.json`（不存在则创建；路径见上表），重启 Claude Desktop：

```json
{
  "mcpServers": {
    "ttyhub": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "<项目目录>/dist/index.js",
        "mcp",
        "--url",
        "http://<broker-host>:8848",
        "--token",
        "<YOUR_TTYHUB_TOKEN>"
      ]
    }
  }
}
```

Claude Desktop 该配置文件只提供 stdio 形式；远程场景由其所在机器执行 stdio 桥（需 Node 与 cli_server），或改用支持 Streamable HTTP 的客户端。

### Claude Code（stdio / HTTP）

项目根 `.mcp.json`（或用户级 `~/.claude.json` 的 `mcpServers`）：

```json
{
  "mcpServers": {
    "ttyhub": {
      "type": "http",
      "url": "http://<broker-host>:8848/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TTYHUB_TOKEN>"
      }
    }
  }
}
```

也可用 CLI：`claude mcp add --transport http ttyhub http://<broker-host>:8848/mcp --header "Authorization: Bearer <token>"`。本机 stdio 则把 `type`/`url`/`headers` 换成 `"type":"stdio","command":"<node>","args":["<项目目录>/dist/index.js","mcp","--url","http://<broker-host>:8848","--token","<token>"]`（模板自动生成）。

**远端 Claude Code（含 Linux 机器）**：模板默认已选 Streamable HTTP，直接把上面的 `type:"http"` 条目放进远端 `~/.claude.json` 的 `mcpServers`（或项目 `.mcp.json`）即可，无需 Node、cli_server 或任何 Windows 路径；若文件里已有 `mcpServers.ttyhub`，用新的 HTTP 条目整段替换旧的 `command`/`args` 条目。常见失败排查：

- **配置里是 `C:\Program Files\nodejs\node.exe` / `E:\...\dist\index.js`**：这是 stdio 模板，只能在能访问这些 Windows 路径的机器上运行；Linux 远端必须改用 HTTP 模板（`"type":"http"` + `url` + `headers`）。
- **根地址 `http://<broker-IP>:8848` 返回 200 只说明 Web 页面可达**，MCP 端点固定是 `http://<broker-IP>:8848/mcp`，REST 健康检查是 `/api/v1/health`；不要填 Web 根路径。
- **token 不一致 / 401 UNAUTHORIZED / 工具列表没有 ttyhub**：一个连接对应一个有效 token；创建或轮换连接时的一次性明文才与模板一致，旧消息文件里的另一个 token 可能已失效。用模板生成的含真实 token 配置（或把占位符替换为新 token）更新远端文件后重启/重载 Claude Code。HTTP `/mcp` 只接受 `Authorization: Bearer`，且 token 必须来自同一个 broker。

### Codex（TOML，stdio / HTTP）

`~/.codex/config.toml`（或 `$CODEX_HOME/config.toml`）追加：

```toml
# 方式一：Streamable HTTP（推荐远程；客户端机器无需 Node/cli_server）
[mcp_servers.ttyhub]
url = "http://<broker-host>:8848/mcp"
bearer_token_env_var = "TTYHUB_TOKEN"
```

然后在运行 codex 的环境设置 `TTYHUB_TOKEN`（Windows PowerShell：`$env:TTYHUB_TOKEN = "<token>"`；bash：`export TTYHUB_TOKEN=<token>`）。**不要把真实 token 写进 TOML 主串**；面板识别的 Codex HTTP 模板会把值放在单独的 `env` 展示区并提供 PowerShell/Bash 复制按钮。

```toml
# 方式二：本机 stdio（需 Node 与 cli_server；模板会自动填真实路径）
[mcp_servers.ttyhub]
command = "C:\\Program Files\\nodejs\\node.exe"
args = ["<项目目录>/dist/index.js", "mcp", "--url", "http://<broker-host>:8848", "--token", "<YOUR_TTYHUB_TOKEN>"]
```

### Cursor（stdio / HTTP）

项目 `.cursor/mcp.json` 或用户级 `~/.cursor/mcp.json`：

```json
{
  "mcpServers": {
    "ttyhub": {
      "url": "http://<broker-host>:8848/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TTYHUB_TOKEN>"
      }
    }
  }
}
```

stdio 则用 `"command"` + `"args"`（与 Claude Desktop 的 `mcpServers` 条目相同，不含 `type`）。

### 通用 JSON（stdio / HTTP）

任何接受 `mcpServers` 的客户端都可合并（HTTP 客户端字段名若是 `type`/`url`/`headers` 即可直接用）：

```json
{
  "mcpServers": {
    "ttyhub": {
      "type": "http",
      "url": "http://<broker-host>:8848/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TTYHUB_TOKEN>"
      }
    }
  }
}
```

> 模板里的 `<项目目录>` 等尖括号占位符在网页/API 生成的真实模板中会被替换为 broker 当前进程的绝对路径与所选 URL/token；本文档只展示格式，不提供可直接使用的凭据。不要把含真实 token 的配置提交到仓库、贴到公开渠道或放进共享文档。

## 在网页里管理连接与生成配置

侧栏「智能体接入」是面向多智能体的管理面板（详见 [网页控制台](web-console.md#智能体接入面板)）：

- **连接管理**（operator）：列表展示名称、`ag_…` id、客户端、角色、状态（有效/已吊销）、范围（selected 可展开 id）、配额与进行中会话数、最后使用/创建/更新/吊销时间；可新建、编辑（仅提交变化字段，不轮换 token）、轮换 token、吊销。勾选「显示已吊销」可查看保留的吊销记录。
- **创建后直接显示完整配置**：新建或轮换成功后，顶部面板会自动按该连接的客户端类型生成并直接展示可复制的完整配置（含真实 token；Codex HTTP 同时展示环境变量），一键「复制完整配置」即可；面板内的「复制给哪个智能体工具」下拉可切换为其他工具并立即重新生成对应格式配置。也可复制 PowerShell/Bash 环境变量设置，或点「我已保存，隐藏并清除」。面板关闭、隐藏、轮换、吊销、刷新后明文不再可见，服务端也无法恢复。创建表单的默认视图只需名称与客户端类型，角色/会话范围/配额收在「高级设置」中。
- **接入模板（高级选项）**：需要自定义 broker 地址（当前页面地址 / 局域网自定义 origin）、服务端名称或单会话（仅 stdio）时，可点创建结果里的「高级选项…」或切到「接入模板」；目标客户端与传输方式保持可见，其余可选参数折叠在高级选项内。显示文件位置、内容、说明、Codex HTTP 的 env 与复制按钮，支持占位符或一次性真实 token 两种模式。
- **审计日志**（operator）：按时间从新到旧查看，支持结果/角色/动作/actor/会话筛选、分页加载更早记录与展开详情。
- 非 operator 打开面板只有只读提示与占位符模板，不发送 `/agents`、`/audit` 请求；模板真实 token 请求会被服务端 `403` 拒绝。

旧的单会话「MCP 连接」弹窗（标签工具栏的 MCP 按钮）继续保留：它生成带 `--session <会话id>` 的 stdio 配置并可为该会话签发/调整专属 token；适合单会话快速接入，不提供 HTTP 模板与持久/范围/配额管理，且 `AgentConnection` 不能访问该接口。两套机制的 token 互不通用：不混填即可。

## 直接 HTTP 调用示例

不经过 MCP 也可以直接用 HTTP；下面示例为 bash 语法。每个带请求体的 POST/PATCH 都要带 `content-type: application/json`。各字段精确含义、响应结构、错误码与所有新接口（agents/whoami/audit/events/lease/templates）见 [HTTP 与 WebSocket API](http-api.md)。

```bash
TOKEN=<operator-token>
BASE=http://127.0.0.1:8848/api/v1

# 建串口会话（可选 dataBits / stopBits / parity / rtscts；?reuse=true 复用同端口会话）
curl -s -X POST "$BASE/sessions" -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"kind":"serial","path":"COM11","baudRate":115200}'

# 建一个受限的智能体连接（operator）；token 只在响应里出现一次
curl -s -X POST "$BASE/agents" -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"name":"builder-1","client":"codex","role":"agent","scope":"owned","limits":{"maxSessions":4}}'

# 用智能体自己的 token 确认身份
curl -s "$BASE/whoami" -H "authorization: Bearer <agent-token>"

# 最近行 / 增量读
curl -s -X POST "$BASE/sessions/<id>/read" -H "authorization: Bearer <agent-token>" -H "content-type: application/json" \
  -d '{"tailLines":40,"stripAnsi":true}'
curl -s -X POST "$BASE/sessions/<id>/read" -H "authorization: Bearer <agent-token>" -H "content-type: application/json" \
  -d '{"cursor":0,"until":{"silence":800},"timeout":25000}'

# 写 + 等提示符（exclusive-lease 下 agent 需先 claim 租约）
curl -s -X POST "$BASE/sessions/<id>/lease/claim" -H "authorization: Bearer <agent-token>" -H "content-type: application/json" -d '{}'
curl -s -X POST "$BASE/sessions/<id>/write" -H "authorization: Bearer <agent-token>" -H "content-type: application/json" \
  -d '{"data":"ls -l","mode":"line","waitFor":{"prompt":true},"timeoutMs":10000}'
curl -s -X POST "$BASE/sessions/<id>/lease/release" -H "authorization: Bearer <agent-token>" -H "content-type: application/json" -d '{}'

# 长轮询事件（timeoutMs 上限 30000），把 next 作为下一次 since
curl -s "$BASE/events?since=0&timeoutMs=25000&kinds=session_created,lease_claimed" -H "authorization: Bearer <agent-token>"

# 审计分页（operator）
curl -s "$BASE/audit?limit=50&action=session.write" -H "authorization: Bearer $TOKEN"

# 历史日志 / 导出（受连接 scope 限制）
curl -s "$BASE/sessions/<id>/log?sinceSeq=0&grep=panic" -H "authorization: Bearer <agent-token>"
curl -s "$BASE/sessions/<id>/export" -H "authorization: Bearer <agent-token>" -o session.log
```

## AI 使用建议与限制

- **先查用法，不要凭记忆猜参数**：连接时 `initialize.instructions` 已给简版参数说明；遇到不确定的参数、默认值或协作流程时，主动调用 `get_usage({})`（全部工具速查）、`get_usage({tool:"<工具名>"})`（单工具完整参数/示例/注意事项）或 `get_usage({topic:"lease"|"events"|"writing"|...})`。`get_usage` 是本地工具，不访问 broker、不产生审计，可以放心在动笔前调用。
- **先确认身份与预算**：调用 `whoami` 看 `role/scope/limits`；`list_ports` 查串口占用；`list_sessions` 用 `next` 作初始 cursor、看 `writerPolicy`/`lease`/`state`。`AgentConnection` 超出 `maxSessions` 或 scope 外会话会返回明确错误码，不要循环重试同一请求。
- **记住新 id**：`create_session` 成功后立即保存返回的 `id`；不要假设 id 固定，也不要继续使用已 `closed` 的会话。
- **用游标续读**：每次记住响应 `cursor`；`more:true` 立即续读；`dropped` 非空表示内存 ring 已淘汰该段。刚接手时用 `tailLines` 看最近 N 行，再用返回的 `cursor` 增量读新输出。完整历史用 `read_log`/`GET /log`。
- **一次写入拿结果**：本地终端用 `waitPrompt`；提示符识别不到或串口场景用 `pattern`（让命令输出结束标记）或先写再用 `read_session` 等静默。超时（`timedOut:true`）已收到的输出仍在 `chunks` 里，不要从头重读。
- **独占与复用**：串口同一时刻只能有一个会话持有；需要复用已有会话传 `reuse:true`。多个智能体写同一终端时，给会话设 `writerPolicy:"exclusive-lease"`，写入前 `lease_session claim`、必要时 `renew`、完成 `release`；长等待由服务端自动续租，但请求结束后不会替你释放。`human-only` 只允许 operator 角色写入；operator 角色始终豁免写策略，能穿插输出或 force 释放租约，需要硬隔离时不要把 operator 角色发给不受信智能体。
- **多智能体隔离**：给每个智能体单独 `AgentConnection`（通常 `scope:"owned"` 或 `selected`、`role:"agent"`、合适的 `maxSessions`），不要共享 token；需要全局管理时才用 operator 角色连接。共享 token 会共享 owner 租约、配额与审计 actor。
- **HTTP 会话生命周期**：`Mcp-Session-Id` 只在当前 broker 进程有效。重启后重新 `initialize`；收到 `404 Session not found` 重新初始化；`401` 检查 token 是否被吊销/轮换。关闭客户端不需要手动 DELETE（空闲超过 10 分钟自动回收），若要立即释放协议层会话可发 `DELETE /mcp`。
- **已知限制**：`/mcp` 无 TLS/OAuth/CORS，明文仅适合可信局域网；HTTP MCP 会话、事件缓冲、租约、会话本身不跨重启恢复，`AgentConnection` 与审计持久化；DSH 与 Claude Desktop 模板仅 stdio（其桥需要本机 Node/cli_server），Claude Code/Codex/Cursor/generic 有 HTTP 变体；Codex HTTP 通过环境变量提供 bearer；`writerPolicy` 只约束写入/信号，不限制改名/重配/关闭；观测/调试接口见 [排错](troubleshooting.md)。其余限制（历史 `/log`/`/export` 按 UTF-8 解码、日志与审计不自动轮转等）见 [配置、数据与限制](configuration.md#已知限制)。
