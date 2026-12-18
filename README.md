# CLI Server

> 一个进程独占设备，人和多个 AI 智能体都只是订阅者。

![CLI Server 桌面端：原生标题栏、内嵌引擎与本地终端实时输出](docs/images/desktop-main.png)

CLI Server 是一个串口与本地终端（PTY）的会话共享 Broker：由服务进程独占设备并持有会话，人通过浏览器或本地终端、AI 通过 MCP 或 HTTP/WebSocket 作为订阅者同时接入。设备输出写入环形缓冲和磁盘 journal，每个客户端各自维护游标增量读取，互不抢设备、互不吞字节；AI 的一次写入调用就能同时等待结果并取回输出。

从本版本起，broker 同时是面向多智能体客户端的标准 MCP 服务端：保留本地 stdio 入口，新增 Streamable HTTP `/mcp`；每个智能体可以获得独立、可限定范围、可吊销且重启后仍有效的连接身份，并通过事件长轮询、尾部读取与租约协作。

**独立桌面端（当前 v0.1.2）**：Windows **安装版**按向导安装到当前用户目录，数据首选 `%APPDATA%\cli-server-desktop`（不可写时回退到 `%LOCALAPPDATA%\cli-server-desktop`、安装目录同级 `cli-server-desktop-data` 或 `%TEMP%\cli-server-desktop`），重装/升级不丢；也提供便携版。窗口内嵌并自动启动 CLI Server 引擎，自动登录，不需要浏览器访问 IP，也不需要手填地址或 token。标题栏提供本地/远程连接切换、深浅主题与原生窗口按钮；远程 token 由系统安全存储加密。桌面外壳为本项目独立实现，详见 **[桌面端手册](docs/desktop.md)**。v0.2.1 修复了 Windows PowerShell / pwsh 的历史文件访问报错、乱码前缀与终端右键菜单；v0.2.2 新增安装版，并在关闭窗口时可选择最小化到系统托盘，让内嵌引擎继续运行、保持 AI / MCP 连接。v0.2.3 新增统一的原生「设置」窗口（Ctrl+,）：把原 Web 系统设置的默认终端、默认行结束符、读取等待上限、单次读取上限，与默认临时工作目录、主窗口透明度（默认 99%）合并到桌面主题的同一个窗口。桌面界面不再显示 Web 登录页、token 输入框、退出登录按钮，左下角的身份/设置入口也已移除：启动后由主进程自动认证并直接进入工作区；浏览器 Web 控制台仍保留登录、退出及页面内系统设置。v0.2.4 是稳定性修复版：修复条件等待中的非法 pattern 导致内嵌引擎进程崩溃、所有会话丢失的问题，隔离订阅回调与日志落盘异常，并让已删除会话的关闭操作自动清理本地标签和刷新列表。v0.2.5 新增「应用内窗口」：Web 控制台与桌面端界面统一把会话设置、目录选择、MCP 连接、系统设置、智能体接入、确认、实时保存提示与关于放进工作区内的非模态会话式窗口（带标题栏与关闭按钮，可与终端标签互相切换）；侧栏提供可固定的工具入口，未固定的收在「更多」里。v0.1.2 把桌面端「连接管理」并入同一套应用内窗口（标题栏连接胶囊与侧栏默认固定的「连接管理」入口；远程页面/错误页仍回退独立窗口），「设置」窗口改为与主界面同风格的左侧导航侧栏（默认工作目录 / 窗口外观 / 终端与读写，采用主界面侧栏的配色、品牌标与条目样式，点击滚动定位并联动高亮）；默认窗口不透明度迁移旧版本的 80%/90% 为 99%；关闭应用时保存会话与打开的终端标签，下次启动自动恢复会话、最近历史与标签（终端进程本身无法保留，按原 shell/cwd 启动新终端，串口按原参数重新打开）；Windows 下 Claude Code 等终端工具可用原生 `Alt+V` 直接粘贴剪贴板图片（xterm 原样转发 `ESC v`，应用不拦截、不保存剪贴板图片到本地）；终端行高改为 1，修复 TUI 块字符跨行图案中间的黑线；在 Windows 资源管理器右键文件/文件夹可选择「使用 CLI Server 打开」，自动在对应目录新建本地终端会话（注册 HKCU 右键菜单，卸载时清理）；终端程序通过 OSC 0/2 设置的窗口标题实时追加显示在会话名称后面（终端卡片标题、侧栏会话行与原生窗口标题同步更新）。

