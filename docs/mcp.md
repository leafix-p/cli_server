# AI 与 MCP 接入

> [文档索引](README.md) · [项目简介](../README.md) · [HTTP 与 WebSocket API](http-api.md)

cli server 让 AI 与人看同一条设备流。AI 有两种接入方式：

1. **MCP stdio server**：`node dist/index.js mcp` 暴露 7 个工具，适合支持 MCP 的客户端（DeepSeek Harness、Claude Desktop、Cursor 等）。它内部通过 HTTP 访问 broker。
2. **直接 HTTP / WebSocket**：适合脚本、自定义 Agent 或现有工具链，接口见 [HTTP 与 WebSocket API](http-api.md)。

两种方式都要求 broker 已在运行（`node dist/index.js serve`），或 MCP 启动时加 `--ensure-server` 自动拉起。

## 启动 MCP server

```bash
node dist/index.js mcp                         # 连接默认地址，使用配置里的 agent token
node dist/index.js mcp --ensure-server         # 服务未运行时后台拉起 serve，最多等约 5 秒健康检查
node dist/index.js mcp --session <会话id>      # 设默认会话：read/write/signal/close 省略 id 时作用于它
node dist/index.js mcp --url http://host:8848 --token <token>   # 显式指定 broker 与凭据
```

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `--url <url>` | `http://127.0.0.1:<配置里的端口>` | broker 的 HTTP 地址 |
| `--token <token>` | 配置里的 `agent` token | 调 broker 用的凭据；角色决定权限（见下文「权限」） |
| `--session <id>` | 无 | 默认会话 id |
| `--ensure-server` | 关 | 先探测 `<url>/api/v1/health`，不是 cli server 就用当前 Node 入口在后台拉起 `serve`（不带交互窗口），轮询到健康检查通过；约 5 秒内起不来则报错 `无法启动 ttyhub serve，请手动运行`。它用的是配置里的端口，若 `--url` 指向别的端口请自行先启动 |

MCP 通过标准输入输出通信，不会往 stdout 打印日志；由客户端以子进程方式拉起，不要手工在交互终端里运行它。

## MCP 工具

下表是 MCP 协议里的裸工具名；在客户端中通常带服务器前缀，例如服务器名为 `ttyhub` 时是 `mcp__ttyhub__create_session`。

| 工具 | 作用 | 关键参数 |
| --- | --- | --- |
| `create_session` | 创建串口或终端会话 | `kind`（必填，`serial` / `shell`）；串口：`path`、`baudRate`、`name`、`reuse`；终端：`shell`、`args`、`cwd`、`cols`、`rows`、`name` |
| `list_ports` | 列出 broker 主机的串口及占用状态，打开串口前先调用它拿端口名 | 无 |
| `list_sessions` | 列出会话，返回 `id`、`state`、`head`、`next` 等 | 无 |
| `read_session` | 增量读取会话输出，返回 JSON 文本（含 `chunks`、`cursor`、`dropped`、`more`、`matched`、`timedOut`、`state`） | `id`、`cursor`（默认 0）、`silence`、`pattern`、`timeout`（默认 25000）、`maxBytes` |
| `write_session` | 写入并可选等待输出，一次调用拿到命令结果 | `data`（必填）、`id`、`mode`（`line` / `raw`，默认 `line`）、`waitPrompt`、`pattern`、`timeoutMs`（默认 10000） |
| `signal_session` | 发送 Ctrl-C 或 break | `kind`（必填，`int` / `break`）、`id` |
| `close_session` | 关闭并销毁会话，释放设备 | `id` |

`read_session`、`write_session`、`signal_session`、`close_session` 的 `id` 可省略——此时使用启动参数 `--session` 指定的默认会话；既没有传 `id` 也没有默认会话时，工具返回 `isError: true` 的文本 `missing id：当前 MCP 没有 --session 默认会话，请显式传 id（先 list_sessions 拿会话 id）`。`create_session`、`list_ports`、`list_sessions` 不需要 id。

### create_session

```jsonc
// 串口：先 list_ports 查端口名；reuse:true 时复用已打开的同一端口会话而不是报 409
{ "kind": "serial", "path": "COM11", "baudRate": 115200, "reuse": true }

// 本地终端：shell 可以是 powershell / pwsh / cmd / bash / wsl 等预设，或可执行路径
{ "kind": "shell", "shell": "powershell", "name": "构建" }

// 带工作目录、启动参数和初始窗口大小
{ "kind": "shell", "shell": "pwsh", "cwd": "D:/work/demo", "args": ["-NoProfile"], "cols": 120, "rows": 30 }
```

