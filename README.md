# cli server

> 一个进程独占设备，人和 AI 都只是订阅者。

![cli server 主界面：左侧为会话列表，右侧为本地终端实时输出](docs/images/main.png)

cli server 是一个串口与本地终端（PTY）的会话共享 Broker：由服务进程独占设备并持有会话，人通过浏览器或本地终端、AI 通过 MCP 或 HTTP/WebSocket 作为订阅者同时接入。设备输出写入环形缓冲和磁盘 journal，每个客户端各自维护游标增量读取，互不抢设备、互不吞字节；AI 的一次写入调用就能同时等待结果并取回输出。

## 解决什么问题

| 场景 | 没有 cli server 时 | 有 cli server 时 |
| --- | --- | --- |
| 人用串口工具看 COM11，AI 的 shell 工具也想读同一个口 | 串口是独占设备，第二个进程 open 直接失败 | 服务进程独占设备，人和 AI 作为多个订阅者接入 |
| 人和 AI 都想看到输出 | 字节流是排他消费，一方读走的另一方永远看不到 | 各自维护游标增量读取，互不影响 |
| AI 跑编译/烧录，人想实时看 | 只能抢同一个终端窗口，或反复问 AI 要日志 | 浏览器、CLI、MCP 同时订阅同一会话 |
| AI 的每条命令都是独立进程 | `cd`、环境变量、后台服务全部丢失 | 会话由服务进程持有，不随客户端断开而结束 |

## 主要能力

- **会话共享**：串口和本地终端（真实 PTY）都作为会话由服务端持有；网页、CLI、MCP、curl 都是客户端。
- **游标增量读**：每条输出带单调递增 `seq`，从上次的 `cursor` 续读不重不漏；内存环形缓冲淘汰数据时返回 `dropped`，历史仍保留在磁盘 journal。
- **条件等待与条件写**：支持 `silence` / `pattern` / `bytes` / `idle` / `prompt`；`write` 可在一次调用里完成写入、等待和读取输出，并带输入冲突保护。
- **串口与终端管理**：串口自动枚举、占用检测、波特率预设与自定义；会话可改名，可重开串口或重启终端以应用新参数。
- **内置网页控制台**：多标签终端、深浅色主题、会话设置、目录选择器、系统技术设置、终端选区的复制/粘贴/剪切、导出完整日志、实时保存、按连接配置 MCP 权限并区分本地/局域网配置。
- **AI 接入与可追溯**：提供 MCP stdio server（7 个工具）和完整的 HTTP/WebSocket API；每个会话的 journal 可跨重启查询、grep 与导出。

## 快速开始

环境：Node.js 24+，Windows 10/11 或 Linux（`serialport` / `node-pty` 走 N-API，无需 C++ 编译工具链）。

```bash
npm install
npm run build          # 打包 CLI 与 Web UI

# 只给本机用
node dist/index.js serve --bind 127.0.0.1 --port 8848

# 局域网可访问（手机、同事、其他机器上的 AI 都能连）
node dist/index.js serve --bind 0.0.0.0 --port 8848
```

请在项目根目录启动（Web UI 从启动目录下的 `public/` 提供）。启动日志会打印三个 token，同时写入 `~/.ttyhub/config.json`。浏览器打开 `http://<你的IP>:8848`，粘贴 token 登录即可。

Windows 也可以直接用项目根目录的 `run.cmd` 一键启动：自动挑选空闲端口、后台运行、打印 token 并把 operator token 复制到剪贴板。`run.cmd -Status` / `-Stop` / `-Restart` / `-Foreground` 等用法见文档。

### 三种 token

| 角色 | 能做什么 | 给谁 |
| --- | --- | --- |
| `operator` | 读写任意会话，删除任意会话 | 你自己 |
| `agent` | 读写任意会话，只能删除自己创建的会话 | AI / MCP |
| `viewer` | 只读，写操作被拒绝 | 手机、旁观者 |

查看：`node dist/index.js token`；轮换：`node dist/index.js token rotate agent`（轮换后需重启 serve 才生效）。

> 服务默认监听 `0.0.0.0`，token 就是凭据，且 `operator` / `agent` 可以通过目录接口浏览 broker 主机的目录。只建议在可信局域网使用，或改绑 `127.0.0.1`。

## 文档

根 README 只做简要说明，详细文档都在 [`docs/`](docs/README.md)：

| 文档 | 内容 |
| --- | --- |
| [安装与启动](docs/getting-started.md) | 环境要求、安装构建、启动与停止、Windows 一键脚本、token |
| [网页控制台](docs/web-console.md) | 登录、添加与设置会话、多标签终端、选区菜单、导出与实时保存、MCP 弹窗 |
| [命令行参考](docs/cli.md) | 全部 CLI 命令、参数、示例与本地 attach 快捷键 |
| [AI 与 MCP 接入](docs/mcp.md) | MCP 工具表与参数、各种客户端的连接配置、DSH 接入、HTTP 直连 |
| [HTTP 与 WebSocket API](docs/http-api.md) | 接口全表、鉴权与权限、读取/写入语义、WebSocket 协议 |
| [配置、数据与限制](docs/configuration.md) | `config.json` 字段、环境变量、数据落盘、已知限制与安全提示 |
| [架构与核心概念](docs/architecture.md) | 模块分层、会话与游标、环形缓冲与 journal、输入保护、重连与持久化 |
| [排错](docs/troubleshooting.md) | 常见报错、设备没有输出、401/403、实时保存不可用等 |
| [开发](docs/development.md) | 测试、类型检查、构建、目录结构与冒烟脚本 |

- 文档总索引：[docs/README.md](docs/README.md)
- 设计文档与实施计划（初期过程稿，部分设计与当前实现不同）：[设计文档](docs/superpowers/specs/2026-12-11-ttyhub-terminal-broker-design.md)、[实施计划](docs/superpowers/plans/2026-12-11-ttyhub.md)。以现行文档和源码为准。
- 本机专属路径、profile、串口名不写进仓库文档，记录在已被 gitignore 的 `.ttyhub-local.md`。

## 开发

```bash
npm test           # vitest（test/**/*.test.ts）
npm run typecheck  # tsc --noEmit
npm run build      # 打包 CLI（dist/）与 Web UI（public/）
```

详见 [开发指南](docs/development.md)。

## 目录速览

```
src/
  core/       ring / decoder / session / registry / locks / journal / prompt / ports / shells
  adapters/   serial（serialport）/ shell（node-pty）
  server/     fastify 路由、鉴权、会话服务、WebSocket
  cli/        attach、HTTP 客户端
  mcp/        MCP stdio server
web/          xterm.js 前端源码（vite 构建到 public/）
test/         vitest 测试
scripts/      run.ps1 一键脚本、冒烟脚本
docs/         使用文档、设计稿与截图
```