## 解决什么问题

| 场景 | 没有 CLI Server 时 | 有 CLI Server 时 |
| --- | --- | --- |
| 人用串口工具盯着设备，AI 的 shell 工具也想读同一个口 | 串口是独占设备，第二个进程 open 直接失败 | 服务进程独占设备，人和 AI 作为多个订阅者接入 |
| 人和 AI 都想看到输出 | 字节流是排他消费，一方读走的另一方永远看不到 | 各自维护游标增量读取，互不影响 |
| AI 跑编译/烧录，人想实时看 | 只能抢同一个终端窗口，或反复问 AI 要日志 | 浏览器、CLI、MCP 同时订阅同一会话 |
| 多个 AI 同时操作同一批设备 | 共用一个 token，出事分不清谁做的、也无法只收回其中一个 | 每个智能体一条 `AgentConnection`：独立 token、角色、会话范围、配额与审计 |
| 远程机器上的 AI 客户端 | 必须安装 Node 与 cli_server 才能走 stdio 桥 | MCP Streamable HTTP 直连 `http://<broker>:<端口>/mcp`，客户端无需本机安装 Node/cli_server |

## 主要能力

- **会话共享**：串口和本地终端（真实 PTY）都作为会话由服务端持有；网页、CLI、MCP、curl 都是客户端。
- **独立桌面端（v0.1.2，Windows x64 安装版 / 便携版）**：Electron 原生窗口直接显示控制台，主进程托管内嵌引擎；自动选择本机空闲端口、复用已有 broker 或拉起自带引擎，启动页/错误页/连接管理均为本机界面；支持切换远程 CLI Server、加密保存 token、局域网访问开关、窗口状态记忆与原生应用菜单；安装版把数据优先固定在用户目录的可写数据区（回退目录也在安装目录之外），可经安装向导安装/卸载且卸载保留数据；安装/升级前会检测正在运行的桌面端，请求其优雅退出并等待关闭后再安装；关闭窗口可每次询问、最小化到系统托盘保持 AI / MCP 连接，或直接退出，托盘菜单可恢复窗口、查看引擎状态、更改关闭行为与退出；终端支持左键拖选与右键操作菜单，默认工作目录放在应用可写数据目录，PowerShell 历史隔离到独立历史文件；桌面界面隐藏 Web 登录/退出并自动进入内存会话，底部不再保留身份或设置入口；原生「设置」窗口沿用桌面主题，一次「保存并应用」统一提交终端与读写默认值、默认临时工作目录（无需重启引擎，对之后新建的终端生效；系统设置 API 同时新增 `workspace.defaultDir`）与窗口透明度（20%–100%，默认 99%，拖动即时预览、保存后持久化），失败不改任何一项。v0.2.5 起 Web 控制台与桌面端共用同一套「应用内窗口」交互；v0.1.2 起连接管理也在该窗口内打开，设置窗口带与主界面同风格的左侧导航侧栏，支持关闭应用保存并恢复会话与标签，完整保留终端原生 `Alt+V` 图片粘贴（不拦截按键、不落盘剪贴板图片），并修复 TUI 块字符跨行黑线；支持在资源管理器右键文件/文件夹选择「使用 CLI Server 打开」（HKCU 注册右键菜单，打开/唤醒桌面端并在对应目录新建终端会话）；终端实时窗口标题（OSC 0/2）跟在会话名称后面显示于终端卡片、侧栏与原生窗口标题；MCP 连接窗口不再常驻侧栏或「更多」，改为点击会话卡片「MCP」按钮按当前会话生成并在标题后附带会话名；会话有输出时侧栏状态点闪烁，停止输出后恢复常亮。不影响原有后端接口。
- **游标增量读**：每条输出带单调递增 `seq`，从上次的 `cursor` 续读不重不漏；内存环形缓冲淘汰数据时返回 `dropped`，历史仍保留在磁盘 journal。
- **条件等待与条件写**：支持 `silence` / `pattern` / `bytes` / `idle` / `prompt`；`write` 可在一次调用里完成写入、等待和读取输出，并带输入冲突保护。
- **尾部读取 `tailLines`**：`read_session` 与读接口可直接取最近 N 行（跨 chunk、可去 ANSI、带 ring 淘汰标注与续读 cursor），适合让 AI 快速看懂“现在屏幕上是什么”。
- **MCP 双入口、同一套 15 个工具（含 `get_usage` 用法查询）**：`ttyhub mcp`（stdio）与 broker 的 `/mcp`（Streamable HTTP，有状态、仅 Bearer、每请求校验）共用工具定义与指令；覆盖概览、读写、尾部读取、事件长轮询、会话管理、日志/grep、租约、`whoami` 与主动查用法的 `get_usage`。连接时 `initialize` 返回简版参数使用说明，智能体可再调用 `get_usage` 按工具或主题查询完整参数、默认值与示例。
- **多智能体身份治理**：持久化的 `AgentConnection`（`all` / `owned` / `selected` 范围、每连接 `maxSessions`、角色实时生效）；token 只保存 sha256，明文只在创建/轮换响应出现一次；吊销/轮换立即让旧 MCP 会话失效。
- **协作原语**：进程内事件总线 + `GET /api/v1/events` 长轮询；`writerPolicy` 支持 `shared` / `exclusive-lease` / `human-only`；显式租约 `claim/renew/release/status`（默认 TTL 30 秒、写等待自动续租、operator 可强制释放）。
- **追加式审计**：`audit.jsonl` 记录连接管理、会话操作、租约与 MCP 工具调用，token 不落盘、写入内容截断，operator 可分页筛选查询。
- **客户端接入模板**：为通用 JSON、DSH、Claude Desktop、Claude Code、Codex、Cursor 生成可复制的完整片段；适用的 HTTP 变体直接远程接入。
- **内置网页控制台**：多标签终端、深浅色主题、会话设置、目录选择器、系统技术设置、终端选区菜单、导出/实时保存；侧栏「智能体接入」管理连接、一次性 token、模板复制与审计，原单会话「MCP 连接」弹窗保留。
- **串口与终端管理**：串口自动枚举、占用检测、波特率预设与自定义；会话可改名，可重开串口或重启终端以应用新参数。

