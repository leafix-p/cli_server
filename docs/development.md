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
| `npm run desktop:build` | 编译 `desktop/src` 到 `desktop/dist`（TypeScript 编译器 API 进程内输出 CommonJS） |
| `npm run desktop:assemble` | 组装 `desktop/build/broker`：引擎 dist、Web 产物、生产依赖与自带 Node 运行时 |
| `npm run desktop:start` | 开发态打开 Electron 桌面窗口（会自动清除 `ELECTRON_RUN_AS_NODE`） |
| `npm run desktop:test` | 先运行 `desktop/scripts/build.mjs` 重新编译 `desktop/dist`，再执行 `node --test "desktop/test/*.test.mjs"`（桌面端纯函数测试，当前 12 项） |
| `npm run desktop:package` | 打包 Windows 便携版并编译入口启动器；打包前校验 Web/引擎/桌面端产物是否最新，且 broker 暂存目录与仓库 `public/`、`dist/` 一致 |
| `npm run desktop:installer` | 基于 `desktop:package` 的产物用 electron-builder/NSIS 生成 Windows x64 安装版；首次需下载 NSIS 工具（缓存在 `desktop/build/eb-cache`）；会校验便携目录包含最新 Web/引擎且 `app.asar` 版本一致 |
| `npm run desktop:release` | 一键同步发布：`build` → `desktop:build` → `desktop:assemble` → `desktop:package` → `desktop:installer`，再生成便携 zip、复制公钥证书与 `SHA256SUMS.txt`；默认拒绝覆盖已存在的同版本安装程序（覆盖需 `--force`），可加 `--with-tests` 先跑类型检查与测试 |
| `npm run desktop:typecheck` | 等价于 `npm --prefix desktop run typecheck`（桌面端 tsconfig 类型检查） |

当前基线：56 个测试文件、451 项测试全部通过；桌面端另有 12 项纯函数测试（真机验收、架构与打包说明见 [桌面端手册](desktop.md)）。既有覆盖 ring、解码器、journal、锁、提示符、shell 预设与适配器、MCP 工具映射、HTTP 各路由（鉴权、读取、写入、日志、导出、端口、重配、重连、旧 MCP 权限与地址、系统设置、目录浏览、默认工作目录、WebSocket 等）；新增覆盖 `AgentConnectionStore` 持久化/校验/令牌哈希与失效、agents/whoami/audit API 与审计 hooks、scope/每连接配额、`EventHub` 与 `/events` 长轮询/超时/断开/dropped、`tailLines` 跨 chunk/CRLF/ANSI/淘汰标注、`writerPolicy` 三态矩阵与租约 TTL/续租/强制释放/自动续租（含真实时钟与断开）、模板 6 目标 × 适用 transport 的 JSON/YAML/TOML 解析与保密，以及用官方 MCP SDK Client 驱动的 `/mcp` 状态机、并发、吊销/轮换关会话、GET SSE、stdio 子进程探针。部分测试会启动真实 node-pty/shell 或使用真实时钟，Windows 高并发下偶发原生 conpty/端口抖动，单独重跑即可确认；不要把偶发环境失败当作逻辑回归忽略。新增或修改行为时请补对应测试；测试配置见 `vitest.config.ts`。

## 构建产物与注意事项

| 产物 | 来源 | 说明 |
| --- | --- | --- |
| `dist/index.js` | `src/index.ts`（tsup 打包） | CLI/MCP/`serve` 的 Node 入口，ESM，Node 24 target；`package.json` 的 `bin.ttyhub` 指向它 |
| `public/` | `web/`（vite，root 为 `web`，outDir 为仓库根的 `public`，target es2022，`emptyOutDir`） | 网页控制台静态资源；`src/server/app.ts` 从**进程当前工作目录**下的 `public/` 提供服务，所以请在项目根目录启动 |

