# cli server 文档

[项目简介（根 README）](../README.md) 只保留简要说明；这里是全部详细文档的索引。

## 按主题查阅

| 文档 | 讲什么 | 适合谁 |
| --- | --- | --- |
| [安装与启动](getting-started.md) | 环境、安装构建、前台/后台启动与停止、Windows `run.cmd` 一键脚本、三种 token | 第一次部署的人 |
| [网页控制台](web-console.md) | 登录与记住 token、主题、添加/设置会话、目录选择器、多标签终端、选区菜单、日志导出与实时保存、MCP 权限与本地/局域网配置、系统设置 | 在浏览器里用的人 |
| [命令行参考](cli.md) | `serve` / `create` / `open` / `read` / `send` / `attach` 等全部命令、参数、示例与快捷键 | 用终端的人 |
| [AI 与 MCP 接入](mcp.md) | 7 个 MCP 工具及参数、默认会话、客户端配置、DSH 接入、直接 HTTP 调用示例 | 把 AI 接到串口/终端的人 |
| [HTTP 与 WebSocket API](http-api.md) | 所有接口、鉴权与权限、会话视图、读取/写入/等待语义、错误码、WebSocket 协议 | 写客户端或脚本的人 |
| [配置、数据与限制](configuration.md) | `~/.ttyhub/config.json` 每个字段、环境变量、token、journal 落盘、已知限制与安全提示 | 部署与排障的人 |
| [架构与核心概念](architecture.md) | 模块分层、会话/chunk/seq、环形缓冲与游标、journal、解码、输入锁与半行保护、串口自动重连、前端渲染 | 想理解内部或参与开发的人 |
| [排错](troubleshooting.md) | 串口打不开、设备无输出、401/403、实时保存不可用、MCP 拉起失败等 | 遇到问题的人 |
| [开发](development.md) | npm 脚本、测试与类型检查、构建产物、目录结构、冒烟脚本、文档维护约定 | 贡献者 |

## 常见路线

- **第一次用**：[安装与启动](getting-started.md) → [网页控制台](web-console.md)。
- **让 AI 帮我操作串口/终端**：[AI 与 MCP 接入](mcp.md)（网页里点当前会话右上角的「MCP」即可配置该连接的权限并复制本地/局域网配置）。
- **写自动化脚本 / 自己的客户端**：[HTTP 与 WebSocket API](http-api.md)，或 [命令行参考](cli.md)。
- **改配置、查限制**：[配置、数据与限制](configuration.md)。
- **想改代码**：[架构与核心概念](architecture.md) → [开发](development.md)。

## 过程文档（历史设计稿）

以下文件是项目初期留下的设计与计划过程稿，**不是现行使用手册**，其中部分设计尚未实现或与当前实现不同；现行行为以本目录下的主题文档和源码为准。

| 文件 | 说明 |
| --- | --- |
| [终端与串口会话共享 Broker 设计文档](superpowers/specs/2026-12-11-ttyhub-terminal-broker-design.md) | v1.1 设计稿（2026-12-11，状态：待批准）。设计目标、概念模型、原始接口草案等 |
| [实施计划（历史过程稿）](superpowers/plans/2026-12-11-ttyhub.md) | 对应设计稿的分任务实施计划与自审记录 |

## 截图

| 图片 | 内容 |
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
- 新增或修改功能时，请同步更新相应主题文档；根 README 只保留简介、快速开始和本索引的入口。