## 快速开始

### 方式 A：独立桌面端（推荐，无需浏览器或手输 IP）

推荐安装 [Windows 安装版](release/desktop/v0.1.2/cli-server-desktop-setup-0.1.2-x64.exe)：按向导安装到当前用户（默认 `%LOCALAPPDATA%\Programs\cli-server-desktop`），桌面与开始菜单出现 `CLI Server` 快捷方式；数据首选 `%APPDATA%\cli-server-desktop`；不可写时依次回退到 `%LOCALAPPDATA%\cli-server-desktop`、安装目录同级的 `cli-server-desktop-data` 或 `%TEMP%\cli-server-desktop`（均在安装目录之外，升级或卸载不会清除这些用户数据）。v0.2.2+ 的 Setup.exe 是自举安装器：自动选择可写临时目录；若受限会话不能写 `%LOCALAPPDATA%\Programs`，会默认装到安装包旁的 `installed\cli-server-desktop`，不再直接报 TEMP 写入失败。也可取 [便携版](release/desktop/v0.1.2/) 目录中的 `cli-server-desktop-v0.1.2-win-x64.zip`，解压后双击 `cli-server-desktop.exe`。当前发布物使用本机自签名发布者证书（可显示发行者 `cli server`，但没有公共 SmartScreen 声誉，Windows 仍可能提示无法识别的应用；确认来源与 SHA256 后选择“更多信息 → 仍要运行”，详见 [v0.1.2 发布说明](release/desktop/v0.1.2/RELEASE-NOTES.md)）。两者都自带 Electron/Node 运行时与 Web 控制台，无需另装 Node、无需打开浏览器；首次启动会自动拉起内嵌引擎并登录为 operator。使用说明与原理见 **[桌面端手册](docs/desktop.md)**，源码在 [`desktop/`](desktop/)：

```bash
npm run desktop:build      # 编译 desktop/src
npm run desktop:assemble   # 组装自包含 broker 暂存目录
npm run desktop:start      # 开发态打开桌面窗口
npm run desktop:test       # 桌面端纯函数测试
npm run desktop:package    # 重新打 Windows 桌面目录（便携版）
npm run desktop:installer  # 基于上面的产物生成 Windows 安装版 Setup.exe
npm run desktop:release    # 一键同步构建并发布：build → assemble → package → installer + zip/SHA256SUMS
```

### 方式 B：运行 broker，用浏览器 / CLI / MCP 接入

