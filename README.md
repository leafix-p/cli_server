<h1 align="center">CLI Server</h1>

<p align="center">
  <strong>一个进程独占设备，人和多个 AI 智能体都只是订阅者。</strong>
</p>

<p align="center">
  <a href="https://github.com/leafix-p/cli_server/releases"><img src="https://img.shields.io/badge/version-v0.1.2-blue.svg" alt="Version"></a>
  <img src="https://img.shields.io/badge/Node.js-24%2B-339933?logo=nodedotjs&logoColor=white" alt="Node.js 24+">
  <img src="https://img.shields.io/badge/platform-Windows%2010%2F11%20%7C%20Linux-0078D6?logo=windows&logoColor=white" alt="Platform">
  <a href="package.json"><img src="https://img.shields.io/badge/license-ISC-green.svg" alt="License"></a>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#核心特性">核心特性</a> ·
  <a href="#mcp-基础用法">MCP 基础用法</a> ·
  <a href="#文档">文档</a> ·
  <a href="#开发">开发</a>
</p>

![CLI Server 桌面端界面：左侧会话列表，右侧本地终端实时输出](docs/images/desktop-main.png)

CLI Server 是一个**串口与本地终端（PTY）会话共享 Broker**：服务端独占设备并持有会话，人通过 Web 控制台、Windows 桌面端或 CLI，AI 通过 MCP 或 HTTP/WebSocket，**同时接入同一条设备流**。

设备输出写入环形缓冲与磁盘 journal，每个客户端维护自己的游标增量读取，互不抢设备、互不吞字节；一次 `write` 调用即可完成写入、等待条件并取回输出。内置的 MCP 服务端支持 stdio 与 Streamable HTTP `/mcp`，可为每个智能体签发独立、可限定范围、可吊销的身份，并提供租约、审计与多客户端接入模板。

```mermaid
flowchart LR
  H["人：Web 控制台 / Windows 桌面端 / CLI"] --> B["CLI Server Broker"]
  A["AI：MCP / HTTP / WebSocket"] --> B
  B --> S["串口设备"]
  B --> P["本地终端 PTY"]
  B --> D[("ring buffer · journal · audit")]
```

## 核心特性

- **会话共享**：串口与本地终端（真实 PTY）都由服务端托管；Web 控制台、桌面端、CLI、MCP 与 HTTP 客户端都只是订阅者。
- **游标增量读取**：每条输出带单调递增 `seq`，从上次的 `cursor` 续读不重不漏；内存环形缓冲淘汰数据时返回 `dropped`，完整历史保存在磁盘 journal。
- **条件等待与条件写**：支持 `silence` / `pattern` / `bytes` / `idle` / `prompt`；`write` 可在一次调用内完成写入、等待和读取输出，并带输入冲突保护。
- **尾部读取 `tailLines`**：`read_session` 与读接口可直接返回最近 N 行（跨 chunk、可去除 ANSI、带 ring 淘汰标注与续读 cursor），方便 AI 快速了解当前屏幕内容。
- **MCP 双入口**：本地 stdio（`ttyhub mcp`）与 Streamable HTTP `/mcp` 共用同一套 15 个工具，含 `get_usage` 主动用法查询。
- **多智能体身份治理**：每个智能体一条持久化 `AgentConnection`（独立 token、角色、`scope`、`maxSessions`）；token 只保存哈希，可随时改权、轮换、吊销，重启后仍有效。
- **协作、审计与事件**：`writerPolicy`（`shared` / `exclusive-lease` / `human-only`）、显式租约、事件长轮询与 `audit.jsonl` 追加式审计。
- **网页控制台**：多标签终端、深浅色主题、终端选区菜单、会话内搜索、日志导出与实时保存、智能体接入面板（完整配置直出、多客户端模板、一次性 token 与审计）。
- **Windows 桌面端**：内嵌并自动启动引擎，自动登录；支持本地/远程服务切换、原生设置窗口、应用内会话窗口、托盘常驻、会话与标签恢复、资源管理器右键打开。
- **串口与终端管理**：串口自动枚举与占用检测、波特率预设与自定义、数据位/停止位/校验/流控、自动重连，以及自定义终端路径与启动参数。

