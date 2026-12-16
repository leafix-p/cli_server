# TTYHub — 终端与串口会话共享 Broker 设计文档

- 版本：v1.1（2026-12-11，修订自 v1.0 复核意见）
- 状态：待批准
- 工作目录：仓库根目录
- 目标平台：Windows 11；架构上兼容 Linux

**v1.1 修订摘要**：补齐写入临界区与租约语义、seq 跨重启持久化、凭据矩阵与 CSRF、viewer 角色、流式文本解码、会话生命周期与配额、进程模型；修正凭据三节互斥、viewer 角色缺失、验收 2 与容量脱节三处矛盾。

## 1. 背景与问题

AI 辅助开发时，终端与串口设备是「独占 + 单消费者」资源，人和 AI 会互相抢：

| 场景 | 冲突表现 |
| --- | --- |
| 人用 SecureCRT / PuTTY / QSerial 看 COM11 调试串口，AI 的 shell 工具同时想读串口 | 第二个 open 直接失败（EBUSY / Access denied），因为串口是独占设备 |
| 即使能共享打开，一方 read 走的字节另一方永远看不到 | 字节流是排他消费，没有广播语义 |
| AI 在某个窗口跑编译/烧录，人想实时看输出 | 要么人抢同一个 shell，要么只能反复问 AI 要日志 |
| AI 每条命令是独立进程（无状态） | cd、环境变量、后台服务全部丢失，AI 无法「停在某个现场」 |

结论：**不能让两个程序同时打开设备，而应让一个进程独占设备，其余所有人降级为订阅者**。这是 tmux / ser2net 的思路，本项目把 HTTP 当一等公民，并按 AI 的调用习惯（一次请求拿到一段完整输出）设计接口。

## 2. 目标 / 非目标 / 反目标

### 2.1 目标

1. 单一 owner 进程独占物理设备或 PTY，人和多个 AI 客户端同时订阅，互不吞字节。
2. HTTP REST 提供完整终端能力：增量读（游标）、条件等待、写入、信号、热改参数。
3. 局域网可访问，读写分权鉴权。
4. 人类可通过内置 Web UI（xterm.js）或本地命令行 attach 使用。
5. 会话持久：所有客户端断开后进程继续跑，输出继续记录，可回看。
6. AI 侧支持 REST（curl）与 MCP 两种接入。

### 2.2 非目标（v1 不做）

- SSH 服务器 / 远程登录能力
- 文件传输（zmodem、拖拽上传）
- 多用户账户体系（只做 token 角色：operator / agent / viewer）
- Windows 服务化安装、开机自启（进程模型见 §15）
- TCP/telnet 会话、adb logcat 会话、日志文件 tail（v2 扩展点已预留）

### 2.3 反目标（做了就算失败）

- 为了「共享」而要求设备支持共享打开；
- 允许 AI 绕过 broker 直接访问物理设备；
- 在网络暴露的接口默认无鉴权。

## 3. 核心概念

### 3.1 Session（会话）

| 字段 | 说明 |
| --- | --- |
| `id` | 全局唯一短 id，6 位 base32，如 `0x1a2b`；可另起 `name` 别名 |
| `kind` | `serial` 或 `shell` |
| `state` | `starting` / `running` / `reconnecting` / `closed` / `failed` |
| `params` | 创建参数（串口参数或 shell 启动参数），运行期可部分热改 |
| `createdBy` | `operator` 或 `agent`，决定删除权限 |
| `ring` | 内存环形缓冲，默认 8 MB |
| `journal` | 磁盘 jsonl 日志，跨重启可查 |
| `subscribers` | WebSocket 订阅者集合 |
| `lastSeq` | 已分配的最大 seq；`nextSeq = lastSeq + 1` |

会话生命周期由服务进程决定，**不随 HTTP 连接结束而结束**。

### 3.2 Chunk（数据块）

每个 session 维护**单调递增**序号 `seq`（从 1 开始，只增不复用）：

```json
{"seq": 1200, "ts": 1690000000123, "dir": "out", "source": "device", "data": "<base64>"}
```

