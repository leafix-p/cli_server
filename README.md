# TTYHub

> 一个进程独占设备，人和 AI 都只是订阅者。

让人和 AI 同时读写同一个串口或 PTY 会话，不再互相抢设备节点。

## 为什么需要它

| 场景 | 冲突 |
| --- | --- |
| 你用 SecureCRT / PuTTY / QSerial 看 COM11，AI 的 shell 工具同时想读同一个口 | 串口是独占设备，第二个进程 open 直接失败 |
| 即使能共享打开 | 字节流是排他消费，一方读走的另一方永远看不到 |
| AI 跑编译/烧录，你想实时看输出 | 只能抢同一个终端窗口，或反复问 AI 要日志 |
| AI 的每条命令是独立进程 | `cd`、环境变量、后台服务全部丢失 |

TTYHub 让一个进程独占设备，其余客户端都作为订阅者接入。设备输出写入环形缓冲和磁盘 journal，人和 AI 各自维护游标增量读取；AI 的写接口支持在一次调用里完成写入、等待提示符和读取输出。

## 快速开始

### 1. 环境

- Node.js 24+（原生模块 `serialport` / `node-pty` 走 N-API，无需编译工具链）
- Windows 10/11 或 Linux

### 2. 安装与构建

```bash
npm install
npm run build          # 打包 CLI 与 Web UI
```

### 3. 启动

```bash
# 只给本机用
node dist/index.js serve --bind 127.0.0.1 --port 8848

# 局域网可访问（手机/同事都能连）
node dist/index.js serve --bind 0.0.0.0 --port 8848

# 也可以直接
npm run serve
```

启动日志会打印三个 token，同时写入 `~/.ttyhub/config.json`。

停止服务：前台启动的直接在对应终端按 `Ctrl-C`；后台或 MCP 自动拉起的，按端口查出 PID 后结束进程：

```bash
# Windows
netstat -ano | findstr :8848
taskkill /PID <PID> /F

# Linux
lsof -i :8848
kill <PID>
```

## 一键启动脚本（Windows）

项目根目录的 `run.cmd` 包了常用操作，参数直接透传给 `scripts/run.ps1`：

| 命令 | 作用 |
| --- | --- |
| `run.cmd` | 自动挑空闲端口启动，打印 token，并把 operator token 复制到剪贴板 |
| `run.cmd -Restart` | 有实例在跑就直接停掉重开 |
| `run.cmd -Status` | 只查看状态，不改动任何东西 |
| `run.cmd -Stop` | 停止服务（`-Stop -Port 8849` 只停指定端口） |
| `run.cmd -Foreground` | 前台运行，Ctrl+C 停止 |
| `run.cmd -Port 9000` | 手动指定端口 |

- 8848 被占用时自动顺延试下一个空闲端口，并把新端口写回 `config.json`，CLI 子命令仍然连得上。
- 后台启动的日志在 `.ttyhub/logs/`（stdout 有缓冲，要看实时日志用 `-Foreground`），PID 和端口记在 `.ttyhub/run-state.json`。
- 其余开关见 `scripts/run.ps1` 开头的注释：`-Open`、`-NoClipboard`、`-Build`、`-Force`。

## 三种 token

| 角色 | 能做什么 | 给谁 |
| --- | --- | --- |
| `operator` | 读写、删除任意会话 | 你自己 |
| `agent` | 读写、删除自己创建的会话 | AI / MCP |
| `viewer` | 只读，WebSocket 输入会被丢弃 | 手机、旁观者 |

查看：`node dist/index.js token`  
轮换：`node dist/index.js token rotate agent`（**轮换后需重启 serve 才生效**）

## 人类怎么用

### 方式一：浏览器

打开 `http://<你的IP>:8848`，粘贴 token 登录：

- 左侧「调试串口」选端口（列表自动枚举，也可直接输入 `COM11`）和波特率（预设 9600~1500000，也可直接输入任意值），点「打开端口」就得到一个串口终端
- 「本地终端」新建 PTY 会话（powershell / pwsh / cmd / bash / wsl）
- 点已有会话打开标签，会话行右侧 `×` 关闭并释放设备
- 多标签同时看多个会话
- 用 `viewer` token 登录就是只读模式（输入被服务端丢弃）

### 方式二：本地终端 attach

