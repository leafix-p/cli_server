# 命令行参考

> [文档索引](README.md) · [项目简介](../README.md) · [安装与启动](getting-started.md)

以下命令均写作 `node dist/index.js <命令>`（先在项目根目录执行 `npm run build`）；如果通过 `bin` 安装为全局命令，可以简写为 `ttyhub <命令>`。CLI 是 broker 的客户端：除 `serve`、`shells`、`token` 外，其余命令都需要 broker 已在运行（`mcp --ensure-server` 可在本机自动拉起 serve）。

## 命令总表

| 命令 | 作用 | 支持 `--url` |
| --- | --- | --- |
| `serve [-p 端口] [-b 地址] [-c 配置]` | 启动 broker | — |
| `create serial COM11 -b 115200 [--data-bits 8] [--stop-bits 1] [--parity none] [--rtscts] [--name x]` | 创建串口会话 | 是 |
| `create shell [--shell 预设] [-a 参数]... [--cwd 目录] [--name x]` | 创建终端会话 | 是 |
| `shells` | 列出本机可用的终端预设与解析到的路径 | 否（本地命令） |
| `ports [--json]` | 列出 broker 主机上的串口及占用会话 | 是 |
| `open <port> [-b 115200] [--data-bits 8] [--stop-bits 1] [--parity none] [--rtscts] [--name x] [--no-attach]` | 打开串口并接入本地终端，同端口已有会话则复用 | 是 |
| `ls [--json]` | 列出会话（含 `next`，可作为 AI 初始游标） | 是 |
| `read <id> [--cursor N] [--since N] [--follow] [--timeout ms]` | 增量读取并打印输出 | 是 |
| `send <id> "命令" [--raw] [--wait-prompt] [--timeout ms]` | 写入并等待结果 | 是 |
| `signal <id> int\|break` | 向会话写入 Ctrl-C 或 break 字节 | 是 |
| `attach <id>` | 在本地终端接入已有会话 | 是 |
| `rm <id>` | 删除会话并释放设备 | 是 |
| `token [list]` / `token rotate [角色]` | 查看 / 轮换 token（本地操作） | — |
| `doctor` | 自检：串口列表、服务状态与配置路径 | 是 |
| `mcp [--ensure-server] [--session <id>] [--url <url>] [--token <t>]` | 以 stdio MCP server 提供服务 | 是（`--url`） |

**连接与凭据**：客户端命令默认连接 `http://127.0.0.1:<配置里的端口>`，读取 `~/.ttyhub/config.json` 里的 token。`--url http://host:8848` 可以连远端 broker，但 token 仍来自本机配置（`send` 用 agent 角色 token，其余默认用 operator token）；要连 token 不同的远端，需让本机配置或 `TTYHUB_TOKEN_*` 环境变量与远端一致。`mcp` 另外支持 `--token` 显式指定。`token`、`shells` 是纯本地命令，不访问服务。

## serve