- `dir`：`out`（设备/进程 → 客户端）、`in`（客户端 → 设备/进程）、`sys`（连接、断开、参数变更、重连等事件）
- `source`：`device` / `process` / `human` / `agent` / `system`
- `data` 永远是原始字节的 base64；文本是派生视图。

### 3.3 Ring 与游标

- `headSeq`：ring 中仍可用的最早 seq；`nextSeq`：下一条将被分配的 seq。
- 客户端持有 `cursor`（「已消费到 seq = cursor」），下次读从 `cursor + 1` 开始。
- 若 `cursor < headSeq - 1`，数据已被挤掉，返回 `dropped: {from, to}`，从 `headSeq` 续读。
- **每个订阅者独立游标**，一个人读多少不影响别人。

### 3.4 文本与编码层（v1.1 新增）

存储层永远只存原始字节；以下全部是**读时派生**：

| 项 | 规则 |
| --- | --- |
| 编码 | session 级配置 `encoding`：`utf8`（默认）/ `gbk` / `binary`。gbk 用 iconv-lite |
| 跨 chunk 多字节 | 使用**流式解码器**，跨 chunk 保留不完整字节（UTF-8 最多 3 字节，GBK 最多 1 字节），不在边界处误判 binary |
| binary 判定 | 解码器报告非法序列，且 `encoding !== "binary"` 时置 `binary: true`，该 chunk 同时返回 base64 |
| `text` 字段 | 流式解码后的文本；`binary: true` 时文本可能含 U+FFFD，以 `data` 为准 |
| pattern / prompt 匹配 | 匹配对象是**去 ANSI 后的流式解码文本**，跨 chunk 维护 4 KB 滑动窗口（保留尾部 4 KB 与下一 chunk 拼接），避免跨边界漏匹配 |
| stripAnsi | 只影响返回给客户端的派生文本，不影响存储与 seq |

## 4. 架构

```
CLI (commander)                      Web UI (xterm.js)
      |                                     |
      +------------ HTTP / WebSocket -------+
                          |
                   Fastify server
                          |
              SessionRegistry (Map<id, Session>)
                          |
              +-----------+-----------+
              |                       |
          Session                  Session
              |                       |
         SerialAdapter           ShellAdapter
         (serialport)            (node-pty)
              |                       |
         RingBuffer  Journal  Subscribers
```

分层原则：`Session` 与 HTTP 完全解耦，只暴露方法（read/write/resize/signal/close）与事件。CLI、MCP、Web 都只是它的客户端。

## 5. 读取语义（本项目的核心设计）

### 5.1 为什么需要 cursor

AI 的每次工具调用都是独立进程，没有会话内存。如果读接口每次都返回全部历史，要么上下文爆炸，要么丢数据。游标让 AI 只需记住一个整数，续读天然不重不漏。

### 5.2 返回优先级（v1.1 明确）

read 的决策顺序，**必须先定这条**，否则 AI 读历史时会白等：

1. 若有未读数据（`cursor < lastSeq`）：**立即返回**，不进入等待；
2. 若未读数据超过 `maxBytes`：立即返回且 `more: true`，客户端立刻续读；
3. 仅当无未读数据时，才按 `until` 条件挂起等待。

可选 `waitUntil: "always"` 强制等待，供「我等下一个提示符」场景使用，非默认。

### 5.3 until 条件（满足任一即返回）

| 条件 | 语义 | 适用 |
| --- | --- | --- |
| `silence: <ms>` | 从最后一条 out chunk 起静默 N 毫秒 | 串口、通用 |
| `pattern: <regex>` | 去 ANSI 文本命中正则 | shell 提示符、设备登录提示 |
| `bytes: <n>` | 本次新增字节数达到 n | 大段输出分页 |
| `idle: true` | 无新数据则立即返回（非阻塞探测） | AI 轮询判断有没有新东西 |

默认：`silence: 800ms` + `timeout: 25000ms`。**timeout 必须小于 AI 工具超时（常见 30s）**，保证 AI 拿到正常响应而不是被强杀。

### 5.4 返回体