```bash
node dist/index.js ports                       # 先看有哪些口、哪些已被占用
node dist/index.js open COM11 -b 115200        # 打开串口并直接进入终端
node dist/index.js ls
node dist/index.js attach <id>
```

- `open` 等价于 `create serial` + `attach`：同一端口已有会话时直接接上已有的，不会报 409
- `open COM11 -b 115200 --no-attach` 只建会话不占终端
- `Ctrl-A d` 脱离（会话保留，AI 仍可继续用）
- `Ctrl-A q` 关闭会话（释放设备）

### 选择终端

`shell` 会话通过 PTY 启动真实的终端进程，支持五种预设（路径自动解析）：

| 预设 | 实际程序 | 说明 |
| --- | --- | --- |
| `powershell` | Windows PowerShell 5.1 | Windows 默认 |
| `pwsh` | PowerShell 7+ | 若已安装 |
| `cmd` | cmd.exe | 最轻量 |
| `bash` | WSL / Git Bash | 若已安装 |
| `wsl` | wsl.exe | 进默认发行版 |

```bash
node dist/index.js shells                       # 列出本机可用终端
node dist/index.js create shell                 # 默认 PowerShell
node dist/index.js create shell --shell pwsh    # 指定 PowerShell 7
node dist/index.js create shell --shell powershell -a "-NoProfile"
node dist/index.js create shell --shell cmd --cwd <工作目录>
```

`-a` 可重复，用于给 shell 传参。上面 `-NoProfile` 会跳过 PowerShell 的 profile（本机 conda 会在 profile 里注入 `(base)` 并让启动变慢，实测加上后约 1.2s 可执行命令）。

也可以直接传可执行文件的绝对路径（例如 PowerShell 7 安装目录下的 `pwsh.exe`）。

### 命令行命令

| 命令 | 作用 |
| --- | --- |
| `serve [-p 端口] [-b 地址]` | 启动 broker |
| `create serial COM11 -b 115200 [--name x]` | 创建串口会话 |
| `create shell [--shell 预设] [-a 参数] [--cwd 目录]` | 创建终端会话 |
| `shells` | 列出本机可用终端与解析到的路径 |
| `ports [--json]` | 列出本机串口（含占用会话） |
| `open <port> [-b 115200] [--name x] [--no-attach]` | 打开串口并接入终端 |
| `ls [--json]` | 列出会话（含 `next`，可作为 AI 初始游标） |
| `read <id> [--follow] [--cursor N]` | 增量读取输出 |
| `send <id> "命令" [--raw] [--wait-prompt]` | 写入并等待结果 |
| `signal <id> int\|break` | 发 Ctrl-C 或 break |
| `attach <id>` | 本地终端接入 |
| `rm <id>` | 关闭并删除会话 |
| `token [list\|rotate] [角色]` | 查看/轮换 token |
| `doctor` | 自检：串口列表、服务状态、配置路径 |
| `mcp [--ensure-server]` | 以 stdio MCP 提供服务 |

所有客户端命令都支持 `--url http://host:8848` 连远端 broker。

## AI 怎么用

### 已接入 DeepSeek Harness（MCP）

在 DSH 的 profile patch 里加一段（`~/.dsh/profiles/<你的 profile>/cordis.patch.yml`），重载后可用：

| 工具 | 作用 |
| --- | --- |
| `mcp__ttyhub__create_session` | `{kind:"serial", path:"COM11", baudRate:115200, reuse:true}` 或 `{kind:"shell", shell:"powershell"}` |
| `mcp__ttyhub__list_ports` | 列出本机串口及占用状态，打开串口前先查端口名 |
| `mcp__ttyhub__list_sessions` | 列出会话，拿 `next` 当初始 cursor |
| `mcp__ttyhub__read_session` | 增量读：`{id, cursor, silence/pattern, timeout}` |
| `mcp__ttyhub__write_session` | 写 + 等结果：`{id, data, waitPrompt:true}` |
| `mcp__ttyhub__signal_session` | `{id, kind:"int"}` |
| `mcp__ttyhub__close_session` | 关闭会话 |

在开发板上执行命令并取结果时，通常直接调用 `write_session({id, data, waitPrompt:true})`，一次返回完整输出（实测 135ms）。

### 其他 MCP 客户端

把 `<项目目录>` 换成你克隆本项目的路径（Windows 下正斜杠可直接用）。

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

`--ensure-server` 会在服务未运行时自动拉起；也可用 `--url` / `--token` 显式指定。

