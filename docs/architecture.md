# 架构与核心概念

> [文档索引](README.md) · [项目简介](../README.md) · [HTTP 与 WebSocket API](http-api.md) · [配置、数据与限制](configuration.md)

本文描述**当前实现**如何组织与工作。字段级的接口说明见 [HTTP 与 WebSocket API](http-api.md)。

## 分层总览

```
内嵌引擎 CLI (commander)  桌面渲染器 (xterm.js + agents 面板)  MCP stdio 桥 (ttyhub mcp)
   serve / HTTP                 HTTP + WS                         HTTP (ApiClient，15 工具，get_usage 为纯本地)
        \                         |                                    /
         +---------- HTTP / WebSocket (Fastify) -----------+          /
                                    |                              /
                        /api/v1 路由组 + /ws + /mcp（Streamable HTTP）
                                    |
       Auth(静态/会话专属/AgentConnection)   AgentConnectionStore   AuditLog
       （Bearer/cookie/CSRF，实时角色/scope）  （agents.json 原子写）  （audit.jsonl 追加）
                                    |
       EventHub（1000 事件+长轮询） LeaseManager（TTL/续租）  policy（scope/写门禁）
                                    |
       DefaultSessionService     SessionRegistry      LockManager（按会话写入串行）
       （建连、重配、导出、事件）  （会话表、设备占用、   LineGuard（半行保护）
                                    ownerOf 历史）
                                    |
                   +----------------+----------------+
                   |                                 |
                Session                           Session
         RingBuffer（含淘汰统计）· StreamingDecoder   LineGuard · 订阅者集合
                   |
       SerialAdapter (serialport)        ShellAdapter (node-pty)
                   |                                 |
            串口 / 设备节点                    真实终端进程 (PTY)
                   |
               Journal（磁盘 journal.jsonl，所有 chunk）

/mcp 内嵌工具不直接调用 SessionRegistry：经 RestInvoker（根 Fastify app.inject，携带调用者 Bearer）
回到同一套 /api/v1 路由，因此权限/scope/配额/写策略/租约/事件/审计只实现一次。
```

设计原则：**Session 与 HTTP 解耦**，只暴露数据与订阅；设备由唯一拥有者进程打开，其余客户端都是订阅者。服务进程本身是唯一的 owner，客户端断开不影响会话。

### 源码结构