- `baudRate` 未传时默认 115200；`shell` 未传时用配置里的 `shell.default`（Windows 为 `powershell`，Linux 为 `bash`）；`cwd` 未传或为空时默认是项目根目录下的 `tmp_cli`（服务端自动创建），显式传入的路径原样使用。
- `reuse: true` 只对串口的 `path` 生效；终端会话每次都新建。
- 未暴露的创建参数：串口 `dataBits` / `stopBits` / `parity` / `rtscts`、会话编码 `encoding`。需要串口非 8N1、流控等时用 HTTP `POST /sessions` 创建。
- 返回创建后的会话 JSON（`id`、`kind`、`name`、`state`、`head`、`next`、`createdBy`、`params`）。

### read_session

- `cursor` 默认 **0**：会把当前 ring 里还保留的历史全部读出来；只想看新输出时传 `list_sessions` 返回的 `next`，或上次响应里的 `cursor`。
- 默认等待条件为静默 800 ms（未指定 `silence` / `pattern` 时）。`silence` 与 `pattern` 同时给出时先满足任一即返回；`pattern` 是正则，匹配去除 ANSI 后的文本（跨 chunk 保留尾部 4 KB 窗口）。
- `timeout` 默认 25000 ms（服务端上限 120000）；`maxBytes` 默认 256 KB（上限 4 MB）。响应里的 `more: true` 表示被 `maxBytes` 截断，应立即从返回的 `cursor` 续读；`dropped` 非空表示该段已被内存环形缓冲淘汰，从 `dropped.to`（或响应 `cursor`）继续。
- 返回的文本保留原始 ANSI 转义序列（MCP 工具没有暴露 `stripAnsi`；需要干净文本可用 HTTP 读接口加 `stripAnsi: true`）。

### write_session

| 参数 | 说明 |
| --- | --- |
| `data` | 要写入的字符串（必填） |
| `id` | 会话 id，省略时用默认会话 |
| `mode` | `line`（默认）：追加行结束符并启用半行保护；`raw`：原样写入 |
| `waitPrompt` | `true` 时等到提示符出现再返回（`waitFor: { prompt: true }`） |
| `pattern` | 等到输出匹配该正则再返回（`waitFor: { pattern: ... }`）；**同时给出 `pattern` 和 `waitPrompt` 时 `pattern` 优先** |
| `timeoutMs` | 等待上限，默认 10000 ms |

- 既没有 `pattern` 也没有 `waitPrompt` 时，写完立即返回当前可读到的响应（不等待）；MCP 工具没有暴露静默等待或 `cursor`、`stripAnsi` 参数。
- 在开发板上执行命令并取结果时，通常直接调用 `write_session({id, data:"ls -l", waitPrompt:true})`，一次返回完整输出。若提示符样式识别不到，改用 `pattern` 匹配命令输出里的结束标记，或者先用 `write_session` 写入，再用 `read_session` 等静默。
- 串口会话不建议依赖 `waitPrompt`（提示符检测对串口不可靠），请用 `pattern` 或后续 `read_session` 的静默等待。
- 返回写入接口的 JSON：`written`（实际写入字节数）、`chunks`、`cursor`、`dropped`、`more`、`matched`、`timedOut`、`state` 等。文本保留原始 ANSI 转义。
- 人类在终端里输入到一半时，`mode:"line"` 的写入会先补一个回车再发送，避免 `ps -ef` 和 `ls` 拼成 `ps -efls`。

### signal_session / close_session

- `signal_session {kind:"int"}` 向会话写入 `0x03`（Ctrl-C）；`{kind:"break"}` 写入 `0x00`（不是串口的线路 BREAK 信号）。
- `close_session` 相当于 `DELETE /sessions/:id`，关闭适配器/PTY、释放设备并删除会话。成功后返回 `{ok:true}`。

### 权限

MCP server 用 `--token`（默认配置里的 `agent` token）调 broker，所以：

- 用默认的 agent token 创建会话时，`createdBy` 为 `agent`（显式用 operator token 时记为 `operator`）；
- `close_session` 能否成功取决于 token：**默认的 agent token 只能关闭自己创建的会话**，对 operator 创建的会话会得到 `isError` 错误文本；用 `--token <operator-token>`、在网页以 operator 登录后复制配置，或把该连接的权限手动配置为 `operator`，才能关闭任意会话；
- `viewer` 的 token 可以读，但写入、关闭会被拒绝（返回 `isError` 工具结果，不抛协议错误）。

