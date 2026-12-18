# CLI Server 文档

[项目简介（根 README）](../README.md) 包含简介、快速开始与 MCP 基础用法；这里是全部详细文档的索引。

## 按主题查阅

| 文档 | 讲什么 | 适合谁 |
| --- | --- | --- |
| [桌面端手册](desktop.md) | **独立桌面控制台 v0.1.2**：Windows 安装版/便携版免浏览器/免 IP 启动、向导安装与固定用户数据目录、关闭窗口三选一与系统托盘保活 AI 连接、关闭应用保存并恢复会话与终端标签、统一桌面风格「设置」窗口（带与主界面同风格的左侧导航侧栏，终端与读写默认值、自定义默认临时工作目录、窗口透明度默认 99% 且旧默认值迁移）、连接管理并入应用内会话式窗口、终端 Alt+V 图片粘贴兼容与 TUI 行高修复、资源管理器右键「使用 CLI Server 打开」、终端实时窗口标题跟在会话名称后显示、MCP 连接窗口按会话从卡片 MCP 按钮打开并带会话名后缀、会话输出时状态点闪烁、无登录界面且无底部设置入口自动进入、向导安装界面、标题栏与应用菜单、本地引擎托管与端口复用、远程连接与加密 token、局域网开关、错误页恢复、架构、验证记录与排障 | 想直接用桌面界面或维护桌面端的人 |
| [安装与启动](getting-started.md) | 环境、安装构建、前台/后台启动与停止、Windows `run.cmd` 一键脚本、静态三角色 token 与智能体连接 | 第一次部署的人 |
| [网页控制台](web-console.md) | 登录与记住 token、主题、添加/设置会话、目录选择器、多标签终端、选区菜单、日志导出与实时保存、单会话 MCP 弹窗、**智能体接入面板**（连接管理/一次性 token/多客户端模板/审计）、系统设置 | 在浏览器里用的人 |
| [命令行参考](cli.md) | `serve` / `create` / `open` / `read` / `send` / `attach` 等全部命令、参数、示例与快捷键 | 用终端的人 |
| [MCP 详细用法手册](mcp-manual.md) | **面向使用者的分步教程**：五步跑通、给每个智能体建独立身份并选角色/范围/配额、DSH / Claude Desktop / Claude Code / Codex / Cursor / 通用配置逐项说明、15 个工具调用示例（含 `get_usage` 主动查用法）、多智能体租约协作演练、场景提示词、排障与已知边界 | 第一次接入或想系统学会用 MCP 的人 |
| [AI 与 MCP 接入](mcp.md) | 接口与行为参考：stdio 与 Streamable HTTP `/mcp` 双入口、15 个工具全部参数、连接时 `instructions` 与 `get_usage` 的 `tool`/`topic` 主题、智能体连接/scope/配额、租约与写策略、模板字段、工具错误速查 | 查参数、错误码与精确行为的人 |
| [HTTP 与 WebSocket API](http-api.md) | 所有 REST 接口、凭据与权限、智能体管理 API、会话视图、读取/写入/等待/尾部读取、事件长轮询、租约、审计、客户端模板、错误码、WebSocket 协议、`/mcp` 概览 | 写客户端或脚本的人 |
| [配置、数据与限制](configuration.md) | `~/.ttyhub/config.json` 每个字段、环境变量、静态 token 与 `agents.json`、`audit.jsonl`、journal 落盘、已知限制与安全提示 | 部署与排障的人 |
| [架构与核心概念](architecture.md) | 模块分层、会话/chunk/seq、环形缓冲与游标、journal、解码、输入锁与半行保护、租约与写策略、事件总线、身份与审计、Streamable HTTP MCP、串口自动重连、前端渲染 | 想理解内部或参与开发的人 |
| [排错](troubleshooting.md) | 串口打不开、设备无输出、401/403/404/409/423/429、作用域/配额/租约、MCP HTTP 会话、模板占位符与审计、实时保存不可用等 | 遇到问题的人 |
| [开发](development.md) | npm 脚本、测试与类型检查、构建产物、目录结构、冒烟脚本、文档维护约定 | 贡献者 |

## 常见路线

