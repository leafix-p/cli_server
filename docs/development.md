# 开发与文档维护

> [文档索引](README.md) · [项目简介](../README.md) · [架构与核心概念](architecture.md)

## 环境与安装

Node.js 24+ 与 npm。原生模块 `serialport`、`node-pty` 已列为依赖，正常 `npm install` 会拿到预编译二进制；TypeScript、tsup、vite、vitest 是开发依赖。

```bash
npm install
```

## 常用脚本

| 命令 | 作用 |
| --- | --- |
| `npm test` | `vitest run`：运行 `test/**/*.test.ts`（单测与 hook 超时各 15000 ms） |
| `npm run test:watch` | `vitest` watch 模式 |
| `npm run typecheck` | `tsc --noEmit` 类型检查 |
| `npm run build:cli` | `tsup src/index.ts --format esm --target node24 --clean`，输出 `dist/index.js` |
| `npm run build:web` | `vite build`：构建 `web/` 到 `public/` |
| `npm run build` | 先 `build:cli` 再 `build:web` |
| `npm run serve` | `node dist/index.js serve`（默认 `0.0.0.0:8848`，需已构建并在项目根运行） |

测试覆盖 ring、解码器、journal、锁、提示符、shell 预设与适配器、MCP 工具映射、HTTP 各路由（鉴权、读取、写入、日志、导出、端口、重配、重连、MCP、目录浏览、WebSocket 等）。新增或修改行为时请补对应测试；测试配置见 `vitest.config.ts`。

## 构建产物与注意事项

| 产物 | 来源 | 说明 |
| --- | --- | --- |
| `dist/index.js` | `src/index.ts`（tsup 打包） | CLI/MCP/`serve` 的 Node 入口，ESM，Node 24 target；`package.json` 的 `bin.ttyhub` 指向它 |
| `public/` | `web/`（vite，root 为 `web`，outDir 为仓库根的 `public`，target es2022，`emptyOutDir`） | 网页控制台静态资源；`src/server/app.ts` 从**进程当前工作目录**下的 `public/` 提供服务，所以请在项目根目录启动 |

- `dist/`、`public/`、`node_modules/`、`.ttyhub/` 都是构建或运行产物，已被 `.gitignore` 忽略，不要提交。
- `build:cli` 的 `--clean` 会清空 `dist/`；`build:web` 会清空 `public/`，再重新生成。
- 仓库文本统一 LF；`.gitattributes` 规定 `*.cmd` 与 `*.ps1` 检出为 CRLF，编辑脚本时保留其换行风格。
- 改前端后需要重新 `npm run build:web`（或整个 `npm run build`）并在浏览器刷新验证；仓库没有热更新开发服务器脚本。

## 目录结构

```
src/
  index.ts            CLI 入口（commander）
  config.ts           配置默认值、加载、保存、token
  core/
    ring.ts           RingBuffer：环形缓冲与游标读取
    decoder.ts        StreamingDecoder、stripAnsi、MatchWindow
    session.ts        Session：seq、解码、订阅、ring
    registry.ts       SessionRegistry：会话表、设备占用、配额
    locks.ts          LockManager（写入串行锁、租约预留）、LineGuard（半行保护）
    journal.ts        Journal（jsonl 落盘、查询、流式导出）、SessionMetaStore（预留）
    prompt.ts         行尾提示符检测
    ports.ts          串口枚举与 PortView
    shells.ts         终端预设解析
    types.ts / errors.ts
  adapters/
    serial.ts         SerialAdapter（serialport，错误映射，自动重连）
    shell.ts          ShellAdapter（node-pty，启动/写入/resize/关闭）
  server/
    app.ts            buildApp：Fastify、静态资源、/api/v1 路由、错误处理
    auth.ts           Auth：Bearer/Cookie、requireRead/Write/Operator、CSRF
    service.ts        DefaultSessionService：create/write/signal/resize/reconfigure/reconnect/exportStream/close
    ws.ts             /ws/sessions/:id：init 快照、实时 chunk、input、resize
    routes/
      sessions.ts     登录、会话 CRUD、PATCH 重配、reconnect、mcp、export
      read.ts         POST/GET read、waitFor、until 判定
      write.ts        POST write、signal
      log.ts          GET log（磁盘历史）
      ports.ts        GET ports
      fs.ts           GET fs/dirs（目录浏览）
  cli/
    client.ts         ApiClient（HTTP 调用）
    attach.ts         本地终端 raw 模式接入（Ctrl-A d / q）
  mcp/
    server.ts         MCP stdio server、TOOLS 定义、callTool → HTTP
web/                  index.html、main.ts、style.css（xterm.js + FitAddon）
test/                 vitest 测试
scripts/
  run.ps1             Windows 一键脚本；run.cmd 透传参数
  e2e-check.mjs       HTTP 端到端冒烟脚本
  mcp-probe.mjs       MCP 协议冒烟脚本
docs/
  README.md           文档索引
  getting-started.md / web-console.md / cli.md / mcp.md / http-api.md
  configuration.md / architecture.md / troubleshooting.md / development.md
  images/             文档截图（main.png、add-session.png、mcp-connection.png）
  superpowers/        初期设计稿（specs/）与实施计划（plans/），过程资料
```