启动 broker，详见 [安装与启动](getting-started.md#启动-broker)。

| 选项 | 说明 |
| --- | --- |
| `-p, --port <port>` | 监听端口 |
| `-b, --bind <addr>` | 监听地址 |
| `-c, --config <path>` | 配置文件路径（默认 `~/.ttyhub/config.json`） |
| `--restore` | 启动时恢复上次仍活跃（非 `closed`、未删除）的会话：复用原 id 与参数，从 journal 尾部回放最近历史并续接 `seq`；本地终端按原 shell/cwd 启动新 PTY，串口按原参数重新打开，失败会话置 `failed` 保留历史。不带该参数时重启后会话不恢复、`seq` 从 1 重新开始（桌面端内嵌引擎默认带 `--restore`） |

## create

```bash
node dist/index.js create serial COM11 -b 115200 --name 板子1
node dist/index.js create serial /dev/ttyUSB0 -b 115200
node dist/index.js create shell                         # 默认 PowerShell（Windows）/ bash（Linux）
node dist/index.js create shell --shell pwsh            # 指定 PowerShell 7
node dist/index.js create shell --shell powershell -a "-NoProfile" --name out
node dist/index.js create shell --shell cmd --cwd <工作目录>
```

| 选项 | 适用 | 说明 |
| --- | --- | --- |
| `-b, --baud <n>` | serial | 波特率，默认 115200（注意选项名是 `--baud`） |
| `--data-bits <n>` | serial | 数据位，5 / 6 / 7 / 8，默认 8 |
| `--stop-bits <n>` | serial | 停止位，1 / 2，默认 1 |
| `--parity <mode>` | serial | 校验：`none` / `even` / `odd` / `mark` / `space`，默认 `none` |
| `--rtscts` | serial | 启用硬件流控 RTS/CTS（默认关闭） |
| `--name <name>` | 两者 | 会话名称 |
| `--shell <name>` | shell | 预设 `powershell` / `pwsh` / `cmd` / `bash` / `wsl`（Linux 还有 `sh` / `zsh` 等），或可执行文件绝对路径 |
| `--cwd <dir>` | shell | 工作目录；未指定时使用默认工作目录（`workspace.defaultDir` / `TTYHUB_WORKDIR`，默认项目根目录下的 `tmp_cli`，自动创建） |
| `-a, --arg <value>` | shell | 追加传给 shell 的参数，可重复 |
| `--url <url>` | 两者 | broker 地址 |

- 成功时输出新会话的 JSON（与 `GET /sessions/:id` 的视图一致：`id`、`kind`、`name`、`state`、`head`、`next`、`createdBy`、`params`）。
- 以 operator 身份创建。`create serial` **不复用**已有会话：同一端口已存在会话时返回 `409 SESSION_EXISTS`；需要复用请用 `open` 或 HTTP `?reuse=true`。
- `open` 同样支持 `--data-bits` / `--stop-bits` / `--parity` / `--rtscts`。`encoding`（`utf8` / `gbk` / `binary`）未作为 CLI 选项暴露：可通过 HTTP `POST /sessions` 的 `encoding` 字段或配置 `defaults.encoding` 指定；会话输出编码已接通。
- shell 预设解析：`powershell` 为 Windows PowerShell 5.1；`pwsh` 为 PowerShell 7+；`cmd` 为 cmd.exe；`bash` 在 Windows 上优先 Git 安装目录下的 Git Bash，找不到再回退 PATH 中的 bash（可能是 WSL）；`wsl` 为 wsl.exe。Linux 上列出 `bash`、`sh`、`zsh`、`powershell`、`pwsh`（`cmd`、`wsl` 在 Linux 恒不可用）。可直接传包含路径分隔符的可执行文件绝对路径（Windows 下正斜杠也可用）。
- 提示：如果 PowerShell 启动时加载 profile 较慢，可以加 `-a "-NoProfile"` 跳过。

## shells

```bash
node dist/index.js shells
```

只列出**本机**（执行该命令的机器）每个预设解析到的可执行文件与是否可用，例如 `✓ powershell /path/to/powershell.exe`、`· pwsh (未安装)`。不访问 broker。

## ports

```bash
node dist/index.js ports
node dist/index.js ports --json
```

列出 broker 主机上检测到的串口：`●` 表示已被某个会话占用，并显示占用会话的 id；`○` 表示未被 CLI Server 占用。`--json` 输出 `PortView` 数组（`path`、`label`、`busy`、`sessionId` 以及厂商/产品 id 等）。可能被其他程序（SecureCRT、PuTTY 等）占用的端口这里显示为空闲，但打开时仍会失败。

## open

```bash
node dist/index.js open COM11 -b 115200
node dist/index.js open COM11 -b 115200 --name 板子1 --no-attach
node dist/index.js open /dev/ttyUSB0 -b 115200
```

`open` 等价于 `create serial` + `attach`，但会复用同端口已有会话：同一端口已有会话时直接接上，不会报 409。

- 先打印 `会话 <id> 已打开 <port> @ <baud>`，然后进入本地终端界面。
- `--no-attach`：只创建/复用会话，不占住当前终端。
- `-b/--baud` 默认 115200；`--name` 只在新建会话时作为会话名。
- 退出终端界面后会话继续存在（由 broker 持有），除非按了 `Ctrl-A q` 关闭会话。

## ls

```bash
node dist/index.js ls
node dist/index.js ls --json
```

每行显示 `id  kind  state  next=<下一个 seq>  name`。`next` 是下一条将分配的 `seq`，可作为 AI 读取新输出的初始游标。`--json` 输出完整会话视图数组（含 `head`、`params`、`createdBy` 等）。

## read

```bash
node dist/index.js read <id>                        # 读取当前未读输出（默认从 cursor 0 起）
node dist/index.js read <id> --cursor 42            # 从上次的 cursor 续读
node dist/index.js read <id> --since 100            # 从 seq 100 开始（作为初始 cursor）
node dist/index.js read <id> --follow               # 持续读取，按 Ctrl-C 退出本地命令
node dist/index.js read <id> --timeout 30000
```

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `--cursor <n>` | 0 | 上次返回的游标 |
| `--since <seq>` | — | 起始游标（未给 `--cursor` 时生效） |
| `--follow` | 关 | 每次拿到结果后继续用返回的 `cursor` 读取 |
| `--timeout <ms>` | 25000 | 单次等待超时 |

- 等待条件固定为静默 800 ms（`until: { silence: 800 }`）；有未读输出会立即返回。只把 `dir: "out"` 的文本写到标准输出，不显示 `in` / `sys` 事件；不剥离 ANSI 转义序列。
- `cursor` 只在当前 broker 进程的生命周期内有效；broker 重启后内存 ring 为空、`seq` 从 1 重新计数。要查跨重启的历史日志请用 HTTP `GET /sessions/:id/log`（见 [HTTP API](http-api.md#查询历史日志)），CLI 没有 `log` 子命令。
- 要按正则/字节数/立即返回等方式等待，请用 HTTP `/read` 的 `until` 条件。

## send

```bash
node dist/index.js send <id> "ls -l"
node dist/index.js send <id> "help" --wait-prompt --timeout 5000
node dist/index.js send <id> "show version" --raw
node dist/index.js send <id> "" --wait-prompt          # 发一个空行试探提示符
```

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `--raw` | 关 | 原样写入，不追加行结束符，也不做半行保护 |
| `--wait-prompt` | 关 | 等待提示符（`waitFor: { prompt: true }`）；不加时等待静默 600 ms |
| `--timeout <ms>` | 10000 | 等待超时，超时后标准错误输出 `[timed out]` |

- 默认走 `line` 模式：写入内容后追加配置的行结束符（`defaults.lineEnding`，默认 `cr` 即 `0x0D`）。
- `send` 使用配置里的 **agent token** 写入；输出只打印返回的 `out` 文本，并已去除 ANSI 转义（`stripAnsi: true`）。
- 提示符检测仅对 shell 会话较可靠；串口设备请用默认的静默等待，或改用 HTTP `pattern` / `silence`。
- 如果不等待或需要精确控制等待条件，可用 HTTP `/write`。

## signal

```bash
node dist/index.js signal <id> int
node dist/index.js signal <id> break
```

- `int`：向会话写入字节 `0x03`（终端中的 Ctrl-C）。
- `break`：向会话写入字节 `0x00`（不是串口的线路 BREAK 信号；对本地终端通常没有效果）。
- 成功输出 `已发送 <kind>`；实际是往设备/进程写字节，需要写权限。

## attach

```bash
node dist/index.js attach <id>
```

在本地终端以 raw 模式接入已有会话：实时渲染 `out` 输出、同步本地终端窗口大小到 PTY、转发键盘输入。只显示输出与错误提示，不显示 `in` / `sys` 事件。

| 按键 | 行为 |
| --- | --- |
| `Ctrl-A` 然后 `d` | 脱离：关闭本地连接，**会话保留**，AI 和其他客户端可继续使用 |
| `Ctrl-A` 然后 `q` | 关闭会话：调用删除接口销毁会话并释放设备（无删除权限时会静默失败），然后脱离 |
| `Ctrl-A` 然后其他字节 | 丢弃 `Ctrl-A`，把该字节原样发给会话 |
| `Ctrl-C` | 作为普通输入字节发给远端会话（用于中断远端命令），不会退出 attach |

`attach` 使用配置里的 operator token，因此具备 operator 的删除权限，`Ctrl-A q` 能关闭任意会话。

## rm

```bash
node dist/index.js rm <id>
```

删除会话并释放设备（串口关闭、终端进程结束），成功输出 `已删除 <id>`。权限同 `DELETE /sessions/:id`：operator 可删任意会话，agent 只能删自己创建的。

## token

```bash
node dist/index.js token                    # 查看三个 token
node dist/index.js token list
node dist/index.js token rotate             # 轮换 operator
node dist/index.js token rotate agent       # 轮换 agent
node dist/index.js token rotate viewer
```

- 纯本地操作，直接读写 `~/.ttyhub/config.json`；运行中的 broker 不会热加载，**轮换后要重启 serve** 才生效。
- 这里只管静态三角色 token。`AgentConnection` 的创建/改权/轮换/吊销由网页「智能体接入」或 `/api/v1/agents` 管理，立即生效并写入同目录 `agents.json`，CLI 不提供管理子命令。
- 详见 [配置、数据与限制](configuration.md#token智能体连接与权限)。

## doctor

```bash
node dist/index.js doctor
node dist/index.js doctor --url http://host:8848
```

自检命令，不修改任何状态：列出本机（执行命令的机器）的串口及 `vid`/`pid`；请求 broker 健康检查并列出当前会话（`id`、`kind`、`state`、串口路径）；打印默认配置路径 `~/.ttyhub/config.json`。服务未运行时提示 `服务: 未运行（先执行 ttyhub serve）`。它不做端口占用标注；要看占用会话用 `ports` 或 `ls`。

## mcp

```bash
node dist/index.js mcp
node dist/index.js mcp --ensure-server
node dist/index.js mcp --session <id>
node dist/index.js mcp --url http://host:8848 --token <token>
```

以 stdio MCP server 提供服务（15 个工具——含纯本地的 `get_usage` 用法查询——与 `instructions` 和 broker 的 HTTP `/mcp` 共用同一实现）；`--token` 可传 `AgentConnection` token。连接后 `initialize` 返回简版参数使用说明，智能体可调用 `get_usage({})` / `get_usage({tool})` / `get_usage({topic})` 主动查用法。工具、参数、HTTP 接入与客户端配置见 [AI 与 MCP 接入](mcp.md)。

## 哪些事 CLI 不做

以下能力目前只有 HTTP 接口或网页控制台提供，可以用 curl 或自己写客户端：

- 查询磁盘历史日志 `GET /sessions/:id/log`、导出完整日志 `GET /sessions/:id/export`；
- 读取/修改会话设置 `PATCH /sessions/:id`（改名、重开串口、重启终端）、手动重连 `POST /sessions/:id/reconnect`；
- 浏览 broker 主机目录 `GET /fs/dirs`；
- 带自定义 `until` 条件（`pattern` / `bytes` / `idle` / `prompt`）的读取。
- 智能体连接管理的全部操作、事件长轮询 `GET /events`、租约 REST、审计查询、客户端模板渲染；MCP 工具（含 `lease_session`/`wait_events`/`read_log` 等）已可通过 `ttyhub mcp` 使用。

参见 [HTTP 与 WebSocket API](http-api.md)。