```json
{
  "cursor": 1203,
  "head": 980,
  "dropped": null,
  "chunks": [
    {"seq": 1200, "ts": 1690000000123, "dir": "out", "source": "device", "text": "login: ", "binary": false}
  ],
  "matched": {"kind": "pattern", "value": "login:", "seq": 1200},
  "more": false,
  "state": "running"
}
```

- 返回的 `cursor` = 最后一个返回 chunk 的 seq；无数据时 = 请求的 cursor。
- `dropped: {from, to}` 时从 `to`（即 headSeq）开始返回，同时 `cursor` 前移到已返回的末尾。
- `more: true` 表示因 maxBytes 截断，客户端应立即用新 cursor 继续读。
- 默认 256 KB / 请求，上限 4 MB；在 chunk 边界截断，单 chunk 超过上限时允许切开并标记 `split: true`。

## 6. HTTP API

Base：`http://<bind>:<port>/api/v1`。

### 6.1 接口全表

| 方法 | 路径 | 作用 | 角色 |
| --- | --- | --- | --- |
| GET | `/health` | 存活、版本、会话数、`app:"ttyhub"` | 匿名 |
| GET | `/sessions` | 会话列表（含 `head`、`next`、state） | 读 |
| POST | `/sessions` | 创建会话（`?reuse=true` 复用同设备会话） | 写 |
| GET | `/sessions/{id}` | 详情 | 读 |
| PATCH | `/sessions/{id}` | 改参数（波特率、PTY 尺寸、writer 策略、重命名） | 写 |
| DELETE | `/sessions/{id}` | 销毁会话 | 写（见 §12 权限） |
| POST | `/sessions/{id}/read` | 增量读 + 条件等待（也支持 GET + query） | 读 |
| POST | `/sessions/{id}/write` | 写入 + 可选等待 | 写 |
| POST | `/sessions/{id}/signal` | Ctrl-C / break / 断 DTR | 写 |
| POST | `/sessions/{id}/reopen` | 手动重连设备 | 写 |
| GET | `/sessions/{id}/log` | 读磁盘历史日志，支持 `sinceSeq` | 读 |
| WS | `/ws/sessions/{id}` | 双向实时流（Web UI / CLI attach） | 按 token |
| WS | `/ws/events` | 全局事件（会话创建/销毁/异常） | 读 |

`GET /sessions` 必须返回每个会话的 `next`，**AI 的初始化游标 = next**；否则 AI 只能从 ring 头读，会重复消费历史。

### 6.2 创建会话

```http
POST /api/v1/sessions
{"kind":"serial","name":"dbg","port":"COM11","baudRate":115200,"dataBits":8,"stopBits":1,"parity":"none","rtscts":false,"encoding":"utf8"}

{"kind":"shell","name":"build","shell":"powershell","args":["-NoLogo"],"cwd":"<工作目录>","cols":120,"rows":30}
```

**设备去重**：同一设备（同 `port`，或同 `match` 命中）已有 `running`/`reconnecting` 会话时：

- 默认返回 `409 SESSION_EXISTS` + `{existingId}`，提示「该设备已由会话 0x1a2b 持有」；
- 带 `?reuse=true` 则返回现有会话（200），不重复打开设备。

禁止两个会话打开同一 COM 口——那正是本工具要消灭的问题。

### 6.3 读取

```http
POST /api/v1/sessions/0x1a2b/read
{"cursor":1200,"until":{"silence":800},"timeout":25000,"maxBytes":262144,"stripAnsi":false}
```

等价 GET：`/sessions/0x1a2b/read?cursor=1200&silence=800&timeout=25000`。

### 6.4 写入（AI 的主力接口）

```http
POST /api/v1/sessions/0x1a2b/write
{
  "data":"ls -l",
  "mode":"line",
  "cursor":1215,
  "waitFor":{"prompt":true,"timeoutMs":10000},
  "stripAnsi":true,
  "stripEcho":true
}
```

一次调用完成「写入 + 等待 + 返回输出」：

```json
{"written":5,"cursor":1230,"chunks":[...],"matched":{"kind":"prompt","seq":1230},"timedOut":false,"more":false}
```