| 路径 | 职责 |
| --- | --- |
| `src/index.ts` | 内嵌引擎与 MCP 桥入口（commander）：桌面端内部调用 serve，其余命令供兼容测试与内部工具使用，不提供外部 CLI 发行入口 |
| `src/config.ts` | 配置类型、默认值、与磁盘的加载/保存、token 生成 |
| `src/core/ring.ts` | `RingBuffer`：内存环形缓冲与游标读取 |
| `src/core/decoder.ts` | `StreamingDecoder`（UTF-8 / GBK / binary 与 `stripAnsi`）、`MatchWindow`（尾部 4 KB 匹配窗） |
| `src/core/session.ts` | `Session`：seq 分配、解码、订阅、ring 读取 |
| `src/core/registry.ts` | `SessionRegistry`：配额、设备独占映射、会话 id |
| `src/core/locks.ts` | `LockManager`（写入串行链；旧 `acquireLease` 预留 API 保留）与 `LineGuard`（半行保护） |
| `src/core/leases.ts` | `LeaseManager`：显式会话租约 claim/renew/release/status、过期惰性判定、`requireHolder` 写门禁、`extendIfOwner`/`withRenewal` 自动续租、`remove` |
| `src/core/journal.ts` | `Journal`：jsonl 落盘、查询、流式导出；`SessionMetaStore`（预留） |
| `src/core/prompt.ts` | 行尾提示符检测 |
| `src/core/ports.ts` | 串口枚举与展示视图（busy / sessionId） |
| `src/core/shells.ts` | 终端预设解析与可用性 |
| `src/adapters/serial.ts` | `SerialAdapter`：打开串口、写入、错误映射、断开自动重连 |
| `src/adapters/shell.ts` | `ShellAdapter`：PTY 启动、写入、resize、关闭等待 |
| `src/server/app.ts` | 组装 Fastify、桌面渲染器静态资源、路由、错误处理与 CSRF 兜底；解析 `agents.json`/`audit.jsonl` 路径；构造 Auth/EventHub/LeaseManager/AuditLog；`invokeRest` 内部 inject；注册 `/mcp` |
| `src/server/auth.ts` | `Auth`：静态/会话专属/`AgentConnection` 解析为 `Identity`（actor/role/scope/limits）、Bearer-only `authenticateBearer`（供 `/mcp`）、CSRF；每请求缓存一次 |
| `src/server/agents.ts` | `AgentConnectionStore`：持久化 `agents.json`（只存 tokenHash）、校验、原子写、轮换/吊销、`onInvalidate`、`resolveToken`、`touch(lastUsedAt)`、`agentView/activeSessions` 统计 |
| `src/server/audit.ts` | `AuditLog`（异步批量追加 JSONL、按大小轮转保留 `.1`、纯内存、递归脱敏、坏行容忍、跨 `.1`/当前文件从新到旧分页）+ `registerAuditHooks`（onSend 捕获响应状态/错误码、按路由映射动作并补记 `mcp.tool_call`，响应发出前 flush） |
| `src/server/events.ts` | `EventHub`：7 类事件的单调 id 信封、1000 条 FIFO、独立等待者、`wait` 的 `since/next/dropped/timedOut` 算法 |
| `src/server/policy.ts` | `canSeeSession`/`assertSessionVisible`/`assertCanDeleteSession`/`assertWriteAllowed`/`effectiveWriterPolicy`/`liveSessionCountForConnection`/`createdByFieldsFor` |
| `src/server/service.ts` | `DefaultSessionService`：会话的实际建立与生命周期操作；可选 EventHub 发 `session_created`/`session_state`/`session_closed`；`emitsSessionEvents` 标记供假服务路由兜底 |
| `src/server/ws.ts` | WebSocket 订阅、快照、输入与 resize |
| `src/server/routes/*.ts` | sessions / read / write / log / ports / fs / settings，以及 agents / audit / events / leases / templates |
| `src/cli/client.ts`、`src/cli/attach.ts` | HTTP 客户端与本地终端 attach |
| `src/mcp/tools.ts`、`src/mcp/server.ts`、`src/mcp/usage.ts` | 15 个工具的定义/调度与简版 `MCP_INSTRUCTIONS`；`usage.ts` 渲染 `get_usage` 的速查、单工具参数/示例与 8 个主题说明（纯本地，无 REST/审计）；`createMcpServer`；stdio 入口 |
| `src/mcp/http.ts`、`src/mcp/local-api.ts` | `/mcp` 有状态 Streamable HTTP（SDK transport，仅 Bearer、凭据哈希绑定、失效即关会话）；`RestInvoker`/本地 ApiClient 复用 REST |
| `src/mcp/templates.ts` | 纯函数 `renderClientTemplates`、6 targets/适用 transport/格式/位置、占位符/真实 token |
| `web/` | 控制台源码（`main.ts`、`agents.ts` 智能体接入面板、`settings.ts`、`style.css`、`index.html`），vite 构建到 `public/` |
| `test/` | vitest 测试（既有路由/ring/journal/解码/适配器/MCP/WS + agents/audit/events/leases/policy/tail/mcp-http/stdio/templates 等） |
| `scripts/` | `run.ps1` 一键脚本、`e2e-check.mjs`、`mcp-probe.mjs` 冒烟脚本 |

## 会话与数据模型

### Session

- 会话由 `SessionRegistry` 创建并保存在内存，`kind` 为 `serial` 或 `shell`，带 `name`、`params`（创建参数）、`createdBy`（`operator` / `agent`）。
- **串口独占**：注册表用 `deviceKey = "serial:<path>"` 维护占用映射。同一 `path` 第二次创建时抛 `SESSION_EXISTS`（附已有会话 id）；串口重配到新端口时用 `rebindDevice` 把旧映射解绑、新端口绑定。终端会话不参与设备独占，同一 shell 预设可以开多个。
- **配额**：创建前检查会话数 `< maxSessions`，并按 `(当前会话数 + 1) × ringBytes <= ringBytesTotal` 估算内存预算，超出抛 `QUOTA_EXCEEDED`。
- 生命周期：创建时 `state = "starting"`；适配器成功打开/启动后由服务层置为 `running`；创建失败会把会话从注册表移除。关闭/终端进程退出为 `closed`；串口手动重连或重配失败等为 `failed`。

### Chunk、seq 与方向

- 每个会话的 `seq` 从 1 开始单调递增，分配给每一次数据追加（`out`、`in`、`sys` 都占一个 seq）。
- chunk 的内部结构：`{ seq, ts, dir, source, data(原始字节), text(派生文本), binary? }`。写入 ring 时同时通知所有订阅者。
- `dir`：
  - `out`：设备返回的数据（`source: "device"`）或 PTY 进程输出（`source: "process"`）；
  - `in`：写入会话的字节（`human` / `agent`），包括 signal 写入的字节；
  - `sys`：系统事件，数据是 `{"event":"...","detail":...}` 的 JSON 文本（`source: "system"`）。串口适配器发 `connected` / `disconnected` / `reconnecting`；终端适配器发 `started` / `exited`；服务层发 `reconnect` / `reconfigure`。
- **解码一次，读取时不再解码**：`Session.appendOut` 在追加时用会话的解码器处理字节得到 `text` 与 `binary`；`in`/`sys` 直接用 UTF-8 解码。`binary` 的判定是“解码结果含 U+FFFD 的启发式”，原始字节始终保留在 `data` 中，读接口在 `binary: true` 时附带 base64 `data`。
- 会话解码器在创建或 `--restore` 时按 `params.encoding` / `defaults.encoding` 选择 UTF-8、GBK 或 binary；`Session.appendOut` 用该流式解码器得到派生文本与 `binary` 标记，历史 `/log` 与 `/export` 仍按 UTF-8 解码原始字节。