环境：Node.js 24+，Windows 10/11 或 Linux（`serialport` / `node-pty` 走 N-API，无需 C++ 编译工具链）。

```bash
npm install
npm run build          # 打包 CLI 与 Web UI

# 只给本机用
node dist/index.js serve --bind 127.0.0.1 --port 8848

# 局域网可访问（其他机器上的 AI 客户端、手机浏览器都能连）
node dist/index.js serve --bind 0.0.0.0 --port 8848
```

请在项目根目录启动（Web UI 从启动目录下的 `public/` 提供）。启动日志会打印三个静态 token，同时写入 `~/.ttyhub/config.json`。浏览器打开 `http://<你的IP>:8848`，粘贴 token 登录；点侧栏「智能体接入」为每个 AI 新建独立连接并复制接入模板。

Windows 也可以直接用项目根目录的 `run.cmd` 一键启动：自动挑选空闲端口、后台运行、打印 token 并把 operator token 复制到剪贴板。`run.cmd -Status` / `-Stop` / `-Restart` / `-Foreground` 等用法见文档。

### 静态三角色 token 与智能体连接

| 凭据 | 能做什么 | 给谁 |
| --- | --- | --- |
| 静态 `operator` token | 读写任意会话、删除任意会话、管理智能体连接与查看审计 | 你自己（浏览器登录/应急管理） |
| 静态 `agent` token | 读写任意会话，只能删除自己创建的会话；保留旧单会话 MCP 配置用法 | 旧的单一 AI / 简单脚本 |
| 静态 `viewer` token | 只读，写操作被拒绝 | 手机、旁观者 |
| `AgentConnection` token | 按该连接的实时角色、`scope`（`all` / `owned` / `selected`）与 `maxSessions` 访问；token 只存哈希，可随时改权、轮换、吊销，重启后仍有效 | 每个独立的 AI / MCP 客户端 |

查看/轮换静态 token：`node dist/index.js token`、`node dist/index.js token rotate agent`（静态 token 轮换后仍需重启 serve 才生效）。`AgentConnection` 在网页「智能体接入」或 `/api/v1/agents` 管理，改权/吊销/轮换立即生效；其数据保存在配置文件同目录的 `agents.json`，不含明文 token。