### 直接 HTTP

```bash
TOKEN=<operator-token>
BASE=http://127.0.0.1:8848/api/v1

# 建串口会话
curl -s -X POST $BASE/sessions -H "authorization: Bearer $TOKEN" \
  -d '{"kind":"serial","path":"COM11","baudRate":115200}'

# 先看本机有哪些串口（busy/sessionId 表示已被会话占用）
curl -s $BASE/ports -H "authorization: Bearer $TOKEN"

# 读增量（cursor 用上次返回的 cursor）
curl -s -X POST $BASE/sessions/<id>/read -H "authorization: Bearer $TOKEN" \
  -d '{"cursor":0,"until":{"silence":800},"timeout":25000}'

# 写 + 等提示符 + 拿回输出（一次调用完成）
curl -s -X POST $BASE/sessions/<id>/write -H "authorization: Bearer $TOKEN" \
  -d '{"data":"ls -l","mode":"line","cursor":0,"waitFor":{"prompt":true},"timeoutMs":10000}'

# 跨重启的历史
curl -s "$BASE/sessions/<id>/log?sinceSeq=0&grep=panic" -H "authorization: Bearer $TOKEN"
```

## 核心概念

### 会话（Session）

会话由服务进程持有，不随客户端断开而结束。所有客户端（Web、CLI、MCP、curl）都是它的订阅者。

同一设备同一时刻只允许一个会话持有：重复创建返回 `409 SESSION_EXISTS` 并带 `existingId`；加 `?reuse=true` 则直接复用。

### 游标（cursor）

每个会话维护单调递增的 `seq`。客户端记住上次的 `cursor`，下次从 `cursor + 1` 续读，既不重复也不漏数据，且各客户端互不影响。

- 被环形缓冲挤掉时返回 `dropped: {from, to}`，从 `to` 继续
- 响应里的 `more: true` 表示被 `maxBytes` 截断，应立即续读
- `cursor` 只在当前进程生命周期内有效，跨重启用 `/log?sinceSeq=`

### until 条件（满足任一即返回）

| 条件 | 语义 | 建议用途 |
| --- | --- | --- |
| `silence: 800` | 最后一条输出后静默 800ms | 串口、通用 |
| `pattern: "done"` | 输出命中正则 | 找特定日志 |
| `bytes: 4096` | 新增字节数达标 | 分页拉大段 |
| `idle: true` | 无数据则立即返回 | 探测有没有新东西 |
| `prompt: true` | 行尾是提示符 | **仅 shell 会话** |

注意：只要已有未读输出就会立即返回，不会空等到超时；只有在没有新数据时才进入等待。

`timeout` 默认 25s，必须小于 AI 工具的超时（常见 30s）。

### 输入冲突保护

你在终端里输入到一半时，AI 通过 `mode:"line"` 写入会先补一个回车再发送命令，避免 `ps -ef` 和 `ls` 拼成 `ps -efls`。

## HTTP 接口

Base：`/api/v1`。CLI/MCP 用 `Authorization: Bearer <token>`；浏览器用 HttpOnly cookie + `X-CSRF-Token` + Origin 同源校验。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 健康检查（匿名） |
| POST | `/login` | token 换 cookie + csrf（匿名） |
| GET | `/shells` | 可用终端列表（名称、路径、是否可用） |
| GET | `/ports` | 本机串口列表（`path`/`label`/`busy`/`sessionId`） |
| GET | `/sessions` | 会话列表（含 `head`/`next`） |
| POST | `/sessions[?reuse=true]` | 创建；`reuse` 复用同设备会话 |
| GET | `/sessions/:id` | 详情 |
| PATCH | `/sessions/:id` | 改 `name`（`writerPolicy` 仅记录） |
| DELETE | `/sessions/:id` | 销毁 |
| POST | `/sessions/:id/read` | 增量读 + until（也支持 GET + query） |
| POST | `/sessions/:id/write` | 写入 + waitFor |
| POST | `/sessions/:id/signal` | `{kind:"int"\|"break"}` |
| GET | `/sessions/:id/log` | 历史：`sinceSeq` / `limit` / `grep` |
| WS | `/ws/sessions/:id` | 双向流（浏览器 cookie；CLI `?token=`） |

## 配置文件