### 每条 MCP 连接的权限

网页「MCP 连接」弹窗里可以为**当前会话的这条 MCP 连接**单独配置权限，而不必沿用网页登录角色：

- `operator` 可选择 `viewer`（只读）、`agent`（读写，只能关闭自己创建的会话）、`operator`（完全控制，可管理任意会话）。`agent` / `viewer` 只能只读查看，不能修改。
- 首次修改权限时，服务端为该会话签发一条**连接专属 token**（不再是任何静态角色 token）；之后修改权限沿用同一 token，已复制的配置立刻按新权限生效——降权立即收回写/删能力，升级立即获得对应能力。
- 只有 `operator` 可以调用权限修改接口；低权限角色读取同一会话时只会拿到不高于自身角色的凭据，不会泄露高权限连接 token。会话删除后专属 token 立即失效；服务重启后会话与连接凭据一并清空（本功能不跨进程持久化）。
- 通过 `--token` 显式传入静态或专属 token 的 MCP server 都按下文工具权限工作；专属 token 的角色以服务端当前配置为准。

工具调用出错时，MCP 返回 `isError: true` 的文本结果（例如 `ApiError: FORBIDDEN: …`、`ApiError: PORT_BUSY: …`），不会使服务崩溃。

## 在网页里生成连接配置

在网页控制台选中会话后点标签右上角「MCP」，弹窗会生成针对当前会话的本地与局域网两套连接配置，并可手动配置这条连接的权限：

![MCP 连接弹窗：当前会话的连接配置](images/mcp-connection.png)

- 配置默认以 `<token>` 打码显示，点「显示 token」才会明文展示；修改「连接权限」后 token 会切换为该连接的专属 token（仍默认打码，改动权限时自动重新打码）。
- 「连接地址」可切换预览 `本地连接` / `局域网连接`，底部「复制本地配置」「复制局域网配置」分别复制带真实 token 的完整 JSON。本地地址为 `http://127.0.0.1:<端口>`；局域网地址优先使用当前浏览器的非回环 Host，从本机打开时自动探测实体网卡的私有 IPv4。仅监听回环地址（如 `--bind 127.0.0.1`）时不生成局域网配置，界面禁用对应按钮并提示原因。
- 生成的内容包含 `command`（当前 Node 可执行文件）、`args`（当前入口、`mcp`、`--url`、`--session <id>`、`--token <连接 token>`）、以及可直接粘贴到 MCP 客户端配置里的 `mcpServers` 片段，服务器名为 `ttyhub-<会话id>`。两份配置只有 `--url` 不同；复制到其他机器使用时，目标机器仍需安装 cli_server 并具备相同的 Node/入口路径，或按实际位置调整 `command` / `args`。
- 弹窗文案列出的目标客户端：DSH / Claude Desktop / Cursor 等任意 MCP 客户端。带真实 token 的配置等同于该角色的凭据，不要提交到仓库或发到公共渠道。

## 接入 DeepSeek Harness（DSH）

在 DSH 的 profile patch 里加一段 MCP 配置（`~/.dsh/profiles/<你的 profile>/cordis.patch.yml`），重载后可用。配置内容可用网页弹窗复制，或按下面的通用 JSON 结构手写。DSH 里工具名带服务器前缀，当服务器名为 `ttyhub` 时：

| 工具 | 作用 |
| --- | --- |
| `mcp__ttyhub__create_session` | `{kind:"serial", path:"COM11", baudRate:115200, reuse:true}` 或 `{kind:"shell", shell:"powershell"}` |
| `mcp__ttyhub__list_ports` | 列出串口及占用状态，打开串口前先查端口名 |
| `mcp__ttyhub__list_sessions` | 列出会话，拿 `next` 当初始 cursor |
| `mcp__ttyhub__read_session` | 增量读：`{id, cursor, silence/pattern, timeout}` |
| `mcp__ttyhub__write_session` | 写 + 等结果：`{id, data, waitPrompt:true}` |
| `mcp__ttyhub__signal_session` | `{id, kind:"int"}` |
| `mcp__ttyhub__close_session` | 关闭会话 |