## 快速开始

### 桌面端（Windows x64）

从 [Releases](https://github.com/leafix-p/cli_server/releases) 下载 `cli-server-desktop-setup-0.1.2-x64.exe` 按向导安装，或使用 `cli-server-desktop-v0.1.2-win-x64.zip` 便携版。

- 内含 Electron/Node 运行时与 Web 控制台，无需另装 Node.js，也无需打开浏览器。
- 首次启动自动拉起内嵌引擎并以 operator 登录；数据优先保存在 `%APPDATA%\cli-server-desktop`（不可写时回退到其他用户数据目录）。
- 安装包使用本机自签名证书，Windows SmartScreen 可能提示未知发布者；确认来源后选择「更多信息 → 仍要运行」。

完整使用说明与从源码构建见 **[桌面端手册](docs/desktop.md)**。

### 运行 Broker（浏览器 / CLI / MCP）

环境要求：**Node.js 24+**，Windows 10/11 或 Linux（`serialport` / `node-pty` 使用 N-API，无需 C++ 编译工具链）。

```bash
npm install
npm run build

# 仅本机访问
node dist/index.js serve --bind 127.0.0.1 --port 8848

# 局域网访问（仅限可信网络）
node dist/index.js serve --bind 0.0.0.0 --port 8848
```

请在项目根目录启动（Web UI 从启动目录下的 `public/` 提供）。启动日志会打印三个静态 token，同时写入 `~/.ttyhub/config.json`；浏览器打开 `http://127.0.0.1:8848`，粘贴 operator token 登录。

Windows 下也可以直接运行根目录的 `run.cmd` 一键启动：自动挑选空闲端口、后台运行并复制 operator token；支持 `-Status` / `-Stop` / `-Restart` / `-Foreground`。

> **安全提示**：服务默认监听 `0.0.0.0`，HTTP、WebSocket 与 `/mcp` 均为明文且无内置 TLS/OAuth，token 即凭据；`operator` / `agent` 还能通过目录接口浏览 broker 主机的目录。只建议在可信局域网使用，或改绑 `127.0.0.1`。详见[安全提示](docs/configuration.md#安全提示)。

### 凭据与权限

| 凭据 | 权限 | 适用场景 |
| --- | --- | --- |
| 静态 `operator` token | 读写任意会话、删除任意会话、管理智能体连接与查看审计 | 管理员 / 浏览器登录 |
| 静态 `agent` token | 读写任意会话，只能删除自己创建的会话；兼容旧单会话 MCP 配置 | 旧的单一 AI / 简单脚本 |
| 静态 `viewer` token | 只读，写操作被拒绝 | 手机、旁观者 |
| `AgentConnection` token | 按连接的实时角色、`scope`（`all` / `owned` / `selected`）与 `maxSessions` 访问；可改权、轮换、吊销，重启后仍有效 | 每个独立的 AI / MCP 客户端 |

查看/轮换静态 token：`node dist/index.js token`、`node dist/index.js token rotate agent`（轮换后需重启 `serve` 生效）。`AgentConnection` 在网页「智能体接入」或 `/api/v1/agents` 管理，token 只保存哈希，明文只在创建/轮换时显示一次。

## MCP 基础用法

> 完整教程与逐客户端配置见 **[MCP 详细用法手册](docs/mcp-manual.md)**；工具参数、错误码与接口细节见 [AI 与 MCP 接入](docs/mcp.md)。

### 三步接入

1. **启动 broker**：按[快速开始](#快速开始)启动服务，用 operator token 登录 `http://<broker-host>:8848`。
2. **创建智能体连接**：侧栏「智能体接入」→「新建连接」，填写名称并选择客户端类型；角色、会话范围与并发上限收在「高级设置」中（默认 `agent` / `owned` / `maxSessions: 8`）。创建后页面直接展示该客户端可用的完整配置（含仅显示一次的明文 token），点击「复制完整配置」；Codex 等使用环境变量的客户端再复制下方环境变量命令。
3. **粘贴并验证**：把配置写入对应客户端（通用 MCP JSON、DSH、Claude Desktop、Claude Code、Codex、Cursor），重启或重载后让智能体调用 `whoami`、`list_sessions` 验证。

### 两种接入方式

| 方式 | 地址 / 命令 | 适用场景 |
| --- | --- | --- |
| Streamable HTTP | `http://<broker-host>:8848/mcp`，请求头 `Authorization: Bearer <token>` | 远程客户端，或支持 HTTP 的 Claude Code / Codex / Cursor 等 |
| stdio | `node <项目目录>/dist/index.js mcp --url http://<broker-host>:8848 --token <token>` | 仅支持 stdio 的 DSH / Claude Desktop 等 |

通用 HTTP 配置示例（Codex 使用 TOML，见手册）：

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

网页模板会自动填入选定地址；仅 stdio 模板需要本机 Node/入口绝对路径。面向远端客户端时选择「局域网 / 自定义地址」，模板会自动使用当前设备的局域网 IP。

### 工具与协作

- **15 个工具**：`whoami`、`list_ports`、`list_sessions`、`read_session`、`read_log`、`wait_events`、`write_session`、`signal_session`、`create_session`、`rename_session`、`reconfigure_session`、`reconnect_session`、`close_session`、`lease_session`、`get_usage`。
- **主动查用法**：`initialize` 返回简版使用说明；`get_usage({})` 查看全部工具速查，`get_usage({ "tool": "write_session" })` 或 `get_usage({ "topic": "lease" })` 查看单个工具 / 主题的完整参数与示例。
- **协作与权限**：`writerPolicy` 支持 `shared` / `exclusive-lease` / `human-only`；租约默认 30 秒，写等待期间自动续租。建议每个智能体使用独立 `AgentConnection`（通常 `agent` 角色、`owned` 或 `selected` 范围），不要共享 token。
- **安全**：`/mcp` 与 REST 默认明文且无内置 TLS/OAuth，仅用于本机或可信局域网；真实 token 只在创建/轮换时出现一次。

## 文档

| 文档 | 内容 |
| --- | --- |
| [桌面端手册](docs/desktop.md) | Windows 桌面端安装与便携版、内嵌引擎、标题栏/连接管理、原生设置窗口、架构与验证记录 |
| [安装与启动](docs/getting-started.md) | 环境要求、安装构建、启动停止、Windows 一键脚本、静态 token 与智能体连接 |
| [网页控制台](docs/web-console.md) | 登录、多标签终端、选区菜单、会话内搜索、MCP 弹窗、智能体接入面板与系统设置 |
| [命令行参考](docs/cli.md) | 全部 CLI 命令、参数、示例与本地 `attach` 快捷键 |
| [MCP 详细用法手册](docs/mcp-manual.md) | 分步教程：创建连接、DSH / Claude Desktop / Claude Code / Codex / Cursor 配置、工具示例与多智能体协作 |
| [AI 与 MCP 接入](docs/mcp.md) | stdio 与 Streamable HTTP `/mcp`、15 个工具参数、`get_usage` 主题、身份与范围、租约/写策略、模板字段与错误速查 |
| [HTTP 与 WebSocket API](docs/http-api.md) | REST 接口全表、凭据与权限、事件长轮询、租约、审计、模板、会话读写与 WebSocket |
| [配置、数据与限制](docs/configuration.md) | `config.json` 字段、环境变量、静态 token、`agents.json`、`audit.jsonl`、journal 与安全提示 |
| [架构与核心概念](docs/architecture.md) | 模块分层、会话/游标/ring/journal、写入并发、租约与事件总线、身份与审计、Streamable HTTP MCP |
| [排错](docs/troubleshooting.md) | 常见报错 401/403/409/423/429、MCP HTTP 会话、作用域/配额/租约、模板与实时保存问题 |
| [开发指南](docs/development.md) | 测试、类型检查、构建、目录结构、冒烟脚本与文档维护约定 |

全部文档与设计说明的索引见 [docs/README.md](docs/README.md)。

## 开发

环境要求：Node.js 24+。

```bash
# 日常检查
npm test             # Vitest 测试
npm run typecheck    # TypeScript 类型检查
npm run build        # 构建 CLI（dist/）与 Web UI（public/）
npm run desktop:test # 桌面端构建与函数测试

# 桌面端构建与发布
npm run desktop:build      # 编译 desktop/src
npm run desktop:assemble   # 组装自包含 broker 暂存目录
npm run desktop:start      # 开发态启动桌面窗口
npm run desktop:package    # 生成 Windows 便携目录
npm run desktop:installer  # 生成 Windows 安装版 Setup.exe
npm run desktop:release    # 一键同步构建并发布：build → assemble → package → installer + zip/SHA256SUMS
```

更多测试说明、冒烟脚本与文档约定见 [开发指南](docs/development.md)。

## 目录结构

```text
src/
  core/       会话、ring buffer、journal、锁与租约、串口/终端发现
  adapters/   串口（serialport）与本地终端（node-pty）
  server/     HTTP/WebSocket 服务、鉴权、审计、事件总线、MCP 连接
  cli/        attach、HTTP 客户端
  mcp/        15 个 MCP 工具、get_usage、stdio 与 Streamable HTTP /mcp
web/          原生 TypeScript + xterm.js 前端（Vite 构建到 public/）
desktop/      Electron 桌面端、启动器、打包与安装脚本
test/         Vitest 测试
docs/         使用文档、设计规范与截图
scripts/      Windows 一键脚本与冒烟工具
```

## 依赖与致谢

除下表所列第三方组件外，其余源码为本仓库自行实现；完整依赖及版本以 `package.json`、`package-lock.json` 与 `desktop/package.json` 为准，各第三方包许可证随包分发。

| 模块 / 部分 | 项目或来源 | 关系 | 说明 |
| --- | --- | --- | --- |
| 桌面端入口图标 | 本项目原创 | 自研素材 | 由 `desktop/scripts/make-icon.py` 生成 |
| Web 终端渲染 `web/` | [xterm.js](https://github.com/xtermjs/xterm.js)（`@xterm/xterm`、`@xterm/addon-fit`） | 直接依赖 | 终端模拟与自适应渲染由 xterm.js 提供；会话列表、多标签、主题、选区菜单、搜索等控制台功能由本项目实现 |
| PTY 与串口适配 `src/adapters/` | [node-pty](https://github.com/microsoft/node-pty)、[serialport](https://github.com/serialport/node-serialport) | 直接依赖 | 伪终端进程与串口设备访问由这两个库提供 |
| HTTP / WebSocket / MCP / CLI 基础设施 | [Fastify](https://github.com/fastify/fastify)、[ws](https://github.com/websockets/ws)、[@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk)、commander、iconv-lite 等 | 直接依赖 | 协议与传输库为第三方项目；业务逻辑由本项目实现 |
| 网页控制台视觉风格（已登录界面） | OpenAI Platform 公开页面；规范见 [`docs/design/`](docs/design/) | 仅视觉风格参考 | 仅借鉴公开界面的配色、布局密度与圆角语言，由本项目使用原生 HTML/CSS/TypeScript 独立实现；未复用源码或素材，与 OpenAI 无关联 |
| 便携版 / 安装版内置运行时 | Electron、Chromium、Node.js | 随包分发的第三方运行时 | Electron/Chromium 的 `LICENSE`、`LICENSES.chromium.html` 与 Node.js 的 [`Node.js-LICENSE.txt`](desktop/licenses/Node.js-LICENSE.txt) 随包提供 |

后续若直接复制、改写或封装第三方源码，请保留原版权与许可证全文，并在上表更新为「基于 / 改编自」关系。

## 贡献

欢迎通过 [Issues](https://github.com/leafix-p/cli_server/issues) 反馈问题，或提交 Pull Request 改进功能与文档。提交前请运行 `npm run typecheck` 与 `npm test`（涉及桌面端时再运行 `npm run desktop:test`）。

## 许可证

本项目基于 ISC 许可证发布（见 `package.json`）；随安装包分发的第三方组件与运行时遵循各自许可证，详见[依赖与致谢](#依赖与致谢)。
