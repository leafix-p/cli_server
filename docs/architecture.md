# 架构与核心概念

> [文档索引](README.md) · [项目简介](../README.md) · [HTTP 与 WebSocket API](http-api.md) · [配置、数据与限制](configuration.md)

本文描述**当前实现**如何组织与工作。字段级的接口说明见 [HTTP 与 WebSocket API](http-api.md)。

## 分层总览

```
CLI (commander)              Web UI (xterm.js)          MCP stdio server (7 tools)
   attach / HTTP                 HTTP + WS                 HTTP (ApiClient)
        \                            |                           /
         +------------- HTTP / WebSocket (Fastify) -------------+
                                     |
                  Auth / CSRF / 路由（sessions·read·write·log·ports·fs·ws）
                                     |
                  DefaultSessionService       SessionRegistry     LockManager
                  （建连、重配、导出）          （会话表、设备占用）   （按会话写入串行）
                                     |
                     +---------------+---------------+
                     |                               |
                  Session                         Session
           RingBuffer · StreamingDecoder     LineGuard · 订阅者集合
                     |
         SerialAdapter (serialport)      ShellAdapter (node-pty)
                     |                               |
             串口 / 设备节点                    真实终端进程 (PTY)
                     |
                 Journal（磁盘 journal.jsonl，所有 chunk）
```

设计原则：**Session 与 HTTP 解耦**，只暴露数据与订阅；设备由唯一拥有者进程打开，其余客户端都是订阅者。服务进程本身是唯一的 owner，客户端断开不影响会话。

### 源码结构

