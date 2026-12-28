# AGENTS.md

本文件只记录仓库特有、容易踩坑的事实；通用规范以会话级指令为准。

## 项目结构与入口
- Node.js 24+，根项目为 ESM TypeScript；桌面端内嵌引擎/HTTP/MCP 入口 `src/index.ts`，服务装配 `src/server/app.ts`；核心会话、游标、ring、journal、锁与租约在 `src/core/`；串口/PTY 适配器在 `src/adapters/`；会话生命周期、状态与自动重连在 `src/server/service.ts`；审计、事件、策略和 MCP 在 `src/server/`、`src/mcp/`。产品只发行 desktop 端，`src/` 与 `web/` 都是 desktop 内部组件。
- `web/` 是 desktop 主窗口使用的内部渲染器源码：`main.ts` 主逻辑、`window-tabs.ts` 应用内窗口、`agents.ts` 智能体面板、`connections.ts` 连接管理、`style.css`。Vite root 为 `web`、输出到 `public/`；`src/server/app.ts` 从**进程当前工作目录**下的 `public/` 提供渲染器资源，因此启动/验证 broker 要在仓库根目录，改渲染器后要 `npm run desktop:renderer`。
- `desktop/` 是 Windows Electron 桌面端：`src/main.ts` 主进程、`src/preload.ts`、`src/engine.ts` 内嵌 broker、`launcher/*.cs` 启动器/安装引导、`static/` 窗口页、`scripts/` 构建打包。`desktop/scripts/build.mjs` 把桌面 TS 编译为 CommonJS 到 `desktop/dist`；开发态优先使用 `desktop/build/broker` 暂存 broker（`desktop:assemble` 生成）。
- `desktop/shared/connections-core.js`（及 `.d.ts`）同时被 `web/connections.ts` 和 `desktop/static/connections.html` 引用，是连接管理共享逻辑的单一来源；改动会同时影响两端，`sync-check` 也把它算作前端产物新鲜度来源。
- 会话状态必须通过 `Session.setState` 变化才会触发事件、持久化和 WS 广播；`/ws/sessions/:id` 的 `init`/`state`/`chunk`（含 `sys` 连接事件）驱动网页标题栏 `.term-conn` 状态徽标和侧栏状态点，改状态逻辑时同时检查 `src/server/ws.ts` 与 `web/main.ts`。
- 关于窗口统一由工作区 `#tabs` 内的 `aboutDialog` 承载：桌面应用菜单、侧栏「关于」、标题栏 i 按钮都打开同一个窗口；菜单通过 `desktop:about-info` 取桌面信息并触发 `#desktopAbout`。不要恢复独立的原生“关于”对话框（仅启动页/错误页保留 fallback）。

## 常用命令
- 根项目：`npm install`；`npm run typecheck`；`npm test`；`npm run desktop:engine`（内嵌引擎）；`npm run desktop:renderer`（桌面渲染器）；`npm run desktop:assets`（两者）。不再提供通用 `build`、`serve` 或外部 CLI `bin`。
- 单个测试：`npx vitest run test/xxx.test.ts`，加 `-t "名称"` 过滤用例；`vitest.config.ts` 只收集 `test/**/*.test.ts`，测试/hook 默认 15 秒超时。仓库没有 lint/formatter/CI 配置，以 `typecheck`、测试和相邻代码风格为准；文本统一 LF，仅 `.cmd`/`.ps1` 检出为 CRLF（`.gitattributes`）。
- 桌面端：`npm run desktop:typecheck`；`npm run desktop:test`（会先重新编译 `desktop/dist`）；`npm run desktop:build`；`npm run desktop:assemble`；`npm run desktop:start`；`npm run desktop:package`；`npm run desktop:installer`；`npm run desktop:release -- [--force] [--with-tests] [--keep-intermediate]`。
- 发布必须走 `npm run desktop:release`（或严格按 desktop:assets → desktop:build → assemble → package → installer 顺序）；不要跳过渲染器构建手工拼装。`desktop:package` / `desktop:installer` 会校验桌面渲染器、内嵌引擎、桌面端与 broker 暂存目录是否最新，以及 `app.asar` 与版本是否一致，过期会直接失败。