- `dist/`、`public/`、`node_modules/`、`.ttyhub/` 都是构建或运行产物，已被 `.gitignore` 忽略，不要提交。
- `build:cli` 的 `--clean` 会清空 `dist/`；`build:web` 会清空 `public/`，再重新生成。
- 仓库文本统一 LF；`.gitattributes` 规定 `*.cmd` 与 `*.ps1` 检出为 CRLF，编辑脚本时保留其换行风格。
- 改前端后需要重新 `npm run build:web`（或整个 `npm run build`）并在浏览器刷新验证；仓库没有热更新开发服务器脚本。
- 桌面端源码在 `desktop/`，有自己的 `package.json`/`package-lock.json` 与 `node_modules`（Electron 等 devDependencies 不进入根依赖）。改 `desktop/static` 或 `desktop/src` 后执行 `npm run desktop:build`；改 `web/` 或后端后需重新构建 Web 产物并重新 `npm run desktop:assemble`，否则暂存/发布的 broker 仍是旧界面或旧后端。桌面端开发态优先使用 `desktop/build/broker`，所以 `desktop:start` 会先看到新界面——但这不代表便携目录和安装包已更新。要生成发布产物时使用 `npm run desktop:release` 走完整链路；`desktop:package` / `desktop:installer` 会校验构建新鲜度与一致性并拒绝打包旧 Web / 旧引擎。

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
    locks.ts          LockManager（写入串行锁；旧租约预留 API）、LineGuard（半行保护）
    leases.ts         LeaseManager（显式租约、TTL、续租、requireHolder/withRenewal）
    journal.ts        Journal（jsonl 落盘、查询、流式导出）、SessionMetaStore（预留）
    prompt.ts         行尾提示符检测
    ports.ts          串口枚举与 PortView
    shells.ts         终端预设解析
    workspace.ts      项目根目录查找、默认临时工作目录 <项目根>/tmp_cli
    types.ts / errors.ts
  adapters/
    serial.ts         SerialAdapter（serialport，错误映射，自动重连）
    shell.ts          ShellAdapter（node-pty，启动/写入/resize/关闭）
  server/
    app.ts            buildApp：Fastify、静态资源、/api/v1 路由、错误处理
    auth.ts           Auth：静态/会话专属/AgentConnection 身份解析、Bearer-only authenticateBearer、权限与 CSRF
    agents.ts         AgentConnectionStore：agents.json 原子持久化、校验、轮换/吊销/失效监听、token 哈希
    audit.ts          AuditLog（JSONL/内存、脱敏、坏行容忍、分页）与 registerAuditHooks
    events.ts         EventHub：事件信封、1000 条缓冲、长轮询等待者与 dropped
    policy.ts         scope 可见性、删除权限、writerPolicy 门禁、配额计数、所有权字段
    mcp-connections.ts 每个会话的 MCP 连接专属 token 与可修改角色（内存态）
    network.ts        局域网 IPv4 排序与本地/局域网 MCP 地址推导
    settings.ts       技术设置定义表、校验、运行时应用与配置持久化
    service.ts        DefaultSessionService：create/write/signal/resize/reconfigure/reconnect/exportStream/close + 生命周期事件
    ws.ts             /ws/sessions/:id：init 快照、实时 chunk、input、resize
    routes/
      sessions.ts     登录、会话 CRUD、PATCH 重配、reconnect、mcp、export
      read.ts         POST/GET read、waitFor、until 判定
      write.ts        POST write、signal
      log.ts          GET log（磁盘历史）
      ports.ts        GET ports
      fs.ts           GET fs/dirs（目录浏览）
      settings.ts     GET/PATCH settings
      agents.ts       GET/POST agents、GET/PATCH/DELETE agents/:id、rotate-token、whoami
      audit.ts        GET audit
      events.ts       GET events
      leases.ts       GET lease、POST lease/claim|renew|release
      templates.ts    GET/POST mcp/templates
  cli/
    client.ts         ApiClient（HTTP 调用）
    attach.ts         本地终端 raw 模式接入（Ctrl-A d / q）
  mcp/
    tools.ts          15 个 MCP 工具定义（含 get_usage）、MCP_INSTRUCTIONS、callTool、createMcpServer
    usage.ts          get_usage 的本地说明：速查、单工具参数/示例、主题文本（不访问 broker）
    server.ts         MCP stdio 入口（StdioServerTransport）与旧导出重导出
    http.ts           /mcp：有状态 StreamableHTTPServerTransport、Bearer 绑定、吊销监听、preClose/onClose
    local-api.ts      RestInvoker 类型与 LocalApiClient（内部复用 /api/v1）
    templates.ts      纯函数 renderClientTemplates、目标/transport/格式/位置常量