- `mode:"line"`：追加行结束符（默认 CR，可配 CRLF/LF）并启用半行保护；`mode:"raw"` 原样写入。
- `waitFor`：`prompt` / `pattern` / `silence` / `bytes`，满足即返回；**超时不报错**，返回 `timedOut: true`。
- `stripEcho`：PTY 会回显写入内容，AI 读到的输出头部会重复自己写的命令。开启后，若 chunk 的 `source` 与本次写入匹配且出现在写入后 200ms 内，则从派生文本中剔除（不影响存储）。

## 7. WebSocket 协议与鉴权

连接：`/ws/sessions/{id}`。

**握手鉴权（v1.1 统一）**：

- 浏览器：依赖 `HttpOnly` cookie（同源），服务端校验 `Origin` 与 Host 同源；
- CLI：`?token=<token>`，服务端仅对**非浏览器 User-Agent** 接受 query token，并记录审计日志。

服务端 → 客户端：

| type | 字段 | 说明 |
| --- | --- | --- |
| `init` | `state`, `head`, `next`, `snapshot`(base64) | 连上时给最近 N KB 快照，人能看到上下文 |
| `chunk` | `seq`, `dir`, `source`, `data`(base64) | 实时数据 |
| `event` | `event`, `detail` | 重连、断开、参数变更、进程退出 |
| `ack` | `seq` | 客户端写入被接受的序号 |

客户端 → 服务端：

| type | 字段 | 说明 |
| --- | --- | --- |
| `input` | `data`(base64) | 键盘输入；viewer 角色发送则被丢弃并回 `error` |
| `resize` | `cols`, `rows` | PTY 尺寸 |
| `ping` | — | 保活 |

## 8. 输入仲裁

### 8.1 三级锁与临界区（v1.1 明确）

| 锁 | 粒度 | 覆盖范围 | 说明 |
| --- | --- | --- | --- |
| `writeLock` | 微秒级 | 仅「把字节交给适配器 + 分配 seq + 标注 source」这一瞬间 | 保证 chunk 序号与来源原子，不覆盖等待 |
| `lineGuard` | 毫秒级 | 写入前的半行检查与补齐 | 见 8.2 |
| `lease` | 秒级 | exclusive-lease 策略下覆盖整个 write + waitFor 调用 | 见 8.3 |

默认 `shared` 策略：只取 `writeLock`。**waitFor 期间不持任何锁**，因此等待期间他人输入/设备输出都会正常进入 ring，并出现在 AI 的返回块里（用 `source` 区分）。这是刻意的：AI 需要看到期间的真实全貌。

### 8.2 半行保护

每个 session 跟踪 `lineState`：`{open, lastSource, lastTs}`。

- 人类 Web 端每敲一个普通字符 → `open = true`；回车 → `open = false`。
- AI 执行 `mode:"line"` 时，若 `open === true` 且最后来源不是 agent，**先注入一个行结束符收尾**，再写自己的行。
- 否则会出现 `ps -ef` 与 `ls` 拼成 `ps -efls` 的经典事故。
- AI 明确 `mode:"raw"` 时不做保护，自担后果。
- 人类正在输入（`open` 且 500 ms 内有键入）时，AI 的 line 写入默认排队最多 3 s，超时后仍执行；该排队与 `lease` 无关。

### 8.3 exclusive-lease 策略

- TTL 5 s，但**服务端在 write 等待期间每 1 s 自动续租**（不需要客户端心跳），调用结束立即释放；
- 租约被他人持有时，写请求返回 `423 LEASE_HELD` + `{holder, expiresAt}`；
- 若进程异常导致租约残留，超过 TTL 未被续则自动失效；
- 该策略下 AI 的返回块是独占的，不会混入他人输入的 chunk。

### 8.4 策略切换

`PATCH /sessions/{id}` 的 `writerPolicy` 可在运行期切换，立即生效，并广播 sys 事件。

### 8.5 提示符检测