| 路径 | 职责 |
| --- | --- |
| `src/index.ts` | CLI 入口（commander）：serve / create / open / read / send 等命令 |
| `src/config.ts` | 配置类型、默认值、与磁盘的加载/保存、token 生成 |
| `src/core/ring.ts` | `RingBuffer`：内存环形缓冲与游标读取 |
| `src/core/decoder.ts` | `StreamingDecoder`（UTF-8 / GBK / binary 与 `stripAnsi`）、`MatchWindow`（尾部 4 KB 匹配窗） |
| `src/core/session.ts` | `Session`：seq 分配、解码、订阅、ring 读取 |
| `src/core/registry.ts` | `SessionRegistry`：配额、设备独占映射、会话 id |
| `src/core/locks.ts` | `LockManager`（写入串行链、租约预留）与 `LineGuard`（半行保护） |
| `src/core/journal.ts` | `Journal`：jsonl 落盘、查询、流式导出；`SessionMetaStore`（预留） |
| `src/core/prompt.ts` | 行尾提示符检测 |
| `src/core/ports.ts` | 串口枚举与展示视图（busy / sessionId） |
| `src/core/shells.ts` | 终端预设解析与可用性 |
| `src/adapters/serial.ts` | `SerialAdapter`：打开串口、写入、错误映射、断开自动重连 |
| `src/adapters/shell.ts` | `ShellAdapter`：PTY 启动、写入、resize、关闭等待 |
| `src/server/app.ts` | 组装 Fastify、静态 Web、路由、错误处理与 CSRF 兜底 |
| `src/server/auth.ts` | `Auth`：Bearer / Cookie 身份与权限、CSRF 校验 |
| `src/server/service.ts` | `DefaultSessionService`：会话的实际建立与生命周期操作 |
| `src/server/ws.ts` | WebSocket 订阅、快照、输入与 resize |
| `src/server/routes/*.ts` | sessions / read / write / log / ports / fs 路由 |
| `src/cli/client.ts`、`src/cli/attach.ts` | HTTP 客户端与本地终端 attach |
| `src/mcp/server.ts` | MCP stdio server 与 7 个工具到 HTTP 的映射 |
| `web/` | 控制台源码（`main.ts`、`style.css`、`index.html`），vite 构建到 `public/` |
| `test/` | vitest 测试（路由、ring、journal、解码、适配器、MCP、WS 等） |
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
- 目前会话的解码器在创建时固定为 UTF-8（`Session` 未接收 `defaults.encoding`），`StreamingDecoder` 虽然实现了 UTF-8 流式解码、GBK 与 binary，但尚未接通到会话输出，见[已知限制](configuration.md#已知限制)。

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
- 会话销毁时 `close()` 会 flush 并关闭 journal，但**不删除文件**；journal 无自动轮转或过期清理。
- 会话元数据类 `SessionMetaStore`（`sessions.json`）已定义但未接入；`serve --restore` 未实现，重启不恢复会话或 seq。

## 写入并发与输入保护

- **串行写入**：`LockManager.withWriteLock(sessionId, fn)` 为每个会话维护一条 Promise 链，同一会话的写入按到达顺序排队执行，不同会话互不阻塞。`acquireLease` / `renewLease` 与 `LEASE_HELD` 是对未来 exclusive-lease 策略的预留，当前写链路没有使用。
- **半行保护（LineGuard）**：目的是避免人的未完成输入和 AI 的整行命令拼在一起。人类通过 WebSocket 每输入一个字节（`input` 消息），服务层标记 `lineGuard` 为“打开、来源 human”。之后若 AI（`agent` 角色）以 `mode: "line"` 写入，`beforeWrite` 发现半行仍未结束就返回一个回车字节，`write` 把它拼在正文前，于是人的半行先被提交、AI 的整行另起一行。`raw` 模式永不补；`agent` 写入完成后状态置回关闭。
- 这是启发式保护，不理解 shell 行编辑或光标移动；若人类在远端用方向键编辑历史行，保护只保证先发一个回车。
- 写入内容（加上可能的收尾回车和 `line` 模式的行结束符）作为 `in` chunk 记入 ring/journal，再交给适配器写入设备或 PTY。

## 适配器

### SerialAdapter（serialport）

- 打开参数：`path`、`baudRate`（服务层默认 115200）、`dataBits`（默认 8）、`stopBits`（默认 1）、`parity`（默认 none）、`rtscts`（默认 false）。
- 错误映射：`EACCES` / `EBUSY` / `EPERM` / 消息含 `access denied` / `cannot open` → `PORT_BUSY`（409）；`ENOENT` / 消息含 `file not found` / `no such file` / `not found` → `PORT_NOT_FOUND`（404）；其它打开错误也归为 `PORT_BUSY`，`detail.cause` 带原始错误码。
- **自动重连**：非主动关闭的情况下，端口触发 `error` 或 `close` 事件 → 发 `sys disconnected`，置空端口引用并安排重连定时器；退避 `200 ms × 2^尝试次数`，封顶 5000 ms，发 `sys reconnecting {delayMs, attempt}`；定时器到点尝试 `open()`，失败继续安排下一次；成功重置尝试计数并记录 `sys connected`。主动 `close()` 会置 `closed` 标志并取消定时器。配置里的 `serial.reconnect.*` 未接入，退避常量目前写死。
- 自动重连只发生在适配器层，记录的是 `sys` 事件；它不改变会话的 `state`。手动重连（`POST /reconnect`）与串口重配才由服务层设置 `reconnecting` → `running`/`failed`。
- 端口未打开时 `write` 抛 `BAD_REQUEST`（`serial port is not open`）。

### ShellAdapter（node-pty）

- `start()` 用 `node-pty` 启动真实终端进程：`name: "xterm-256color"`、传入的 `cols/rows`（默认 120/30）、`cwd`（未指定或为空时由服务层落回 `<项目根>/tmp_cli`）、继承 `process.env`。预设与参数由 `resolveShell` 解析：`shell` 可以是预设名、PATH 中的可执行文件名或可执行文件绝对路径；最终命令行是预设参数 + 用户 `args`。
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

**串口重配**（PATCH 带 `path` 或 `baudRate`）：合并出新参数 → 先检查新设备键未被其他会话占用 → 记 `sys reconfigure` → `reconnecting` → 关旧适配器 → 新参数打开。成功则更新 `params`、重绑设备占用、回 `running`；失败则**保留原参数**并重建适配器按原参数尝试重开原端口（成功回 `running`，失败 `failed`），同时把原始错误抛给调用方。判断是否重开只看 PATCH 是否出现 `path`/`baudRate` 字段，不看值是否变化。

**终端重配**（PATCH 带 `shell` 或 `cwd`）：记 `sys reconfigure` → `close()` 旧 PTY（最多等 2 秒退出）→ 用新配置 `start()`。成功更新 `params` 回 `running`；失败置 `failed` 并抛错，没有旧进程回退。正在执行的命令会在旧 PTY 被关闭时结束。

## HTTP 与鉴权层

- `buildApp` 注册 cookie、静态资源（`<启动 cwd>/public`）、`/api/v1` 前缀的各组路由，以及 `/ws` WebSocket 插件；统一错误处理器把 `AppError` 映射为 `{code, message, detail}` 与对应 HTTP 状态。非 `AppError` 用 `err.statusCode ?? 500` 并标 `INTERNAL`。
- `Auth`：`identity(req)` 先看 `Authorization: Bearer`，再看 `ttyhub_session` cookie；`requireRead` 仅要求有效身份；`requireWrite` 拒绝 `viewer`；`requireOperator` 已实现但当前没有路由使用（删除权限是在路由里按 `createdBy` 判断的）。CSRF：`assertCsrf` 只对 cookie 身份且非 GET/HEAD/OPTIONS 生效，校验 `X-CSRF-Token` 与 cookie `ttyhub_csrf` 一致，以及 `Origin`（若存在）的 host 等于 `Host`；全局 `onRequest` 也做了兜底。
- `/fs/dirs` 与其他写接口一样用 `requireWrite`（所以 viewer 403），虽然它是 GET 且路由不单独校验 CSRF。
- WebSocket `/ws/sessions/:id`：cookie 优先；否则只对非浏览器 UA 接受 `?token=`。连接后立即发 `init`，`snapshot()` 取 ring 尾部最多 8 KB 并只拼接 `out` 字节（`sys`/`in` 不回放给终端）；之后把 `seq > lastSeq` 的新 chunk 以 base64 推给客户端。`input` 仅在非 viewer 时经 `service.write` 写入；成功回 `ack`。

## 前端要点（web/main.ts）

- xterm.js + FitAddon，`scrollback: 5000`；每个打开的会话对应一个标签页。`init.snapshot` 与实时 `out` chunk 写入 xterm；不可见标签的输出先进入内存缓冲（单标签达到 512 KB 先交给 xterm，切回时一次性 flush），避免隐藏标签白白渲染。
- 手动「重新连接」先调 `POST /reconnect`；若本地 WebSocket 不是 OPEN，则重置终端并重新建立订阅以回放快照（避免重复显示）。串口重连由服务端重开端口，终端只重建订阅。
- **导出**用 `<a download>` 指向 `GET /sessions/:id/export?name=...`，在任意来源下可用。**实时保存**用 File System Access API：先 `GET /sessions/:id` 记录边界 `next`，分页（每页 5000）从 `/log` 补齐 `out` 历史写入文件；之后只把 WebSocket 中 `seq >= 边界` 的新 `out` 按约 250 ms/批、用 `keepExistingData` 写入绝对位置，保证历史与实时不重不漏；停止时会写完剩余缓冲。
- 串口设备下拉来自 `GET /ports`，弹窗打开期间每 2 秒轮询；目录选择器来自 `GET /fs/dirs`，只在确认时把路径写回工作目录输入框；终端选区菜单挂在 `body` 顶层 `fixed` 定位，剪切只清本地选区。详见 [网页控制台](web-console.md)。

## 设计稿与实现的关系

`docs/superpowers/specs/` 下的 v1.1 设计文档（状态：待批准）与 `docs/superpowers/plans/` 下的实施计划是项目初期的过程稿，描述了完整蓝图。当前实现与它的已知差异集中在：写入策略/租约与 `stripEcho` 未落地、`--restore` 与 `idleTimeoutMs` 未实现、输出编码尚未按会话接通、`serial.reconnect` 配置未接入、自动重连不改变会话 `state`、日志无自动清理等。完整清单与当前行为以 [配置、数据与限制](configuration.md#已知限制) 和源码为准。