web/                  index.html、main.ts、window-tabs.ts（应用内会话式窗口）、agents.ts（智能体接入面板）、settings.ts、session-errors.ts、env.d.ts、style.css（xterm.js + FitAddon）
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
  superpowers/        初期设计稿（specs/）、2026-12-15 冻结多智能体契约与实施计划（plans/）
```

内部实现说明见 [架构与核心概念](architecture.md)。

## 扩展系统设置

系统设置是 schema 驱动的：`src/server/settings.ts` 中的 `DEFINITIONS` 是唯一登记处，Web 的 `web/settings.ts` 与桌面原生「设置」窗口的 `desktop/static/settings.js` 都按服务端返回的 `groups[].items` 动态渲染（桌面把 `workspace.defaultDir` 放在专用目录卡片，其余字段用桌面主题控件）。

1. **新增配置项**（常见类型）：在 `DEFINITIONS` 增加一条定义，给它 `key`、`group`、`label`、`description`、`kind`（`select` / `number` / `text` / `toggle`）、`get` / `set`、`validate`，按需提供 `options`、`min` / `max` / `step`、`unit`、`placeholder`。`get` / `set` 直接读写运行时 `AppConfig`，因此修改后会立即影响使用该配置的路由/服务；配置会随 `saveConfig` 写入 `config.json`。同时补测试到 `test/api-settings.test.ts`。
2. **新增控件类型**：在 `web/settings.ts` 实现一个返回 `{ element, control, setDisabled }` 的渲染器，并注册到 `SETTING_FIELD_RENDERERS`；新增项样式放在 `web/style.css` 的「系统设置弹窗」段落；桌面端同时确认 `desktop/static/settings.css` 对 `select` / `number` / `toggle` / `text` 控件与 `desktop/src/main.ts` 的通用 `values` 批量保存仍适用。
3. **不需要改的地方**：弹窗分组、标签、描述、只读角色禁用、自动保存、错误回退、焦点恢复都由通用组件处理。

## 冒烟脚本

两者都需要已构建（`dist/index.js` 存在），且 broker 正在运行：

- `scripts/e2e-check.mjs`：HTTP 端到端检查。它从 `~/.ttyhub/config.json` 读取三个 token，请求 `TTYHUB_BASE`（默认 `http://127.0.0.1:18848/api/v1`；服务不在 18848 时设该环境变量，例如 `TTYHUB_BASE=http://127.0.0.1:8848/api/v1`）。会实际创建一个名为 `accept` 的 shell 会话并写入 `echo marker-42`，验证：创建 shell、agent 写入并拿回输出、两个客户端从同一游标读到相同历史、各自续读不重复、viewer 写入 403、agent 不能删他人会话、会话删除后历史日志仍可查、健康检查可用。逐项打印 `PASS` / `FAIL`，最后输出通过数，有失败时退出码 1。运行前确认目标 broker 上有可用 shell，脚本创建的临时会话会在检查结束时删除。
- `scripts/mcp-probe.mjs`：以子进程启动 `node dist/index.js mcp`（当前目录），通过 stdio 发送 `initialize`、`notifications/initialized`、`tools/list`、`list_sessions`、`list_ports`，约 3 秒后打印四行摘要（`initialize:` 服务名与协议版本、`tools:` 工具名列表（现在应有 15 个，含 `get_usage`）、`list_sessions:` 与 `list_ports:` 响应文本的前 200/300 个字符）并退出。它只做协议探测，不断言通过/失败，退出码通常为 0；broker 未运行或 MCP 配置不对时摘要里会体现错误信息。注意它会用默认配置启动 stdio，若不想触碰 `~/.ttyhub`，请通过 `--url/--token` 显式指定或改用隔离环境。