> 服务默认监听 `0.0.0.0`，HTTP 与 `/mcp` 均为明文且无内置 TLS/OAuth；token 就是凭据，`operator` / `agent` 还能通过目录接口浏览 broker 主机的目录。只建议在可信局域网使用，或改绑 `127.0.0.1`。详见 [安全提示](docs/configuration.md#安全提示)。

## MCP 基础用法

> 完整教程与逐客户端步骤见 **[MCP 详细用法手册](docs/mcp-manual.md)**；工具参数、错误码与接口细节见 [AI 与 MCP 接入](docs/mcp.md)。

### 三步接入

1. **启动 broker**：按上方快速开始启动（或运行 `run.cmd`），用 operator 静态 token 登录 `http://<broker-host>:8848`。忘记 token 可执行 `node dist/index.js token` 查看。
2. **给智能体建独立身份**：侧栏「智能体接入」→「新建连接」→ 填写唯一名称、客户端类型、角色（一般选 `agent`）、范围和并发会话上限 `maxSessions`（默认 8）→ 创建后**立即保存只显示一次的明文 token**，或直接点「用此 token 生成并复制接入配置」。
3. **粘贴到客户端并验证**：在「接入模板」选择 DSH / Claude Desktop / Claude Code / Codex / Cursor / 通用，复制配置到对应客户端并重启或重载；然后让智能体调用 `whoami` 与 `list_sessions`，能返回身份和会话列表即接入成功。

新建连接的范围这样选：`owned` 只覆盖该连接**自己新建**的会话；要操作人工在网页/CLI 已建好的会话，选 `selected` 并勾选会话，或选 `all`；需要关闭或管理他人创建的会话时才用 `operator` 角色（只给可信智能体）。

### 两种接入方式（同一套 15 个工具）

| 方式 | 地址 / 命令 | 适用场景 |
| --- | --- | --- |
| Streamable HTTP | `http://<broker-host>:8848/mcp`，请求头 `Authorization: Bearer <token>` | 远程客户端，或支持 HTTP 的 Claude Code / Codex / Cursor；客户端机器无需 Node 与 cli_server |
| stdio | `node <项目目录>/dist/index.js mcp --url http://<broker-host>:8848 --token <token>` | 只用 stdio 的 DSH / Claude Desktop，或本机兼容旧配置；客户端所在机器需有 Node 与 cli_server 文件 |

通用 HTTP 配置（适用于支持 Streamable HTTP 且接受 `type:"http"` + `url` + `headers` 的 `mcpServers` 客户端；Codex 用 TOML，见手册）：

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

本机 stdio 通用配置（客户端与 broker 在同一台机器；`command` 填该机 Node 的绝对路径，Windows 如 `C:\Program Files\nodejs\node.exe`，Linux/macOS 用 `which node` 的结果，或直接让网页模板自动填入）：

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

> 网页模板会自动填入选定地址与（仅 stdio）broker 实际的 Node/入口绝对路径，手写时请换成实际值。**支持 HTTP 的客户端（通用 / Claude Code / Codex / Cursor）模板默认选中 Streamable HTTP**：远端或 Linux 机器无需安装 Node 或 cli_server，配置里不会出现 Windows 路径；只有明确需要本机 stdio 桥时才点「stdio 桥接」。**给远端客户端用时选「局域网 / 自定义地址」，输入框留空即自动使用当前设备的局域网 IP**（HTTP 模板为 `http://<当前设备IP>:<端口>/mcp`）；若从 `localhost/127.0.0.1` 打开控制台而 broker 已监听局域网（如 `--bind 0.0.0.0`），模板会默认自动切到该模式并填入检测到的设备 IP，避免复制出远端连不上的回环地址。broker 仅监听 `127.0.0.1` 时无法自动提供局域网地址，界面会提示以 `--bind 0.0.0.0` 重启或手填可达地址。stdio 可选 `--session <会话id>` 设默认会话（省略 `id` 时使用），可选 `--ensure-server` 在本机按默认配置自动拉起 broker；HTTP `/mcp` 没有默认会话，带 `id` 的工具必须显式传。stdio 是 MCP 协议子进程，不是给人直接运行的终端；也不要手工运行 HTTP 端点的 JSON-RPC 流程，交给 MCP 客户端即可。

### 基础工作流示例

接入后不必手工逐个调用工具，直接在客户端里给智能体下任务即可，例如：

```text
请用 ttyhub 的 MCP 工具协助我：
1. 先调用 whoami 确认你的角色和范围，再调用 list_sessions 和 list_ports；
2. 用 read_session 的 tailLines 查看每个可见会话最近 40 行（stripAnsi: true）并汇总；
3. 在 <会话名或id> 里执行 <命令>，写入前检查 writerPolicy/lease；需要独占时先 lease_session claim，完成后 release；
4. 如果没有可用会话，用 create_session 创建需要的终端/串口（串口先用 list_ports 选空闲端口），记住返回的新 id，再用 write_session 操作；
5. 完成后汇报你执行了哪些操作与结果。
```

- **工具速查（15 个）**：发现/概览 `whoami`、`list_ports`、`list_sessions`；读取与等待 `read_session`（支持 `tailLines` 最近 N 行、`stripAnsi`）、`read_log`（磁盘历史与 grep）、`wait_events`（事件长轮询）；写入 `write_session`、`signal_session`；会话管理 `create_session`、`rename_session`、`reconfigure_session`、`reconnect_session`、`close_session`；协作 `lease_session`（`claim`/`renew`/`release`/`status`）；用法查询 `get_usage`（`tool?` / `topic?`，不传返回全部工具速查）。
- **让智能体主动查用法**：连接成功后 MCP `initialize` 的 `instructions` 会返回简版参数使用说明；智能体可随时调用 `get_usage({})` 查看全部工具速查，`get_usage({"tool":"write_session"})` 查单个工具的完整参数、默认值、示例与注意事项，`get_usage({"topic":"lease"})` 查主题说明（`quickstart / sessions / reading / writing / lease / events / access / errors`）。该工具纯本地、不访问 broker、不消耗配额、不写会话审计；经 stdio 调用时 broker 暂不可达也能查询。
- **权限与协作**：默认 `writerPolicy=shared` 无需租约；多个智能体写同一终端时把会话设为 `exclusive-lease`，按“先 claim、写完 release”使用；`human-only` 拒绝 agent 角色写入与信号；`operator` 角色始终豁免写策略，不要交给不受信任的智能体。租约默认 30 秒，写等待期间服务端自动续租，请求结束后不自动释放。
- **安全**：每个智能体一条独立连接（建议 `role:"agent"`、`scope:"owned"` 或 `selected`、按需 `maxSessions`），不要共享 token；`/mcp` 与 REST 默认明文且无内置 TLS/OAuth，只用于本机或可信局域网；真实 token 只在创建/轮换时出现一次，不写入仓库或共享文档。升级后需重启 `serve` 加载新后端（会断开内存中的现有会话）。

**→ 继续阅读：[MCP 详细用法手册](docs/mcp-manual.md)**：身份与权限选择、DSH / Claude Desktop / Claude Code / Codex / Cursor 逐客户端配置、15 个工具的参数与调用示例（含 `get_usage` 主动查用法）、多智能体协作完整演练、场景提示词、排障与已知限制。接口参考见 [AI 与 MCP 接入](docs/mcp.md)。

## 文档

根 README 包含简介、快速开始、MCP 基础用法与文档索引；完整教程、参考手册都在 [`docs/`](docs/README.md)：

| 文档 | 内容 |
| --- | --- |
| [桌面端手册](docs/desktop.md) | **独立桌面控制台**：便携版使用、标题栏/应用菜单/连接管理、内嵌引擎与端口复用、远程 token 加密、启动兼容性、架构与验证记录 |
| [安装与启动](docs/getting-started.md) | 环境要求、安装构建、启动与停止、Windows 一键脚本、静态 token 与智能体连接 |
| [网页控制台](docs/web-console.md) | 登录、会话与终端、MCP 弹窗、**智能体接入面板**（连接/一次性 token/模板/审计）、系统设置 |
| [命令行参考](docs/cli.md) | 全部 CLI 命令、参数、示例与本地 attach 快捷键 |
| [MCP 详细用法手册](docs/mcp-manual.md) | **面向使用者的分步教程**：五步跑通、给智能体建独立身份、DSH / Claude Desktop / Claude Code / Codex / Cursor 逐客户端配置、15 个工具调用示例（含 `get_usage` 主动查用法）、多智能体租约协作、场景提示词、排障与已知限制 |
| [AI 与 MCP 接入](docs/mcp.md) | 接口与行为参考：stdio 与 Streamable HTTP `/mcp`、15 个工具全部参数、连接时 instructions 与 `get_usage` 主题、智能体连接与范围、租约/写策略、模板字段、错误速查 |
| [HTTP 与 WebSocket API](docs/http-api.md) | 接口全表、凭据与权限、智能体管理 API、事件长轮询、租约、审计、模板、会话读写/尾部读取、WebSocket |
| [配置、数据与限制](docs/configuration.md) | `config.json` 字段、环境变量、静态 token 与 `agents.json`、`audit.jsonl`、已知限制与安全提示 |
| [架构与核心概念](docs/architecture.md) | 模块分层、会话/游标/ring/journal、写入并发、租约与事件总线、身份与审计、Streamable HTTP MCP |
| [排错](docs/troubleshooting.md) | 常见报错、401/403/409/423/429、MCP HTTP 会话、作用域/配额/租约、模板与审计问题 |
| [开发](docs/development.md) | 测试、类型检查、构建、目录结构、冒烟脚本与文档维护约定 |

- 文档总索引：[docs/README.md](docs/README.md)
- 现行多客户端 MCP 设计契约：[多客户端 MCP 接入与多智能体协作设计契约](docs/superpowers/specs/2026-12-15-mcp-multi-client-design.md)（已冻结；实现以此为准）
- 最终验收交付报告：[多客户端 MCP 最终验收交付报告](docs/superpowers/specs/2026-12-15-mcp-multi-client-acceptance.md)（T7 独立验证 57/57 + Chrome 11/11、T8 代码审查 PASS、T9 最终复验；含已知限制与升级提示）
- 初期过程稿（部分设计与当前实现不同）：[早期设计文档](docs/superpowers/specs/2026-12-11-ttyhub-terminal-broker-design.md)、[实施计划](docs/superpowers/plans/2026-12-11-ttyhub.md)。以现行文档和源码为准。
- 本机专属路径、profile、串口名不写进仓库文档，记录在已被 gitignore 的 `.ttyhub-local.md`。

## 来源、依赖与致谢

需要写明，但要区分「直接依赖」「参考设计/交互」「基于或改编自某项目源码」三种关系，不能把借鉴写成 Fork，也不能把直接依赖说成自研。本项目的对应关系如下；除直接依赖的第三方包外，其余源码为本仓库自行实现。完整依赖及版本以 `package.json`、`package-lock.json` 与 `desktop/package.json` 为准，各第三方包许可证随包分发。

| 模块 / 部分 | 项目或来源 | 关系 | 说明与许可 |
| --- | --- | --- | --- |
| 桌面端入口图标 | 本项目原创 | 自研素材 | 由 `desktop/scripts/make-icon.py` 生成。 |
| Web 终端渲染 `web/` | [xterm.js](https://github.com/xtermjs/xterm.js)（`@xterm/xterm`、`@xterm/addon-fit`） | **直接依赖** | 终端模拟与自适应渲染由 xterm.js 提供，本项目实现会话列表、多标签、主题、选区菜单、导出等控制台功能；许可证随依赖包提供。 |
| PTY 与串口适配 `src/adapters/` | [node-pty](https://github.com/microsoft/node-pty)（微软）、[serialport](https://github.com/serialport/node-serialport) | **直接依赖** | 伪终端进程与串口设备访问由这两个库提供，本项目实现会话托管、游标缓冲、journal、共享与重连等；许可证随依赖包提供。 |
| HTTP / WebSocket / MCP / CLI 基础设施 | [Fastify](https://github.com/fastify/fastify)、[ws](https://github.com/websockets/ws)、[@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk)、commander、iconv-lite 等 | **直接依赖** | 协议与传输库为第三方项目；会话共享、鉴权、租约、审计、15 个 MCP 工具与接入模板等业务逻辑为本项目实现；许可证随依赖包提供。 |
| 网页控制台视觉风格（已登录界面） | OpenAI Platform 公开页面；取证与规范见 [`docs/design/`](docs/design/) | **仅视觉风格参考** | 参照公开界面的中性配色、布局密度与圆角卡片语言，由本项目用原生 HTML/CSS/TypeScript 独立实现；未复用其源码或素材，与 OpenAI 无关联、未获其背书，不使用其商标作为本项目标识。 |
| 便携版内置运行时 | Electron、Chromium、Node.js | **随包分发的第三方运行时** | Electron/Chromium 的 `LICENSE`、`LICENSES.chromium.html` 与内置 Node 的 [`Node.js-LICENSE.txt`](desktop/licenses/Node.js-LICENSE.txt) 随便携包提供。 |

维护约定：若以后有模块**直接复制、改写或封装**了某个项目的源码，必须把关系改为「基于 / 改编自 <项目>」，保留原版权与许可证全文、注明修改内容，并在代码文件头标注来源；仅有思路或视觉风格参考时使用「参照 / 借鉴」，不要写成「基于」。对外发布前应随包复查全部第三方许可文件。

## 开发

```bash
npm test           # vitest（test/**/*.test.ts）
npm run typecheck  # tsc --noEmit
npm run build      # 打包 CLI（dist/）与 Web UI（public/）
```

当前全量测试 56 个文件、451 项，覆盖既有功能以及身份/审计/事件/租约/尾部读取/模板/MCP 工具/stdio/HTTP MCP、PowerShell 历史隔离与默认工作目录覆盖、非法/不安全 pattern 校验与订阅/日志异常隔离；另有桌面端 12 项纯函数测试。详见 [开发指南](docs/development.md) 与 [桌面端手册](docs/desktop.md)。

## 目录速览

```
src/
  core/       ring / decoder / session / registry / locks / leases / journal / prompt / ports / shells
  adapters/   serial（serialport）/ shell（node-pty）
  server/     app / auth / agents / audit / events / policy / settings / service / ws / mcp-connections 与路由
  cli/        attach、HTTP 客户端
  mcp/        tools（15 工具统一实现）、usage（get_usage 参数说明/主题）、server（stdio）、http（/mcp）、local-api、templates
web/          xterm.js 前端源码（vite 构建到 public/），agents.ts 为智能体接入面板，window-tabs.ts 为应用内会话式窗口
desktop/      独立桌面端（Electron 主进程/预加载/连接窗口/启动器/打包脚本与测试）
test/         vitest 测试
scripts/      run.ps1 一键脚本、冒烟脚本
docs/         使用文档、设计契约与截图
```