## Ring 与游标

- `RingBuffer` 按字节上限保存最近的 chunk（默认 8 MB/会话）。`push` 后超过上限就从头淘汰最旧的 chunk，但**至少保留最新的一个 chunk**（即使单块就超过容量）。
- `headSeq` 是仍留在 ring 中的最早 seq；`lastSeq` 是已分配的最大 seq；`next = lastSeq + 1` 是下一条将分配的 seq，也是 `GET /sessions` 返回的 `next`。
- 读取 `read(cursor, maxBytes)`：游标表示“已消费到 seq = cursor”，从 `cursor + 1` 开始。若该位置早于 `headSeq`，说明中间有 chunk 已被淘汰，返回 `dropped: { from, to }`（半开区间 `[from, to)`），并从 `to`/`headSeq` 开始返回仍可用的数据。响应中的 `cursor` 推进到最后返回的 chunk。
- 容量截断：`maxBytes` 用尽而后续还有数据时返回 `more: true`。API 读取走 `split: false`——**不把 chunk 切两半**：首个 chunk 本身超过 `maxBytes` 也整块返回，避免切坏多字节字符；这之后还有数据才标记 `more`。
- `RingBuffer.read` 还支持 `"seq.offset"` 形式的分片游标（底层的通用能力），HTTP 读取接口实际只消费整块，返回的游标是整数 seq。
- **每个客户端各自维护游标**：ring 是只读共享的，A 读走数据不影响 B；每个人用自己上次的 `cursor` 续读就不重不漏。
- ring 完全是内存态，只在当前 broker 进程生命周期内有效；重启后清空、seq 从 1 重新计数。容量有限，长期保留靠 journal。

## 条件等待

`waitFor`（`read` 与 `write` 共用）的决策顺序：

1. 先同步读取 `cursor` 之后已有数据。其中只要存在 `dir: "out"` 的 chunk 就立即返回，并对已有 `out` 计算 `pattern` / `bytes` / `prompt` 匹配（不等待 `silence`；`matched` 可为 `null`）。
2. 没有已有 `out` 且 `until.idle` 为真：立即返回已有数据，`matched.kind = "idle"`。
3. 否则订阅会话的新 chunk，只看 `out` 方向：`pattern` 在去除 ANSI 后的文本尾部约 4 KB 滑动窗口 `MatchWindow` 上匹配（跨 chunk 拼接）；`bytes` 累计新 `out` 的原始字节数；`prompt` 用 `detectPrompt` 检查行尾；`silence` 在最后一个 `out` 到达后重新计时（进入等待时也启动初始计时，所以一直没有新数据时静默 N ms 后同样返回）。命中第一个条件立即结算并读取最终数据；硬超时 `timeout` 到达时返回 `timedOut: true, matched: null`。

响应总是包含最终从 ring 读出的数据（`chunks` 可能同时包含等待期间到达的 `in`/`sys`）。`timeout` 与 `maxBytes` 在服务端分别封顶 120000 ms 与 4 MiB。`stripAnsi` 只作用于返回的 `text`，不影响 ring 存储、seq 与匹配输入。

## Journal 持久化

- 每个会话创建时都会在 `<dataDir>/sessions/<sessionId>/journal.jsonl` 建 journal，并订阅该会话的**全部** chunk（`out` / `in` / `sys`），每行一个 JSON：`{seq, ts, dir, source, data(base64)}`。原始字节是唯一真实数据，文本是派生视图。
- `append` 不同步写盘：先进内存缓冲；累计达到 64 KB 立即异步 flush，否则由一个最多 50 ms 的定时器触发。`query`、`outText`、`close` 前都会先 flush。
- `GET /sessions/:id/log` 直接读磁盘文件（所以会话删除后、重启后仍可查历史），按 `sinceSeq`、`limit`、`grep`（UTF-8 文本子串）过滤；`GET /sessions/:id/export` 用 `Readable.from(journal.outText())` 流式吐出所有 `out` 的 UTF-8 文本，不把整个文件读进内存。
- 会话销毁时 `close()` 会 flush 并关闭 journal，但**不删除文件**；单个当前文件超过 `limits.journalMaxBytes`（默认 50 MiB，`0` 关闭）时轮转为 `.1`，只保留 1 份备份，`query`/`outText`/`readTail` 顺序覆盖 `.1` 与当前文件；没有按时间过期清理。
- **会话元数据与恢复**：`SessionMetaStore`（`<dataDir>/sessions.json`，临时文件 + rename 原子写）已接入 `DefaultSessionService`：会话创建、改名/重配、`writerPolicy`/状态变化与删除时持续落盘；优雅退出时 flush journal 与元数据。`serve --restore`（桌面端内嵌引擎默认启用）启动时按元数据恢复非 `closed`/未删除会话：同 id 重建、`Journal.readTail()` 回放最近 `ringBytes` 历史到 ring 并续接 `max(meta.lastSeq, journal.lastSeq)`，串口重新打开、本地终端启动新 PTY，失败置 `failed` 保留历史；`Session.restoreHistory()` 载入历史并接续流式解码器状态。
- 默认（不带 `--restore`）重启仍保持原有契约：会话列表为空、`seq` 从 1 重新计数、journal 文件保留供 `/log` 查询。