## 桌面端构建、版本与打包陷阱
- 桌面端只支持 Windows x64 打包；前置需要仓库根和 `desktop/` 各自 `npm install`、.NET Framework 4.x `csc.exe`。首次打包依赖 `desktop/build/electron-cache`、`eb-cache`、`nsis-temp`。`release/desktop/v<version>/`（便携目录、zip、Setup、证书、`SHA256SUMS.txt`）、`dist/`、`public/`、`desktop/build/` 都被 `.gitignore` 忽略。
- `desktop:release` 默认拒绝覆盖同版本安装包；确需重打同版本可加 `--force`。正式升版时递增 `desktop/package.json` 的 `versionSuffix`（正整数），并同步 `desktop/src/shared.ts` 的 `DESKTOP_VERSION`、`desktop/launcher/Launcher.cs` / `InstallerBootstrapper.cs` 的 `AssemblyVersion`、`desktop/test/shared.test.mjs`、`desktop/package-lock.json`、根 `package.json` 的 `version`/`versionSuffix`；`desktop/scripts/sync-check.mjs` 会逐项校验。
- 隔离测试打包：`desktop/scripts/package.mjs` 用 `CLI_SERVER_DESKTOP_PACKAGE_DIR` 覆盖便携目录输出，`desktop/scripts/build-installer.mjs` 用 `CLI_SERVER_DESKTOP_RELEASE_DIR`（必要时 `CLI_SERVER_DESKTOP_PREPACKAGED_DIR`）覆盖安装包输出；只设其中一个会写进正式 `release/`。`desktop:release` 固定写入 `release/desktop/v<version>/`。
- 代码签名使用本机自签名证书；默认时间戳 `http://timestamp.digicert.com` 偶发不可达，可用 `CLI_SERVER_SIGN_TIMESTAMP_URL` 覆盖或重试；`CLI_SERVER_SKIP_SIGN=1` 仅用于明确要求跳过签名的开发构建。`desktop/electron-builder.yml` 的 `appId` 是升级/卸载标识，发布后不要改；改 `appId` 需同步 `InstallerBootstrapper.cs` 的 `AppGuid`。
- `--quit-request` 在桌面端启动最早期处理（早于数据目录和引擎初始化）；安装引导器会请求运行中的旧版本退出。`dataDir` 若为相对路径会按 broker 工作目录解析；CLI `serve` 不自动迁移，而桌面端内嵌引擎启动前会把相对或安装目录内的数据自动迁到安装目录外并通过 `TTYHUB_DATA_DIR` 写回绝对路径（`desktop/src/data-dir.ts`、`src/config.ts`）；安装引导器升级前会把旧安装目录内的会话数据备份到安装目录外供新版首次启动导入（`desktop/launcher/InstallerBootstrapper.cs`）。修改数据目录或安装流程时需保持两端配套；隔离测试仍应使用独立绝对 `dataDir`。

## 测试与隔离（重要）
- 用户可能正开着安装版并运行真实串口 / adb / 终端会话。除非用户明确要求，不要运行安装包、发送 `--quit-request`、重启或操作现有进程，也不要把测试连到现有 8848 / 默认 `~/.ttyhub` 配置或覆盖运行中的安装目录。
- 测试/验证使用隔离配置：独立临时 `config.json`、`dataDir`、token 和空闲端口；桌面端额外用 `CLI_SERVER_DESKTOP_USER_DATA` + `CLI_SERVER_DESKTOP_BROKER_CONFIG`（需要 CDP 时加 `CLI_SERVER_DESKTOP_DEBUG_PORT`，打包版自动化可设 `CLI_SERVER_DESKTOP_SKIP_CONTEXT_MENU=1`）。桌面端内嵌引擎可能占用 8849 等相邻端口，先查健康接口/端口再开始。
- `npm test` 覆盖后端单测与集成测试（Fastify `buildApp` + `inject`、临时 config/agents/audit 文件）；Windows 下 node-pty/ConPTY 偶发 `AttachConsole failed` stderr 噪声或端口抖动，先单独重跑失败文件，不要靠改断言绕过。`scripts/e2e-check.mjs`、`scripts/mcp-probe.mjs` 与 `test/e2e/*.mjs` 是独立脚本，不在 `npm test` 内；`scripts/e2e-check.mjs` 会读 `~/.ttyhub/config.json` 并在目标 broker 创建/删除会话，运行前确认目标是隔离实例。
- 受控/沙箱环境里直接启动 Electron 可能需要 `--no-sandbox`，且隔离 userData/temp 目录必须对 Electron 进程可写；测试结束后清理自己启动的 Electron 和隔离 broker，不要 kill 用户正在运行的进程。

