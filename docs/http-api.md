# HTTP 与 WebSocket API

> [文档索引](README.md) · [项目简介](../README.md) · [命令行参考](cli.md) · [AI 与 MCP 接入](mcp.md)

CLI、MCP、网页控制台都是这套接口的客户端。写脚本或自己的客户端时直接按本页调用。

## 基地址与请求约定

- HTTP API：`/api/v1`（下表中的路径都相对于它）。网页静态资源在 `/`，WebSocket 在 `/ws/sessions/:id`（**没有** `/api/v1` 前缀）。
- 请求与响应体都是 JSON（WebSocket 除外）。带请求体的请求必须设 `Content-Type: application/json`；`curl -d` 默认发 `application/x-www-form-urlencoded`，记得手动加头。
- 请求体上限 1 MiB。
- `GET /health` 匿名可用：
  ```bash
  curl -s http://127.0.0.1:8848/api/v1/health
  # {"ok":true,"app":"ttyhub","sessions":2}
  ```

## 鉴权与权限

### 三种身份

| 角色 | 权限 |
| --- | --- |
| `operator` | 读 + 写 + 关闭/删除**任意**会话；可浏览 broker 主机目录 |
| `agent` | 读 + 写任意会话；只能删除/关闭**自己创建的**（`createdBy: "agent"`）会话；可浏览目录 |
| `viewer` | 只读；一切写操作 403；不能浏览目录；WebSocket 写入被拒收 |