自动化测试中 `test/mcp-http.test.ts`、`test/mcp-stdio.test.ts` 已用官方 `@modelcontextprotocol/sdk` 客户端覆盖完整协议路径；更完整的隔离临时 broker 端到端验证由 QA 另行执行（临时 `configFile`/`agentsFile`/`auditFile`，不碰 `~/.ttyhub` 与 8848 活实例）。`npm run build` 会生成被 `.gitignore` 忽略的 `dist/` 与 `public/`；交付前需实际运行构建验证前端产物与后端打包。

## 提交信息规范

本仓库的提交信息参照 GitHub 上通行的 [Conventional Commits 1.0.0](https://www.conventionalcommits.org/zh-hans/v1.0.0/) 格式，自 2026-12-16 起的新提交不再使用 `(N)[type][scope]` 前缀；历史提交不重写。

```text
<type>(<scope>): <摘要>

<可选的正文：说明为什么改、改了什么行为、有什么影响>

<可选的页脚：BREAKING CHANGE: ... / Refs: ...>
```

- **类型 `type` 用小写英文**：`feat`（新功能）、`fix`（修复缺陷）、`docs`（文档/注释）、`style`（不改逻辑的格式调整）、`refactor`（重构）、`perf`（性能）、`test`（测试）、`build`（构建/依赖/打包）、`ci`（持续集成）、`chore`（杂项/发布维护）、`revert`（回滚）。一次提交只做一类主要变更，不混入无关的格式化、依赖升级或重命名。
- **范围 `scope` 用小写英文，可选**：取受影响的主要模块，例如 `desktop`、`web`、`server`、`mcp`、`serialport`、`cli`、`docs`、`release`；跨模块或全仓库改动可省略 `(scope)`。
- **摘要紧跟冒号和空格**：用中文动宾短语说明“做了什么”，如“新增独立桌面端”“修复远程连接失败后列表未刷新”；不以句号结尾，不写“更新代码”“修复 bug”“提交”等无信息量的词。标题建议不超过 72 个字符。
- **标题与正文之间空一行**：正文可选，用 `- ` 列出关键改动、设计取舍、行为变化、兼容性或风险；重大变更在类型/范围后加 `!`（如 `feat(api)!: ...`），并在正文或页脚写 `BREAKING CHANGE: 说明`。关联 Issue 使用 GitHub 关键字（如 `Closes #123`），仅在确有对应 Issue 时填写。
- **示例**：

```text
feat(desktop): 新增独立桌面端与内嵌引擎托管

- 主进程自动拉起或复用 CLI Server，并自动登录控制台
- 新增连接管理、远程 token 加密存储与可重试错误页

Refs: #123
```

```text
fix(web): 修复切换失败后连接列表未刷新

切换失败时重新读取连接状态，使“当前使用”标记与重试按钮保持一致。
```

## 文档维护约定

- **根 [README](../README.md) 只做简要说明**：项目是什么、核心特性、最短快速开始、文档导航、开发命令与目录速览；不再往里堆长篇手册。
- **详细文档放 `docs/`**：一篇一个主题，文件名用英文 kebab-case；所有新主题都要在 [docs/README.md](README.md) 的索引表里登记，并同步根 README 的文档导航。
- **准确性优先**：写文档前对照当前源码/测试；设计稿与实现不一致时，按实际实现写，并把差距放进 [已知限制](configuration.md#已知限制)，不要把设计稿当现状。
- **不泄露本机信息**：仓库文档与截图描述里不写本机绝对路径、DSH profile、真实串口名、真实 token 或内网地址；使用 `<项目目录>`、`<id>`、`COM11` 等占位符。个人本机信息记录在被 gitignore 的 `.ttyhub-local.md`。
- **截图**放 `docs/images/`，在文档中用相对路径引用（如 `images/main.png`）。
- **过程稿**保留在 `docs/superpowers/`，不删除；索引中明确标注为历史设计稿，不是现行手册。
- 修改文档后检查相对链接与图片路径是否仍然有效。
