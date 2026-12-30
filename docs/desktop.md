# CLI Server 桌面端

> 独立桌面控制台：双击即用，不需要浏览器访问 IP，也不需要手动输入地址、端口或 token。

![CLI Server 桌面端主界面：原生标题栏、连接切换与内嵌引擎里的终端会话](images/desktop-main.png)

> 注：本页部分桌面截图为旧版本开发过程留下的历史验证截图，可能仍显示当时的默认透明度（80%/90%）、底部状态入口或开发机绝对路径；当前界面、无登录/无底部入口布局、默认 99% 不透明度、连接管理应用内窗口与设置窗口侧栏导航以正文说明和 v0.1.3 实际安装包为准。

## 它解决什么

桌面端把内嵌引擎、渲染器和本机连接管理收进一个 Windows 原生窗口，用户不再需要自行启动服务、打开浏览器或粘贴 token：

| 场景 | 桌面端的做法 |
| --- | --- |
| 不想开浏览器、不想记 IP 和端口 | Electron 窗口直接显示控制台；主进程自动拉起内嵌引擎并加载本机回环地址 |
| 不想每次粘贴 token | 自动读取本机引擎的 operator token，只在内存里换取会话，不写入 `localStorage` |
| 要连另一台机器的 CLI Server | 标题栏「连接」窗口保存多台远程服务，一键切换；远程 token 用系统安全存储加密后落盘 |
| 引擎没起来或远程不可达 | 显示本机可操作的错误页：原因、诊断日志、重试、切换连接、打开日志文件夹 |
| 多设备协作 | 内嵌引擎仍是标准 CLI Server broker：其他桌面端连接、MCP 与 HTTP 客户端可同时接入同一实例 |
| AI 已在执行长任务，但我想关掉窗口 | 关闭时选择「最小化到托盘」：只隐藏窗口，内嵌引擎与终端会话继续运行，AI / MCP 连接不断；要停止时再从托盘显式退出 |

> 「独立」指不依赖外部浏览器和浏览器地址栏。桌面界面基于 Electron（自带 Chromium 渲染引擎），不是 Win32 原生控件逐件绘制，也不依赖系统已安装的 Edge/WebView2 或浏览器。

![启动占位页](images/desktop-splash.png)

## 快速使用

### 安装版（Windows 10/11 x64，推荐）