- shell：内置正则集合（`PS ...>`、`#> `、`$ `、`> `），配合「去 ANSI 文本静默 300 ms 且行尾匹配」双重判定。
- serial：不可靠，默认退化为 `silence`；允许 session 级配置 `promptRegex`（如 `login: `、`# `）。
- 判定结果出现在 `matched` 字段，AI 可据此决定是否继续写。

## 9. 串口适配

### 9.1 打开与独占

`new SerialPort({path, baudRate, dataBits, stopBits, parity, rtscts, xon, xoff, dtr, rts})`。

打开失败必须映射成明确错误（HTTP 409）：

| 底层错误 | 返回 code | 用户提示 |
| --- | --- | --- |
| `Access denied` / `EBUSY` / `Cannot open` | `PORT_BUSY` | 先查本工具是否已有会话持有该口（返回 existingId）；否则提示关闭 SecureCRT/QSerial |
| `File not found` / `No such file` | `PORT_NOT_FOUND` | 「设备不存在，可能已拔出或 COM 号变化」 |

Windows 无法可靠查出占用进程，只能给出提示 + CLI `ttyhub doctor`（可选枚举进程句柄）。

### 9.2 热插拔与重绑

绑定方式二选一：

- `{"port":"COM11"}`：固定端口号
- `{"match":{"vendorId":"10c4","productId":"ea60","serialNumber":"..."}}`：按硬件特征匹配（推荐）。CP210x 等芯片的 serialNumber 可能为空，此时退化为 vendorId + productId + pnpId 前缀匹配

断线判定：适配器 `error` 事件、写入抛 `Port is not open`、或读超时后主动 `list()` 校验。

重连：指数退避 200 ms → 5 s 封顶，无限重试（可配 `maxRetries`）。每次重连重新 `SerialPort.list()` 匹配，命中新路径则更新并广播 sys 事件（`reconnecting` → `running`）。

### 9.3 参数热改

`PATCH` 串口参数需要**关闭后重开**；重开期间 ring 继续记录 sys 事件，订阅者无感。只允许在 `running` 状态改波特率/流控；改 `port` 等同于 reopen。

## 10. PTY / shell 适配

- `node-pty.spawn(shell, args, {name:"xterm-256color", cols, rows, cwd, env})`。
- Windows 默认 `powershell.exe -NoLogo`（ConPTY），可配 `cmd.exe` 或 `bash.exe`（WSL/Git Bash）。
- `resize` 转发到 `pty.resize(cols, rows)`。
- 进程退出 → `onExit` → `state=closed` + sys 事件，保留 ring 供事后读取。
- ConPTY 会注入 ANSI。存储永远保留原始字节；HTTP 读默认原样，`stripAnsi=true` 给 AI 降噪。
- `signal`：`Ctrl-C` 写入 `\x03`；`break` 对串口发 break 条件；`DTR` 用于复位（部分板子）。

## 11. 持久化与 seq 跨重启（v1.1 修正）

| 层 | 内容 | 容量 | 说明 |
| --- | --- | --- | --- |
| Ring（内存） | 最近 chunk | 默认 8 MB/会话 | 进程重启即丢 |
| Journal（磁盘） | 全量 chunk jsonl，**每行含 seq** | 单文件轮转 50 MB，保留 N 天 | 跨重启可查 |
| Meta（磁盘） | `sessions.json`：id、kind、params、createdBy、lastSeq | 随会话数 | 供 restore |

- 写盘异步批量：每 50 ms 或累计 64 KB flush 一次。
- 路径：`<dataDir>/sessions/<sessionId>/<yyyymmdd>.jsonl`。
- **seq 续接**：`serve --restore` 时读 `sessions.json`，`nextSeq = lastSeq + 1`，session id 复用；未 restore 的新进程，seq 从 1 重新开始。
- **契约边界（必须写进 README）**：`/read` 的 cursor 语义**只在当前进程生命周期内有效**。跨重启请用 `/log?sinceSeq=N`，它按 seq 返回历史行，客户端拿到最后 seq 后可迁移回 `/read`。
- `/log` 支持 `?sinceSeq=<n>&untilSeq=<n>&limit=2000&grep=<pattern>`，服务端流式过滤；不支持 `cursor` 语义是为了保持 ring 与磁盘的解耦。
- restore 行为：serial 自动重开（按原端口或 match）；shell **不自动重开**（避免以为进程还在），只保留历史，状态标 `restored-history`。