## 写入并发与输入保护

- **串行写入**：`LockManager.withWriteLock(sessionId, fn)` 为每个会话维护一条 Promise 链，同一会话的写入按到达顺序排队执行，不同会话互不阻塞。新的显式租约在 `LeaseManager` 中，写路由在取写锁/写字节前先过 `assertWriteAllowed`，并在整个写入+等待期间用 `withRenewal` 为自己活跃持有的租约每 1000 ms 续租。旧的 `LockManager.acquireLease` 仅保留兼容 API，不参与新写链路。
- **半行保护（LineGuard）**：目的是避免人的未完成输入和 AI 的整行命令拼在一起。人类通过 WebSocket 每输入一个字节（`input` 消息），服务层标记 `lineGuard` 为“打开、来源 human”。之后若 AI（`agent` 角色）以 `mode: "line"` 写入，`beforeWrite` 发现半行仍未结束就返回一个回车字节，`write` 把它拼在正文前，于是人的半行先被提交、AI 的整行另起一行。`raw` 模式永不补；`agent` 写入完成后状态置回关闭。
- 这是启发式保护，不理解 shell 行编辑或光标移动；若人类在远端用方向键编辑历史行，保护只保证先发一个回车。
- 写入内容（加上可能的收尾回车和 `line` 模式的行结束符）作为 `in` chunk 记入 ring/journal，再交给适配器写入设备或 PTY。

## 适配器

### SerialAdapter（serialport）

- 打开参数：`path`、`baudRate`（服务层默认 115200）、`dataBits`（默认 8）、`stopBits`（默认 1）、`parity`（默认 none）、`rtscts`（默认 false）。
- 错误映射：`EACCES` / `EBUSY` / `EPERM` / 消息含 `access denied` / `cannot open` → `PORT_BUSY`（409）；`ENOENT` / 消息含 `file not found` / `no such file` / `not found` → `PORT_NOT_FOUND`（404）；其它打开错误也归为 `PORT_BUSY`，`detail.cause` 带原始错误码。
- **自动重连**：非主动关闭的情况下，端口触发 `error` 或 `close` 事件 → 发 `sys disconnected`，置空端口引用并安排重连定时器；退避 `200 ms × 2^尝试次数`，上限取 `serial.reconnect.maxDelayMs`（默认 5000 ms），发 `sys reconnecting {delayMs, attempt}`；定时器到点尝试 `open()`，失败继续安排下一次；成功重置尝试计数并记录 `sys connected`。`serial.reconnect.enabled=false` 时不重连并通知会话置 `failed`。主动 `close()` 会置 `closed` 标志并取消定时器。
- 自动重连通过适配器 `onLinkState` 回调更新会话 `state`（`reconnecting` → `running`；重连关闭时 `failed`）并广播 `session_state`；手动重连（`POST /reconnect`）与串口重配同样由服务层设置状态。
- 端口未打开时 `write` 抛 `BAD_REQUEST`（`serial port is not open`）。

### ShellAdapter（node-pty）

- `start()` 用 `node-pty` 启动真实终端进程：`name: "xterm-256color"`、传入的 `cols/rows`（默认 120/30）、`cwd`（未指定或为空时由服务层落回默认工作目录：`workspace.defaultDir` / `TTYHUB_WORKDIR`，默认 `<项目根>/tmp_cli`）、继承 `process.env`。预设与参数由 `resolveShell` 解析：`shell` 可以是预设名、PATH 中的可执行文件名或可执行文件绝对路径；最终命令行是预设参数 + 用户 `args`。
- 进程输出：`onData` 把 node-pty 给出的 UTF-8 字符串转成字节后作为 `out`（`source: "process"`）；启动成功记录 `sys started {shell, pid}`；进程退出时 `onExit` 把会话状态置为 `closed` 并记录 `sys exited {exitCode}`。回调只认当前这次启动的进程，旧进程迟到的 data/exit 不会写进新会话。
- `write` 把字节按 UTF-8 转成字符串写给 PTY；进程不存在或已关闭时静默忽略（`in` 仍会被服务层记入会话）。`resize` 调用 PTY resize，仅对终端有效。
- `close()` 先 `kill` 当前 PTY 再等待其退出事件，最多等 `SHELL_CLOSE_TIMEOUT_MS = 2000 ms`；超时则摘除引用，使旧进程此后的回调被身份校验拦掉。重复调用共享同一次关闭。用于删除会话与终端重配/重启。

