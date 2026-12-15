# 安装与启动

> [文档索引](README.md) · [项目简介](../README.md)

## 环境要求

- **Node.js 24+**（原生模块 `serialport` / `node-pty` 走 N-API，正常安装无需 C++ 编译工具链）。
- **操作系统**：Windows 10/11 或 Linux。
- **浏览器**：现代浏览器即可使用控制台与日志导出；「实时保存」依赖 File System Access API 且仅 localhost/HTTPS 可用，详见 [网页控制台](web-console.md#标签工具栏)。

## 安装与构建

```bash
npm install
npm run build          # 打包 CLI 与 Web UI
```

`npm run build` 依次执行：

1. `build:cli`：用 tsup 把 `src/index.ts` 打包为 `dist/index.js`（ESM，target node24），即 `node dist/index.js` 入口。
2. `build:web`：用 vite 把 `web/` 构建到 `public/`。

`dist/` 与 `public/` 都是构建产物，已在 `.gitignore` 中，不随仓库提交。修改源码或前端后需要重新构建；只运行已有构建产物时不需要构建。

> **从项目根目录启动**：服务从「启动时的当前目录」下的 `public/` 提供网页。`run.cmd` 会自动切到项目根目录；手工启动 `node dist/index.js serve` 时请先 `cd` 到项目根目录，否则 Web UI 会 404（API 仍可用）。

## 启动 broker

### 手工启动

```bash
# 只给本机用
node dist/index.js serve --bind 127.0.0.1 --port 8848

# 局域网可访问（手机/同事/其他机器上的 AI 都能连）
node dist/index.js serve --bind 0.0.0.0 --port 8848

# 等价于默认参数（0.0.0.0:8848）
npm run serve
```

`serve` 的选项：

| 选项 | 说明 |
| --- | --- |
| `-p, --port <port>` | 监听端口，默认取配置（初始 8848） |
| `-b, --bind <addr>` | 监听地址，默认取配置（初始 `0.0.0.0`） |
| `-c, --config <path>` | 使用另一份配置文件，默认 `~/.ttyhub/config.json`。仅作用于该 serve 进程；其它子命令、MCP 与 `token` 命令仍读写默认配置 |

启动时：

1. 读取并补全配置，首次启动会在 `~/.ttyhub/config.json` 生成三个随机 token。
2. 探测 `http://127.0.0.1:<port>/api/v1/health`：如果已有 cli server 实例（返回 `app: "ttyhub"`），打印 `已有 cli server 实例监听 <port>，请先停止它或换端口` 并退出（退出码 1）。换端口用 `--port 8849`，或先停掉旧实例。
3. 启动后打印监听地址、三个 token 与 Web UI 地址，并等待 `Ctrl+C`（SIGINT/SIGTERM 会关闭服务后退出）。

### 访问

- 本机：`http://127.0.0.1:8848`。
- 局域网：`http://<你的IP>:8848`（`--bind 0.0.0.0` 时），粘贴三种 token 之一登录，见 [网页控制台](web-console.md)。
- 健康检查：`curl http://127.0.0.1:8848/api/v1/health`，返回 `{"ok":true,"app":"ttyhub","sessions":N}`。

> 安全提示：默认监听 `0.0.0.0`，token 就是全部凭据。`operator` 与 `agent` 除了读写会话，还能通过目录接口浏览 broker 主机的文件系统。请只在可信局域网使用；只在本机用就 `--bind 127.0.0.1`。详见 [配置、数据与限制](configuration.md#安全提示)。

### 停止服务

```bash
# 前台启动：在对应终端按 Ctrl-C
# Windows 一键脚本：优先用
run.cmd -Stop

# 后台或 MCP 自动拉起的，按端口查出 PID 后结束进程：
```

```powershell
# Windows
netstat -ano | findstr :8848
taskkill /PID <PID> /F
```

```bash
# Linux
lsof -i :8848
kill <PID>
```

停止服务会断开所有会话并释放串口；重启后会话不会自动恢复（`--restore` 尚未实现，见 [已知限制](configuration.md#已知限制)），需要重新创建，但磁盘上的 journal 仍可用于查历史。手动停止前建议先删除不再需要的串口/终端会话，让设备与子进程被正常释放。

## 一键启动脚本（Windows）

项目根目录的 `run.cmd` 把参数透传给 `scripts/run.ps1`（用 PowerShell 5.1+ 执行，自动绕过执行策略）。双击或在资源管理器中启动时，结束前会暂停以便查看输出。

| 命令 | 作用 |
| --- | --- |
| `run.cmd` | 自动挑空闲端口后台启动，打印 token 与访问地址，并把 operator token 复制到剪贴板 |
| `run.cmd -Restart` | 不询问，有实例在跑就直接停掉重开（会断开现有全部会话） |
| `run.cmd -Keep` | 不询问，保留已有实例，只显示访问信息和 token |
| `run.cmd -Status` | 只查看状态，不做任何改动 |
| `run.cmd -Stop` | 停止服务；`run.cmd -Stop -Port 8849` 只停该端口上的实例 |
| `run.cmd -Foreground` | 前台运行，日志直接打在终端，Ctrl+C 停止 |
| `run.cmd -Port 9000` | 手动指定端口；启动时该端口必须空闲，否则直接报错 |
| `run.cmd -Bind 127.0.0.1` | 指定本次监听的地址（默认取配置里的 `bind`） |
| `run.cmd -Build` | 启动前强制重新执行 `npm run build`（`dist/index.js` 不存在时也会自动构建） |
| `run.cmd -Open` | 启动成功后打开浏览器 `http://127.0.0.1:<端口>` |
| `run.cmd -NoClipboard` | 不把 operator token 复制到剪贴板 |
| `run.cmd -Force` | 忽略「已有实例」检查，另起一份（调试用，不会把端口写回配置） |

其余开关与细节见 `scripts/run.ps1` 开头的注释。行为补充：

- **已有实例**：交互终端里会询问 `[S]` 停止并重启（默认）/ `[K]` 保留并只显示访问信息 / `[Q]` 退出；非交互环境默认保留现有实例（要重启加 `-Restart`）。`-Restart` 与 `-Keep` 不能同时使用。
- **端口顺延**：不指定 `-Port` 时首选配置端口（初始 8848）；被占用就依次试下一个，最多向后找 50 个端口，全被占才报错。指定 `-Port` 时不会顺延。
- **写回配置**：选出的端口与配置里的 `port` 不一致时，会写回 `~/.ttyhub/config.json`，让 CLI 子命令自动连上新端口。例外：另有实例在别的端口运行时保持配置不动（提示用 `--url` 连它）；`-Force` 也不写回。
- **后台日志与状态**：后台启动时日志写到项目根目录的 `.ttyhub/logs/serve-<port>-<时间戳>.log` 与 `.err.log`（stdout 有缓冲，要看实时日志用 `-Foreground`）；PID、端口、启动时间等记在 `.ttyhub/run-state.json`。脚本最多等约 18 秒健康检查，失败时打印错误日志尾部并清理进程。
- `.ttyhub/` 已被 gitignore。`-Status` 与 `-Stop` 只作用于识别出的 cli server 实例。

## 三种 token

| 角色 | 能做什么 | 给谁 |
| --- | --- | --- |
| `operator` | 读写任意会话；删除任意会话；浏览 broker 主机目录 | 你自己 |
| `agent` | 读写任意会话；只能删除**自己创建的**会话；浏览目录 | AI / MCP |
| `viewer` | 只读；写/删请求一律 403，WebSocket 输入被拒收；不能浏览目录 | 手机、旁观者 |

```bash
node dist/index.js token                    # 查看三个 token（等价于 token list）
node dist/index.js token list
node dist/index.js token rotate             # 轮换 operator（缺省角色）
node dist/index.js token rotate agent       # 只轮换 agent
node dist/index.js token rotate viewer
```

- token 默认保存在 `~/.ttyhub/config.json` 的 `tokens` 字段；启动日志也会打印。
- 轮换会立即写回配置文件，但**必须重启 serve 才生效**：服务只在启动时把 token 读进内存；重启前旧 token 仍可用、新 token 反而不被认可。
- 环境变量 `TTYHUB_TOKEN_OPERATOR` / `TTYHUB_TOKEN_AGENT` / `TTYHUB_TOKEN_VIEWER` 可在加载配置时覆盖对应 token（优先级高于文件）。
- 通过网页登录时勾选「记住 token」会把它同时存到浏览器 localStorage，并让会话 cookie 有效期 30 天。
- 用 MCP 时默认使用 `agent` 的 token（`mcp --token` 可指定其他角色）；网页生成的 MCP 配置使用当前登录角色的 token。详见 [AI 与 MCP 接入](mcp.md)。

## 下一步

- 浏览器里怎么用：[网页控制台](web-console.md)
- 让 AI 接入：[AI 与 MCP 接入](mcp.md)
- 命令行怎么用：[命令行参考](cli.md)
- 要改端口、编码、限额等：[配置、数据与限制](configuration.md)