## 12. 认证矩阵（v1.1 统一）

### 12.1 凭据载体

| 客户端 | 凭据方式 | 说明 |
| --- | --- | --- |
| AI / CLI / curl | `Authorization: Bearer <token>` | 无状态，首选 |
| Web UI（浏览器） | `HttpOnly` + `SameSite=Strict` cookie + `X-CSRF-Token` | 登录后签发；不在 URL 传 token |
| WS（浏览器） | 同上 cookie | 握手校验 Origin 与 Host 同源 |
| WS（CLI） | `?token=<token>` | 仅非浏览器 User-Agent 接受，审计记录 |

### 12.2 CSRF 防护

Cookie 会话的所有非 GET 请求必须：

1. 带 `X-CSRF-Token`（登录时下发，存 localStorage 之外的 sessionStorage）；
2. `Origin` 与 `Host` 同源，否则 403；
3. `Sec-Fetch-Site` 为 `same-origin` 时放行，`cross-site` 一律拒绝。

不做这条，局域网里任意网页都能代你发写请求——这是默认 `bind 0.0.0.0` 下最现实的风险。

### 12.3 角色权限

| 角色 | 读 | 写 | 删除 |
| --- | --- | --- | --- |
| `operator` | 是 | 是 | 任意会话 |
| `agent` | 是 | 是 | 仅 `createdBy = agent` 的会话 |
| `viewer` | 是 | 否（WS input 被丢弃） | 否 |

### 12.4 token 签发

- 首次启动生成**三个** token：`operator`、`agent`、`viewer`，写入 `~/.ttyhub/config.json`，启动日志各打印一次。
- 环境变量覆盖：`TTYHUB_TOKEN_OPERATOR`、`TTYHUB_TOKEN_AGENT`、`TTYHUB_TOKEN_VIEWER`。
- `ttyhub token list` / `ttyhub token rotate [role]`。
- 手机只读观看：在 Web UI 登录框输入 `viewer` token 即可（验收 19.6）。

### 12.5 其他

- 默认 `bind: "0.0.0.0"`；文档建议按网卡绑定（示例为 192.168.1.10）。
- 请求体上限 1 MB；写操作令牌桶限速 20 次/秒；每 session 同时挂起的长轮询上限 32 个。

## 13. 会话生命周期与配额（v1.1 新增）

| 项 | 默认 | 说明 |
| --- | --- | --- |
| `maxSessions` | 16 | 超出返回 429 |
| `ringBytes` 总量 | 256 MB | 所有会话合计，超出拒绝创建 |
| `idleTimeoutMs` | 0（关闭） | 设正值则「无订阅者且无写入超过 N 分钟」自动销毁，销毁前写 sys 事件 |
| 删除权限 | 见 12.3 | agent 可删自己的会话 |
| 设备去重 | 见 6.2 | 禁止两个会话持同一设备 |

销毁会话：关闭适配器 → flush journal → 从 registry 移除 → 广播 sys 事件。journal 文件保留（受保留策略约束）。

## 14. CLI 与配置

```bash
ttyhub serve [--config PATH] [--port 8848] [--bind 192.168.1.10] [--restore] [--open]
ttyhub create serial COM11 -b 115200 [--name dbg]
ttyhub create shell [--name build] [--cwd <工作目录>]
ttyhub ls [--json]
ttyhub rm <id>
ttyhub read <id> [--follow] [--cursor N] [--since 5m] [--grep PAT] [--raw]
ttyhub send <id> "ls" [--line] [--wait-prompt] [--timeout 10s]
ttyhub signal <id> int|break
ttyhub attach <id>          # 本地 raw mode，Ctrl-A d 脱离，Ctrl-A q 关闭会话
ttyhub token list|rotate [role]
ttyhub doctor               # 端口占用、权限、依赖自检
ttyhub mcp [--ensure-server] [--url URL] [--token T]
```

配置文件 `~/.ttyhub/config.json`：

