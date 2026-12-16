# cli server 桌面端

> 独立桌面控制台：双击即用，不需要浏览器访问 IP，也不需要手动输入地址、端口或 token。桌面外壳的架构与交互参照了开源终端项目 [Tabby](https://github.com/Eugeny/tabby)。

![cli server 桌面端主界面：原生标题栏、连接切换与内嵌引擎里的终端会话](images/desktop-main.png)

## 它解决什么

原来的 Web 控制台要自己启动 `serve`，再在浏览器里打开 `http://<IP>:<端口>` 并粘贴 token。桌面端把这条路径收进一个 Windows 原生窗口：

| 场景 | 桌面端的做法 |
| --- | --- |
| 不想开浏览器、不想记 IP 和端口 | Electron 窗口直接显示控制台；主进程自动拉起内嵌引擎并加载本机回环地址 |
| 不想每次粘贴 token | 自动读取本机引擎的 operator token，只在内存里换取会话，不写入 `localStorage` |
| 要连另一台机器的 cli server | 标题栏「连接」窗口保存多台远程服务，一键切换；远程 token 用系统安全存储加密后落盘 |
| 引擎没起来或远程不可达 | 显示本机可操作的错误页：原因、诊断日志、重试、切换连接、打开日志文件夹 |
| 多设备协作 | 内嵌引擎仍是标准 cli server broker：浏览器、CLI、MCP、其他 AI 客户端可同时接入同一实例 |

> 「独立」指不依赖外部浏览器和浏览器地址栏。与 Tabby 一样，桌面界面基于 Electron（自带 Chromium 渲染引擎），不是 Win32 原生控件逐件绘制，也不依赖系统已安装的 Edge/WebView2 或浏览器。

![启动占位页](images/desktop-splash.png)

## 快速使用

### 便携版（Windows 10/11 x64）

从 [仓库 release 目录](../release/desktop/v0.2.0/) 取 `cli-server-desktop-v0.2.0-win-x64.zip`，解压到任意文件夹后双击 `cli-server-desktop.exe`。可执行文件已经带上应用图标与版本元数据，无需安装 Node.js、无需管理员权限、无需联网下载。

启动后应看到：

1. 墨绿色启动页，提示「正在启动本地引擎…」；
2. 主窗口出现，标题栏左侧是 `cli server` 和带绿点的「本地引擎」胶囊；
3. 左下角显示「已登录: operator · 本地工作区」；
4. 点「添加会话」即可创建本地终端（PowerShell / pwsh / cmd / bash / wsl）或串口会话，终端交互、主题、导出日志、实时保存、MCP 与「智能体接入」等功能与 Web 控制台一致。

打包目录里的 `使用说明.txt` 是离线版速查，下面是要点：

- **不能只复制一个 exe**：`cli-server-desktop.exe` 是入口启动器，同目录的 `cli-server-runtime.exe`、`resources\broker\`、`locales`、`*.dll/*.pak/*.bin` 都是运行所需。
- **关闭窗口即退出**：由桌面端启动的内嵌引擎、它持有的终端/串口会话会随之关闭；如果桌面端复用的是一个已经在运行的 broker，则不会关闭那个外部实例。
- **数据位置**：首选 `%APPDATA%\cli-server-desktop`；该目录不可写时依次回退到 `%TEMP%\cli-server-desktop`、程序目录旁的 `portable-data`。日志在数据目录的 `logs\engine.log`（token 已打码）。
- **启动兼容性**：部分远程桌面/受限终端里 Electron 会在进入应用代码前崩溃。启动器先以常规参数（仅禁用软件光栅化回退）启动真实运行时；若 2.5 秒内非零退出，才自动追加 `--no-sandbox` 重试一次。普通桌面环境保留 Chromium 沙箱。也可以手动执行 `cli-server-runtime.exe --no-sandbox --disable-gpu --disable-software-rasterizer` 排障。

### 从源码运行

```powershell
# 项目根：构建 CLI 与 Web 控制台（桌面端直接复用同一套控制台）
npm install
npm run build

# 桌面端目录：安装 Electron 等开发依赖
npm --prefix desktop install
npm run desktop:build          # 编译 desktop/src → desktop/dist

# 组装内嵌引擎到 desktop/build/broker（dist + public + 生产依赖 + 自带 Node 运行时）
npm run desktop:assemble
npm run desktop:start          # 开发模式打开桌面窗口
```

也可以直接 `node desktop/scripts/start.mjs`。开发态优先使用 `desktop/build/broker` 暂存目录，这样运行时与发布包使用同一份引擎和 Web 产物。

> 本仓库当前环境的 `npm run build` 受限说明：交付时使用的 Web 产物由等价的 Vite 配置构建后放入暂存目录；正常开发机直接 `npm run build` 即可。`desktop:assemble` 支持 `--web <目录>`、`--dist <目录>`、`--runtime <node.exe>`、`--skip-install` 覆盖来源。

### 重新打包 Windows 便携版

前置：已完成上面的 `npm run build`、`npm --prefix desktop install`、`npm run desktop:build`、`npm run desktop:assemble`。Windows 自带 .NET Framework 4.x 的 `csc.exe`（系统目录里通常已有）用于编译启动器。

```powershell
npm run desktop:package
# 产物：release/desktop/v0.2.0/cli-server-desktop-v0.2.0-win-x64/
```

打包用 `@electron/packager`：应用代码、启动页、错误页、连接管理页、图标进入 `resources/app.asar`（约 0.2 MB）；内嵌 broker 放在 `resources/broker`（约 192 MB，含约 103 MB 生产依赖与 92 MB 自带 Node 24 运行时）；整个目录约 561 MB。首次打包若本机没有 Electron 缓存需要下载对应版本；发布物目录结构与启动器编译已由 `desktop/scripts/package.mjs` 固化。

## 界面与操作

![连接管理窗口](images/desktop-connections.png)

### 标题栏

桌面端启用 Electron 的无边框内容区 + 原生窗口按钮（`titleBarStyle: 'hidden'` + `titleBarOverlay`）。顶部是一条 44 px 的独立标题栏，横跨整个窗口；右侧 148 px 留给系统的最小化/最大化/关闭按钮，按钮颜色随深浅主题同步（深色 `#131313` / 浅色 `#f9f9f9`，与导航栏底色一致）。

- **拖拽窗口**：标题栏空白区域是 `-webkit-app-region: drag`，所有按钮、链接单独设为 `no-drag`。
- **品牌与连接胶囊**：`›_ cli server` 后面是「本地引擎」或当前远程连接名。绿点表示已就绪；点击打开连接管理。
- **汉堡菜单**：在鼠标位置弹出应用菜单，内容与原生应用菜单一致。浏览器访问时这些元素全部 `display: none`，不会影响原 Web 控制台。
- **主题按钮与 GitHub 链接**：原侧栏顶部的主题切换移到标题栏并驱动整个原生窗口；GitHub 链接交给系统默认浏览器打开，不在应用内导航。
- **桌面适配**：登录后原 Web 侧栏的品牌顶栏隐藏，保留侧栏背景、会话导航与底部身份区；页面内容整体下移 44 px；登录页由桌面标题栏承担品牌入口。桌面端自动登录，不再显示「退出登录」。

### 连接管理

点击标题栏的连接胶囊打开模态窗口：

- **本地引擎卡片**：显示当前是否「当前使用」、运行模式（内嵌运行中 / 复用已有服务 / 未启动）、实际的回环地址、是否允许局域网访问。
  - 默认以 `--bind 127.0.0.1` 启动内嵌引擎，只有本机可访问。
  - 打开「允许局域网访问内嵌引擎」后以 `0.0.0.0` 重启内嵌引擎，手机、其他电脑和远端 AI 客户端才能通过本机 IP 接入会话或 MCP。重启会结束内存里的会话，界面有明确提示。
  - 如果探测到本机已有同款 broker（默认端口段内）且当前 operator token 能通过 `/api/v1/whoami`，桌面端直接复用它，不重复启动；关闭桌面端时也不会关闭这个已有实例。若端口被其他程序占用或 token 不匹配，则顺延到下一个空闲端口。
- **远程服务**：可添加多台 cli server，填写名称、根地址（`http://` 可省略）与 token。
  - 「测试连接」会先请求 `/api/v1/health` 确认是 cli ttyhub 服务，再带 Bearer token 请求 `/api/v1/whoami`，返回身份角色或具体失败原因。
  - 「保存并连接」「仅保存」；编辑时 token 留空表示沿用旧值；「显示/隐藏」可临时查看输入内容。
  - 激活远程服务前同样做健康检查与 token 校验，成功后主窗口加载远程控制台并自动登录，标题栏胶囊显示远程名称，窗口标题变为 `cli server — <名称>`。
  - 删除当前使用的远程连接会切回本地引擎；删除前有内联二次确认，并提示会切回本地。
- **远程 token 安全**：使用 Electron `safeStorage`（Windows 上是 DPAPI，绑定当前系统用户）加密后存进 `desktop-prefs.json` 的 `tokenSealed`，磁盘不出现明文、界面不回显已保存 token、渲染层列表 API 不返回密文或明文。本地静态 operator token 不进入 `localStorage`；桌面端调用 Web 登录时传入 `remember=false`。

### 错误页

- 本地引擎启动失败：标题「本地引擎启动失败」或「本地引擎已意外退出」，展示引擎日志尾部（已擦除 token、Bearer、`--token` 参数）。
- 远程服务不可达/token 失效：标题 `无法连接到「<名称>」`，显示地址与原因；Token 无效在保存前测试就能发现，切换时也会二次校验。
- 操作：「重试」重新走激活流程；「切换连接」打开连接管理；「打开日志文件夹」定位到数据目录的 `logs`。浅色/深色跟随当前主题。

### 应用菜单与快捷键

应用菜单（`Menu.setApplicationMenu`）保留加速键；标题栏汉堡按钮弹出同一组常用操作：

| 菜单项 | 快捷键 | 说明 |
| --- | --- | --- |
| 新建会话 | `Ctrl+N` | 在主窗口已登录时点击网页「添加会话」，打开与 Web 端相同的会话表单 |
| 连接管理… | `Ctrl+Shift+O` | 打开连接窗口 |
| 重新加载 / 强制重新加载 | `Ctrl+R` / `Ctrl+Shift+R` | Electron 原生 role |
| 放大 / 缩小 / 实际大小 | Electron 默认缩放加速键 | 视图菜单 |
| 切换全屏 | `F11` | `togglefullscreen` |
| 开发者工具 | 应用菜单「视图」 | 排查渲染层 |
| 最小化 / 关闭窗口 | 应用菜单「窗口」 | 原生 role |
| 打开日志文件夹 | 无 | 系统文件管理器打开数据目录的 `logs` |
| 关于 cli server | 无 | 版本、Electron/Chromium/Node 版本、当前连接、引擎模式、Tabby 参照声明 |
| 退出 cli server | 无 | 应用菜单「文件」/ 弹出菜单末项 |

编辑菜单提供撤销/重做/剪切/复制/粘贴/全选原生 role，保证输入框与终端粘贴等快捷键正常。

### 窗口与单实例

- 默认 1440×900，最小 1024×680；记住普通状态下的位置、尺寸与最大化状态，换显示器/分辨率后若可见区域不足 160×80 自动回退居中。
- `app.requestSingleInstanceLock()`：再次启动会恢复并聚焦已有窗口。
- `show: false` + `ready-to-show`；启动页先出现，引擎就绪并过了最短展示时间（默认 500 ms，可用 `CLI_SERVER_DESKTOP_SPLASH_MIN_MS` 调整）再加载控制台，避免闪现登录框或半成品布局。

## 架构

```text
┌──────────────────────────────── cli-server-desktop.exe（启动器）───────────────────────────────┐
│ 先常规启动 runtime；若 2.5s 内非零退出，追加 --no-sandbox 重试；清理 ELECTRON_RUN_AS_NODE 环境变量 │
└───────────────────────────────────────────┬───────────────────────────────────────────────────┘
                                            ▼
┌────────────────────── cli-server-runtime.exe（Electron 主进程：desktop/src/main.ts）────────────┐
│ 单实例锁 / 窗口状态 / 原生菜单 / titleBarOverlay 主题同步 / IPC 白名单 / 应用 about 与日志入口     │
│                                                                                               │
│  DesktopStore（prefs.ts）                         EmbeddedEngine（engine.ts）                    │
│  desktop-prefs.json、safeStorage 加解密           选端口 → 探测健康 / 复用已有 → spawn → 等就绪     │
│  远程资料视图不含 token                            → 读取 token 并用 /whoami 校验 → 退出时回收      │
│         │                                                   │                                 │
│         └─────────────── 激活连接 activateProfile ──────────┘                                 │
│                                   │ loadURL(http://127.0.0.1:port 或远程地址)                    │
│   ┌───────────────────────────────┴───────────────────────────────┐                           │
│   ▼ 主窗口（app.asar/static + 内嵌 broker 提供的 public/）        ▼ 连接管理窗口（static/connections）│
│   Web 控制台 + preload.js 注入的 desktop-shell 适配              preload-connections.js          │
│   window.cliServerDesktop：getBootstrap/openConnections/openMenu  getState/save/test/remove/…   │
│   localStorage 不写 token；preload 观察 data-theme 同步原生控件                                   │
└───────────────────────────────┬───────────────────────────────────────────────────────────────┘
                                │ Windows 用 Electron 的 Node 模式？不：用自带真 Node 运行时
                                ▼
┌──────────────── resources/broker（不放进 asar，独立进程，可由 CLI/MCP/浏览器共享）───────────────┐
│ runtime/node.exe（Node 24.15.0）→ dist/index.js serve -c <config> --port <p> --bind <127.0.0.1/0.0.0.0> │
│ 自带 public/（本次更新的控制台）、生产依赖（fastify、ws、node-pty、serialport、MCP SDK…）           │
└───────────────────────────────────────────────────────────────────────────────────────────────┘
```

### 关键设计取舍

- **引擎是独立 broker 子进程，不是库调用**：串口/PTY 原生模块由自带 Node 运行时加载，与 Electron ABI 解耦；桌面端退出或崩溃不会把 broker 与 Electron 渲染进程绑死在同一地址空间。桌面端只是它的第一个客户端。
- **为什么打包 broker 到 `resources/broker`**：`node-pty`、`serialport` 有原生 `.node` 文件，放在 asar 外、由同包自带的 `node.exe` 运行最稳妥；Web 控制台仍是同一套 `public/`，不维护第二份终端实现。
- **自动登录只走内存**：`preload` 通过同步/异步 `ipcRenderer.invoke` 向主进程取当前目标的 token；主进程校验 sender 必须是主窗口，连接窗口的 IPC 也各自校验来源。渲染层 `nodeIntegration: false`、`contextIsolation: true`，只通过 `contextBridge` 暴露白名单方法。
- **页面自我约束**：主窗口 `setWindowOpenHandler` 只把 `http/https/mailto` 交给 `shell.openExternal`；`will-navigate` 只允许当前连接 origin 与其子路径，其他链接外跳，不把远程页面的跳转当桌面导航。连接窗口拒绝所有新窗口与导航。
- **日志脱敏**：引擎 stdout/stderr 先经 `redactSecrets` 再进入内存环形日志、`engine.log` 与错误页。已知 token 精确擦除；broker 启动时打印的 `operator/agent/viewer token: …`、`--token`、`Bearer …` 一律打码。
- **输入不可信**：连接资料在 IPC 处理器里重新做长度、控制字符、协议、路径、凭据校验；不信任渲染层传来的 id/对象；打开远程前再次探测，不直接 `loadURL` 任意输入。

## 参照 Tabby 的来源与边界

参照仓库：[Eugeny/tabby](https://github.com/Eugeny/tabby)，`master` 提交 `4f0654da4b95ed5b68a34abd09e15d268535c82d`（2026-12-01），MIT License。许可全文随仓库保存在 [desktop/licenses/Tabby-LICENSE.txt](../desktop/licenses/Tabby-LICENSE.txt)。

| Tabby 源码对象 | 借鉴的模式 | 本项目落点 |
| --- | --- | --- |
| `tabby-core/src/components/titleBar.component.scss`、`titleBar.component.pug` | 把应用顶部当可拖拽标题栏：拖拽区用 `-webkit-app-region: drag`，交互控件排除；主题背景与文字颜色来自设计令牌 | `web/style.css` 桌面端外壳 `.desktop-titlebar`、`web/index.html` 的标题栏标记、`desktop/src/main.ts` 原生 `titleBarOverlay` |
| `tabby-core/src/components/windowControls.component.*` | 标题栏右侧留给窗口控制按钮，并用主题色驱动图标颜色 | 本项目保留 Windows 原生控制按钮（不复制其 Angular 组件与 SVG 按钮），用 `setTitleBarOverlay` 按深浅色同步 |
| `tabby-core/src/services/themes.service.ts`、`tabby-core/src/api/theme.ts` | 由终端/应用主题派生外壳各级背景色、前景色、悬停色 | `web/style.css` 原有的 `--auth-rail-bg/--auth-nav-*` 等令牌继续驱动桌面标题栏与连接页；`applyTheme` 同时更新 `#desktopTheme` 与原生窗口颜色 |
| `app/index.pug`、`app/src/entry.ts`、`app/src/entry.preload.ts` | 先渲染启动占位页（logo、进度条），等应用初始化完再切换到正式界面；预加载桥接隔离 | `desktop/static/splash.html`、`desktop/src/preload.ts`、`desktop/src/main.ts` 的 `createMainWindow → showSplashPage → loadURL` 流程 |
| `tabby-electron/src/index.ts`、`tabby-electron/src/config.ts` | Electron 主进程作为桌面集成层：向后端/窗口/主题发送命令，平台默认与配置分离 | `desktop/src/main.ts` 的 IPC、菜单、窗口持久化，`desktop/src/engine.ts` 的引擎托管，`desktop/src/prefs.ts` 的资料与加密存储 |

**没有做的事**：本项目不是 Tabby fork；没有引入 Angular、NgRx、Tabby 插件体系或其 SSH/Telnet 实现；没有复制上述文件中的业务代码。借鉴的是交互结构、Electron 分层和样式思路，全部桌面端实现为本仓库独立的 TypeScript/C#/HTML/CSS。Tabby 本身的终端能力（xterm.js、node-pty、串口）在本项目里来自 cli server 既有的 `web/` 与 `src/`，不是从 Tabby 拿来的。此外，Tabby 的插件扩展、多窗口、托盘后台、自动更新不在本版本范围内。

## 源码目录

```text
desktop/
  package.json / package-lock.json   独立 Electron 开发依赖（electron 44.12.2、@electron/packager、typescript）
  tsconfig.json                      typecheck 配置
  src/
    main.ts                          主进程：窗口、引擎激活、IPC、菜单、主题、数据目录回退
    engine.ts                        内嵌引擎生命周期：选端口/复用探测/拉起/健康等待/token 校验/回收
    prefs.ts                         desktop-prefs.json、远程资料校验、safeStorage 加解密
    preload.ts                       主窗口桥接（最小 API + 主题观察）
    preload-connections.ts           连接窗口桥接
    shared.ts                        纯函数：URL/资料校验、端口候选、日志脱敏、窗口可见性
  static/
    splash.html / error.html         启动占位页 / 可操作错误页（含深浅色）
    connections.html/.css/.js        连接管理窗口
  assets/icon.png / icon.ico         应用图标（由 scripts/make-icon.py 生成）
  launcher/Launcher.cs               入口启动器源码（.NET Framework 4.x）
  scripts/
    build.mjs                        TypeScript 编译器 API 进程内编译 → dist/*.js（CommonJS）
    start.mjs                        开发启动，清除 ELECTRON_RUN_AS_NODE 后启动 Electron
    assemble-broker.mjs              组装自包含 broker 暂存目录（生产依赖 npm ci --omit=dev）
    package.mjs                      @electron/packager 打包 + 启动器编译 + 产物核对
    make-icon.py                     图标生成
  test/shared.test.mjs               node:test 纯函数测试（9 项）
  licenses/Tabby-LICENSE.txt         Tabby MIT 许可
  PORTABLE-README.txt                随包的使用说明
```

## 验证记录

以下为 2026-12-16 在本机 Windows 11（10.0.26200）真实执行的验证，均为实际窗口/进程/接口结果，不是单元测试替代：

| 验证项 | 实际结果 |
| --- | --- |
| 类型检查 | 根 `tsc --noEmit` 通过；`desktop` `tsc --noEmit -p desktop/tsconfig.json` 通过 |
| 既有后端回归 | `vitest run`：**54 个测试文件、423 项全部通过**（含真实时钟租约续期等） |
| 桌面端纯函数测试 | `node --test "desktop/test/*.test.mjs"`：**9/9 通过**（地址/资料校验、端口候选、脱敏、窗口回退等） |
| 开发态真实窗口 | 启动后先显示 splash，再自动进入 `http://127.0.0.1:8849/`；`body.authed=true`、`已登录: operator`、连接胶囊「本地引擎」；独立窗口截图见上 |
| 内嵌引擎真实终端 | 通过内嵌引擎新建 cmd 会话 `5wz6e9`，WebSocket 控制台实际显示 PowerShell/cmd 输出；截图 `docs/images/desktop-main.png` 即在桌面窗口中执行的 `echo cli server desktop terminal ready`、`node -v` 等结果 |
| 原生交互 | 用系统级鼠标点击标题栏主题按钮（深↔浅切换并持久化 `theme=light/dark`）、点击连接胶囊打开模态窗口、点击汉堡菜单看到原生弹出菜单；窗口控制按钮由 titleBarOverlay 驱动，浅色下原生图标随之变深 |
| 连接管理·测试 | 对隔离的真实 broker（127.0.0.1:8860）测试有效 operator token：`连接成功 · 身份 operator（可读写删）`；篡改 token：`服务可达，但访问 token 无效或已失效`；离线端口：提示无法连接并保持表单可改 |
| 连接管理·保存/加密 | 仅保存后 `desktop-prefs.json` 出现 1 条资料；`tokenSealed` 长度 84 的密文；对临时 broker 的明文 token 做全文件搜索结果为 `false`；界面只见名称与地址 |
| 远程切换/自动登录 | 点击「连接」后主窗口加载 `http://127.0.0.1:8860/`、自动 `operator` 登录、胶囊显示「验收远程主机」、窗口标题 `cli server — 验收远程主机`；`localStorage.getItem('ttyhub.token') === null` |
| 错误页与恢复 | 保存不可达资料「离线主机」并连接，主窗口显示可操作错误页（浅色主题），同时连接窗口展示同一错误。实测发现并修复了一个 UI 状态 bug：激活失败后连接窗口的「当前使用」未刷新、导致本地引擎按钮消失；修复为失败后重新拉取 `connections:state`，复测点「切换连接」→ 本地引擎按钮出现 → 成功恢复本地控制台 |
| 局域网开关 | 打开开关：日志显示 `启动内嵌引擎：0.0.0.0:8849`，`Get-NetTCPConnection` 监听 `0.0.0.0:8849`，胶囊与详情显示「已允许局域网访问」；关闭后恢复 `127.0.0.1:8849`。两次均按新设置重启并重新登录成功 |
| 退出回收 | 关闭窗口后 Electron 进程退出、由桌面端启动的引擎进程退出、8849 端口释放；复用外部实例场景不停止外部 broker（设计如此） |
| 重启持久化 | 关闭后重开：记住上次端口 8849、主题、当前连接与已保存远程资料；`localStorage` 主题仍生效 |
| 便携版打包 | `desktop/scripts/package.mjs` 成功：`resources/app.asar` 约 0.2 MB、`resources/broker` 约 191.6 MB、整目录约 560.6 MB；真实 Electron 运行时改名 `cli-server-runtime.exe`、入口为编译的 61 KB 启动器 |
| 便携版实跑 | 从最终 `release/desktop/v0.2.0/cli-server-desktop-v0.2.0-win-x64/cli-server-desktop.exe` 启动：自动选择可写数据目录，打包内的 `resources/broker/runtime/node.exe` 拉起打包内 `resources/broker/dist/index.js`；窗口自动登录 `operator`、胶囊「本地引擎」、标题「cli server — 本地引擎」；关闭后应用与内嵌引擎进程均退出 |
| 兼容启动 | 本机自动化终端环境里 Electron 直接启动会因 GPU/沙箱初始化退出；启动器实测能先常规尝试、再自动以兼容参数拉起，`ELECTRON_RUN_AS_NODE=1` 被正确清除；在应用数据目录不可写时 `portable-data` 回退完整可用（引擎、页面与登录均正常） |

未在本轮自动化中覆盖、需真机手测的项目：真实串口设备收发、物理多显示器热插拔、非 Windows 平台打包。这些能力复用 cli server 原有适配器与 Electron 标准行为。

## 已知限制与排障

- **构建为 Windows x64 便携目录**：`desktop/scripts/package.mjs` 当前固定 `platform: win32, arch: x64` 并使用 Windows 自带 C# 编译器与 `runtime/node.exe`；Linux/macOS 可运行 Electron 开发态（入口启动器与自带运行时需另备），未作为本次交付验证范围。
- **不内置 TLS 终止/OAuth**：远程连接沿用 cli server 服务端本身的安全模型（明文 HTTP + token，适合可信局域网）。自签 HTTPS 证书不在桌面端绕过，会提示使用受信任证书或局域网 http 地址。
- **远程 token 依赖当前系统用户的安全存储**：换 Windows 账户/重置密钥后旧密文无法解密，编辑该连接重新填写即可。
- **只支持单窗口**：尚未实现多窗口、托盘常驻、后台保活、开机自启、自动更新；关闭窗口会退出进程。需要长期在后台运行的 broker 时，继续用 `serve` 启动，桌面端会探测并复用它。
- **引擎端口不是固定值**：优先上次端口与配置端口，占用时顺延。桌面端记住实际端口；浏览器书签/外部模板如果写死端口，请以「连接」窗口显示的地址或 `token` 命令输出为准。
- **错误页「打开日志文件夹」** 调起系统文件管理器；远程桌面环境没有默认资源管理器时可能失败，日志实际路径已在关于/数据目录说明中给出。
- **日志是排障用途**：引擎 stdout 可能包含第三方库的告警（例如本机无交互控制台下 PowerShell 的 PSReadLine 历史文件告警、ConPTY 辅助进程退出信息），不等于桌面端或 broker 崩溃；内嵌引擎状态以连接胶囊与 `/api/v1/health` 为准。

## 开发调试环境变量

仅用于开发/自动化验收，普通用户不需要设置：

| 变量 | 作用 |
| --- | --- |
| `CLI_SERVER_DESKTOP_USER_DATA` | 重定向桌面端数据/日志/Chromium 配置目录（隔离测试，不碰真实配置） |
| `CLI_SERVER_DESKTOP_BROKER_CONFIG` | 传给内嵌引擎 `-c` 的配置文件路径；测试时用独立 token 与 `dataDir` |
| `CLI_SERVER_DESKTOP_BROKER_ROOT` | 覆盖内嵌 broker 根目录（开发态指向暂存目录或自建 bundle） |
| `CLI_SERVER_DESKTOP_NODE` | 指定运行 broker 的 Node 可执行文件（未用自带运行时时） |
| `CLI_SERVER_DESKTOP_DEBUG_PORT` | 给 Electron 打开 `--remote-debugging-port`，本次验收用 CDP 读取 DOM/截图与自动化操作；正常启动不开启 |
| `CLI_SERVER_DESKTOP_SPLASH_MIN_MS` | 启动页最短展示毫秒数（默认 500） |

相关文档：[快速开始与安装](getting-started.md) · [网页控制台](web-console.md) · [命令行参考](cli.md) · [AI 与 MCP 接入](mcp.md) · [开发指南](development.md)