token 查看/轮换见 [安装与启动](getting-started.md#三种-token)。

### 两种携带方式

**1. CLI / MCP / curl：Bearer token**

```
Authorization: Bearer <operator|agent|viewer token>
```

**2. 浏览器：登录换 cookie**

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

- 浏览器：用登录后的 `ttyhub_session` cookie。
- 非浏览器客户端（CLI attach）：在 URL 上带 `?token=<token>`。
- 为了防浏览器页面借用 URL token，`?token=` 只对非浏览器 `User-Agent` 生效（UA 含 `Mozilla` / `Chrome` / `Safari` / `Firefox` / `Edg/` 时忽略 query token）。认证失败以关闭码 `4401` 关闭连接；会话不存在以 `4404` 关闭。

## 错误响应

业务错误统一返回 `{ "code": "...", "message": "...", "detail": ... }`（`detail` 可选；`message` 通常以 `CODE:` 开头）。HTTP 状态码映射：

| code | HTTP | 含义 |
| --- | --- | --- |
| `BAD_REQUEST` | 400 | 参数不合法、正则非法、路径/目录不可读等 |
| `UNAUTHORIZED` | 401 | token 缺失或错误（含登录 token 无效） |
| `FORBIDDEN` | 403 | 权限不足：viewer 写、agent 删他人会话、CSRF 缺失/不匹配、跨源写 |
| `SESSION_NOT_FOUND` | 404 | 会话不存在（或已关闭） |
| `PORT_NOT_FOUND` | 404 | 串口设备不存在 |
| `PORT_BUSY` | 409 | 串口打不开：被占用、无权限或其他打开失败 |
| `SESSION_EXISTS` | 409 | 同一串口已被其他会话持有；`detail.existingId` 给出占用会话的 id |
| `LEASE_HELD` | 423 | 写租约被他人持有（错误码与租约管理已定义，当前写入链路未启用租约，都是 shared 行为） |
| `QUOTA_EXCEEDED` | 429 | 超过会话数上限或内存环形缓冲预算 |
| `INTERNAL` | 500（或框架自身的状态码） | 非业务异常 |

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
| `createdBy` | `operator` 或 `agent`，决定 agent 能否删除 |
| `params` | 创建参数（串口参数或 shell 启动参数），修改连接参数后会更新 |

状态流转：创建时 `starting`，适配器打开/进程启动成功变为 `running`；手动重连或串口重配过程中为 `reconnecting`，成功后回到 `running`，失败为 `failed`（终端重配失败也置 `failed`）；正常关闭或终端进程退出为 `closed`。串口意外断开时适配器会自动重连并记 `sys` 事件，但这不会自动改变这里的 `state`，详见 [已知限制](configuration.md#已知限制)。

## 接口全表

路径相对 `/api/v1`：

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/health` | 匿名 | 健康检查 |
| POST | `/login` | 匿名 | token 换 cookie + csrf |
| GET | `/shells` | 读 | broker 主机可用终端预设列表 |
| GET | `/ports` | 读 | broker 主机串口列表（含占用状态） |
| GET | `/fs/dirs?path=` | operator / agent | 浏览 broker 主机目录（viewer 403） |
| GET | `/sessions` | 读 | 会话列表 |
| POST | `/sessions[?reuse=true]` | operator / agent | 创建会话 |
| GET | `/sessions/:id` | 读 | 会话详情 |
| GET | `/sessions/:id/mcp` | 读 | 生成该会话的本地/局域网 MCP 连接配置（未配置权限时 token 按调用者角色） |
| PATCH / PUT | `/sessions/:id/mcp` | operator | 配置该会话 MCP 连接的权限（viewer / agent / operator） |
| GET | `/sessions/:id/export[?name=]` | 读 | 下载完整输出日志（流式） |
| PATCH | `/sessions/:id` | operator / agent | 改名 / 修改连接参数（重开串口、重启终端） |
| DELETE | `/sessions/:id` | operator；agent 仅自建 | 销毁会话并释放设备 |
| POST | `/sessions/:id/reconnect` | operator / agent | 手动重连 |
| POST | `/sessions/:id/read` | 读 | 增量读取 + 条件等待 |
| GET | `/sessions/:id/read` | 读 | 增量读取（query 参数子集） |
| POST | `/sessions/:id/write` | operator / agent | 写入 + 读取/等待输出 |
| POST | `/sessions/:id/signal` | operator / agent | 写入 Ctrl-C / break 字节 |
| GET | `/sessions/:id/log` | 读 | 查询磁盘历史日志（可跨重启） |
| GET | `/settings` | 读 | 读取系统技术设置、可选值与运行信息 |
| PATCH | `/settings` | operator | 修改并持久化系统技术设置 |
| WS | `/ws/sessions/:id`（无 `/api/v1`） | cookie 或 query token | 双向实时流 |

“读”= operator / agent / viewer 均可。除匿名接口外，缺少有效身份一律 `401 UNAUTHORIZED`；写接口遇到 viewer 返回 `403 FORBIDDEN`（`viewer token is read-only`）。

## 创建会话

`POST /sessions`，可能需要 `?reuse=true`，权限 operator / agent，成功返回 `201` 与会话视图；`reuse=true` 命中已有会话时返回 `200` 与已有会话视图。

| 字段 | 类型 | 适用 | 说明 |
| --- | --- | --- | --- |
| `kind` | `"serial"` \| `"shell"` | 必填 | 会话类型 |
| `name` | string | 两者 | 可选会话名称 |
| `path` | string | serial 必填 | 串口设备节点，如 `COM11`、`/dev/ttyUSB0` |
| `baudRate` | number | serial | 波特率，默认 115200 |
| `dataBits` | number | serial | 默认 8（5–8） |
| `stopBits` | number | serial | 默认 1（1 或 2） |
| `parity` | string | serial | 默认 `none`（serialport 支持的校验方式） |
| `rtscts` | boolean | serial | 硬件流控，默认 false |
| `shell` | string | shell | 预设名（`powershell` / `pwsh` / `cmd` / `bash` / `wsl` 等，Linux 还支持 `sh` / `zsh`）或可执行文件绝对路径；缺省用配置 `shell.default` |
| `args` | string[] | shell | 追加传给 shell 的参数 |
| `cwd` | string | shell | 工作目录；未传或为空串时默认 `<项目根>/tmp_cli`（自动创建），显式路径原样使用 |
| `cols` / `rows` | number | shell | PTY 初始列/行数，默认 120 / 30 |

- **设备独占**：同一串口同一时刻只允许一个会话持有。重复创建返回 `409 SESSION_EXISTS`（`detail.existingId` 为已有会话 id）。`?reuse=true` 时若同一 `path` 已有会话，直接返回已有会话（200）而不新建；复用只对 serial 的 `path` 生效，终端会话不复用。
- 串口打开失败会被映射为 `PORT_BUSY`（409）或 `PORT_NOT_FOUND`（404）；创建失败不会在列表中留下残留会话。
- 终端预设解析失败或进程启动失败返回错误；`shell.default` 默认 Windows 为 `powershell`、Linux 为 `bash`。
- **配额**：会话数达到 `limits.maxSessions`，或按当前会话数估算的 ring 内存超出 `limits.ringBytesTotal`，返回 `429 QUOTA_EXCEEDED`。
- `params` 保存创建参数；`encoding`、`match` 等未接入的字段不会生效（见 [已知限制](configuration.md#已知限制)）。

```bash
# 终端会话，带工作目录与启动参数
curl -s -X POST http://127.0.0.1:8848/api/v1/sessions \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"kind":"shell","shell":"pwsh","args":["-NoProfile"],"cwd":"D:/work/demo","name":"构建"}'

# 串口，非 8N1 参数只能通过本接口传入
curl -s -X POST http://127.0.0.1:8848/api/v1/sessions \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"kind":"serial","path":"COM11","baudRate":115200,"dataBits":8,"stopBits":1,"parity":"none","rtscts":false}'
```

## 查询、销毁与重连

### 会话列表与详情

- `GET /sessions` → `{ "sessions": [视图...] }`。
- `GET /sessions/:id` → 会话视图；不存在 `404 SESSION_NOT_FOUND`。

### 销毁会话

`DELETE /sessions/:id`：

- operator 可删除任意会话；agent 只能删除 `createdBy: "agent"` 的会话，否则 `403 FORBIDDEN`。
- 关闭串口/结束 PTY、flush 并关闭 journal、从注册表移除并释放设备占用，返回 `{ "ok": true }`。
- 删除后会话的 journal 文件仍留在 `dataDir`，`GET /sessions/:id/log` 依然能查询这段历史。

### 手动重连

`POST /sessions/:id/reconnect`，权限 operator / agent（cookie 需 CSRF），成功返回会话视图：

- **串口**：记 `sys` 事件 `reconnect`，状态置 `reconnecting`，关闭当前端口并按 `params` 重新打开；成功回 `running`，失败置 `failed` 并返回错误。串口意外断开时适配器本身会自动重连，此接口用于手动重开。
- **本地终端**：只记录 `sys` 事件 `reconnect`，**不重启进程**；返回当前视图。终端进程已退出时不会靠这个接口复活，可改用会话设置重新保存终端配置来重启进程，或新建会话。

## 修改会话设置

`PATCH /sessions/:id`，权限 operator / agent（cookie 需 CSRF），成功返回更新后的会话视图。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `name` | string | 改名，去首尾空格，随时生效，只记元数据与 `sys` 事件 |
| `path` | string | serial：新端口，不能为空且会被 trim；空字符串报 `BAD_REQUEST` |
| `baudRate` | number | serial：新波特率，必须是正安全整数，否则 `BAD_REQUEST` |
| `shell` | string | shell：新的终端预设或可执行路径 |
| `cwd` | string | shell：新的工作目录 |
| `writerPolicy` | string | 仅写入 `params.writerPolicy` 记录，**不改变写入权限行为** |

只处理与当前会话类型匹配的连接参数字段（serial 看 `path`/`baudRate`，shell 看 `shell`/`cwd`），其他字段忽略。**是否重开/重启只看字段有没有出现在请求体里，不看数值是否变化**：只发 `name` 不会重开；带了 `path` 或 `baudRate` 就会重开串口（即使和当前值相同），带了 `shell` 或 `cwd` 就会重启终端。调用方应只发送真正要改的字段（网页的会话设置就是这样做的）。

- **只改名称**：不重开设备，不重启进程。
- **改串口连接参数**（`path` 或 `baudRate` 至少一个）：先校验新端口未被其他会话占用（被占用 → `409 SESSION_EXISTS`，`detail.existingId`，原参数不变）；记 `sys` 事件 `reconfigure`，状态 `reconnecting`，关闭旧端口，按新参数打开。成功后更新 `params` 并把设备占用映射重绑到新端口，状态 `running`。**失败时**保留原参数，并按旧参数尝试重新打开原端口：恢复成功状态回 `running`，恢复失败置 `failed`；无论恢复与否都把新参数导致的错误返回给调用方。
- **改终端配置**（`shell` 或 `cwd`）：记 `sys` 事件 `reconfigure`，关闭旧 PTY（等待退出，最多约 2 秒）并用新配置启动新进程；正在运行的命令会被结束。成功后更新 `params` 并回 `running`；启动失败置 `failed` 并返回错误（没有旧进程回退）。
- 重配不会换会话 id，journal 继续写入同一会话，历史日志保留。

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

### `until` 条件（满足任一即返回）

| 条件 | 语义 | 建议用途 |
| --- | --- | --- |
| `silence: 800` | 最后一个 `out` 数据块之后静默 800 ms；进入等待时如果一直没有新数据，计时从请求到达时开始 | 串口、通用 |
| `pattern: "done"` | 输出文本命中正则（JavaScript `RegExp` 语法；非法正则 400） | 找特定日志、等结束标记 |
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

GET 形式不支持 `bytes`、`idle`、`prompt` 条件；需要这些或复杂组合请用 POST。响应结构相同。

## 写入：`POST /sessions/:id/write`

权限 operator / agent。一次调用完成写入并可选地等待输出。请求体字段：

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `data` | string | **必填** | 要写入的内容（按 UTF-8 编码为字节）；不是字符串或缺失返回 `BAD_REQUEST` |
| `mode` | `"line"` \| `"raw"` | `"line"` | `line`：追加行结束符 `defaults.lineEnding`（默认 `cr`，即 `0x0D`），并启用半行保护；`raw`：原样写入，两者都不做 |
| `cursor` | number \| string | `session.next - 1` | 返回数据从哪之后开始读；默认即只返回这次写入之后的新数据 |
| `waitFor` | object | 无 | 与 `read` 的 `until` 相同的等待条件（如 `{ "silence": 600 }`、`{ "pattern": "done" }`、`{ "prompt": true }`）。不传则写完立即返回当前已可读的数据 |
| `timeoutMs` | number(ms) | `defaults.readTimeoutMs`（25000） | 等待上限，服务端上限 120000（CLI `send` 与 MCP `write_session` 各自默认 10000） |
| `maxBytes` | number | `defaults.maxBytes` | 单次返回字节上限（上限 4 MiB） |
| `stripAnsi` | boolean | `false` | 只影响返回 `text` |

写入流程与保护：

- 角色为 `agent` 的写入记 `source: "agent"`，其余（operator 经 API/网页）记 `source: "human"`。
- **半行保护**：如果人类正在这个会话里输入到一半（例如在终端里已键入字符但未回车），此时 AI 以 `mode: "line"` 写入，服务端会先补一个回车（`0x0D`）收尾人类那一行，再发送正文与行结束符，避免 `ps -ef` 和 `ls` 拼成 `ps -efls`。`raw` 模式不做保护。
- 同一会话的写入经服务端串行锁按顺序执行；不同会话互不影响。
- 写入数据会作为 `in` chunk 进入 ring 并写进 journal，然后送到串口或 PTY。
- 收到 `waitFor` 时按与 `read` 相同的语义等待（已有未读 `out` 会立即返回，不等待；`pattern` 匹配等待期间的新输出）；不收到则写完立即返回。

响应字段：`written`（实际写入的字节数，包含半行保护补的回车与行结束符），以及读取视图的 `chunks`、`cursor`、`dropped`、`more`、`matched`、`timedOut`、`state`。无 `waitFor` 时 `matched: null, timedOut: false`。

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

权限 operator / agent。请求体 `{ "kind": "int" | "break" }`，其他值返回 `BAD_REQUEST`。

- `int`：向会话写入字节 `0x03`（终端 Ctrl-C）。
- `break`：向会话写入字节 `0x00`。注意这只是往设备/进程写一个零字节，不是串口的线路 BREAK 信号；对本地终端通常没有效果。
- 返回 `{ "ok": true, "seq": <会话最后分配的 seq> }`。这两个字节同样会记为 `in` chunk（`source: "agent"`）。

## 查询历史日志

`GET /sessions/:id/log?sinceSeq=&limit=&grep=`，读权限。直接读取磁盘 journal，**会话删除后或 broker 重启后仍可查**（不要求会话还在内存里）。

| 查询参数 | 默认 | 说明 |
| --- | --- | --- |
| `sinceSeq` | `1` | 只返回 `seq >= sinceSeq` 的记录 |
| `limit` | `2000` | 最多返回条数，最大 10000 |
| `grep` | 无 | 子串过滤：对每个 chunk 按 UTF-8 解码后的文本做 `includes`，不是正则，区分大小写 |

- `:id` 必须匹配 `^[a-z0-9]{1,24}$`（忽略大小写），否则 `BAD_REQUEST`。
- 返回 `{ "chunks": [ { seq, ts, dir, source, text } ] }`：包含 `out` / `in` / `sys` 三种方向；`text` 由 journal 中保存的原始字节按 UTF-8 直接解码，不转换 GBK、不剥离 ANSI。
- 没有 `cursor` / `more`；要翻页时把最后一条的 `seq + 1` 作为下一轮 `sinceSeq`。
- 示例：`/api/v1/sessions/<id>/log?sinceSeq=0&grep=panic`。

## 导出完整输出日志

`GET /sessions/:id/export[?name=]`，读权限。会话必须仍在当前进程中（否则 `404 SESSION_NOT_FOUND`）。

- 响应 `Content-Type: text/plain; charset=utf-8`，`Content-Disposition: attachment; filename="<名字>"`。
- 内容是服务端 journal 中所有 `dir: "out"` 的 chunk 按 `seq` 顺序拼接并用 UTF-8 解码后的文本（流式输出）；不包含 `in` / `sys`。
- 默认文件名 `ttyhub-<id>-<YYYYMMDD-HHmmss>.log`（服务器本地时间）。`?name=` 只接受 `[A-Za-z0-9._-]{1,80}`，不符合（例如中文或空格）就回退默认文件名。
- 这是一次性快照；持续保存到本地文件由网页端的「实时保存」完成。

## MCP 连接信息

`GET /sessions/:id/mcp`，读权限。返回针对该会话生成的 MCP 客户端配置。未手动配置过连接权限时，token 使用**调用者自己的角色**对应的静态配置 token（保持原有行为）；通过下面的权限接口配置后，使用该会话 MCP 连接的独立 token，并按配置的角色返回。低权限调用者不会拿到高于自身角色的连接凭据（此时回退到调用者自己角色的静态 token）。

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

网页的「MCP 连接」弹窗就是调用此接口，默认把 token 显示为 `<token>` 打码；「复制本地配置」「复制局域网配置」分别使用 `local.config`、`lan.config` 的明文。注意响应本身包含真实 token，请只在可信环境传输和保存。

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
  "values": { "shell.default": "powershell", "defaults.lineEnding": "cr", "defaults.readTimeoutMs": 25000, "defaults.maxBytes": 262144 },
  "runtime": { "projectRoot": "<项目根绝对路径>", "defaultWorkdir": "<项目根>/tmp_cli" }
}
```

`PATCH /api/v1/settings`，仅 **operator**（cookie 需 CSRF）。请求体 `{ "values": { "<key>": <value>, ... } }`，也支持单键 `{ "key": "<key>", "value": <value> }`。先全量校验，任一项未知/非法返回 `400` 且不应用任何修改；通过后立即更新运行时配置并写回当前 `serve` 的配置文件，返回新的完整设置视图。

| key | 类型 / 范围 | 运行时作用 |
| --- | --- | --- |
| `shell.default` | 可解析的终端预设名或可执行路径 | 新建未指定 shell 的终端会话时的默认值 |
| `defaults.lineEnding` | `cr` / `crlf` / `lf` | `mode:"line"` 写入追加的结束符 |
| `defaults.readTimeoutMs` | 整数 1000–120000 | 未指定 `timeout` 的读取等待上限 |
| `defaults.maxBytes` | 整数 1024–4194304 | 未指定 `maxBytes` 的单次读取上限 |

## 终端、串口与目录

### `GET /shells`（读）

返回 `{ "shells": [ { "name": "powershell", "command": "<解析到的可执行文件或空串>", "args": [], "available": true } ] }`。

- Windows 预设：`powershell`、`pwsh`、`cmd`、`bash`、`wsl`。其中 `bash` 优先 Git Bash，找不到再回退 PATH 中的 `bash.exe`。
- Linux 预设：`bash`、`sh`、`zsh`、`powershell`、`pwsh`、`cmd`、`wsl`（`cmd`、`wsl` 在 Linux 恒为不可用）。
- 列表只反映 broker 主机；未安装的项 `available: false`、`command: ""`。

### `GET /ports`（读）

返回 `{ "ports": [...] }`，按自然序排列（`COM3` 在 `COM11` 前）。每项包含 `path`、`label`（展示名，如 `USB-SERIAL CH340 (COM3)`）、`busy`（是否已被 cli server 会话持有）、`sessionId`（占用会话 id 或 `null`），以及 serialport 能提供的 `manufacturer`、`serialNumber`、`vendorId`、`productId`、`friendlyName` 等字段。`busy` 只反映 cli server 自己的占用；被其他程序占用的端口会显示空闲，直到你打开时得到 `PORT_BUSY`。

### `GET /fs/dirs?path=`（operator / agent）

浏览 **broker 主机**的目录，用于网页端选择终端工作目录。viewer 调用返回 `403`，匿名 `401`。GET 请求不要求 CSRF。

| 查询参数 | 说明 |
| --- | --- |
| `path` | 省略或空字符串 `""` 时使用默认工作目录 `<项目根>/tmp_cli`；相对路径相对该默认目录解析；支持绝对路径。Windows 下单独的 `"C:"` 视作 `C:\`。非空路径原样处理（包括首尾空格）；含 NUL 字节返回 `BAD_REQUEST`；`path` 不是单个字符串返回 `BAD_REQUEST` |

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

- 浏览器用 `ttyhub_session` cookie；非浏览器客户端可用 `?token=<token>`（只对非浏览器 UA 生效）。
- 未认证：服务端关闭连接，关闭码 `4401`（`unauthorized`）。会话不存在：关闭码 `4404`（`session not found`）。

### 服务端 → 客户端消息（JSON）

| type | 字段 | 说明 |
| --- | --- | --- |
| `init` | `state`、`head`、`next`、`snapshot`、`role` | 连接后的第一条消息。`snapshot` 是最近输出的 base64（最多取尾部约 8 KB，**只回放 `out` 输出**，不混入 `sys`/`in`） |
| `chunk` | `seq`、`dir`、`source`、`data` | 实时新数据块；`data` 为原始字节 base64。订阅从连接时的 `lastSeq` 之后开始，不会与 `init.snapshot` 之外的旧块重复。注意 `dir` 可能是 `out`/`in`/`sys`，客户端应按需过滤（网页只把 `out` 写进终端） |
| `ack` | `seq` | 成功处理客户端 `input` 后返回，`seq` 为会话最后分配的序号 |
| `pong` | — | 响应 `ping` |
| `error` | `message` | 例如 `invalid json`、`viewer is read-only`，或写入失败原因 |

### 客户端 → 服务端消息（JSON）

| type | 字段 | 说明 |
| --- | --- | --- |
| `input` | `data`（base64 编码的原始输入字节；网页把键入的文本按 UTF-8 编码） | 向会话写入。`viewer` 发送会被拒绝并收到 `error: "viewer is read-only"`（不写入任何字节）。`agent` 角色的写入记 `source: "agent"`，其余记 `human`；同时标记“人类正在输入”以供半行保护。成功回 `ack` |
| `resize` | `cols`、`rows` | 调整终端窗口大小；只对 shell 会话的 PTY 生效，串口会话忽略 |
| `ping` | — | 心跳，服务端回 `pong` |

- 无法解析为 JSON 的消息忽略并返回 `error: "invalid json"`；未知 `type` 忽略。
- WebSocket 只推最近约 8 KB 的 `out` 快照和连接后的新块，不提供完整历史回放。完整历史用 `GET /log`，完整输出下载用 `GET /export`。
- 浏览器端订阅断开后不会自动重连，需要点网页上的「重新连接」（或重新打开标签）。

## 配额与资源限制

| 项 | 默认 | 说明 |
| --- | --- | --- |
| 会话数上限 | 16 | 超出创建返回 `QUOTA_EXCEEDED` |
| ring 内存预算 | 256 MB | 创建时按 `(当前会话数 + 1) × ringBytes` 估算，超出返回 `QUOTA_EXCEEDED` |
| 每会话 ring | 8 MB | 超过后最旧的 chunk 从内存淘汰，读时返回 `dropped`；journal 不受影响 |
| 单次读取超时上限 | 120000 ms | `timeout` / `timeoutMs` 超过会被截到上限 |
| 单次读取字节上限 | 4 MiB | `maxBytes` 超过会被截到上限；单块超限整块返回 |
| 请求体上限 | 1 MiB | 由 Fastify 限制 |