`~/.ttyhub/config.json`（首次启动自动生成）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `bind` / `port` | `0.0.0.0` / `8848` | 监听地址 |
| `dataDir` | `~/.ttyhub/data` | journal 与元数据位置 |
| `tokens.operator/agent/viewer` | 随机生成 | 三个角色 token |
| `defaults.ringBytes` | 8 MB | 每会话内存环形缓冲 |
| `defaults.readTimeoutMs` | 25000 | read 默认超时 |
| `defaults.silenceMs` | 800 | 默认静默判定 |
| `defaults.maxBytes` | 256 KB | 单次读上限 |
| `defaults.lineEnding` | `cr` | 行模式结束符 |
| `defaults.encoding` | `utf8` | 派生文本编码，可改 `gbk` |
| `shell.default` | `powershell`（Windows）/ `bash` | 默认终端预设 |
| `limits.maxSessions` | 16 | 会话数上限 |
| `limits.ringBytesTotal` | 256 MB | 内存总量上限 |

环境变量可覆盖 token：`TTYHUB_TOKEN_OPERATOR` / `_AGENT` / `_VIEWER`。

## 排错

**串口打不开（`PORT_BUSY`）**
1. 先确认不是自己占的：`node dist/index.js ls`，看有没有同一 `path` 的会话
2. 再关掉 SecureCRT / PuTTY / QSerial（Windows 无法查出具体占用进程）
3. `node dist/index.js doctor` 可列出当前串口与占用会话

**端口已被占用**
serve 启动时会探测 `/health`，发现已有实例会直接退出并提示。换端口：`--port 8849`。

**板子/设备没有输出**
- 波特率不对最常见，先确认板子的调试波特率
- 发一个回车试探：`send <id> "" --wait-prompt`，看是否返回提示符
- 中文乱码说明设备输出不是 UTF-8，用 HTTP 创建时传 `"encoding":"gbk"`（MCP 暂未暴露该参数）

**`AttachConsole failed` 堆栈**
node-pty 的 ConPTY 辅助进程在非交互会话中会崩溃并打印堆栈。这不影响 PTY 功能，但可能留下未清理的子进程。前台正常运行时一般不出现。

**401 / 403**
- 401：token 缺失或错误
- 403：`viewer` 试图写、`agent` 试图删他人会话、cookie 请求缺少 CSRF

## 已知限制（诚实清单）

| 项 | 现状 |
| --- | --- |
| `writerPolicy`（shared / exclusive-lease / human-only） | 参数能存，但尚未强制生效，目前都是 shared 行为 |
| `stripEcho` | 参数已解析但未实现，AI 仍会看到自己命令的回显 |
| `serve --restore` | 参数已接受但未实现；重启后 seq 从 1 重新计数 |
| `idleTimeoutMs` | 配置项存在但未实现自动回收，需手动 `rm` |
| 串口 `prompt:true` | 不可靠，串口会话请用 `silence` |
| ring 容量 | 115200 下 8 MB ≈ 12 分钟，超出后早期数据被淘汰（journal 仍保留） |
| MCP `create_session` | 未暴露 `encoding`，GBK 设备需用 HTTP 创建 |
| `bash` 预设 | Windows 上解析到 `System32\bash.exe`（WSL），Git Bash 仅在存在时优先 |
| 网页串口面板 | 固定 8N1、无流控；需要 `dataBits`/`parity`/`rtscts` 时用 HTTP 或 `create serial` |
| ConPTY 辅助进程 | 会打印 `AttachConsole failed`，不影响主功能 |

## 开发

> 本机专属路径（项目目录、DSH profile、串口名）不写进本文件，记录在已被 gitignore 的 `.ttyhub-local.md` 里。

```bash
npm test           # vitest，82 个用例
npm run typecheck  # tsc --noEmit
npm run build      # CLI + Web UI
```

- 设计文档：`docs/superpowers/specs/2026-12-11-ttyhub-terminal-broker-design.md`
- 实施计划：`docs/superpowers/plans/2026-12-11-ttyhub.md`
- 冒烟脚本：`scripts/e2e-check.mjs`（需服务在跑）、`scripts/mcp-probe.mjs`

### 目录

```
src/
  core/       ring / decoder / session / registry / locks / journal / prompt / ports
  adapters/   serial（serialport）/ shell（node-pty）
  server/     fastify 路由、鉴权、WebSocket
  cli/        attach、HTTP 客户端
  mcp/        MCP stdio server
web/          xterm.js 前端（vite 构建到 public/）
test/         82 个 vitest 用例
```