### 服务层动作

| 方法 | 行为 |
| --- | --- |
| `create` | 建会话、挂 journal 订阅、按类型构造并打开适配器；成功置 `running`，失败从注册表移除并抛错 |
| `write` | 追加 `in` chunk，再写串口或 PTY |
| `signal` | `int` 写 `0x03`、`break` 写 `0x00`，以 `agent` 来源记入 `in` |
| `resize` | 转发给 ShellAdapter（串口忽略） |
| `reconfigure` | 改名/改连接参数，见下 |
| `reconnect` | 串口关闭并按原参数重开，失败 `failed`；终端仅记录 `sys reconnect` 事件，不重启进程 |
| `exportStream` | 返回当前会话 journal 的 `outText()` 流（没有 journal 时 `null`） |
| `close` | flush 并关闭 journal、关闭适配器（串口释放 / PTY kill）、`session.close()`、从注册表移除 |

**串口重配**（PATCH 带 `path`/`baudRate`/`dataBits`/`stopBits`/`parity`/`rtscts` 任一）：合并出新参数 → 先检查新设备键未被其他会话占用 → 记 `sys reconfigure` → `reconnecting` → 关旧适配器 → 新参数打开。成功则更新 `params`、重绑设备占用、回 `running`；失败则**保留原参数**并重建适配器按原参数尝试重开原端口（成功回 `running`，失败 `failed`），同时把原始错误抛给调用方。判断是否重开只看 PATCH 是否出现上述串口连接字段，不看值是否变化。

**终端重配**（PATCH 带 `shell`/`cwd`/`args` 任一）：记 `sys reconfigure` → `close()` 旧 PTY（最多等 2 秒退出）→ 用新配置 `start()`。成功更新 `params` 回 `running`；失败置 `failed` 并抛错，没有旧进程回退。正在执行的命令会在旧 PTY 被关闭时结束。

## HTTP 与鉴权层

- `buildApp` 注册 cookie、静态资源（`<启动 cwd>/public`）、`/api/v1` 前缀的各组路由，以及 `/ws` WebSocket 插件；统一错误处理器把 `AppError` 映射为 `{code, message, detail}` 与对应 HTTP 状态。非 `AppError` 用 `err.statusCode ?? 500` 并标 `INTERNAL`。
- `Auth`：请求带 `Authorization` 时只按 Bearer 解析（不回落 cookie），否则看 `ttyhub_session` cookie。Bearer 顺序为静态角色 token（常量时间摘要比较）→ 会话专属 token → `AgentConnection` token（sha256 查表、吊销态抛 `AGENT_REVOKED`、active 时 `touch(lastUsedAt)`）。解析结果统一为 `Identity{role,via,actor,credentialKind,connectionId,connectionName,client,scope,sessionIds,limits}`；`/login` 与 WS 只调用 legacy 解析（静态+会话专属），`/mcp` 只调用 `authenticateBearer`。每个 Fastify 请求用 `WeakMap` 缓存一次身份，避免重复 touch/查表。`requireRead` 要求有效身份；`requireWrite` 拒绝 viewer；`requireOperator` 用于 agents 管理、audit、settings PATCH、旧 MCP 权限配置。CSRF：`assertCsrf` 只对 cookie 身份且非 GET/HEAD/OPTIONS 生效，校验 `X-CSRF-Token` 与 cookie `ttyhub_csrf` 一致，以及 `Origin`（若存在）的 host 等于 `Host`；全局 `onRequest` 对所有 `/api/v1/*`（除 health/login）兜底。
- `/fs/dirs` 与其他写接口一样用 `requireWrite`（所以 viewer 403），虽然它是 GET 且路由不单独校验 CSRF。
- WebSocket `/ws/sessions/:id`：cookie 优先；否则只对非浏览器 UA 接受 `?token=`（仅静态/会话专属）。连接后立即发 `init`，`snapshot()` 取 ring 尾部最多 8 KB 并只拼接 `out` 字节（`sys`/`in` 不回放给终端）；之后把 `seq > lastSeq` 的新 chunk 以 base64 推给客户端。`input` 在非 viewer 时先过 `assertWriteAllowed`（human-only/exclusive-lease 对 agent 角色同样生效），再在 `withRenewal` 内经 `service.write` 写入；被拒回 `error`、不写字节、不改半行保护；成功回 `ack`。

## 多智能体协作子系统

### 身份与治理（`agents.ts` / `auth.ts` / `routes/agents.ts` / `routes/audit.ts`）