```json
{
  "bind": "0.0.0.0",
  "port": 8848,
  "dataDir": "~/.ttyhub/data",
  "tokens": {"operator": "...", "agent": "...", "viewer": "..."},
  "defaults": {
    "ringBytes": 8388608,
    "readTimeoutMs": 25000,
    "silenceMs": 800,
    "writerPolicy": "shared",
    "lineEnding": "cr",
    "encoding": "utf8"
  },
  "limits": {"maxSessions": 16, "ringBytesTotal": 268435456, "idleTimeoutMs": 0},
  "serial": {"reconnect": {"enabled": true, "maxDelayMs": 5000}},
  "shell": {"default": "powershell.exe"}
}
```

## 15. 进程模型（v1.1 新增）

- **`ttyhub serve` 是唯一 broker**，所有客户端（CLI / MCP / Web）都连它。
- 客户端默认目标 `http://127.0.0.1:8848`，可用 `--url` / 环境变量 `TTYHUB_URL` 覆盖。
- **单实例检测**：serve 启动时先请求自身端口 `/health`；若返回 `app:"ttyhub"`，报错退出并提示已有实例（附 pid/启动时间）；`--port` 可换端口并行跑。
- **客户端在 server 未起时**：CLI 直接报错并提示 `ttyhub serve`；MCP 加 `--ensure-server` 时，若探测失败则 `detached` spawn `ttyhub serve`，最多等 5 s 到 `/health` 就绪，再继续；spawn 失败则明确报错。
- 不做开机自启、不做 Windows 服务，v1 由用户或 IDE 启动。

## 16. 目录结构

```
cli_server/
  package.json
  tsconfig.json
  tsup.config.ts
  vite.config.ts
  src/
    index.ts              # CLI 入口（commander）
    config.ts             # 配置加载、默认值、token 管理
    server/
      app.ts              # fastify 实例、插件注册
      auth.ts             # Bearer + cookie + CSRF + Origin 校验
      routes/
        sessions.ts
        read.ts
        write.ts
        log.ts
        tokens.ts
      ws.ts               # WebSocket 升级、帧协议、角色限制
    core/
      types.ts            # Session、Chunk、Until、错误码
      session.ts          # 状态机、ring 写入、订阅广播
      registry.ts         # 注册表、设备去重、配额
      ring.ts             # RingBuffer（游标、丢弃、截断）
      journal.ts          # jsonl 落盘、sinceSeq 查询、restore
      decoder.ts          # 流式 UTF-8/GBK 解码、ANSI 剥离、4KB 匹配窗口
      lineState.ts        # 半行保护
      prompt.ts           # 提示符检测
      locks.ts            # writeLock / lease / lineGuard
      errors.ts
    adapters/
      serial.ts           # serialport 封装 + 热插拔重连
      shell.ts            # node-pty 封装
    cli/
      attach.ts           # raw mode 终端 attach
      output.ts           # 人类友好渲染
    mcp/
      server.ts           # MCP 工具：create/list/read/write/signal/close
  web/
    index.html
    main.ts               # xterm.js + 多标签 + token 登录
    style.css
  test/
    ring.test.ts
    decoder.test.ts       # 多字节跨 chunk、GBK、ANSI、窗口匹配
    lineState.test.ts
    prompt.test.ts
    locks.test.ts
    serial-mock.test.ts   # @serialport/binding-mock
    shell-pty.test.ts
    api.test.ts           # 鉴权、CSRF、游标、until
    concurrency.test.ts   # 双客户端读写隔离
  docs/superpowers/specs/2026-12-11-ttyhub-terminal-broker-design.md
```

## 17. 测试策略

| 层级 | 手段 | 覆盖 |
| --- | --- | --- |
| 单元 | vitest | RingBuffer 游标/丢弃/截断；流式解码跨 chunk；lineState；prompt 正则；锁与租约 |
| 适配器 | `@serialport/binding-mock` | 串口打开、数据流、断线重连（mock 可控） |
| PTY | node-pty 跑 `cmd /c echo hello` | 写入回显、退出事件、resize 不崩 |
| API | fastify.inject | 鉴权矩阵、CSRF/Origin、游标续读、until 优先级、`?reuse` 去重 |
| 并发 | 两个客户端同时写 | 半行保护、423 租约冲突、shared 下返回块混入的正确标注 |
| 持久化 | 重启进程 | seq 续接、restore、`/log?sinceSeq` |
| 硬件 | 真 COM11（CP210x） | 端到端：人看 Web + AI curl 同时读 |