使用网页弹窗生成的配置时服务器名是 `ttyhub-<会话id>`，以 DSH 实际列出的工具名为准；`--session` 已绑定会话，因此读写时可省略 `id`。

## 其他 MCP 客户端

把 `<项目目录>` 换成你克隆本项目的路径（Windows 下正斜杠可直接用）：

```json
{
  "mcpServers": {
    "ttyhub": {
      "command": "node",
      "args": ["<项目目录>/dist/index.js", "mcp", "--ensure-server"]
    }
  }
}
```

带默认会话与显式 token 的写法（等价于网页弹窗生成的内容）：

```json
{
  "mcpServers": {
    "ttyhub-<会话id>": {
      "command": "node",
      "args": [
        "<项目目录>/dist/index.js",
        "mcp",
        "--url", "http://127.0.0.1:8848",
        "--session", "<会话id>",
        "--token", "<token>"
      ]
    }
  }
}
```

- `--ensure-server` 在服务未运行时自动拉起；`--url` / `--token` 可显式指定 broker 地址和凭据（默认回退到本机配置与 agent token）。
- `--ensure-server` 拉起的 serve 使用本机配置的端口与 token；跨机或自定义端口时建议先手动启动 broker。

## 直接 HTTP 调用

不经过 MCP 也可以直接用 HTTP；下面示例为 bash 语法（Git Bash / WSL / Linux）。每个带请求体的 POST 都要带 `content-type: application/json`，否则 Fastify 会因不支持的媒体类型报错。

```bash
TOKEN=<operator-token>
BASE=http://127.0.0.1:8848/api/v1

# 建串口会话（可选 dataBits / stopBits / parity / rtscts；?reuse=true 复用同端口会话）
curl -s -X POST "$BASE/sessions" -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"kind":"serial","path":"COM11","baudRate":115200}'

# 先看 broker 主机有哪些串口（busy/sessionId 表示已被会话占用）
curl -s "$BASE/ports" -H "authorization: Bearer $TOKEN"

# 读增量（cursor 用上次返回的 cursor；until 可给 silence / pattern / bytes / idle / prompt）
curl -s -X POST "$BASE/sessions/<id>/read" -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"cursor":0,"until":{"silence":800},"timeout":25000}'

# 写 + 等提示符 + 拿回输出（一次调用完成）
curl -s -X POST "$BASE/sessions/<id>/write" -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"data":"ls -l","mode":"line","cursor":0,"waitFor":{"prompt":true},"timeoutMs":10000}'

# 跨重启的历史（grep 为子串过滤）
curl -s "$BASE/sessions/<id>/log?sinceSeq=0&grep=panic" -H "authorization: Bearer $TOKEN"

# 导出完整输出日志到文件
curl -s "$BASE/sessions/<id>/export" -H "authorization: Bearer $TOKEN" -o session.log
```

各字段的精确含义、响应结构和错误码见 [HTTP 与 WebSocket API](http-api.md)。

## AI 使用建议

- **时间预算**：`read` 的 `timeout` 默认 25 秒，要小于 AI 工具自身超时（常见 30 秒）；`write` 的 `timeoutMs` MCP 默认 10 秒。超时返回的是 `timedOut: true`，已收到的输出仍在 `chunks` 里，用 `cursor` 续读即可，不要从头重读。
- **用游标续读**：每次记住响应里的 `cursor`；`more:true` 立即续读；`dropped` 非空说明内存 ring 已淘汰该段，想找回完整历史查 `GET /log` 或磁盘 journal。
- **一次写入拿结果**：本地终端用 `waitPrompt`；提示符识别不到或串口场景用 `pattern`（如让命令输出一个结束标记），或先写再用 `read_session` 等静默。
- **独占与复用**：串口同一时刻只能有一个会话持有。需要复用已有会话时传 `reuse:true`（或 `?reuse=true`），不要重复创建。
- **权限**：不删除别人的会话就用 agent token；需要关闭任意会话、或要让对方的 MCP 拥有 operator 权限时，才使用 operator 角色的配置或在网页里把该连接的权限配置为 `operator`。仅在需要收回权限时把对应连接降为 `viewer`，已复制的配置会立即生效。
- **原始字节**：响应中的 `text` 是 UTF-8 解码后的派生文本，`binary:true` 时以 `data`（base64 原始字节）为准；当前会话输出解码未接通 GBK（见 [已知限制](configuration.md#已知限制)）。