- `AgentConnectionStore` 内存 `Map<id, AgentConnection>` + `Map<tokenHash,id>`，持久化 `agents.json`（`version:1`）。每次 create/update/rotate/revoke 先构造候选快照 → 同目录临时文件写入 → rename 原子替换，成功后才换内存；失败抛错不改内存。`load()` 严格验证记录结构/枚举/时间/tokenHash，损坏即启动失败；`touch()` 更新 `lastUsedAt`，首次立即持久化，之后同一连接 30 秒内的认证合并写盘，持久化失败忽略。`newToken` 生成 `ttyhub_ag_`+32 字节 base64url 并避开保留的静态 token 哈希与已有哈希。
- `AgentConnectionStore.onInvalidate(connectionId, reason)` 同步通知监听器（异常隔离）；`registerMcpHttp` 用它立即关闭该连接全部 HTTP MCP 会话。`revoke` 幂等并保留记录；`rotateToken` 重建哈希索引。
- `buildApp` 解析 `agents.json`/`audit.jsonl` 路径：显式 `AppDeps.agentsFile/auditFile` 优先，`null` 纯内存；否则若给定 `configFile` 放其同目录；再否则纯内存（测试默认）。真实 `serve` 总传 `configFile`。
- `AuditLog` 见下；`AuditRoute` 只读查询；`agents` 路由通过 `countActiveSessionsForConnection` 实时算 `activeSessions`，通过 `whoamiView` 输出身份能力。所有 `AppError` 新错误码与 HTTP 状态集中在 `core/errors.ts`。

### 作用域、所有权与配额（`policy.ts` / `routes/sessions.ts` / `core/registry.ts`）

- `Session` 新增 `createdAt/createdByActor/createdByConnectionId` 与 `lastActivityAt/lastOutputAt`；`SessionRegistry` 额外维护 `owners: Map<sessionId, connectionId|null>` 历史（`remove` 不擦除，重启清空）供 `ownerOf` 与 owned/selected 历史日志/事件判定。
- `canSeeSession(identity,id,registry)` 对 `scope=all` 放行；`owned` 要求活跃会话 `createdByConnectionId` 或历史 `ownerOf` 等于连接 id；`selected` 再加显式 `sessionIds`。所有活跃会话接口先 `registry.get`→不存在 404，再 `assertSessionVisible`→越界 403；`/log` 例外地允许非活跃 id，只按可见性通过/403。
- `assertCanDeleteSession`：operator 任意可见；agent 的 `AgentConnection` 要求 `createdByConnectionId` 匹配；静态/会话专属 agent 沿用 `createdBy==="agent"`。`createdByFieldsFor(identity)` 生成新会话所有权；`liveSessionCountForConnection` 统计 `starting/running/reconnecting`，路由在创建前先做每连接配额检查，再调用服务。
- 会话创建/删除事件由 `DefaultSessionService`（`emitsSessionEvents=true`）负责或由路由在假服务兜底；改名/重配/租约事件在路由显式发。

### 写策略与租约（`core/leases.ts` / `policy.ts` / `routes/leases.ts` / `routes/write.ts` / `ws.ts`）

- `LeaseManager` 以 `sessionId` 为键保存 `LeaseRecord{sessionId,owner,role,ttlMs,claimedAt,expiresAt}`；`activeAt` 在 `now >= expiresAt` 时惰性删除。`claim` 同 owner 只延长（`claimedAt` 不变），新租约/过期后认领发 `lease_claimed`；`renew` 无租约 `LEASE_NOT_HELD`、他人 `LEASE_HELD`；`release(force)` 返回 `{released, previousOwner}`；`requireHolder` 给门禁抛 `LEASE_REQUIRED`/`LEASE_HELD`；`extendIfOwner` 不复活已失效租约；`withRenewal` 仅当进入时自己是 owner 才启动 `setInterval(1000ms)`（`unref` 并 `finally clearInterval`），不自动释放。
- `assertWriteAllowed` 先拒绝 viewer，再按实时 `role==="operator"` 直接放行；agent 角色在 `human-only` 抛 `WRITER_POLICY_DENIED`，在 `exclusive-lease` 调 `requireHolder`，`shared` 放行。REST write/signal 与 WS input 全部调用同一函数，被拒无副作用。
- 租约路由注册在 `/sessions/:id/lease*`，状态查询读权限，claim/renew/release 写权限，release `force:true` 仅 operator；成功后发 `lease_claimed`/`lease_released`；DELETE 会话先清租约并发 `session_closed` reason，再关会话。

### 事件总线（`events.ts` / `routes/events.ts`）