硬件测试标记 `@hardware`，默认跳过，CI 不依赖真实设备。

## 18. 里程碑

| 里程碑 | 内容 | 验收 |
| --- | --- | --- |
| M1 | 骨架：serve、单实例检测、serial 只读订阅、ring、游标读、Bearer 鉴权、`/sessions` 返回 next | curl 能创建 COM11 会话并增量读到输出 |
| M2 | write + until 优先级 + 三级锁 + 半行保护 + 流式解码 + API 测试 | 两个客户端并发读写不串行错乱，中文不断字 |
| M3 | shell/PTY + prompt 检测 + signal + stripEcho | AI 写 `ls` 能等到提示符并拿回结果，无回显重复 |
| M4 | Web UI（xterm.js）+ cookie/CSRF + viewer 只读 | 浏览器与 curl 同时看同一串口，手机 viewer 只读可见 |
| M5 | CLI attach + MCP（含 --ensure-server） | 本地 attach 后 Ctrl-A d 脱离，会话仍在 |
| M6 | 热插拔重连 + journal/restore + 配额 + doctor | 拔插 USB 自动恢复，重启后 seq 连续 |

## 19. 风险与对策

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| node-pty / serialport 在 Node 24 无预编译包 | 装不上，阻塞开工 | 首个动作就是实装验证；失败则装 VS Build Tools 或降到 Node 22 LTS |
| Windows 无法定位串口占用进程 | 用户不知道怎么释放 | 先自查本工具会话；再给 `doctor` 提示 |
| 串口提示符检测不可靠 | AI 判断命令结束失误 | 默认 silence，prompt 仅作可选增强 |
| 115200 下 8 MB ring 只够约 12 分钟 | 长时间无人订阅会丢早期数据 | journal 兜底；文档写明容量与调参 |
| ConPTY 在旧系统行为差异 | ANSI 序列不同 | 目标 Win11，Linux 用普通 PTY 分支 |
| 局域网暴露终端 | 安全 | 强制 token + CSRF + Origin；推荐绑定具体网卡；文档给防火墙规则 |
| 串口设备输出 GBK | AI 读到乱码 | `encoding` 可配，文档给中文设备建议 |

## 20. 留给 builder 的判断（不需要再问）

- HTTP 框架：fastify（已定）。
- 构建：tsup 打包 CLI，vite 打包 Web。
- 日志格式：jsonl（已定）。
- Web UI 样式与布局：builder 自行决定。
- 具体提示符正则集合：builder 从实际设备实测中补充。
- journal 保留天数默认值：builder 定为 7 天，可配。

## 21. 验收标准

1. 人用 Web UI 打开 COM11，同时 AI 用 `curl` 增量读同一会话，双方都看到完整输出，无字节丢失、无重复消费。
2. **进程已被 kill 再启动**后，`/log?sinceSeq=0` 能读到重启前全部历史，且 seq 连续；断开客户端 5 分钟内重连，能从 ring 正常续读。
3. AI 连续执行 `ls` 与 `pwd`，第二条不与残留半行拼接；`stripEcho` 后不出现命令回显重复。
4. 拔掉 USB 再插回，会话自动恢复（按 VID/PID 匹配到可能变化的 COM 号）。
5. 未带 token 的请求全部被拒绝；agent token 不能删非自己创建的会话；viewer token 的写请求返回 403。
6. 局域网另一台设备（手机）用 viewer token 登录 Web UI 只读观看，不能输入、不能删除。
7. 同一 COM 口重复创建会话返回 409 且带 existingId，`?reuse=true` 复用而不重复打开。
8. 跨 chunk 的中文字符在 `/read` 的 `text` 中完整，不被标记为 binary。