- **第一次用**：想开箱即用先看 [桌面端手册](desktop.md)（双击便携版，无需浏览器）；要部署服务或多人远程接入，看 [安装与启动](getting-started.md) → [网页控制台](web-console.md)。
- **第一次把 AI 接到串口/终端**：先读 [MCP 详细用法手册](mcp-manual.md)（也可从 [根 README 的 MCP 基础用法](../README.md#mcp-基础用法) 入手），查参数与错误码时看 [AI 与 MCP 接入](mcp.md)。接入后智能体在 `initialize` 就会收到简版参数使用说明，也可随时调用 `get_usage` 主动查用法。单个会话快速接入可点当前会话右上角「MCP」配置该连接的权限并复制本地/局域网配置；**多个智能体**推荐在网页侧栏「智能体接入」为每个智能体新建独立连接，再复制 stdio 或 Streamable HTTP 模板。
- **写自动化脚本 / 自己的客户端**：[HTTP 与 WebSocket API](http-api.md)，或 [命令行参考](cli.md)。
- **改配置、查限制**：[配置、数据与限制](configuration.md)。
- **想改代码**：[架构与核心概念](architecture.md) → [开发](development.md)。

## 设计文档与过程稿

下表包含初期历史设计稿、实施计划与现行冻结的多智能体契约；日常使用以本目录下的主题文档为准，实现与验收以 2026-12-15 冻结契约为权威依据，源码为最终事实。

| 文件 | 说明 |
| --- | --- |
| [终端与串口会话共享 Broker 设计文档](superpowers/specs/2026-12-11-ttyhub-terminal-broker-design.md) | v1.1 设计稿（2026-12-11，状态：待批准）。设计目标、概念模型、原始接口草案等 |
| [实施计划（历史过程稿）](superpowers/plans/2026-12-11-ttyhub.md) | 对应设计稿的分任务实施计划与自审记录 |
| [多客户端 MCP 接入与多智能体协作设计契约](superpowers/specs/2026-12-15-mcp-multi-client-design.md) | v1.0.3 冻结契约（2026-12-15，基线）：身份/作用域/配额、管理 REST、原始 14 个 MCP 工具、Streamable HTTP `/mcp`、事件/tailLines/写策略/租约/审计、模板、模块写域与验收矩阵 |
| [多客户端 MCP 最终验收交付报告](superpowers/specs/2026-12-15-mcp-multi-client-acceptance.md) | 最终交付摘要、可用入口与客户端接入、文件清单、T7/T8/T9 验证与审查结果、验收矩阵对应、已知限制（含 LOW-1）与升级提示 |
| [MCP 参数用法查询增量（2026-12-16）](superpowers/specs/2026-12-16-mcp-get-usage.md) | 在冻结基线上的增量：`initialize.instructions` 改为简版参数使用说明；新增第 15 个工具 `get_usage({tool?, topic?})`（纯本地、按工具/主题查询）；测试与文档同步 |
| [MCP 模板局域网地址默认值增量（2026-12-16）](superpowers/specs/2026-12-16-mcp-template-lan-address.md) | 远端接入修复：模板目录返回 `network.lan` 设备地址；「局域网 / 自定义地址」留空自动用当前设备 IP；回环页面自动兜底；支持 HTTP 的客户端默认 Streamable HTTP（远端/Linux 无需 Node 或 Windows 路径）；仅监听回环/探测失败时明确报错并提示 `--bind 0.0.0.0` 或手填 |

## 截图

| 图片 | 内容 |
| --- | --- |
| `images/desktop-main.png` | **桌面端主界面**：原生标题栏（连接胶囊/菜单/主题/系统窗口按钮）与桌面窗口里的本地终端实时输出 |
| `images/desktop-splash.png` | 桌面端启动占位页（引擎就绪前的品牌与进度界面） |
| `images/desktop-connections.png` | 桌面端「连接」窗口：本地引擎状态、局域网访问开关、远程服务列表与加密说明 |
| `images/desktop-preferences.png` | 统一「设置」窗口上半部：桌面主题下的默认临时工作目录（输入或选择文件夹）与窗口透明度（20%–100%，默认 99%） |
| `images/desktop-settings-terminal.png` | 同一个「设置」窗口下半部：原 Web 系统设置的「终端与读写」分组，默认终端、行结束符、读取等待与单次读取上限 |
| `images/desktop-installer-welcome.png` | Windows 安装版 NSIS 中文向导：选择为用户安装范围（默认仅当前用户），下一步可改安装位置 |
| `images/desktop-terminal-menu.png` | 桌面端终端右键操作菜单（复制/粘贴/剪切/全选）与隔离后的 Windows PowerShell 正常输出 |

> 说明：部分桌面截图来自 v0.2.3 开发期验证，可能保留当时的历史界面元素或开发机路径；当前无登录/无底部设置入口、默认 99% 透明度、连接管理应用内窗口、设置窗口侧栏导航等行为以正文和 v0.1.2 产物为准。

| 图片 | 说明 |
| --- | --- |
| `images/main.png` | 主界面：左侧会话列表，右侧本地终端实时输出（图中为三个本地 PowerShell 会话） |
| `images/main-light.png` | 亮色主题主界面（1440×900，三个本地 PowerShell 会话的真实输出） |
| `images/add-session.png` | 「添加会话」弹窗（图中为本地终端） |
| `images/mcp-connection.png` | 「MCP 连接」弹窗：当前会话的连接配置 |

截图被根 README 与主题文档直接引用。

## 阅读约定

- 命令示例以仓库根目录为当前目录，并假定已执行 `npm install` 与 `npm run build`；`node dist/index.js` 也可替换为全局命令 `ttyhub`。
- `<id>`、`<项目目录>`、`<你的IP>`、`COM11` 等为占位或示例值，按实际环境替换。
- 文档面向所有用户，不写入本机专属路径、DSH profile、真实端口名或真实 token；这些本机信息记录在仓库根目录的 `.ttyhub-local.md`（已被 gitignore）。
- 新增或修改功能时，请同步更新相应主题文档；根 README 保留简介、快速开始、MCP 基础用法和索引入口，完整教程见 [MCP 详细用法手册](mcp-manual.md)。