- `EventHub.emit` 分配递增 `id`、冻结事件 `{id,type,ts,sessionId,actor,data}`，推入容量 1000 的 FIFO 并同步唤醒每个等待者的 `onEmit`。`wait` 在请求开始计算 `effectiveSince`（省略=当前 `lastId`，显式夹到 `lastId`）与一次性 `gap`；`collect` 按 `id>since`、`kinds`、`sessionId`、`canSee` 过滤缓冲；有候选立即按 limit 返回，否则 `timeoutMs=0` 立即空批次；否则登记 waiter、设置定时器（`unref`）与 AbortSignal，等匹配事件/超时/取消。`next` 规则见 [HTTP API](http-api.md#事件长轮询get-apiv1events)；`dropped` 只在请求开始存在淘汰缺口时附带。路由负责把 `req.raw` 的 `aborted`/连接 `close` 接到 AbortController，并移除监听。
- `Session.setState` 真实变化才通知 `onStateChange`；`DefaultSessionService` 监听到后发 `session_state`，`next==="closed"` 且首次时发 `session_closed`（`process_exit` 或进行中的 DELETE `deleted`）。主动关闭/重配旧 shell 时用 `intentionalShellClose` 抑制预期 `onExit`，避免把重配误报成进程退出。

### 审计（`audit.ts`）

- `AuditLog.record` 生成 UUID/ts、递归 `sanitizeAuditDetail`（敏感键名→`[REDACTED]`、`ttyhub_ag_…`→`[REDACTED_TOKEN]`），内存模式推数组，文件模式先入待写队列，由 50 ms 定时器/批量阈值触发异步 `flush()`（串行链，首次 mkdir，旧文件末尾非换行先补 `\n`；单文件超过 `limits.auditMaxBytes` 时先轮转为 `.1`；失败只记日志）。`query` 文件模式顺序读取 `.1`、当前文件、在途与待写批次并仅接受结构合法行，内存模式直接读数组；先定位 cursor（未知 400）、过滤、反转成从新到旧、切片并计算 `next`。
- `registerAuditHooks` 在根实例加 `onSend`：解析 `/api/v1/*` 的 JSON 响应拿状态/错误码并调用 `buildRouteInfo` 映射动作与白名单 detail，取缓存的 `identity` 写普通动作；若请求带合法 `x-ttyhub-mcp-tool` 且路径不在排除集合，再加一条 `mcp.tool_call`；最后等待 `audit.flush()` 把本请求记录异步落盘（不阻塞事件循环）。全部异常吞掉，审计不影响响应。模板、health/login、audit、whoami、events 普通轮询、日志/导出、旧 mcp、settings/ports/shells/fs 不产生普通动作。

### Streamable HTTP MCP（`mcp/http.ts` / `mcp/local-api.ts` / `mcp/tools.ts`）

- `registerMcpHttp` 在根实例注册 `/mcp` 的 POST/GET/DELETE。每个请求先 `auth.authenticateBearer(req.raw)`；失败按 401 + `WWW-Authenticate` 返回；随后用 `Mcp-Session-Id` 查 `sessions:Map<sid,Record>`（初始化时 `onsessioninitialized` 登记），校验 `tokenHash` 与 `connectionId` 双绑定。初始化无 session 头且 body 为 initialize：创建独立 `StreamableHTTPServerTransport({sessionIdGenerator: randomUUID, enableJsonResponse:true})` + `Server`（`createMcpServer(baseApi,{apiFor})`）并 `connect`，把 `raw.auth = {token,clientId,scopes,extra:{identity}}` 附给 SDK，SDK 将本次 `authInfo` 透传给工具 handler。后续请求重新认证、重新附当前 identity，再 `handleRequest`。
- `handleRequest` 通过 `reply.hijack()` 交给原始 Node `req.raw/reply.raw`；POST 传已解析 `req.body`，GET/DELETE 不传 body。转发不 await 长挂响应，错误时尝试 JSON-RPC `-32603` 并向 Fastify 标记已接管。初始化失败（未登记）会关闭临时 transport/server 防泄漏。
- `apiFor(toolName, extra)` 用本次 `extra.authInfo.token` 构造 `LocalApiClient`，重写 `send` 走 `RestInvoker`：app.ts 用根 `app.inject` 调 `/api/v1` + 调用者 Authorization + `x-ttyhub-mcp-tool`。所以每次工具调用都经过完整路由/鉴权/scope/配额/写策略/租约/事件/审计，与外部 REST 完全一致。
- 失效：`agents.onInvalidate` 遍历 `allRecords` 关闭匹配连接的所有 Record（删 map、`server.close`、`transport.close`）；DELETE 由 `onsessionclosed` 清登记并关 Server。`preClose` 在所有 transport 关闭后先行 `closeAll()`（避免未结束的 GET SSE 阻塞 Fastify `server.close()`），`onClose` 再幂等兜底。MCP 会话内存态、默认空闲 10 分钟回收、不持久化。

## 前端要点（web/main.ts）

- xterm.js + FitAddon，`scrollback: 5000`；每个打开的会话对应一个标签页。`init.snapshot` 与实时 `out` chunk 写入 xterm；不可见标签的输出先进入内存缓冲（单标签达到 512 KB 先交给 xterm，切回时一次性 flush），避免隐藏标签白白渲染。
- 手动「重新连接」先调 `POST /reconnect`；若本地 WebSocket 不是 OPEN，则重置终端并重新建立订阅以回放快照（避免重复显示）。订阅意外断开时页面自动按 500ms 起、上限 10 秒的指数退避重连，成功后清屏回放快照。串口重连由服务端重开端口，终端只重建订阅。
- **导出**用 `<a download>` 指向 `GET /sessions/:id/export?name=...`，在任意来源下可用。**实时保存**（`web/live-save.ts`）用 File System Access API：先 `GET /sessions/:id` 记录边界 `next`，分页（每页 5000）从 `/log` 补齐 `out` 历史写入文件并提交；之后保持**同一个写入流**，只把 WebSocket 中 `seq >= 边界` 的新 `out` 按约 200 ms/批写入绝对位置，保证历史与实时不重不漏。运行中按未提交字节阈值（已提交文件的 1/4，限制在 256 KiB～32 MiB）或时间间隔（至少 2 秒）滚动提交（`close` 后以 `keepExistingData` 重开流）；写入/提交失败时不中断，而是丢弃坏流、从上次提交的文件重建并重放未提交数据，连续失败达到上限才停止并提示。停止时会写完剩余缓冲并提交。早期实现每批都 `createWritable(keepExistingData)` + `close()`，会重复复制整个文件并在 Windows 上以 `InvalidStateError` 中断，不要回退到该做法。
- 串口设备下拉来自 `GET /ports`，弹窗打开期间每 2 秒轮询；串口表单同时提供数据位/停止位/校验/硬件流控，终端下拉末尾提供自定义可执行路径与启动参数；目录选择器来自 `GET /fs/dirs`，只在确认时把路径写回工作目录输入框；终端选区菜单挂在 `body` 顶层 `fixed` 定位，剪切只清本地选区；会话内搜索（`Ctrl+F` / 右键「搜索」）在桌面终端缓冲区内完成，不新增服务端接口。详见 [桌面端手册](desktop.md)。
- 会话列表把自定义名称与 xterm `onTitleChange` 接收的 OSC 0/2 标题分两行渲染；图标默认使用内联 SVG，桌面端按服务端 `SessionView.shell` 解析出的程序身份经 `desktop:terminal-icon` 读取本机真实图标，成功后替换 SVG，失败保持回退。
- **管理员终端隔离**：`elevated:true` 只允许本机 Windows 桌面端的 operator 静态凭据创建。普通权限 `dist/elevated-pipe-bridge.exe` 创建随机命名管道并代理父子进程流量；它对每个接入客户端调用 Windows `GetNamedPipeClientProcessId` 与 `TokenElevation`，未通过 UAC 的普通权限客户端会被断开，因此管道名无需作为命令行秘密。桥就绪后 PowerShell `Start-Process -Verb RunAs` 启动 `dist/elevated-shell-host.js`；宿主只接收一次启动配置并持有 ConPTY，broker 以换行 JSON + Base64 帧转发输入输出/调整/终止。启动配置只携带必要覆盖项，宿主会过滤 broker/Codex 与常见凭据环境变量。管道断开时宿主立即结束 PTY。政策层隐藏管理员会话于非静态 operator 身份（含 operator 角色 AgentConnection 与会话 MCP token）、强制 `human-only`、禁止 MCP；普通会话切换为管理员模式时立即撤销旧 MCP token。
- **智能体接入面板（`web/agents.ts` + `index.html`/`style.css`）**：独立 `<dialog id="agentsDialog">`，与旧 `main.ts` 会话逻辑解耦，通过 `AgentsPanelDeps` 注入 `getCsrf/getRole/getSessions/copyText/syncSelect/closeSelects`。面板状态机管理 `connections/templates/audit` 三个页签、表单/校验/错误映射、确认弹窗；新建/轮换后自动生成并直接展示当前客户端完整配置（含真实 token/env），角色/范围/配额与模板高级参数默认折叠；一次性明文 token 与模板真实 token 只保存在闭包内存，不进入 localStorage/sessionStorage/URL/console；关闭、隐藏、轮换、吊销、刷新即清除。`main.ts` 只新增挂载、空状态引导/详细用法窗口与增强下拉注册，原会话/设置/MCP 弹窗逻辑不改。

## 设计稿与实现的关系

`docs/superpowers/specs/` 下的 2026-12-11 v1.1 设计文档与 `docs/superpowers/plans/` 下的实施计划是项目初期的过程稿，描述了完整蓝图；其中 `writerPolicy`/租约/审计/多客户端身份后来由 [2026-12-15 多客户端 MCP 接入与多智能体协作设计契约](superpowers/specs/2026-12-15-mcp-multi-client-design.md)（v1.0.3 冻结，实现与验收依据）落地。早期蓝图中的 `stripEcho`、`--restore`、`idleTimeoutMs`、会话输出编码、`serial.reconnect` 配置、自动重连状态、历史日志流式查询与审计异步追加均已实现；journal/audit 支持按大小轮转并保留 1 份 `.1` 备份。仍与蓝图不同的主要是历史 `/log`/`/export` 固定 UTF-8 解码、无按时间过期清理等。完整清单与当前行为以 [配置、数据与限制](configuration.md#已知限制) 和源码为准。