内部实现说明见 [架构与核心概念](architecture.md)。

## 冒烟脚本

两者都需要已构建（`dist/index.js` 存在），且 broker 正在运行：

- `scripts/e2e-check.mjs`：HTTP 端到端检查。它从 `~/.ttyhub/config.json` 读取三个 token，请求 `TTYHUB_BASE`（默认 `http://127.0.0.1:18848/api/v1`；服务不在 18848 时设该环境变量，例如 `TTYHUB_BASE=http://127.0.0.1:8848/api/v1`）。会实际创建一个名为 `accept` 的 shell 会话并写入 `echo marker-42`，验证：创建 shell、agent 写入并拿回输出、两个客户端从同一游标读到相同历史、各自续读不重复、viewer 写入 403、agent 不能删他人会话、会话删除后历史日志仍可查、健康检查可用。逐项打印 `PASS` / `FAIL`，最后输出通过数，有失败时退出码 1。运行前确认目标 broker 上有可用 shell，脚本创建的临时会话会在检查结束时删除。
- `scripts/mcp-probe.mjs`：以子进程启动 `node dist/index.js mcp`（当前目录），通过 stdio 发送 `initialize`、`notifications/initialized`、`tools/list`、`list_sessions`、`list_ports`，约 3 秒后打印四行摘要（`initialize:` 服务名与协议版本、`tools:` 工具名列表、`list_sessions:` 与 `list_ports:` 响应文本的前 200/300 个字符）并退出。它只做协议探测，不断言通过/失败，退出码通常为 0；broker 未运行或 MCP 配置不对时摘要里会体现错误信息。

## 文档维护约定

- **根 [README](../README.md) 只做简要说明**：项目是什么、核心特性、最短快速开始、文档导航、开发命令与目录速览；不再往里堆长篇手册。
- **详细文档放 `docs/`**：一篇一个主题，文件名用英文 kebab-case；所有新主题都要在 [docs/README.md](README.md) 的索引表里登记，并同步根 README 的文档导航。
- **准确性优先**：写文档前对照当前源码/测试；设计稿与实现不一致时，按实际实现写，并把差距放进 [已知限制](configuration.md#已知限制)，不要把设计稿当现状。
- **不泄露本机信息**：仓库文档与截图描述里不写本机绝对路径、DSH profile、真实串口名、真实 token 或内网地址；使用 `<项目目录>`、`<id>`、`COM11` 等占位符。个人本机信息记录在被 gitignore 的 `.ttyhub-local.md`。
- **截图**放 `docs/images/`，在文档中用相对路径引用（如 `images/main.png`）。
- **过程稿**保留在 `docs/superpowers/`，不删除；索引中明确标注为历史设计稿，不是现行手册。
- 修改文档后检查相对链接与图片路径是否仍然有效。