## 前端与桌面 UI 约定（易回归）
- `.xterm` 必须保留 `letter-spacing: 0; font-kerning: none; font-variant-ligatures: none;`：`body` 的全局 `letter-spacing: -0.01em` 会被 xterm 隐藏测宽元素继承，导致长行（串口/adb 输出等）字符累计偏移、被裁切或与光标/选区错位覆盖。
- `.term-body` 的 padding 必须保持 0，padding 放在 `.xterm` 自身：FitAddon 读取父级 `.term-body` 的尺寸并自行扣除 `.xterm` 的 padding；改这两层会让终端尺寸算错。Terminal 的 `lineHeight` 必须保持 1（避免 TUI 块字符跨行出现黑线），`scrollback` 当前为 5000。
- 会话连接状态不要只靠输入报错：服务端通过 `Session.setState` + WS `state` 推送 `reconnecting/running/failed/closed`，前端标题栏 `.term-conn` / `.term-conn-detail` 和侧栏 `li[data-state]` 需要同步更新；串口 `sys` 事件里的 `disconnected`/`reconnecting`/`connected`/`restore_failed` 提供断开原因和重试信息。
- 实时保存（`web/live-save.ts`）不要改回每批 `createWritable({ keepExistingData: true })` + `close()`：每次都会复制整个文件并替换目标，日志变大后写入量按平方增长，Windows 上会以 `InvalidStateError`（state had changed since it was read from disk）中断。保持同一写入流、低频滚动提交、失败重建重放；桌面端退出收尾握手在 `desktop/src/preload.ts`（`desktop:before-quit`）与 `desktop/src/main.ts`（`flushRendererLiveSaves`）。
- 会话设置（编辑）使用页面顶层模态弹窗（`showModal`），不参与 `window-tabs` 的窗口切换，关闭后保持当前终端；添加会话仍为工作区窗口；会话设置中的目录选择器作为上层模态弹窗，关闭后恢复为窗口形态。模态内的 Esc 需按层处理（先关自定义下拉或上层目录选择器，不能连带关闭下层的会话设置弹窗或后台窗口）；嵌套 modal 的第二个 `cancel` 事件在 Chrome 中可能 `cancelable=false`，需在 `keydown` 阶段拦截 Esc。旧对话框的异步 `close` 事件到达时若对话框已重新打开需忽略，避免清理新状态。

## 文档与仓库约定
- [README.md](README.md) 只做简要介绍、核心特性、最短快速开始、文档导航、开发命令与目录速览；详细手册放 `docs/`，一篇一主题、kebab-case 文件名，并把新主题同时登记到 `docs/README.md` 与 README 文档导航（见 `docs/development.md`）。
- 行为、API、配置、内嵌引擎或桌面 UI 改动时同步对应文档（`docs/http-api.md`、`docs/configuration.md`、`docs/desktop.md`、`docs/mcp*.md` 等）；不把本机绝对路径、真实 token、COM 口、profile 写进仓库文档，使用占位符（个人本地记录放 gitignored 的 `.ttyhub-local.md`）。
- `docs/design/` 与 `docs/superpowers/` 是设计历史/过程稿，部分内容与当前实现不一致（包括旧测试数量与旧截图）；以当前源码、脚本、测试与 `docs/` 现行手册为准。修改前看 `git status`/`git diff`，保留工作区已有未提交改动；不要提交 `dist/`、`public/`、`release/`、`desktop/build/`、`.ttyhub/`、`tmp*/`、`*.log` 和 `.ttyhub-local.md`。