从 [Releases](https://github.com/leafix-p/cli_server/releases) 下载 `cli-server-desktop-setup-0.1.3-x64.exe`，双击后先确认 Windows UAC，再进入安装向导。外层安装引导器的 manifest 使用 `requireAdministrator`，以便可靠关闭可能从管理员终端或提权向导启动的旧 CLI Server，并支持写入受保护的安装目录；默认仍按当前用户安装到 `%LOCALAPPDATA%\Programs\cli-server-desktop`（可选安装目录），安装后的 CLI Server 日常运行不需要管理员权限。安装器创建桌面与开始菜单快捷方式，完成后可直接启动。安装向导与卸载器由 electron-builder 的 NSIS 目标生成，安装包约 158.5 MiB，内含与便携目录相同的 Electron/Node 运行时、内嵌 broker 与桌面渲染器，无需另装 Node.js、无需联网。

- **安装前检查并关闭运行中的程序**：自举安装器先以管理员权限启动，再检测正在运行的 `cli-server-desktop.exe` / `cli-server-runtime.exe`（含 Electron 子进程与托盘实例）。检测到后交互模式先提示确认：点击「确定」后先请求现有桌面端优雅退出——若运行中版本支持 `--quit-request`，安装器直接启动 `cli-server-runtime.exe --quit-request` 发送第二实例退出请求，由运行中的桌面端执行正常 `app.quit()`（停止内嵌引擎、保存窗口状态、销毁托盘）；若为不支持退出请求的旧版本，安装器读取其 `resources/app.asar` 确认能力后向旧版本主窗口发送 `WM_CLOSE` 关闭窗口请求。等待优雅退出超时（支持退出请求的版本最多 10 秒，旧版本 2 秒）后，安装器先通过 Windows Restart Manager 对安装目录中的 launcher、runtime 与内嵌 `node.exe` 执行强制关闭，覆盖线程已挂起、无法读取映像路径或拒绝退出的残留进程，再以 `taskkill /T /F` 与 `Process.Kill()` 兜底，然后继续安装；只有所有方式仍失败（例如进程受其他账户或安全软件保护）时才提示手动退出后点「重试」或取消。静默安装（`/S`）自动走同样的关闭流程，强制结束仍失败时返回非零退出码并中止安装。安装成功后由 NSIS 完成页提示，外层引导器不会再次弹出“安装完成”消息。`--quit-request` 在桌面端启动最早期处理，不会探测或创建数据目录、不会启动窗口与引擎，即使数据目录不可写也能安静退出。

安装版的数据固定保存在用户目录，不随安装位置或版本变化：

- 首选 `%APPDATA%\cli-server-desktop`；该目录不可写时依次回退到 `%LOCALAPPDATA%\cli-server-desktop`、安装目录同级的 `cli-server-desktop-data`（即 `$INSTDIR\..\cli-server-desktop-data`，位于安装目录之外）、`%TEMP%\cli-server-desktop`。安装包带有 `resources\install-mode.json` 标记，因此不会像便携版那样优先落到临时目录；这些位置都不在 `$INSTDIR` 内，卸载/升级不会随程序目录一起删除。
- 数据包含窗口/主题/关闭行为/透明度偏好 `desktop-prefs.json`（远程 token 由系统安全存储加密）、`logs\engine.log`、`workspace\` 默认终端目录。只有实际数据目录不是默认 `%APPDATA%\cli-server-desktop`（即处于回退模式）时，内嵌引擎才在该目录生成独立的 `ttyhub\config.json`、`data\`（含 `sessions.json` 会话元数据、`sessions\<id>\journal.jsonl` 输出历史与 `data\psreadline\` 历史）；默认模式下内嵌引擎使用 `~/.ttyhub/config.json`。若该配置里的 `dataDir` 是相对路径或解析到安装目录内（例如旧配置的 `.ttyhub/data` 会落到 `resources\broker\.ttyhub\data`），桌面端启动内嵌引擎前会自动把已有会话元数据、journal 与历史日志迁到安装目录外的绝对目录（默认配置下为 `~/.ttyhub\data`），把绝对路径写回配置并从后续启动沿用。关于信息合并在原生「设置」窗口的「关于」分区，其中显示当前实际数据目录、运行环境、当前连接、内嵌引擎、关闭窗口行为与窗口透明度；应用菜单「关于 CLI Server」会打开设置并定位到该分区。
- 卸载只删除程序文件，不删除上述用户数据；以后重装仍沿用原配置。升级使用相同 `appId`，已有安装（含自定义安装目录与“所有用户”模式）沿用注册表中的安装位置，覆盖程序但保留数据。升级前安装引导器还会解析旧配置中的 `dataDir`，若旧会话数据位于安装目录内（如 `resources\broker\.ttyhub\data`），会先备份到安装目录同级的 `cli-server-desktop-data\migration-backup\broker-data`（不可写时回退到应用数据目录）；新版本首次启动自动导入到安装目录外的数据目录并把备份改名为 `broker-data.imported*`，因此升级覆盖安装不再清掉已有会话与历史。
- **代码签名与 SmartScreen**：最终安装包、入口启动器、运行时用本机自签名发布者证书 `CN=cli server, O=cli server`（SHA1 `71203D18AE9DC862817A967C0A07AE04B826448D`，有效期 2029-12-16）做 Authenticode + RFC3161 时间戳签名，公钥为发布目录里的 `cli-server-local-codesign.cer`，私钥仅存于当前用户证书存储。在受限自动化环境里，签名后真实 Explorer 双击仍触发 SmartScreen；展开详情后发行者从「发布者未知」变为 `cli server, cli server`，但证书无公共声誉，所以警告不会仅靠自签名消失。确认哈希/来源后可点「更多信息 → 仍要运行」一次。要面向其他用户真正消除拦截，需要公开受信任 CA 签发的代码签名证书（EV 通常立即有声誉，OV/新证书仍需积累）或 Microsoft Store 等受信任分发；本机无法生成公共受信任证书。安装/卸载不主动关闭其他正在运行的 broker。

![CLI Server 安装向导：默认为当前用户安装，可改安装位置](images/desktop-installer-welcome.png)

### 便携版（可选，Windows 10/11 x64）

从 [Releases](https://github.com/leafix-p/cli_server/releases) 下载 `cli-server-desktop-v0.1.3-win-x64.zip`，解压到任意文件夹后双击 `cli-server-desktop.exe`。可执行文件已经带上应用图标与版本元数据，无需安装 Node.js、无需管理员权限、无需联网下载。便携版默认同样使用 `%APPDATA%\cli-server-desktop`（同一账户下会与安装版共享这份数据）；只有不可写时才回退到 `%TEMP%\cli-server-desktop` 与解压目录的 `portable-data`，换解压目录/版本不会自动迁移。需要与安装版隔离或长期保留数据，可设置 `CLI_SERVER_DESKTOP_USER_DATA` 指向独立目录，或改用安装版。

启动后应看到：

1. 中性深/浅色启动页，提示「正在启动本地引擎…」；
2. 主窗口出现，标题栏左侧是应用菜单按钮（不展示应用图标、名称和本地引擎入口），右侧是主题切换按钮；
3. 桌面端直接进入工作区，界面不显示登录页、token 输入框、退出登录按钮，左下角也不再显示头像、身份或设置入口；按 `Ctrl+,` 或从标题栏汉堡菜单/「文件」菜单/托盘菜单打开原生「设置」窗口；
4. 点「添加会话」即可创建本地终端（PowerShell / pwsh / cmd / bash / wsl）或串口会话，终端交互、主题、导出日志、实时保存、MCP 与「智能体接入」等功能与 Web 控制台一致。

打包目录里的 `使用说明.txt` 是离线版速查，下面是要点：

- **不能只复制一个 exe**：`cli-server-desktop.exe` 是入口启动器，同目录的 `cli-server-runtime.exe`、`resources\broker\`、`locales`、`*.dll/*.pak/*.bin` 都是运行所需。
- **关闭窗口先选择**：点击 × 默认询问「最小化到托盘 / 退出 CLI Server / 取消」，可勾选记住选择。最小化到托盘只隐藏窗口，内嵌引擎及 AI / MCP 连接继续；只有选择退出才关闭由桌面端启动的引擎，复用的外部 broker 不受影响。托盘常驻与退出细节见下文。
- **数据位置（便携版）**：首选 `%APPDATA%\cli-server-desktop`（与安装版同账户共享）；该目录不可写时依次回退到 `%TEMP%\cli-server-desktop`、程序目录旁的 `portable-data`。日志在数据目录的 `logs\engine.log`（token 已打码）。只有回退模式下才在该数据目录生成独立的 `ttyhub\config.json`、`data\` 与 `data\psreadline\`；默认模式下内嵌引擎沿用 `~/.ttyhub/config.json` 与其 `data\` 目录。
- **启动兼容性**：部分远程桌面/受限终端里 Electron 会在进入应用代码前崩溃。启动器先以常规参数（仅禁用软件光栅化回退）启动真实运行时；若 2.5 秒内非零退出，才自动追加 `--no-sandbox` 重试一次。普通桌面环境保留 Chromium 沙箱。也可以手动执行 `cli-server-runtime.exe --no-sandbox --disable-gpu --disable-software-rasterizer` 排障。

**v0.1.3 OpenCode 桌面端风格与布局调整（Windows x64 安装版 / 便携版）**：

- **主题风格**：界面整体采用 OpenCode 桌面端 oc-2 主题（深色暖灰黑底 `#161616` / 浅色白底 `#ffffff`、紧凑圆角、蓝色焦点、墨色反相主按钮）；Web 控制台、桌面设置/连接窗口、启动页/错误页与终端配色一致。
- **设置、菜单与配置窗口**：系统设置弹窗与桌面原生设置窗口改为 OpenCode 设置页式卡片与紧凑控件；系统设置与桌面设置窗口的「外观」分区均提供亮暗主题开关，并可分别设置界面字体与终端字体；关于内容合并在设置的「关于」分区（移除独立关于窗口与入口，应用菜单「关于 CLI Server」打开设置并定位到该分区）；MCP 连接（680px）、智能体接入（880px）、连接管理（680px）等配置窗口与对话框统一 12px 圆角与 OpenCode 尺寸；自定义下拉菜单与终端右键菜单为 OpenCode 菜单规范（6px 圆角、28px 行高、当前值行末对勾）；桌面标题栏汉堡菜单改为页面内自绘应用菜单。
- **布局修正**：移除 Web 页头、桌面标题栏、桌面设置与连接窗口左上角的应用图标与名称；桌面标题栏左上角去掉本地引擎/当前连接入口，只保留应用菜单按钮；宽屏侧栏顶部直接开始导航，主题按钮位于底部身份区上方工具行；窄屏空状态时侧栏不再堆在「开始使用」上方；侧栏「更多」只列出未固定且未打开的入口，点开后自动移到侧栏外层并从「更多」移出，避免重复；会话设置仅由会话行齿轮按钮进入，侧栏与「更多」不再提供会话设置入口。
- **版本号与产物**：对外发布版本为 `0.1.3`，内部小版本号 `versionSuffix: 3`（内部构建版本 `0.1.3.3`）；发布目录、安装程序、便携 zip、内嵌引擎/界面与 Windows 文件版本统一为 `0.1.3`。

**v0.1.2 安装后反馈修复与新增（Windows x64 安装版 / 便携版）**：

- **连接管理并入应用内会话式窗口**：本机引擎控制台里，点击标题栏的连接胶囊、侧栏默认固定的「连接管理」入口或按 `Ctrl+Shift+O`，都在工作区内的会话卡片中以非模态窗口打开（带标题栏与关闭按钮，可与终端标签切换，`Esc` 先关表单再关窗口）。远程服务页面、错误页/启动页与旧版控制台仍回退到独立连接窗口；只有本机引擎页面来源允许调用连接管理 IPC，防止远程页面读取连接资料或借用已保存 token。详见下文「连接管理」。
- **MCP 连接窗口按会话打开**：侧栏入口菜单与「更多」不再常驻 MCP 连接（旧存储中的 `mcp` 固定项自动忽略）；每个会话的 MCP 连接各不相同，只有点击终端卡片右上角「MCP」按钮才会打开该会话的 MCP 窗口，窗口标题与侧栏临时项显示为 `MCP 连接 · <会话名>`，会话改名时同步更新，关闭后从侧栏收起。
- **设置窗口左侧导航侧栏（与主界面风格一致）**：原生「设置」窗口改为左侧导航侧栏 + 右侧内容区布局：侧栏宽度 216px，使用与主界面侧栏相同的深色/浅色 rail 配色（深色 `#131313` / `#242424` 边框，浅色 `#f9f9f9` / `#e5e5e5`）、`›_` 品牌标 + `CLI Server` 标题、36px 圆角条目（18px 线性图标、14px 文字、hover `#282828`/active `#303030`）与底部版本信息；分类为「默认工作目录」「窗口外观」「终端与读写」（无服务端分组时自动隐藏该分类与分区）。点击分类平滑滚动到对应卡片并切换选中态，手动滚动内容时高亮当前分类；不再添加顶部原生菜单栏。窗口默认尺寸调整为 920×820（最小 800×600）以保持原内容区宽度。
- **默认不透明度 99% 与旧默认值迁移**：旧版本（v0.2.3 及更早）会把当时的默认不透明度 80/90 随窗口状态写入 `desktop-prefs.json`，导致升级后仍显示旧值。偏好结构升级为 `version: 2`：加载旧版偏好时把 80/90 一次性迁移为 99 并写回；其余合法值（如 65/98/100）保持不变；新版保存的 80/90 视为显式设置不再迁移。
- **关闭应用保存会话与恢复**：桌面端内嵌引擎以 `--restore` 启动。会话创建、改名、参数变更、状态变化与删除时持续把元数据写入 `<dataDir>/sessions.json`；退出时 flush journal。下次启动按原 id 恢复上次仍活跃的会话：本地终端按原 shell/cwd 启动新的终端进程，串口按原参数重新打开；journal 尾部历史回放到 ring、`seq` 续接不重号；已主动删除或已自然退出（`closed`）的会话不恢复；恢复失败的会话标记 `failed` 并保留历史。Web/桌面端同时用 `localStorage` 的 `ttyhub.openTabs` / `ttyhub.activeTab` 记住并恢复上次打开的终端标签。原终端进程内部状态（如正在运行的 claude 会话）无法跨进程保留。
- **终端图片粘贴（原生 Alt+V）**：桌面终端保持 xterm 原生键盘行为，不拦截 `Alt+V`、不读取剪贴板图片，也不把图片或临时文件保存到本地。Windows 下 Claude Code 的原生图片粘贴快捷键是 `Alt+V`：xterm 会把 `Alt+V` 映射为 `ESC v`（`0x1b 0x76`）原样发给 PTY，Claude Code 收到后自行读取系统剪贴板并插入图片附件（已实测可用；WSL/Linux/macOS 下按终端工具自身提示使用 `Ctrl+V` 等快捷键）。`Ctrl+V` 与右键「粘贴」仍只按文本粘贴；应用不会读取剪贴板图片、不保存临时文件，也不伪造其他按键。
- **修复 TUI 块字符跨行黑线**：终端行高从 1.35 改为 1（`xterm` 行高大于 1 时每个字符行底部会留背景缝隙，Claude Code 等用 `▀▄█` 块字符跨行拼出的图案中间会出现黑线）；13px 字号下 cell 行高由 20px 变为 15px，普通文本与全屏 TUI 会重排显示更多行。
- **资源管理器右键「使用 CLI Server 打开」**：Windows 下在 `HKCU\Software\Classes` 注册文件与文件夹右键菜单（文件夹、文件夹空白处、盘符、任意文件），执行后通过 `--open-path` 启动或唤醒已运行的桌面端：文件夹直接作为新终端工作目录，文件打开其所在目录并以文件名命名会话；当前若显示远程控制台会自动切回本地引擎。安装器写入并在卸载时清理注册表，便携版/安装版每次启动也按当前启动器路径刷新；Windows 11 默认显示在「显示更多选项」（或 Shift+右键）中。详见下文「资源管理器右键打开路径」。
- **终端实时窗口标题**：监听 xterm 的 `onTitleChange`（终端程序通过 OSC 0/2 设置的窗口标题，如 Claude Code 的状态/当前任务），实时清理空白与控制字符并限制 160 字符后，**跟在会话名称后面**显示：终端卡片标题为 `终端 <id> · <会话名称> · <实时标题>`（无名称时 `终端 <id> · <实时标题>`），侧栏会话行为 `<会话名称> · <实时标题>`，桌面原生窗口标题通过 `desktop:set-title` 同步为 `CLI Server — <连接> — <会话名称> · <实时标题>`。OSC 标题为空时恢复会话名称；关闭标签、删除会话或切换连接时清理与重置；恢复历史输出中包含的 OSC 标题也会回放更新。
- **会话输出状态点闪烁**：终端会话有输出内容时，侧栏该会话行的连接状态点循环闪烁，输出停止约 0.6 秒后恢复常亮；`prefers-reduced-motion: reduce` 下保持常亮。
- **版本号与产物**：对外发布版本为 `0.1.2`（三段基础版本）；内部小版本号 `versionSuffix: 2`（内部构建版本 `0.1.2.2`）在每次重新打包时递增，**发布时去除小版本号**，因此界面、内嵌引擎、发布目录、安装包/便携包文件名与 Windows 文件版本统一为 `0.1.2`。`package.json` 的 `version` 为发布版本，`versionSuffix` 为内部小版本号。详细变更与 SHA256 见该版本发布产物中的 `RELEASE-NOTES.md`。

**v0.2.5 应用内窗口与界面同步（Windows x64 安装版 / 便携版）**：

- **应用内窗口与会话表单**：桌面端把连接管理、MCP 连接、系统设置、智能体接入、确认、实时保存提示与关于放进工作区内的非模态会话式窗口；添加和编辑会话现在统一为页面顶层模态弹窗（`showModal`，带遮罩），复用同一套表单与窗口外观，不切走当前终端。目录选择器叠在会话弹窗上方，Esc 按层关闭；关闭运行中会话的二次确认同样使用顶层模态弹窗。
- **侧栏工具入口**：侧栏「智能体接入」下方新增工具入口，可固定/取消固定系统设置、关于、MCP 连接、会话设置（`localStorage` 键 `ttyhub.sidebar.pinned`）；未固定的收在「更多」中，未固定但已打开的窗口会临时列出，关闭后自动收起。（当前版本 MCP 连接已改为仅由会话卡片的「MCP」按钮按会话打开，见上文 v0.1.2。）
- **Web 与桌面端同步发布**：v0.2.4 的安装包在 Web 改动之前构建，未包含上述新界面；v0.2.5 重新构建并打包全部 Web 产物到桌面端便携目录与安装版，并新增 `npm run desktop:release` 一键同步发布与打包前的新鲜度校验（见下文「重新打包 Windows 便携版与安装版」）。
- **版本号与产物**：桌面端版本升级为 0.2.5，详细变更与 SHA256 见该版本发布产物中的 `RELEASE-NOTES.md`。

**v0.2.4 稳定性修复（Windows x64 安装版 / 便携版）**：

- **非法 pattern 不再导致引擎进程退出**：`read` / `write` 的 `until.pattern` / `waitFor.pattern` 在进入等待或订阅前先校验并预编译；非法正则返回 `400 BAD_REQUEST`，不再从输出事件回调抛出未捕获异常从而结束 broker 进程、丢失内存中的全部会话。
- **订阅与日志异常隔离**：会话订阅者抛错不会打断数据写入或其他订阅者；journal 后台落盘失败只记录错误，不会产生未处理 Promise rejection；删除会话时日志收尾失败也不会阻止终端关闭与设备释放。
- **已删除会话关闭处理**：点击关闭已被其它客户端或 MCP `close_session` 删除的会话时按已关闭处理，清理本地标签并刷新列表；关闭按钮增加防重复提交。
- **版本号与产物**：桌面端版本升级为 0.2.4，重新生成安装包与便携包；详细变更与 SHA256 见该版本发布产物中的 `RELEASE-NOTES.md`。

**v0.2.3 新增统一「设置」与无登录界面（Windows x64 安装版 / 便携版，版本号不变）**：

- **桌面界面不提供登录/退出功能**：桌面端启动仍由主进程自动取得本机会话或已保存的远程凭据，但界面完全移除登录页、Access token 输入框、「记住 token」、登录/退出按钮。**左下角原来的身份/系统设置入口已整体移除**（`#status` 隐藏并退出按钮语义），桌面主界面不再有任何底部设置入口。自动进入失败时仅显示原因与「重新连接」「连接管理…」，不显示登录表单。服务端鉴权仍保留给 MCP、HTTP 与远程桌面连接使用；独立浏览器控制台入口已取消。

- **一个原生「设置」窗口合并全部配置**：原左下角的 Web 系统设置（默认终端、默认行结束符、默认读取等待上限、默认单次读取上限）与桌面外观（默认临时工作目录、窗口透明度）全部并入同一个桌面风格窗口。`Ctrl+,` 或标题栏汉堡菜单 /「文件」菜单 / 托盘右键 →「设置…」打开；窗口标题、页面主标题均改为「设置」，不再叫「桌面设置」。整窗复用桌面设置原有的深/浅色颜色令牌、青绿强调色、圆角卡片、图标与底部保存栏，不再弹出 Web 风格系统设置对话框。下文「设置（统一的桌面端原生窗口）」详述。

- **默认临时工作目录可修改**：在统一设置窗口输入当前服务所在机器的可写绝对路径或点「选择文件夹…」（本地连接），保存后立即对之后新建的终端与目录选择器生效，无需重启内嵌引擎，也不移动已有终端；留空保存恢复默认数据目录下 `workspace`。持久化到活动服务配置 `workspace.defaultDir`。
- **窗口透明度可调**：同一窗口的滑块可调 `20%–100%` 整数百分比，默认 **99%**；拖动滑块时主窗口实时调用 `setOpacity` 预览，点击「保存并应用」后写入 `desktop-prefs.json` 的 `opacity` 并重启自动恢复；取消或直接关闭设置窗口则恢复为已保存值。已有偏好里的显式值（包括先前保存的 80%）保持不变；仅未设置或损坏时回退新的默认 99%。设置窗、原生对话框、托盘菜单保持不透明便于阅读。
- **统一提交与失败保护**：透明度滑块拖动时实时预览主窗口；其余页面只标记未保存更改，点击一次「保存并应用」同时应用终端/读写设置、目录、透明度的修改。后端项由活动服务 `settings` 接口整批校验并落盘，成功后更新桌面偏好；任何服务端校验失败都不修改任何一项（含透明度），主窗口透明度恢复为已保存值，界面显示原因并保留输入。

**v0.2.2 新增安装版与托盘驻留**：

- 新增 Windows x64 安装向导与卸载器；安装版优先使用固定的 AppData 用户数据目录，卸载保留数据，解决便携版换目录后“数据每次都像没保存”的问题。
- 关闭窗口可选择最小化到系统托盘保持服务运行；新增托盘图标与菜单、记住关闭行为、应用菜单入口；隐藏期间内嵌引擎、终端会话、MCP / HTTP / WebSocket 客户端继续工作。
- 桌面端同时继续发布 v0.2.2 便携目录；旧版 v0.2.1 的内容不变。

**v0.2.1 修复**（v0.2.0 用户请换用 v0.2.1 或更新的版本并重新创建 PowerShell 会话）：

- Windows PowerShell / pwsh 不再读写用户全局 PSReadLine 历史，避免受限账户或便携模式启动时刷出「ConsoleHost_history.txt 访问被拒绝」并在提示符前残留 `ưm` 一类乱码前缀；历史改存到应用数据目录的 `data\psreadline\ConsoleHost_history.txt`。
- 终端文本区右键会打开「复制 / 粘贴 / 剪切 / 全选 / 搜索」菜单；无选区时复制、剪切置灰，仍可粘贴、全选或搜索。原有左键拖选后的就近菜单保留。默认快捷键为复制 `Ctrl+Shift+C`、粘贴 `Ctrl+Shift+V`、剪切 `Ctrl+Shift+X`、全选 `Ctrl+Shift+A`、搜索 `Ctrl+F`（macOS 使用 `Cmd` 体系）；可在主窗口「系统设置」或原生「设置…」窗口的「会话右键菜单快捷键」中逐项录制、禁用或恢复默认。快捷键保存在当前设备，修改后菜单提示与触发行为立即同步。仅在对应动作可执行时才会占用组合键，例如没有选区时 `Ctrl+Shift+C` 不会拦截终端输入；原生编辑菜单已有的 `Ctrl+V` 文本粘贴也保持不变。
- 桌面端未指定工作目录的新终端默认落在应用数据目录的 `workspace\`，不再显示或写入安装目录下的 `resources\broker\tmp_cli`。
- **会话图标与两行侧栏**：终端会话会由服务端返回解析后的程序身份，桌面主进程再通过 Electron/Windows 图标接口读取本机真实图标，能区分 Windows PowerShell、PowerShell 7、命令提示符 `cmd`、Git Bash、WSL 发行版和自定义可执行文件；WSL 优先匹配 Start Menu 快捷方式或 `WindowsApps` 发行版入口，找不到发行版图标时回退 `wsl.exe` 图标。无法读取、远程主机的专有路径或普通浏览器模式保留预置终端图标。侧栏每行第一行用粗体显示自定义名称（未命名时回退默认会话标识），第二行单独显示终端通过 OSC 0/2 返回并实时更新的窗口标题（例如 Claude 启动后的对话名称）；未收到标题时只显示第一行。
- **管理员终端**：本机 Windows 桌面端的 `operator` 静态凭据可在新建会话或会话设置中勾选「以管理员身份运行」。提交后普通权限 broker 用 `Start-Process -Verb RunAs` 请求 UAC，获批后启动独立高权限 Node 宿主；普通权限 C# 管道桥通过 `GetNamedPipeClientProcessId` 与 `TokenElevation` 只接受已提权客户端，宿主创建该会话的 ConPTY 并回传输入输出，broker 与 Electron 主进程本身不整体提权。管理员终端不继承 broker/Codex 的 token、密码、Cookie 等敏感环境变量。取消 UAC、非 Windows、非 operator 静态凭据或组件未构建时不会创建会话并显示原因。管理员会话对 agent 连接、MCP 会话 token 等完全隐藏、强制 `human-only`、禁止 MCP 接入，并在切换为管理员模式时撤销旧 MCP token；修改 `elevated` 会重启终端并再次请求 UAC，关闭会话或宿主断线会结束其高权限 PTY。

### 从源码运行

```powershell
# 项目根：构建桌面端内嵌引擎与渲染器
npm install
npm run desktop:assets

# 桌面端目录：安装 Electron 等开发依赖
npm --prefix desktop install
npm run desktop:build          # 编译 desktop/src → desktop/dist

# 组装内嵌引擎到 desktop/build/broker（dist + public + 生产依赖 + 自带 Node 运行时）
npm run desktop:assemble
npm run desktop:start          # 开发模式打开桌面窗口
```

也可以直接 `node desktop/scripts/start.mjs`。开发态优先使用 `desktop/build/broker` 暂存目录，这样运行时与发布包使用同一份引擎和 Web 产物。

> `desktop:assemble` 支持 `--web <目录>`、`--dist <目录>`、`--runtime <node.exe>`、`--skip-install` 覆盖来源；显式指向非仓库构建目录时，可设 `CLI_SERVER_DESKTOP_SKIP_SYNC_CHECK=1` 跳过 package/installer 的同步校验。

### 重新打包 Windows 便携版与安装版

前置：根项目与桌面端依赖已安装（`npm install`、`npm --prefix desktop install`）；Windows 自带 .NET Framework 4.x 的 `csc.exe`（系统目录里通常已有）用于编译启动器与安装自举器。

推荐用一条命令完成同步构建与发布（不要在改完 `web/` 后只跑 `desktop:assemble` 或 `desktop:package`，否则可能把旧界面打进安装版）：

```powershell
npm run desktop:release                  # Web/引擎 → 桌面端 → broker → 便携目录 → 安装版 → zip → SHA256SUMS
npm run desktop:release -- --with-tests  # 发布前同时跑根项目/桌面端类型检查与测试
```

脚本依次执行 `npm run desktop:assets` → `npm run desktop:build` → `npm run desktop:assemble` → `npm run desktop:package` → `npm run desktop:installer`，生成：

- 便携目录：`release/desktop/v0.1.3/cli-server-desktop-v0.1.3-win-x64/`
- 便携 zip：`release/desktop/v0.1.3/cli-server-desktop-v0.1.3-win-x64.zip`
- 安装程序：`release/desktop/v0.1.3/cli-server-desktop-setup-0.1.3-x64.exe`
- 公钥证书与 `SHA256SUMS.txt`

`desktop:release` 默认拒绝覆盖已存在的同版本安装程序（确需重打同版本需追加 `--force`；需要发布新版本时同步递增 `desktop/package.json` 与根 `package.json` 的 `version` 对外版本和 `versionSuffix` 内部小版本号并同步各处版本位，发布产物仍去除小版本号、使用三段发布版本）；`--keep-intermediate` 可保留 `installer-out` / `nsis-temp` 便于排查。也可以分步执行 `npm run desktop:assets` → `npm run desktop:build` → `npm run desktop:assemble` → `npm run desktop:package` → `npm run desktop:installer`：`package.mjs` 与 `build-installer.mjs` 会校验源码与构建产物是否最新、broker 暂存目录与仓库 `public/`、`dist/` 是否一致、待打包便携目录是否包含最新桌面渲染器与内嵌引擎且版本一致；失败时给出缺失的命令提示。

打包用 `@electron/packager`：应用代码、启动页、错误页、连接管理页、图标进入 `resources/app.asar`（约 0.5 MiB）；内嵌 broker 放在 `resources/broker`（约 192 MiB，含约 103 MiB 生产依赖与约 87 MiB 自带 Node 24 运行时）；整个目录约 561 MiB。首次打包若本机没有 Electron 缓存需要下载对应版本；发布物目录结构与启动器编译已由 `desktop/scripts/package.mjs` 固化。

安装版由 `desktop/scripts/build-installer.mjs` 生成：它把上一步的便携目录复制到 `desktop/build/installer-stage-<pid>`，加入 `resources/install-mode.json` 与 `INSTALLED-README.txt`，再由 `electron-builder`（`desktop/electron-builder.yml`，NSIS 辅助安装向导、`perMachine:false`、`deleteAppDataOnUninstall:false`）压成 Setup.exe，成功后删除暂存目录。最终入口再由 `csc.exe /win32manifest:desktop/launcher/InstallerBootstrapper.manifest` 编译，清单要求 `requireAdministrator`，内嵌 NSIS 子进程继承高完整性级别；主程序 `Launcher.cs` 不嵌入该清单，仍按普通用户权限运行。入口 exe 是外层自举启动器，安装后的主程序入口仍是 `cli-server-desktop.exe`，运行时/自带 broker 与原打包一致。首次构建需联网下载 NSIS/7zip 工具到 `desktop/build/eb-cache`；NSIS 的临时目录固定到 `desktop/build/nsis-temp`；构建日志与中间产物在 `desktop/build/installer-out`，不进入版本库。每次打包/生成安装版开始时会清理历史中断遗留的 `packager-out-*` / `installer-stage-*` 暂存目录；`desktop:release` 成功后清理 `installer-out` 与 `nsis-temp`。

**安装自举层（解决受限会话 TEMP 不可写）**：`electron-builder` 直接产出的 NSIS 程序会先把插件解到运行进程继承的 `TEMP/TMP`；实测在受限 Windows 会话中双击会立刻报 `NSIS Error: Error writing temporary file. Make sure your temp folder is valid.`，而且默认 `%LOCALAPPDATA%\Programs` 也可能不可写。最终交付的 Setup.exe 不是裸 NSIS 包，而是 `desktop/launcher/InstallerBootstrapper.cs` 编译的 .NET Framework 4.x 自举启动器（`winexe`、`anycpu`，约 70 KB 代码 + 内嵌约 166 MB 的已签名 NSIS 载荷资源 `cli-server-inner.bin`）。它：① 依次用可写探针检查 `%TEMP%`、`%TMP%`、`%LOCALAPPDATA%\Temp`、安装器所在目录、当前目录，创建本进程专用的 `.cli-server-setup-<pid>-<随机>` 目录；② 安装位置：调用方显式传 `/D=` 时校验并尊重；否则若注册表已有 `InstallLocation`（含自定义目录、所有用户安装）则不传 `/D=`，让 NSIS 沿用旧目录和向导选择的安装模式；默认 `%LOCALAPPDATA%\Programs\cli-server-desktop` 可写时同样不传 `/D=`，由向导决定 per-user/all-users；只有默认目录不可写且没有既有安装时，才回退到安装器旁的 `<安装包目录>\installed\cli-server-desktop` 并传 `/D=`；③ 把内嵌载荷写到专用临时目录，以 `TEMP=TMP=TMPDIR=该目录` 启动子进程，透传调用方其余参数（`/allusers`、`/currentuser` 等）并按需补 `/S`，`/D=` 放在参数最后；④ 安装成功后从注册表（`HKCU/HKLM\Software\<appId GUID>`）与常见位置读取实际版本匹配的 `cli-server-desktop.exe`（不再按预选目录校验），退出码 1 视为用户取消不报错；交互模式显示实际版本与安装目录，最后清理专用临时目录。启动器不修改系统环境变量、不关闭安全软件、不绕过 SmartScreen。构建时先给内层 NSIS 签名再嵌入，外层启动器再签名；两者都带版本资源与时间戳。用户在能写默认路径的普通桌面会话看到正常中文向导；受限会话看到的目标路径自动落在可写的安装包旁目录。`desktop/electron-builder.yml` 的 `appId` 是升级/卸载标识，发布后不要修改（`InstallerBootstrapper.cs` 内的 `AppGuid` 与 `appId` 对应，修改时需同步）。

代码签名由 `desktop/scripts/code-sign.mjs` 完成：优先读环境变量 `CLI_SERVER_SIGN_CERT_SHA1`，否则读取 ignored 的本机状态 `desktop/build/codesign-local.json`（只存公开指纹，不存私钥），再退到当前用户 `Cert:\CurrentUser\My` 中主题为 `CN=cli server, O=cli server` 的代码签名证书；没有证书时打印告警并继续打未签名开发包，`CLI_SERVER_SKIP_SIGN=1` 可显式跳过。`package.mjs` 编译启动器后给 `cli-server-desktop.exe`、`cli-server-runtime.exe` 签名；`build-installer.mjs` 用已签名的发布目录压 NSIS，再给最终 Setup.exe 签名；`electron-builder.yml` 设置 `signExecutable: false`（连同 `signAndEditExecutable: false`）并移除 `CSC_LINK`/`WIN_CSC_LINK` 等环境变量，确保内层安装器/卸载器不会被 electron-builder 二次签名。`signtool.exe` 来自 `@electron/windows-sign/vendor`，时间戳为 `http://timestamp.digicert.com`（可用 `CLI_SERVER_SIGN_TIMESTAMP_URL` 覆盖）。这是**自签名发布者证书**，能提供可验证的发布者身份显示，但不等同于公共受信任代码签名，不能消除 SmartScreen 对新证书/未知声誉的警告；内层 `Uninstall cli-server-desktop.exe` 未单独签名。正式对外分发请用公共 CA 证书替换签名身份。

## 界面与操作

![连接管理窗口](images/desktop-connections.png)

### 标题栏

桌面端启用 Electron 的无边框内容区 + 原生窗口按钮（`titleBarStyle: 'hidden'` + `titleBarOverlay`）。顶部是一条 44 px 的独立标题栏，横跨整个窗口；右侧 148 px 留给系统的最小化/最大化/关闭按钮，按钮颜色随深浅主题同步（深色 `#101010` / 浅色 `#fafafa`，与导航栏底色一致）。

- **拖拽窗口**：标题栏空白区域是 `-webkit-app-region: drag`，所有按钮、链接单独设为 `no-drag`。
- **左侧菜单按钮**：标题栏最左侧只保留应用菜单（汉堡）按钮，不再展示应用图标、名称或本地引擎/当前连接入口；连接管理通过侧栏「连接管理」入口、应用菜单「连接管理…」或 `Ctrl+Shift+O` 打开。
- **汉堡菜单**：在标题栏按钮下方弹出页面内自绘的 OpenCode 风格应用菜单（6px 圆角、28px 行高、快捷键弱提示、分隔线、当前关闭行为对勾与红色退出项），内容与原生应用菜单的常用操作一致：新建会话、连接管理…、设置…、重新加载页面、切换全屏、打开日志文件夹、关于 CLI Server、关闭窗口时（每次询问/最小化到托盘/直接退出）与退出；点击后通过 IPC 执行对应动作。系统菜单栏（`Menu.setApplicationMenu`）与托盘菜单仍为 Electron 原生菜单，快捷键仍由原生菜单栏注册。
- **主题按钮与关于**：原侧栏顶部的主题切换保留在标题栏右侧并驱动整个原生窗口；标题栏不再有独立关于按钮。关于内容合并在原生「设置」窗口的「关于」分区（版本、运行环境、当前连接、内嵌引擎与日志目录、数据目录、关闭窗口行为、窗口透明度、详细用法文档与 GitHub 仓库）；应用菜单/「帮助 → 关于 CLI Server」会打开设置并定位到该分区，仓库链接交给系统默认浏览器打开，不在应用内导航。仅启动页/错误页等控制台尚未加载的场景，菜单项才回退到系统原生消息框。
- **桌面适配（无登录界面、无底部设置入口）**：`index.html` 在解析正文前检测 `window.cliServerDesktop` 并标记 `html.desktop-shell`，CSS 从首帧起隐藏 `#loginBox`、`#logout` 与 `#status`；主脚本也设置其 `hidden` 并移除桌面端 `#status` 的按钮角色、tabindex 与可访问性属性，不进入可访问性树。主进程仍通过受控的 `getBootstrap` 把一次性会话凭据交给页面，`login()` 仅在后台建立内存会话（不写 localStorage），保留服务端真实角色与权限。页面不渲染手动登录、token 输入、记住 token、登录或退出按钮，左下角身份/设置按钮也不再显示；系统设置由原生「设置」窗口统一承载。自动进入失败时显示桌面专属提示与「重新连接」「连接管理…」，不会回退到登录表单。页面左上角不再展示应用图标与名称，保留侧栏背景、导航入口与会话列表；页面整体下移 44 px。

### 设置（统一的桌面端原生窗口）

![统一设置窗口：桌面主题下的默认临时工作目录与窗口透明度](images/desktop-preferences.png)

![同一个设置窗口向下滚动：终端与读写的下拉框、数字输入与单位](images/desktop-settings-terminal.png)

打开方式：按 `Ctrl+,`，或标题栏汉堡菜单、应用「文件」菜单、托盘右键菜单里的「设置…」（应用菜单「关于 CLI Server」会打开设置并直接定位到「关于」分区）。窗口为不透明的模态子窗口（默认 920×820，最小 800×600），标题 `设置 · CLI Server`，页面主标题「设置」；Windows 下与主窗口共用 44px 自绘标题栏、原生窗口按钮和随主题更新的 `titleBarOverlay`。内容采用左侧 240px 导航（默认工作目录 / 窗口外观 / 会话快捷键 / 终端与读写 / 关于）与右侧最大 728px 页面列的组合，导航色阶、焦点环、输入框、主/次按钮、扁平卡片和滚动条与主会话界面共用同一套 oc-2 视觉规则；设置导航保持更紧凑的 28px 条目高度，终端画布与会话列表仍保留各自的信息密度。

- **亮暗主题**：「窗口外观」分区提供亮暗主题切换开关，切换立即应用到主窗口与设置窗口并写入 `desktop-prefs.json` 的 `theme`；主窗口页面通过 `desktop:theme-changed` 同步主题并更新 `ttyhub.theme`，无需点击保存。
- **字体设置**：「窗口外观」分区可分别设置「界面字体」和「终端字体」（字体名称，可用逗号提供多个字体；留空恢复默认），输入框提供常用字体建议，按回车或移开焦点后立即生效并写入 `desktop-prefs.json` 的 `uiFont` / `termFont`，无需点击保存。界面字体同步到主窗口、设置窗口与连接管理窗口；终端字体仅应用到 xterm 终端（已有终端立即更新，新开/恢复终端沿用），并同步到主窗口本地 `ttyhub.uiFont` / `ttyhub.termFont`；主窗口启动时由 `desktop:bootstrap` 携带已保存字体应用。
- **关于**：「关于」分区显示版本、运行环境、当前连接、内嵌引擎与日志目录、数据目录、关闭窗口行为、窗口透明度，以及「查看详细用法文档」（关闭设置窗口后在主窗口打开用法文档窗口）与 GitHub 仓库链接（系统浏览器打开）。

- **终端与读写（原 Web 系统设置全部内容）**：窗口向当前活动服务 `GET /api/v1/settings`，按 `groups[].items` 动态渲染除 `workspace.defaultDir` 之外的设置项（工作目录在上方专用卡片中，不重复）。当前为「默认终端」下拉（powershell / pwsh / cmd / bash / wsl 等可用 shell）、「默认行结束符」下拉（CR / CRLF / LF）、「默认读取等待上限」数字（1000–120000，步长 1000，单位 ms）、「默认单次读取上限」数字（1024–4194304，步长 1024，单位字节）。控件在统一桌面主题中绘制：中性输入底、蓝色焦点环、右对齐等宽数字与单位。服务端 `DEFINITIONS` 仍是唯一登记处，字段说明、选项、最小/最大值与单位全部来自接口；与 Web 系统设置操作的是同一份配置（`shell.default`、`defaults.lineEnding`、`defaults.readTimeoutMs`、`defaults.maxBytes`）。
- **默认临时工作目录**：专用卡片支持输入当前服务所在机器的绝对路径或点「选择文件夹…」（本机连接时由 Electron 原生文件夹选择器选择）；修改只影响之后新建的终端与目录选择器，不重启引擎、不移动已有终端。保存时后端的 `workspace.defaultDir` 校验会自动创建不存在目录并做写探针，拒绝相对路径、普通文件、非法或不可写路径；留空或「恢复默认」保存后清空覆盖回到默认目录。
- **窗口透明度**：滑块 `20%–100%` 整数百分比，初始/旧偏好缺失默认 `99%`（`DEFAULT_OPACITY=99`，0–19/101+、小数、非数字也回退99）。偏好结构版本为 `2`：加载旧版（`version: 1` / 缺失）偏好时，把旧版本默认值 `80` / `90` 一次性迁移为 `99` 并写回（`migrateLegacyOpacity`）；其余显式值（如 `65`、`98`、`100`）保持不变；新版 `version: 2` 下保存的 `80` / `90` 视为用户显式选择，不再迁移。每次创建主窗口即按偏好调用 `BrowserWindow.setOpacity(opacity/100)`，在 Windows 上表现为分层窗口 `WS_EX_LAYERED` + Alpha；拖动滑块时通过 `preferences:preview-opacity` 实时调用 `setOpacity` 预览（不写偏好），保存后写回 `desktop-prefs.json`，关闭设置窗口恢复已保存值。仅主窗口（包括其终端内容与标题栏整体）透明，设置窗和消息框不透明。Windows/macOS 支持；Linux 上 Electron 不支持窗口透明度时保持不透明，设置仍可保存。
- **左侧导航侧栏**：`.settings-sidebar` 与页面同底色，使用 `desktop/static/settings.css` 中的 `--rail-*` 与 `.settings-nav-item`（28px 高、6px 圆角、16px 线性图标、13px 文字，hover/选中使用 OpenCode surface 层，配色见上文「设置窗口左侧导航侧栏」）：导航列表直接位于侧栏顶部（不展示应用图标与名称）、底部显示「桌面端设置」与版本；分类按钮带 `aria-controls` / `aria-current`，点击调用 `contentPane.scrollTo({ behavior: "smooth" })` 定位到 `#section-workdir` / `#section-appearance` / `#section-engine` / `#section-about` 并立即高亮；内容区滚动时按分区顶部位置同步选中态（滚动到底部选最后一个可见分类，滚动结束后再接管，避免点击平滑滚动时抖动）；服务端未返回任何设置分组时隐藏「终端与读写」分类及对应分区。
- **活动连接与权限**：主进程仅为当前活动连接（本地内嵌/复用的 broker，或已保存的远程 cli_server）在内存中使用 `operator` 或已加密保存的 token 读写设置，不把 token交给设置页面。连接后先查 `/api/v1/whoami`：`operator` 可编辑；`agent`/`viewer` 时字段只读并显示「只读」标记，仍可调整本地窗口透明度、亮暗主题与字体设置。角色查询失败或接口不可达时显示具体原因并标记「不可用」，不会把 operator 误判成只读角色。设置窗口绑定打开时的连接目标；切换活动连接会自动关闭设置窗，且保存时若发现连接已切换会拒绝写入。远程连接时隐藏本机文件夹选择按钮并提示路径指远程主机，文本保存会在远程服务上校验与生效。连接未就绪、凭据失败或接口不可达时显示原因，目录/技术字段禁用，透明度仍可用。
- **交互、校验与原子性**：透明度滑块拖动时实时预览主窗口透明度（不写偏好）；亮暗主题和界面/终端字体修改后立即应用并保存；其余下拉、数字输入与目录输入只标记「有未保存的更改」，不提前改配置。点击「保存并应用」时先在页面校验数字为空/非整数/超出字段范围并给出可读提示（不发请求）；再把改动字段、透明度与打开设置时的连接目标标识一起交给主进程。主进程先校验连接目标未切换（切换后拒绝并提示重新打开设置）；再按需写入本地 `desktop-prefs.json.opacity`（失败则恢复窗口透明度并直接返回，不触碰服务端）；然后通过活动服务一次 `PATCH /api/v1/settings { values: 改动项 }` 做整批校验并持久化，失败时回滚本地透明度并恢复窗口透明度。成功后直接使用 PATCH 返回的最新设置视图刷新控件（纯透明度修改无需再次读取服务端），应用窗口透明度并显示绿色「已保存并立即生效」。任一项服务端校验失败时整批不改、透明度也不改，界面显示服务端原因并保留用户输入；没有改动时保存按钮禁用。取消/Esc 关闭且不应用未保存更改，并恢复拖动预览前的已保存透明度。

### 系统托盘与关闭行为

- **关闭窗口时三选一**：首次（默认 `closeAction: "ask"`）点击窗口 × 会弹出原生对话框「关闭窗口后要如何处理？」：`最小化到托盘`（默认按钮）、`退出 CLI Server`、`取消`。说明文字明确告知托盘会保持引擎与 AI / MCP 连接、退出会断开由桌面端启动的引擎；勾选「记住我的选择，下次不再询问」后写入 `desktop-prefs.json` 的 `closeAction`，下次直接按所选动作执行。旧版本偏好没有该字段或值损坏时自动回退为 `ask`。
- **最小化到托盘**：只调用窗口 `hide()`，窗口对象、渲染进程与主进程都保持；内嵌 broker 完全不受影响，AI / MCP / HTTP / WebSocket 客户端与终端会话继续工作。`webPreferences.backgroundThrottling=false` 避免隐藏时渲染层定时器被节流。首次隐藏用系统托盘气泡提示仍在后台运行及如何恢复。
- **托盘图标**：使用应用自有 `assets/icon.ico`。左键单击/双击或点击气泡恢复并聚焦主窗口；再次运行桌面快捷方式通过 `requestSingleInstanceLock`/`second-instance` 唤回已隐藏窗口而不是启动第二个实例。右键菜单包含：显示主窗口、新建会话、当前状态（本地为“内嵌引擎运行中 · URL”/“已连接本机引擎 · URL”，远程为“远程控制台：名称”，未运行为“引擎未运行”）、`关闭窗口时` 单选子菜单（每次关闭时询问 / 最小化到托盘（保持 AI 连接）/ 直接退出（停止桌面端））、`退出 CLI Server（结束内嵌引擎）`。托盘提示文字在隐藏时为「CLI Server — 后台运行中（AI 连接保持）」。
- **在哪里修改偏好**：关闭提示的“记住我的选择”只是快捷方式；之后可在托盘图标右键 →「关闭窗口时」、标题栏汉堡菜单或应用「文件」菜单的「关闭窗口时」随时改回每次询问/直接退出。应用「窗口」菜单与汉堡菜单也提供「最小化到托盘（保持 AI 连接）」立即隐藏。切换后偏好立即落盘并同步所有菜单的单选勾选状态。
- **如何真正退出**：托盘菜单「退出 CLI Server（结束内嵌引擎）」、应用“退出”或 `closeAction: "quit"` 时点击 ×。这些都走 `app.quit()` → `before-quit` 先停止由桌面端启动的引擎并销毁托盘图标，再关闭窗口退出进程；已隐藏的窗口不会阻止退出。复用外部 broker 的模式下退出只停止桌面端，不关闭外部 broker。

### 终端交互与 PowerShell 历史

![终端右键操作菜单：复制/粘贴/剪切/全选，PowerShell 提示符与输出无历史报错和乱码前缀](images/desktop-terminal-menu.png)

- **右键菜单**：在终端文本区任意位置右键（无论是否已有选区）弹出终端操作条：`复制`、`粘贴`、`剪切`、`全选`。没有选区时 `复制`/`剪切` 置灰并给出提示，可直接 `粘贴` 或先 `全选`；`全选` 只改变本地选区，不再向 PTY 发送字节，只读 viewer 也可用。有选区后再次右键即可复制或剪切；`剪切` 的语义仍是复制成功后清本地选区，不删除终端历史。`Esc`、点击菜单外部、滚轮/方向键滚动视口或切换标签会收起菜单。Electron 没有默认网页右键菜单，因此由桌面渲染器自绘。
- **图片粘贴**：保持 xterm 原生 `Alt+V` → `ESC v` 透传给终端程序，不使用主进程剪贴板读取或把图片保存到本地。Windows 下 Claude Code 使用 `Alt+V` 直接粘贴系统剪贴板图片（由 Claude Code 自己读取剪贴板并插入附件）；其他终端工具按其自身快捷键操作。`Ctrl+V` 与右键「粘贴」仍是文本粘贴语义。
- **终端行高与 TUI 图案**：xterm 的 `lineHeight` 固定为 `1`（13px 字号下 15px 行高）。若行高大于 1，每个字符单元格底部会多出背景缝隙，Claude Code 等用 `▀▄█` 块字符跨行拼出的 logo/图案中间会出现一条黑线；`docs/design/openai-platform-style-spec.md` 已同步记录该约束。
- **实时窗口标题（OSC 0/2）**：每个终端的 xterm 监听 `onTitleChange`（OSC 0/2 标题），把终端程序设置的标题实时跟到会话名称后面：卡片标题 `sessionLabel · 实时标题`、侧栏行 `会话名称 · 实时标题`、原生窗口标题 `CLI Server — 本地引擎/远程名 — 会话名称 · 实时标题`（浏览器为 `document.title = CLI Server · 会话名称 · 实时标题`）。标题会清理控制字符/压缩空白并截断到 160 字符（原生窗口标题再截断到 200 字符）；空标题恢复原会话名；标签销毁、会话删除或连接切换时清理映射并重置窗口标题；恢复会话的历史快照里含 OSC 标题时也会触发更新。xterm 的 `onTitleChange` 订阅随标签销毁释放。
- **左键拖选保留**：在终端里用左键拖选非空文本，释放后菜单仍出现在选区旁，与右键共用同一套菜单与动作校验。
- **PowerShell 历史隔离**：Windows 上的 `powershell`（Windows PowerShell 5.1）与 `pwsh`（PowerShell 7）默认以交互方式启动时，broker 在 `config.dataDir/psreadline/ConsoleHost_history.txt` 准备专用历史文件，并用 `-NoLogo -NoExit -Command "Set-PSReadLineOption -HistorySavePath '<该文件>'"` 先完成设置再进入提示符。这样既不触碰用户的 `%APPDATA%\Microsoft\Windows\PowerShell\PSReadLine\ConsoleHost_history.txt`，也不会因受限进程无法写 APPDATA 而在首屏报错或混入终端重绘乱码。历史目录无法准备时退化为仅该进程 `-HistorySaveStyle SaveNothing`；用户显式传入自定义 `args`（如 `-File`/`-Command`）时原样保留，不改写启动参数。Windows PowerShell 的启动会因此不再显示版权横幅，保留用户配置的提示符（如 conda 的 `(base)`）。
- **默认工作目录**：桌面端启动内嵌引擎时设置 `TTYHUB_WORKDIR=<应用数据目录>/workspace` 并创建该目录；新建终端未填 `cwd` 或目录选择器留空时使用它。普通 `serve` 不设置该环境变量，未保存 `workspace.defaultDir` 时按配置回退 `<项目根>/tmp_cli`，保存了则优先使用 `workspace.defaultDir`；`TTYHUB_WORKDIR` 的通用行为见 [配置](configuration.md#环境变量)。

### 连接管理

本机引擎控制台里，点击侧栏默认固定的「连接管理」入口、侧栏「更多」里的「连接管理」或按 `Ctrl+Shift+O`，都在工作区中以**应用内会话式窗口**打开（非模态，带标题栏与关闭按钮，可与终端标签来回切换；`Esc` 先关闭编辑表单/内联确认，再关闭整个窗口）。远程服务页面、错误页/启动页或旧版控制台没有应用内连接窗口能力，主进程会回退到独立连接窗口；连接管理 IPC 只接受独立连接窗口或当前本机引擎 origin 的主窗口，远程页面无法读取本机连接资料或调用已保存 token。远程页面内不提供应用内窗口。

- **本地引擎卡片**：显示当前是否「当前使用」、运行模式（内嵌运行中 / 复用已有服务 / 未启动）、实际的回环地址、是否允许局域网访问。
  - 默认以 `--bind 127.0.0.1` 启动内嵌引擎，只有本机可访问。
  - 打开「允许局域网访问内嵌引擎」后以 `0.0.0.0` 重启内嵌引擎，手机、其他电脑和远端 AI 客户端才能通过本机 IP 接入会话或 MCP。重启会刷新主窗口页面；上次保存的会话会在引擎重启后恢复（历史与 `seq` 保留），界面有明确提示。
  - 如果探测到本机已有同款 broker（默认端口段内）且当前 operator token 能通过 `/api/v1/whoami`，桌面端直接复用它，不重复启动；关闭桌面端时也不会关闭这个已有实例。若端口被其他程序占用或 token 不匹配，则顺延到下一个空闲端口。
- **远程服务**：可添加多台 CLI Server，填写名称、根地址（`http://` 可省略）与 token。
  - 「测试连接」会先请求 `/api/v1/health` 确认是 cli ttyhub 服务，再带 Bearer token 请求 `/api/v1/whoami`，返回身份角色或具体失败原因。
  - 「保存并连接」「仅保存」；编辑时 token 留空表示沿用旧值；「显示/隐藏」可临时查看输入内容。
  - 激活远程服务前同样做健康检查与 token 校验，成功后主窗口加载远程控制台并自动登录，窗口标题变为 `CLI Server — <名称>`；当前连接名称与地址可在设置窗口的「关于」分区或连接管理窗口查看。
  - 删除当前使用的远程连接会切回本地引擎；删除前有内联二次确认，并提示会切回本地。
- **远程 token 安全**：使用 Electron `safeStorage`（Windows 上是 DPAPI，绑定当前系统用户）加密后存进 `desktop-prefs.json` 的 `tokenSealed`，磁盘不出现明文、界面不回显已保存 token、渲染层列表 API 不返回密文或明文。本地静态 operator token 不进入 `localStorage`；桌面端调用 Web 登录时传入 `remember=false`。

### 会话保存与恢复

桌面端内嵌引擎以 `serve --restore` 启动，把“关闭应用不丢会话”作为默认行为：

- **升级不丢会话**：桌面端启动内嵌引擎前检查配置中的 `dataDir`；若为相对路径或位于安装目录内，先自动迁移已有 `sessions.json`、`sessions\` journal 与历史日志到安装目录外，再通过 `TTYHUB_DATA_DIR` 交给 broker 并写回绝对路径；迁移失败时保持原目录运行并在 `engine.log` 记录警告，不会切到空目录。安装引导器升级前会先把旧安装目录内的会话数据备份到安装目录外，新版首次启动自动导入，详见上文「安装版」数据说明。
- **持续保存**：会话创建成功、改名、改连接参数、`writerPolicy` 变更、状态变化（如终端自然退出）与删除时，服务层刷新 `<dataDir>/sessions.json`（临时文件 + rename 原子写），记录 `id / kind / name / params / createdBy / state / lastSeq / createdAt / createdByActor / createdByConnectionId`；每个会话的完整输出仍实时写入 `<dataDir>/sessions/<id>/journal.jsonl`。优雅退出（`app.close()`）时再把 journal 缓冲与元数据 flush 落盘。没有发生任何会话变化的空实例退出时不会覆盖已有 `sessions.json`。
- **启动恢复**：`restore()` 在服务端开始接收请求前执行，跳过 `state: "closed"`（终端自然退出）与会话元数据中已删除的会话；对其余活跃会话按原 `id` 重建：从 journal 尾部读取最近 `ringBytes` 历史回放到 ring（WS 快照、`/read`、MCP `tail_lengths` 均可看到最近输出），`seq` 取 `max(meta.lastSeq, journal 最大 seq)` 续接，后续新输出不重号；本地终端按保存的 `shell` / `args` / `cwd` 启动**新的** PTY 进程并置为 `running`，串口按原 `path` / `baudRate` 重新打开；重开失败的会话标记 `failed` 并保留历史（串口失败会释放设备占用，便于修改参数重试），不会阻断其他会话恢复。恢复后追加 `sys` 事件 `restored` / `restore_failed`（不进终端画面）。
- **前端标签恢复**：Web/桌面端在打开、切换、关闭终端标签时把已打开会话 id 与活动标签写入 `localStorage`（`ttyhub.openTabs` / `ttyhub.activeTab`）；登录并刷新会话列表后，自动重新打开仍然存在的会话标签并激活上次的活动标签，已不存在的陈旧 id 自动忽略；主动「退出」登录时清除记录。
- **实时保存收尾**：桌面端正常退出（菜单/托盘退出、安装器 `--quit-request`）时，主进程会在停止内嵌引擎前通过预加载桥接请求页面停止所有实时保存并关闭文件流提交未提交数据；等待最多 5 秒，页面无响应或超时后继续退出，不阻断关闭。实时保存本身使用同一写入流、低频滚动提交，并在失败时重建写入流后重放未提交数据。
- **边界**：只能恢复会话定义、最近历史与“新启动的同类进程”；PTY 内部正在运行的命令（例如 claude 的对话进程、已 `cd` 的当前目录、环境变量）无法跨进程保留，串口硬件状态、租约、事件缓冲、HTTP MCP 会话也不恢复。复用外部 broker 时，恢复由该外部 broker 自身是否带 `--restore` 决定，桌面端不会干预其生命周期。仅 `serve --restore` 会恢复；不带该参数的 `serve` 保持“重启后会话列表为空”的兼容行为。

### 资源管理器右键打开路径

Windows 资源管理器里右键**文件夹、文件夹空白处、盘符或任意文件**时提供「使用 CLI Server 打开」：

- **注册表项（当前用户 HKCU，不需要管理员权限）**：`Software\Classes\Directory\shell\CLIServer`（文件夹，参数 `%1`）、`Software\Classes\Directory\Background\shell\CLIServer`（文件夹空白处，参数 `%V`）、`Software\Classes\Drive\shell\CLIServer`（盘符，参数 `%1`）、`Software\Classes\*\shell\CLIServer`（任意文件，参数 `%1`）。每项写入默认值 / `MUIVerb` =「使用 CLI Server 打开」、`Icon` = `"<cli-server-desktop.exe>",0` 以及 `command` = `"<cli-server-desktop.exe>" --open-path "<占位符>"`；目录类占位符在引号内末尾多写一个反斜杠（`"%1\\"` / `"%V\\"`），避免 `C:\` 这类以反斜杠结尾的路径把结束引号转义；应用侧 `path.resolve` 会归一化多余末尾反斜杠。
- **写入与清理**：安装版的 NSIS `customInstall`（`desktop/assets/installer.nsh`）安装时写入、`customUnInstall` 卸载时删除这些键；便携版与安装版每次启动（`app.isPackaged`）也按当前 `cli-server-desktop.exe` 启动器路径刷新，便携目录移动后重新启动即可指向新位置。开发态（未打包）不写注册表。需要临时禁用自动注册时可设置环境变量 `CLI_SERVER_DESKTOP_SKIP_CONTEXT_MENU=1`。Windows 11 默认把经典注册表菜单收在「显示更多选项」（Shift+右键可直接显示）。
- **打开行为**：菜单执行 `cli-server-desktop.exe --open-path "<路径>"`（启动器把参数原样转发给 `cli-server-runtime.exe`）。
  - 桌面端未运行时启动应用，优先激活本地引擎（并把上次连接记录为本地引擎）；已运行时通过单实例 `second-instance` 唤醒并恢复主窗口（隐藏到托盘时也会显示）。因为 Electron 在 Windows 上会重排 `second-instance` 的 `argv`，第二实例把 `--open-path` 路径放入 `requestSingleInstanceLock({ openPaths })` 的 `additionalData` 精确转发，主实例仍兼容从 `argv` 解析。
  - 主进程用 `statSync` 校验路径：**文件夹**直接作为工作目录、会话名取文件夹名；**文件**取其所在目录作为工作目录、会话名取文件名（不会执行该文件）；无效路径忽略。
  - 页面登录并初始化完成后调用 `desktop:app-ready`，主进程再通过 `desktop:open-path` 把排队的目录/文件目标发给渲染层；渲染层在 `operator`/`agent` 角色下用 `POST /api/v1/sessions` 创建 `kind:"shell"` 会话（使用默认终端与传入 cwd），刷新会话列表并自动打开新标签；多条请求按到达顺序串行创建。创建失败会在侧边栏「会话」错误区显示原因。
  - 当前若显示远程服务控制台，主进程会先切回本地引擎再打开本机路径的终端。

### 错误页

- 本地引擎启动失败：标题「本地引擎启动失败」或「本地引擎已意外退出」，展示引擎日志尾部（已擦除 token、Bearer、`--token` 参数）。
- 远程服务不可达/token 失效：标题 `无法连接到「<名称>」`，显示地址与原因；Token 无效在保存前测试就能发现，切换时也会二次校验。
- 操作：「重试」重新走激活流程；「切换连接」打开连接管理；「打开日志文件夹」定位到数据目录的 `logs`。浅色/深色跟随当前主题。

### 应用菜单与快捷键

应用菜单（`Menu.setApplicationMenu`）保留加速键；标题栏汉堡按钮在页面内按 OpenCode 菜单规范自绘常用操作（项目数据由主进程经 `desktop:app-menu` 下发、动作经 `desktop:app-menu-action` 执行，关闭窗口行为以带对勾的单选项平铺显示）：

| 菜单项 | 快捷键 | 说明 |
| --- | --- | --- |
| 新建会话 | `Ctrl+N` | 在主窗口点击桌面端「添加会话」，打开会话表单 |
| 连接管理… | `Ctrl+Shift+O` | 打开连接窗口 |
| 重新加载 / 强制重新加载 | `Ctrl+R` / `Ctrl+Shift+R` | Electron 原生 role |
| 放大 / 缩小 / 实际大小 | Electron 默认缩放加速键 | 视图菜单 |
| 切换全屏 | `F11` | `togglefullscreen` |
| 开发者工具 | 应用菜单「视图」 | 排查渲染层 |
| 最小化 / 关闭窗口 | 应用菜单「窗口」 | 原生 role |
| 打开日志文件夹 | 无 | 系统文件管理器打开数据目录的 `logs` |
| 关于 CLI Server | 无 | 打开原生设置窗口并定位到「关于」分区：版本、Electron/Chromium/Node 运行环境、当前连接、内嵌引擎与日志目录、数据目录、关闭窗口行为、窗口透明度、详细用法文档与 GitHub 仓库 |
| 退出 CLI Server | 无 | 应用菜单「文件」/ 弹出菜单末项 |

编辑菜单提供撤销/重做/剪切/复制/粘贴/全选原生 role，保证输入框与终端粘贴等快捷键正常。

### 窗口与单实例

- 默认 1440×900，最小 1024×680；记住普通状态下的位置、尺寸与最大化状态，换显示器/分辨率后若可见区域不足 160×80 自动回退居中。
- `app.requestSingleInstanceLock()`：再次启动会恢复并聚焦已有窗口。
- `show: false` + `ready-to-show`；启动页先出现，引擎就绪并过了最短展示时间（默认 500 ms，可用 `CLI_SERVER_DESKTOP_SPLASH_MIN_MS` 调整）再加载控制台，并在进入已自动认证的控制台前隐藏首屏；桌面端 CSS 与内联预标记保证登录框不会闪现。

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
┌──────────────── resources/broker（不放进 asar，独立进程，可由桌面连接、MCP 与 HTTP 客户端共享）───────────────┐
│ runtime/node.exe（Node 24.15.0）→ dist/index.js serve -c <config> --port <p> --bind <127.0.0.1/0.0.0.0> │
│ 自带 public/（本次更新的控制台）、生产依赖（fastify、ws、node-pty、serialport、MCP SDK…）           │
└───────────────────────────────────────────────────────────────────────────────────────────────┘
```

### 关键设计取舍

- **引擎是独立 broker 子进程，不是库调用**：串口/PTY 原生模块由自带 Node 运行时加载，与 Electron ABI 解耦；桌面端退出或崩溃不会把 broker 与 Electron 渲染进程绑死在同一地址空间。桌面端只是它的第一个客户端。
- **为什么打包 broker 到 `resources/broker`**：`node-pty`、`serialport` 有原生 `.node` 文件，放在 asar 外、由同包自带的 `node.exe` 运行最稳妥；Web 控制台仍是同一套 `public/`，不维护第二份终端实现。
- **后台自动认证（界面无登录表单）**：服务端仍以登录 cookie 建立会话，桌面界面不展示也不允许手动登录/退出；自动认证只走内存：`preload` 通过同步/异步 `ipcRenderer.invoke` 向主进程取当前目标的 token；主进程校验 sender 必须是主窗口，连接窗口的 IPC 也各自校验来源。渲染层 `nodeIntegration: false`、`contextIsolation: true`，只通过 `contextBridge` 暴露白名单方法。
- **页面自我约束**：主窗口 `setWindowOpenHandler` 只把 `http/https/mailto` 交给 `shell.openExternal`；`will-navigate` 只允许当前连接 origin 与其子路径，其他链接外跳，不把远程页面的跳转当桌面导航。连接窗口拒绝所有新窗口与导航。
- **日志脱敏**：引擎 stdout/stderr 先经 `redactSecrets` 再进入内存环形日志、`engine.log` 与错误页。已知 token 精确擦除；broker 启动时打印的 `operator/agent/viewer token: …`、`--token`、`Bearer …` 一律打码。
- **输入不可信**：连接资料在 IPC 处理器里重新做长度、控制字符、协议、路径、凭据校验；不信任渲染层传来的 id/对象；打开远程前再次探测，不直接 `loadURL` 任意输入。

## 源码目录

```text
desktop/
  package.json / package-lock.json   独立 Electron 开发依赖（electron 44.12.2、@electron/packager、typescript）
  tsconfig.json                      typecheck 配置
  src/
    main.ts                          主进程：窗口、引擎激活、IPC、菜单、主题、系统托盘与关闭行为、统一设置窗桥接、活动连接设置接口、透明度、数据目录回退
    engine.ts                        内嵌引擎生命周期：选端口/复用探测/拉起/健康等待/token 校验/回收
    prefs.ts                         desktop-prefs.json、远程资料校验、safeStorage 加解密
    preload.ts                       主窗口桥接（最小 API + 主题观察）
    preload-connections.ts           连接窗口桥接
    preload-settings.ts              「设置」窗口桥接（读取完整设置/选目录/批量保存/关闭）
    shared.ts                        纯函数：URL/资料校验、关闭行为归一化、透明度归一化、端口候选、日志脱敏、窗口可见性
  static/
    splash.html / error.html         启动占位页 / 可操作错误页（含深浅色）
    connections.html/.css/.js        连接管理窗口
    settings.html/.css/.js           统一「设置」窗口（终端与读写、默认临时工作目录、窗口透明度，桌面主题）
  assets/icon.png / icon.ico         应用图标（由 scripts/make-icon.py 生成）
  launcher/Launcher.cs               入口启动器源码（.NET Framework 4.x）
  launcher/InstallerBootstrapper.cs  安装自举启动器源码（选择可写临时/安装目录并启动内嵌 NSIS）
  scripts/
    build.mjs                        TypeScript 编译器 API 进程内编译 → dist/*.js（CommonJS）
    start.mjs                        开发启动，清除 ELECTRON_RUN_AS_NODE 后启动 Electron
    assemble-broker.mjs              组装自包含 broker 暂存目录（生产依赖 npm ci --omit=dev）
    package.mjs                      @electron/packager 打包 + 启动器编译 + 产物核对与同步校验
    build-installer.mjs              暂存安装版 + NSIS + 编译内嵌载荷的自举启动器 + 签名 Setup.exe
    code-sign.mjs                    Authenticode 签名（入口启动器、运行时、Setup）
    sync-check.mjs                   构建新鲜度、产物一致性、版本一致性校验
    release.mjs                      一键同步发布（build → assemble → package → installer → zip → SHA256SUMS）
    make-icon.py                     图标生成
  test/shared.test.mjs               node:test 纯函数测试（12 项）
  licenses/Node.js-LICENSE.txt       Node.js 许可
  PORTABLE-README.txt                随包的使用说明
  INSTALLED-README.txt               安装版使用说明（构建时写入安装包的“使用说明.txt”）
  electron-builder.yml               安装版 NSIS 配置（appId、快捷方式、卸载保留数据等）
```

## 验证记录

以下为本机 Windows 11（10.0.26200）真实执行的验证（2026-12-16 与 2026-12-17），均为实际窗口/进程/接口/产物结果，不是单元测试替代：

| 验证项 | 实际结果 |
| --- | --- |
| 类型检查 | 根 `tsc --noEmit` 通过；`desktop` `tsc --noEmit -p desktop/tsconfig.json` 通过 |
| 既有后端回归 | `vitest run`：**56 个测试文件、451 项全部通过**（含真实时钟租约续期、PowerShell 历史隔离、运行期默认工作目录修改/持久化/校验原子性、非法/不安全 pattern 校验、后端等待断开清理等） |
| 桌面端纯函数测试 | `node --test "desktop/test/*.test.mjs"`：**15/15 通过**（地址/资料校验、关闭行为与透明度归一化、旧版 80/90 默认值迁移、`--open-path` 参数解析、资源管理器右键菜单注册项与引号安全、端口候选、脱敏、窗口回退等） |
| 开发态真实窗口 | 启动后先显示 splash，再自动进入 `http://127.0.0.1:8849/`；`body.authed=true`，`#loginBox`/`#logout`/`#status` 隐藏且无登录/退出/底部设置入口，连接胶囊「本地引擎」；独立窗口截图见上 |
| 内嵌引擎真实终端 | 通过内嵌引擎新建终端会话并在桌面窗口中显示实时输出；截图 `docs/images/desktop-main.png` 为桌面窗口中的终端会话示例 |
| 原生交互 | 用系统级鼠标点击标题栏主题按钮（深↔浅切换并持久化 `theme=light/dark`）、点击连接胶囊打开模态窗口、点击汉堡菜单看到原生弹出菜单；窗口控制按钮由 titleBarOverlay 驱动，浅色下原生图标随之变深 |
| 连接管理·测试 | 对隔离的真实 broker（127.0.0.1:8860）测试有效 operator token：`连接成功 · 身份 operator（可读写删）`；篡改 token：`服务可达，但访问 token 无效或已失效`；离线端口：提示无法连接并保持表单可改 |
| 连接管理·保存/加密 | 仅保存后 `desktop-prefs.json` 出现 1 条资料；`tokenSealed` 长度 84 的密文；对临时 broker 的明文 token 做全文件搜索结果为 `false`；界面只见名称与地址 |
| 远程切换/自动登录 | 点击「连接」后主窗口加载 `http://127.0.0.1:8860/`、自动 `operator` 登录、胶囊显示「验收远程主机」、窗口标题 `cli server — 验收远程主机`；`localStorage.getItem('ttyhub.token') === null` |
| 错误页与恢复 | 保存不可达资料「离线主机」并连接，主窗口显示可操作错误页（浅色主题），同时连接窗口展示同一错误。实测发现并修复了一个 UI 状态 bug：激活失败后连接窗口的「当前使用」未刷新、导致本地引擎按钮消失；修复为失败后重新拉取 `connections:state`，复测点「切换连接」→ 本地引擎按钮出现 → 成功恢复本地控制台 |
| 局域网开关 | 打开开关：日志显示 `启动内嵌引擎：0.0.0.0:8849`，`Get-NetTCPConnection` 监听 `0.0.0.0:8849`，胶囊与详情显示「已允许局域网访问」；关闭后恢复 `127.0.0.1:8849`。两次均按新设置重启并重新登录成功 |
| 退出回收（v0.2.0/0.2.1 旧行为） | 旧版关闭窗口即退出：Electron 进程退出、由桌面端启动的引擎进程退出、8849 端口释放；复用外部实例场景不停止外部 broker（设计如此）。v0.2.2 起默认改为关闭时询问，见下方新增验证 |
| 重启持久化 | 关闭后重开：记住上次端口 8849、主题、当前连接与已保存远程资料；`localStorage` 主题仍生效 |
| 便携版打包 | `desktop/scripts/package.mjs` 成功：`resources/app.asar` 约 0.4 MB、`resources/broker` 约 191.6 MB、整目录约 560.8 MB；真实 Electron 运行时改名 `cli-server-runtime.exe`、入口为编译的 61 KB 启动器 |
| 便携版实跑（v0.2.1） | 从 `release/desktop/v0.2.1/cli-server-desktop-v0.2.1-win-x64/cli-server-desktop.exe` 启动：自动选择可写数据目录，打包内的 `resources/broker/runtime/node.exe` 拉起打包内 `resources/broker/dist/index.js`；窗口自动登录 `operator`、胶囊「本地引擎」、标题「cli server — 本地引擎」；关闭后应用与内嵌引擎进程均退出 |
| 兼容启动 | 本机自动化终端环境里 Electron 直接启动会因 GPU/沙箱初始化退出；启动器实测能先常规尝试、再自动以兼容参数拉起，`ELECTRON_RUN_AS_NODE=1` 被正确清除；在应用数据目录不可写时 `portable-data` 回退完整可用（引擎、页面与登录均正常） |
| v0.2.1 修复·PowerShell 输出 | 重建内核后在隔离桌面实例创建 Windows PowerShell 会话：提示符显示 `...\workspace>`，实际写入 `Write-Output 'PS-MARKER-ONE'`、`Get-Location`、`Write-Output 'PS-MARKER-TWO'`，终端行文本完整包含两个结果与工作目录，`hasHistoryError=false`、无 `ư` 等乱码前缀；同一数据目录下的 `data\psreadline\ConsoleHost_history.txt` 记录了这些命令，原用户全局历史文件未被新进程写入；安装目录下不再生成 `tmp_cli` |
| v0.2.1 修复·pwsh | 以同样方式创建 PowerShell 7（`pwsh`）会话，状态 `running`，写入 `Write-Output 'PWSH-OK'` 成功并进入同一个隔离历史文件（该文件追加了该命令） |
| v0.2.1 修复·右键菜单 | 用 CDP 原生鼠标事件在终端文本区右键：`#termSelectionMenu` 出现在指针旁（708,312），四个按钮为复制/粘贴/剪切/全选；无选区时复制与剪切 `disabled=true`，粘贴、全选可用；点击「全选」后菜单收起、xterm 出现选中高亮（3 个高亮块），再次右键复制/剪切均变为可用（`disabled=false`）。回归左键拖选：释放后菜单出现在选区旁（628,192），复制/剪切仍可用 |
| v0.2.1 修复·便携包复验 | 从 `release/desktop/v0.2.1/cli-server-desktop-v0.2.1-win-x64/cli-server-desktop.exe` 启动隔离数据目录实例：打包内 `resources/broker/runtime/node.exe` 拉起自带引擎（127.0.0.1:8850），自动登录 operator；新建 PowerShell 会话后提示符位于数据目录 `workspace`，写入两条 `PS-MARKER` 与 `Get-Location` 的输出全部正确显示，`hasHistoryError=false`、无乱码；隔离历史文件记录命令，用户全局 `ConsoleHost_history.txt` 的修改时间在测试前后不变（未写入），安装目录未生成 `tmp_cli`。最终包内再次右键终端，菜单在 (907,295) 弹出且四按钮禁用状态正确；关闭后应用与引擎进程退出。截图见 `images/desktop-terminal-menu.png` |
| v0.2.2·关闭提示三选一 | 用隔离数据目录启动重建后的真实 Electron 窗口（默认 `closeAction=ask`），触发窗口关闭后主窗口被原生模态框禁用；UIA 读到对话框标题「关闭 cli server 窗口」、正文「关闭窗口后要如何处理？」、三个按钮 `最小化到托盘`/`退出 cli server`/`取消` 与复选框「记住我的选择，下次不再询问」，截图核对中文排版完整。真实点击「最小化到托盘」（不勾选）后主进程仍存活且 `Responding=True`、`MainWindowHandle=0`、CDP 页面 target 仍存在、内嵌引擎继续监听 8849 且 `/api/v1/health` 返回 200 `{"ok":true,"app":"ttyhub","sessions":0}`；`closeAction` 保持 `ask` 未改 |
| v0.2.2·托盘恢复与退出 | 隐藏到托盘后再次启动同一可执行文件：第二个进程立即退出，原主窗口恢复为可见并聚焦（`MainWindowHandle` 重新非 0、窗口标题「cli server — 本地引擎」、`document.hasFocus()=true`），没有产生第二套引擎。再次触发关闭，真实点击勾选“记住我的选择”后选择「退出 cli server」：`desktop-prefs.json` 写入 `closeAction:"quit"`，Electron 进程退出、内嵌引擎进程退出、8849 端口释放。强制托盘偏好 `tray` 时关闭直接隐藏不再弹框；`CDP Browser.close` 退出同样回收引擎 |
| v0.2.2·安装向导 | 最终 Setup.exe 的文件版本/产品版本均为 0.2.2，启动后出现真实中文 NSIS 向导（`cli server 安装`，截图 `images/desktop-installer-welcome.png`）：首页「为哪位用户安装该应用？」默认选中「仅为我安装 (<当前用户>)」；下一步到「选定安装位置」，默认目标 `%LOCALAPPDATA%\Programs\cli-server-desktop`、所需空间 562.1 MB；点击「安装」进入带进度条的「正在安装」页。本自动化终端运行在受限令牌下，向默认 LocalAppData 安装目录写入时无法完成，因此最终完整安装用同一 Setup.exe 的 `/S /D=<隔离目录>`（TEMP/TMP 指向可写工作区）验证 |
| v0.2.2·安装与数据持久化 | 最终安装包静默安装到隔离目录 `desktop/build/installed-final`：退出码 0，约 51 秒；产物 6638 个文件、561.2 MB，含入口启动器、真实运行时、内嵌 broker、`resources\app.asar`（425,265 字节，SHA256 与便携版一致）、`resources\install-mode.json`（`mode:"installed", version:"0.2.2"`）及安装版使用说明。从安装产物的 `cli-server-desktop.exe` 启动（无数据目录覆盖）：实际运行安装目录内的 `cli-server-runtime.exe`，由安装目录内 `resources\broker\runtime\node.exe` 拉起内嵌引擎并自动登录本地 operator。受限令牌下 Roaming/LocalAppData 不可写时按当时的安装版候选顺序落到安装目录的持久 `portable-data`（这是 v0.2.2 的旧回退位置；当前安装版已改为安装目录同级的 `cli-server-desktop-data`，避免卸载/升级时随 `$INSTDIR` 被删除）；通过真实界面切到浅色主题后 `desktop-prefs.json` 写入 `theme:"light"`，退出再启动同一安装目录仍为浅色且自动登录；程序化退出后引擎与端口回收 |
| v0.2.2·代码签名与 SmartScreen | 自动流水线给 `cli-server-desktop.exe`、`cli-server-runtime.exe` 与最终 `cli-server-desktop-setup-0.2.2-x64.exe` 签名（自签名发布者 `CN=cli server, O=cli server`，SHA1 `71203D18AE9DC862817A967C0A07AE04B826448D`，DigiCert RFC3161 时间戳至 2037-11-05）；三者 `Get-AuthenticodeSignature` 均为 `Valid / Authenticode`，安装产物的入口与运行时也验证为 `Valid`（内层 `Uninstall cli-server-desktop.exe` 为 `NotSigned`）。把已签名 Setup 复制为全新文件名 `cli-server-signed-test.exe` 后经真实资源管理器选中回车启动：SmartScreen 仍拦截；展开「更多信息」看到「发行者: cli server, cli server」（不再是发布者未知）。结论：本机自签名证书让发布者可验证，但无公共声誉，**不能消除 SmartScreen**；需要公共受信任 CA 签发的正式代码签名证书或受信任分发渠道。测试弹窗均选择「不运行」关闭，未绕过系统安全拦截 |
| v0.2.2·自举安装（TEMP 修复） | 用户实测旧裸 NSIS 包报 `NSIS Error: Error writing temporary file`；新增 `.NET InstallerBootstrapper` 后，以原始会话 `TEMP=%TEMP%`、不设置任何环境变量覆盖，直接启动最终带签名的 Setup.exe `/S`：退出码 0、耗时约 118 秒；启动器自动探测默认 `%LOCALAPPDATA%\Programs\cli-server-desktop` 不可写，改用安装包旁 `release/desktop/v0.2.2/installed/cli-server-desktop`，安装 6638 个文件、约 588 MB（含 `install-mode.json`、签名有效的入口与运行时、修正后的安装版使用说明），自身临时目录已清理。随后启动安装产物 `installed\cli-server-desktop\cli-server-desktop.exe`：实际 Electron/内嵌 Node broker 进程路径都在该安装目录，title「cli server — 本地引擎」、监听 127.0.0.1:8849、health HTTP 200、`desktop-prefs.json` 持久化在安装目录的 `portable-data`；退出后应用与引擎进程全部回收。受限会话未写 Start Menu/Desktop 快捷方式与 Uninstall 注册项（启动器与内嵌 NSIS 均受同一令牌限制）；普通交互令牌下仍优先默认 LocalAppData，建议首次运行时确认快捷方式与卸载项 |
| v0.2.3 早期同版本构建·当时默认 80% 透明度 | 隔离开发实例首次启动（desktop-prefs.json 没有历史透明度）后主窗口 WS_EX_LAYERED=True，GetLayeredWindowAttributes 返回 alpha=204（204/255≈80%）；设置窗显示默认 80%。编译后的 shared.js 中 DEFAULT_OPACITY=80、取值范围 20–100 |
| v0.2.3·桌面设置即时生效 | 对隔离实例真实窗口发送 Ctrl+,，CDP targets 出现「桌面设置 · cli server」（file:///…/settings.html?theme=dark&version=0.2.3）；初始滑块 80%、工作目录为 `<隔离数据>/workspace`、保存按钮禁用。把滑块调到65%并把目录改为带空格和中文的新绝对路径（…/custom work/终端 数据），点击「保存并应用」：界面显示「已保存并立即生效」、路径规范化为反斜杠绝对路径、目录自动创建；desktop-prefs.json 写入 opacity:65，内嵌 broker 配置写入 workspace.defaultDir 自定义路径，原生 Alpha 变为 165（≈65%）。保存前后内嵌引擎 PID 均为 33864（未重启），通过该引擎创建的新 cmd 会话 params.cwd 直接为自定义路径；8849 端口与既有 AI 连接不断 |
| v0.2.3·持久化/失败原子性/恢复默认 | 保存72%与自定义目录后 Browser.close 正常回收应用与引擎，以同一隔离数据目录重启：原生 Alpha=183（≈72%），设置窗回显72%与自定义目录，重启后新建终端 cwd 仍为自定义目录（201）。再把透明度改为73%、目录改为相对路径 relative/bad 点击保存：显示「保存失败」与可读提示「默认临时工作目录必须是绝对路径…」（无 BAD_REQUEST: 前缀），磁盘仍为72%与原目录、原生窗口不变。把滑块调回80%、目录留空保存：界面显示默认数据目录下 workspace，desktop-prefs.json opacity=80、broker 配置 workspace.defaultDir 为空串，原生 Alpha=204。全程仅操作 desktop/build 下隔离测试实例，你自行安装的本机既有进程未被关闭或改动 |
| v0.2.3·打包核对 | desktop:package / desktop:installer 生成 release/desktop/v0.2.3/：便携目录与 zip、自举 Setup.exe、公钥证书、SHA256SUMS 均已写入；外层 Setup、入口启动器、运行时 Get-AuthenticodeSignature 均为 Valid（仍是自签名，SmartScreen 说明同 v0.2.2）。检查打包后的 app.asar 版本为 0.2.3，包含 dist/preload-settings.js 与 static/settings.html/.css/.js；打包后 broker 的 dist/index.js 包含 workspace.defaultDir 设置实现 |
| v0.2.3·同版本界面修订无登录 | 版本号保持0.2.3（历史记录），重建 Web/暂存 broker 后在隔离真实 Electron 实例检查：自动认证后 `desktop-shell=true`、`authed=true`、`appVisible=true`；登录区 `hidden=true`、计算样式 `display:none`，退出按钮与桌面错误页均不可见；（该历史构建当时仍保留底部状态块；最终 v0.2.4 已隐藏 `#status` 并移除底部设置入口）；localStorage 无 token；无需人工输入即可新建并操作 cmd 终端，整页可见文字无「登录」、可见按钮无「退出」。主界面截图已更新为 `images/desktop-main.png` |
| v0.2.3·同版本界面修订失败回退 | 隔离实例模拟自动进入失败：登录区仍 `display:none`、token 输入不可见，桌面专属错误区可见，仅显示失败原因、「重新连接」「连接管理…」与自动会话说明。普通浏览器不注入桌面桥、不带 `desktop-shell` 类，原 Web 登录/退出逻辑与样式保留；两端类型检查、Web 构建及全量测试通过。重打包仍为0.2.3：Setup/入口/运行时签名 `Valid`，zip6634个文件且随包说明含无登录界面，SHA256SUMS 已刷新。仅操作隔离实例，本机既有安装进程未改动 |
| v0.2.3·同版本合并设置与移除底部入口 | 版本仍为0.2.3。隔离真实 Electron 实例（数据目录 `desktop/build/ua-merge`，引擎监听8850、初始PID20932）自动认证后：`#status` 为 `hidden=true`、计算样式 `display:none`、无 button role/tabindex/文本，页面可见按钮只有本地引擎、添加会话、智能体接入、刷新，底部无任何设置入口。向主窗口发送 `Ctrl+,` 后 target 标题为「设置 · cli server」，页面 `h1` 为「设置」、版本0.2.3、视口744×781。DOM 显示新桌面主题卡片：默认临时工作目录、窗口透明度（当时默认80%，当前默认99%）、「终端与读写」动态分组；字段为默认终端 powershell（下拉）、默认行结束符 cr（下拉）、默认读取等待上限25000（number，min1000、max120000、step1000、单位ms）、默认单次读取上限262144（number，min1024、max4194304、step1024、单位字节）；`workspace.defaultDir` 只在专用卡片出现、不重复生成；初始保存按钮禁用。截图更新为 `docs/images/desktop-main.png`（无左下角）、`docs/images/desktop-preferences.png`、`docs/images/desktop-settings-terminal.png` |
| v0.2.3·同版本合并保存实测 | 在统一窗口一次改动透明度65%、默认工作目录为带空格/中文的不存在路径（…/merged-work space/终端）、默认终端cmd、行结束符lf、读取上限45000、单次上限131072；界面先显示有未保存更改，点击一次「保存并应用」显示「已保存并立即生效」，所有控件回显规范化值与路径，按钮回禁用。磁盘 `desktop-prefs.json` opacity=65，隔离引擎 `config.json`：shell.default=cmd、defaults.lineEnding=lf、defaults.readTimeoutMs=45000、defaults.maxBytes=131072、workspace.defaultDir=自定义路径且目录创建。原生窗口 Alpha=165（≈65%），保存前后引擎 PID仍20932；`GET /api/v1/settings` 返回全部新值，不指定 shell/cwd 的新会话返回 cwd 为自定义目录，进程树出现引擎子进程 cmd.exe（实际使用新默认终端） |
| v0.2.3·同版本合并校验/原子性/恢复/重启 | 客户端校验：透明度改40%、读取上限999点击保存 → 无请求，显示「保存失败」「默认读取等待上限必须在1000–120000之间」，磁盘仍 opacity65、timeout45000，原生 Alpha165。服务端原子性：透明度改40%、timeout46000、maxBytes262144、lineEndingcr、工作目录改为相对路径 `relative/bad`，点击保存 → 整批400，显示「默认临时工作目录必须是绝对路径…」，磁盘仍65%、cmd、lf、45000、131072与原目录，窗口Alpha165、引擎20932仍在。用同一隔离数据目录退出重启：原生 Alpha165，设置窗回显65%、自定义目录、cmd、lf、45000、131072，保存按钮禁用。再在界面恢复默认：透明度100%、目录留空、powershell、cr、25000、262144，一次保存成功；磁盘opacity100、目录空串与其余默认值，原生Alpha255（100%），引擎PID6280未重启 |
| v0.2.3·最终同版本修订·默认窗口透明度90% | 版本仍0.2.3。重建桌面后以全新隔离数据目录 `desktop/build/ua-op90` 启动真实 Electron：无历史透明度时 Windows Alpha=229（229/255≈89.8%，来自 `setOpacity(0.9)`），`desktop-prefs.json` 写入 opacity=90；设置窗当前值90%、滑块值90、范围20–100、默认提示90%，无旧版本透明度80/204残留。仅在该隔离目录将已保存 opacity 改为80再启动：原生 Alpha=204（≈80%），设置窗当前80%、默认提示仍90%，磁盘保存的80不被覆盖，确认只改默认值、不迁移或重写用户显式偏好；你自行安装实例的保存值98仅只读检查未改。桌面端纯函数测试11/11通过；最终打包的 `app.asar` 中 `dist/shared.js` 为 `DEFAULT_OPACITY=90`、设置页回退标签90%，zip中便携说明默认90%，最终 `SHA256SUMS.txt` 与发布说明使用新哈希（历史版本：默认透明度在 v0.2.4 起改为 99%） |
| v0.2.5·Web 与桌面端同步发布、应用名改为 CLI Server | 修复 v0.2.4 安装包早于 Web 改动构建导致界面无变化的问题，并把应用显示名统一为 `CLI Server`（`APP_NAME`、`productName`、窗口/托盘/菜单/关于/启动页与错误页、Web 标题与关于、启动器/安装器程序集与 exe 文件属性；内部包名/exe 名/appId/数据目录/证书主题不变）：新增 `desktop:release` 并依次完成 build → desktop:build → desktop:assemble → desktop:package → desktop:installer → 便携 zip → SHA256SUMS（`--force` 重跑成功）；发布便携目录与 zip 内 `resources/broker/public`、`dist` 与仓库 `public/`、`dist/` 逐文件一致，入口 HTML 引用 `index-Dva2rmC3.js` / `index-8inKuU39.css` 且 bundle 含 `toolNav`、`window-tab`、`ttyhub.sidebar.pinned` 标记，标题与品牌为 `CLI Server`；`app.asar` 内 package.json `version=0.2.5`、`productName="CLI Server"`，`dist/shared.js` `DESKTOP_VERSION="0.2.5"`、`APP_NAME="CLI Server"`；Setup/入口启动器 ProductName 为 `CLI Server`、FileVersion 为 0.2.5.0；Setup 158.5 MiB、便携 zip 212.5 MiB（6635 个文件）；`signtool verify /pa` 验证 Setup、入口启动器与运行时签名均成功（自签名指纹 `71203D18AE9DC862817A967C0A07AE04B826448D`）；根 `npm test` 56 个文件、451 项通过（并发期间一次 worker 抖动后单文件 17/17 与完整重跑 451/451 通过），根/桌面类型检查通过，`desktop:test` 12/12 通过；`SHA256SUMS.txt` 5 项经 `sha256sum -c` 全部 OK |
| v0.1.2·安装后反馈修复、路径注册、实时标题与会话/行高 | 隔离真实 Electron 实例（独立端口 8855–8865 与独立 broker 配置）完成验证：本机引擎页面注册 `connectionsDialog`、侧栏默认固定「连接管理」，点击标题栏连接胶囊在工作区会话卡片内打开连接管理，添加/编辑/测试/删除远程服务与 Esc 返回终端正常；`Ctrl+,` 打开 920×820 设置窗口，PrintWindow 全窗口截图确认左侧导航侧栏（›_ CLI Server 品牌、默认工作目录/窗口外观/终端与读写三个分类、选中态与底部版本）与主界面同风格，CDP 点击分类平滑滚动（scrollTop 234→307→0）并联动高亮；终端 `.xterm-rows > div` 计算行高 15px（`lineHeight: 1`）；CDP 发送 `Alt+V` 时 xterm 向 PTY 原样发送 `ESC v`（`\x1bv`，日志 `in` chunk 确认），应用不读取剪贴板图片、不保存本地图片、`preload`/`main` 无剪贴板图片 IPC；旧偏好 `version:1, opacity:90` 启动后写回 `version:2, opacity:99`；创建终端会话写入输出后经 `--quit-request` 优雅退出并同目录重启，会话同 id 恢复为 `running`、ring 回放含旧输出、续写 seq 连续且 `/log` 无重号、上次打开的标签自动恢复；`--open-path` 启动带空格目录自动创建 cwd=该目录、name=目录名的终端并打开标签；second-instance 转发文件路径（Electron 重排 argv，使用 `requestSingleInstanceLock({openPaths})` additionalData）创建 cwd=父目录、name=文件名的终端并切到新标签；向会话输出 OSC 0/2 标题后 `.term-title` 为 `终端 <id> · 我的终端 · Claude Live Title`、侧栏行为 `我的终端 · Claude Live Title`、原生窗口标题为 `CLI Server — 本地引擎 — 我的终端 · Claude Live Title`，命令结束回到 cmd 标题。根 `vitest run` 57 文件 452 项通过（含新增 `test/session-restore.test.ts`），`desktop:test` 15/15 通过，根/桌面类型检查与版本一致性通过。v0.1.2 发布构建：对外发布版本 `0.1.2`（内部小版本号 `versionSuffix: 2`，内部构建版本 `0.1.2.2`，发布去除小版本号），`desktop:release` 生成 setup 158.5 MiB、便携 zip 212.6 MiB，入口 HTML 引用 `index-hRnW2kY7.js` / `index-DNUE8tVz.css`，bundle 含 `connectionsDialog`、`setWindowTitle`、`onTitleChange`、`lineHeight:1`、`MCP 连接 · ` 且无 `0.1.1.1`，CSS 含 `session-output-blink`，`app.asar` 内 `version=0.1.2`、`versionSuffix=2`、`DESKTOP_VERSION="0.1.2"`、`PREFS_SCHEMA_VERSION=2`、`migrateLegacyOpacity`、`buildExplorerContextMenuEntries`、`desktop:set-title`、`desktop:open-path`；CLI 与内嵌 broker `--version` 输出 `0.1.2`；启动器、运行时与 Setup FileVersion/ProductVersion 均为 `0.1.2`；签名成功并写入 `SHA256SUMS.txt`。隔离浏览器端到端验证：MCP 窗口不常驻侧栏/「更多」，会话甲/乙分别打开显示 `MCP 连接 · 会话甲` / `MCP 连接 · 会话乙`，关闭后临时项收起（4/4）；会话输出时对应会话行状态点 `animationName=session-output-blink`、其他行不闪，停止输出约 0.6 秒后恢复，`prefers-reduced-motion: reduce` 下压缩为 0.001s 单次（4/4）。资源管理器右键菜单注册项格式与 `reg.exe` 添加/查询/删除已用相同命令手动验证；自动化会话中 `--no-sandbox` 启动的 Electron 主进程为 Low 完整性（HKCU 写入被拒，正常安装版主进程实测为 Medium/8192），故打包版启动时自动写 HKCU 与 NSIS 安装/卸载写删注册表需在普通交互桌面以正常启动方式复测 |

未在本轮自动化中覆盖、需在普通交互桌面令牌下最终手测的项目：真实串口设备收发、物理多显示器热插拔、非 Windows 平台打包（这些能力复用 CLI Server 原有适配器与 Electron 标准行为）；以及安装到默认 `%LOCALAPPDATA%\Programs\cli-server-desktop` 后桌面/开始菜单快捷方式、Windows「已安装的应用」条目与交互式卸载流程。本自动化终端令牌无法写这些受限位置，已验证向导真实页面、显式隔离目录的完整安装/升级所需标记/启动/持久化与最终包哈希；快捷方式、卸载注册和普通用户 AppData 首选写入沿用 electron-builder NSIS 标准模板与既有启动逻辑，未在无限制用户会话中伪造结果。

## 已知限制与排障

- **构建为 Windows x64 安装版/便携目录**：`desktop/scripts/package.mjs` 当前固定 `platform: win32, arch: x64` 并使用 Windows 自带 C# 编译器与 `runtime/node.exe`；安装版还依赖 electron-builder/NSIS（仅 Windows 上验证）。Linux/macOS 可运行 Electron 开发态（入口启动器与自带运行时需另备），未作为本次交付验证范围。
- **自签名不能消除 SmartScreen**：本机没有商业代码签名证书，发布物使用当前用户自签名发布者证书（`cli-server-local-codesign.cer`，指纹 `71203D18AE9DC862817A967C0A07AE04B826448D`）。实测签名有效且发布者显示为 `cli server, cli server`，但 SmartScreen 仍提示无法识别的应用；点击「更多信息 → 仍要运行」可安装。真正消除需公共受信任的 OV/EV 代码签名证书或受信任分发渠道，不能靠改文件名或伪造签名绕过。本机把自签名公钥加入了当前用户 Root/TrustedPublisher 以验证签名链；这对其他用户/电脑无效且有本机信任风险，不需要时可按发布说明中的指纹命令移除。内层卸载器未签名。
- **不内置 TLS 终止/OAuth**：远程连接沿用 CLI Server 服务端本身的安全模型（明文 HTTP + token，适合可信局域网）。自签 HTTPS 证书不在桌面端绕过，会提示使用受信任证书或局域网 http 地址。
- **远程 token 依赖当前系统用户的安全存储**：换 Windows 账户/重置密钥后旧密文无法解密，编辑该连接重新填写即可。
- **单主窗口 + 一个托盘图标**：尚未实现多主窗口、多账号并存、开机自启、自动更新或崩溃后自动重启托盘进程；需要跨重启长期运行的 broker 时，仍可用 `serve`/Windows 服务启动，桌面端会探测并复用它。桌面端退出后由它启动的内嵌引擎会停止。
- **引擎端口不是固定值**：优先上次端口与配置端口，占用时顺延。桌面端记住实际端口；外部 MCP/HTTP 模板如果写死端口，请以「连接管理」窗口或「关于」分区显示的地址为准。
- **错误页「打开日志文件夹」** 调起系统文件管理器；远程桌面环境没有默认资源管理器时可能失败，日志实际路径已在关于/数据目录说明中给出。
- **日志是排障用途**：引擎 stdout 可能包含第三方库的告警（例如用户显式给 PowerShell 传自定义参数时的 PSReadLine 告警、ConPTY 辅助进程退出信息），不等于桌面端或 broker 崩溃；内嵌引擎状态以设置窗口的「关于」分区或连接管理窗口与 `/api/v1/health` 为准。

## 开发调试环境变量

仅用于开发/自动化验收，普通用户不需要设置：

| 变量 | 作用 |
| --- | --- |
| `CLI_SERVER_DESKTOP_USER_DATA` | 重定向桌面端数据/日志/Chromium 配置目录（隔离测试；默认模式下内嵌引擎仍读取 `~/.ttyhub/config.json`，完整隔离内嵌引擎配置与 data 目录需同时设置 `CLI_SERVER_DESKTOP_BROKER_CONFIG`） |
| `CLI_SERVER_DESKTOP_BROKER_CONFIG` | 传给内嵌引擎 `-c` 的配置文件路径；测试时用独立 token 与 `dataDir` |
| `CLI_SERVER_DESKTOP_BROKER_ROOT` | 覆盖内嵌 broker 根目录（开发态指向暂存目录或自建 bundle） |
| `CLI_SERVER_DESKTOP_NODE` | 指定运行 broker 的 Node 可执行文件（未用自带运行时时） |
| `CLI_SERVER_DESKTOP_DEBUG_PORT` | 给 Electron 打开 `--remote-debugging-port`，本次验收用 CDP 读取 DOM/截图与自动化操作；正常启动不开启 |
| `CLI_SERVER_DESKTOP_SKIP_CONTEXT_MENU` | 设为 `1` 时打包版启动不写入资源管理器右键菜单（HKCU）；普通用户不需要设置 |
| `CLI_SERVER_DESKTOP_SPLASH_MIN_MS` | 启动页最短展示毫秒数（默认 500） |

相关文档：[AI 与 MCP 接入](mcp.md) · [HTTP 与 WebSocket API](http-api.md) · [配置、数据与限制](configuration.md) · [开发指南](development.md)
