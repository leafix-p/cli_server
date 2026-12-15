# 排错

> [文档索引](README.md) · [项目简介](../README.md) · [配置、数据与限制](configuration.md)

先跑两条自检命令确认服务与设备状态：

```bash
node dist/index.js doctor     # 本机串口（vid/pid）、服务健康、当前会话、配置路径
node dist/index.js ports      # broker 主机串口及占用会话
node dist/index.js ls         # 当前会话列表（含状态）
```

## 串口相关

### 串口打不开：`PORT_BUSY`（409）

含义是串口被占用、无权限或其它打开失败。按顺序排查：

1. 确认不是 cli server 自己占着：`node dist/index.js ls` / `ports`，看有没有同一 `path` 的会话。已有会话可以直接复用：`open <port>`、创建时 `?reuse=true`（网页添加串口会自动复用），或先删掉旧会话（网页 `×`、`rm <id>`、`DELETE`）。
2. 关掉 SecureCRT / PuTTY / QSerial 等其它占用该口的程序。Windows 无法可靠查出具体占用进程，只能逐个关闭候选程序。
3. Linux 下检查当前用户是否有串口读写权限（如是否在 `dialout` 组）；无权限的 `EACCES` 也会被归为 `PORT_BUSY`，细节看错误的 `detail.cause`。
4. 如果是串口会话自动重连失败或重配失败，确认设备已经重新插好、参数正确后，用网页「会话设置」再次保存、HTTP `PATCH` 或手动 `POST /reconnect` 重试。

### 串口打不开：`PORT_NOT_FOUND`（404）

设备节点不存在：端口名写错、USB 转串口没插好或驱动没装。用 `ports` / `doctor` 对照实际枚举到的设备名；Linux 下确认 `/dev/ttyUSB*`、`/dev/ttyACM*` 是否存在。

### 提示 `SESSION_EXISTS`（409）

这个串口已被另一个会话持有，错误详情里有 `existingId`；或者你在会话设置里把串口改成了别的会话正占用的端口。复用已有会话、关闭占用者，或换一个空闲端口。

### 板子/设备没有输出

- **波特率不对最常见**：先确认板子的调试波特率。改波特率用网页「会话设置」、PATCH 会话，或关闭后按正确波特率重建；重配会重开串口，日志继续写入同一会话。
- **串口参数**：网页只发 8N1、无流控；设备要求其它数据位/校验/停止位/硬件流控时，用 HTTP `POST /sessions` 显式传 `dataBits` / `stopBits` / `parity` / `rtscts`，其余参数保持默认的串口可能收不到数据。
- **试探是否还在响应**：`node dist/index.js send <id> "" --wait-prompt` 发一个空行，看是否返回提示符。注意 `prompt` 检测对串口不可靠，串口更建议看默认静默等待返回的数据，或用 `pattern` 匹配已知输出。
- **查看是否有写入与系统事件**：用 `GET /sessions/:id/log`（包含 `out` / `in` / `sys`）；`sys` 事件可以告诉你串口是否经历过 `disconnected` / `reconnecting` / `connected`。网页终端和网页「导出日志」只呈现 `out` 方向，看不到 `sys` / `in`。
- **是否打开了错的端口**：`ls --json` 或 `GET /sessions/:id` 检查 `params.path`、`params.baudRate`。

### 中文乱码

当前会话输出**固定按 UTF-8 解码**：`defaults.encoding` 配置项、创建请求里的 `encoding` 字段尚未接通到会话（`StreamingDecoder` 虽已实现 GBK/binary，但未接入）。如果设备输出的是 GBK 等编码，网页/读取得到的中文可能显示为替换字符，原始字节仍完整保存在 journal 的 base64 `data` 中。

- 优先把设备/终端侧输出切到 UTF-8。
- 无法切换时，可以停服后或直接读取 `<dataDir>/sessions/<id>/journal.jsonl`，把每行 `data` 从 base64 还原成原始字节后按 GBK 解码做离线分析。这是临时办法，不是在线实时转码。
- 不要把旧文档里“HTTP 创建传 `encoding:"gbk"`”当成本版本可用的办法。

### 终端预设解析不对（如 `bash` 进了 WSL）

Windows 上 `bash` 预设优先找 Git 安装目录下的 Git Bash，找不到才回退 PATH 里的 `bash.exe`（可能是 `System32` 的 WSL）。用 `node dist/index.js shells` 看实际解析到的路径；需要精确指定时直接传可执行文件绝对路径（例如 `create shell --shell "<Git 安装目录>/bin/bash.exe"` 或 HTTP 的 `"shell"` 字段）。`pwsh` 未安装时也会显示不可用，可用 `powershell`（5.1）或 `cmd`。

## 服务与启动

### 启动提示「已有 cli server 实例监听 <port>」

`serve` 启动时探测 `http://127.0.0.1:<port>/api/v1/health`，发现已有 cli server 就退出，避免误启动第二份。换端口：`node dist/index.js serve --port 8849`；或停掉旧实例。Windows 一键脚本 `run.cmd` 遇到已有实例会询问停止/保留，`-Status` 只查看，`-Stop` 停止。

### 端口被其他程序占用

`serve` 只识别 cli server 实例；若端口被别的程序占用，Fastify 监听会失败（`EADDRINUSE` 一类错误）。换一个空闲端口即可。`run.cmd` 在未指定 `-Port` 时会从配置端口起自动向后找空闲端口并把新端口写回 `config.json`；手工指定 `-Port` 时不顺延。

### 打开 `http://<IP>:8848` 没有网页 / 404

- 服务只能从**启动时当前目录**下的 `public/` 提供网页。请先在项目根目录执行 `npm run build`，并在项目根目录启动（`cd` 到仓库根再运行 `node dist/index.js serve`；`run.cmd` 已自动切目录）。
- 确认浏览器访问的是正确的主机 IP 与端口；`--bind 127.0.0.1` 时只有本机能访问，局域网访问需要绑定 `0.0.0.0` 或对应网卡地址。
- 防火墙可能拦了入站端口。

### 重启后会话不见了

符合当前设计：会话只在内存中，`serve --restore` 尚未实现，重启后会话不恢复、`seq` 从 1 重新计数。需要重新创建串口/终端会话。磁盘 journal 仍在，`GET /sessions/:id/log` 可按原会话 id 查历史（`/export` 只对当前进程里仍存在的会话有效）。`run.cmd -Restart` 也会重启服务并断开全部会话，操作前会提示会断开几个会话。

### 停止与强制退出

前台 `serve` 用 Ctrl+C 停止；后台或 MCP 拉起的用 `run.cmd -Stop`，或按端口找 PID 结束（见 [安装与启动](getting-started.md#停止服务)）。强制杀进程时串口句柄由系统回收；终端子进程可能不会立即结束，极端情况下需要手工清理残留的 shell 进程。需要保留最新日志时优先用正常关闭/删除会话。

## 鉴权：401 / 403

### 401 `UNAUTHORIZED`

- token 缺失、拼错，或与服务启动时加载的 token 不一致。
- 刚用 `token rotate` 轮换过：**重启 serve** 才生效，重启前新 token 不被认可；重启后旧 token 失效，需要更新客户端/MCP 配置里的 token。
- 用 `--url` 连另一台 broker 时，本机配置的 token 与远端不一致；`mcp` 用 `--token` 指定，其它 CLI 让本机配置或 `TTYHUB_TOKEN_*` 与远端一致。
- 网页上记住的 token 失效时会提示重新输入；重新粘贴当前有效 token。

### 403 `FORBIDDEN`

- `viewer` token 试图写入、删除、重配、重连或访问 `/fs/dirs`：换用 `operator` / `agent`。
- `agent` token 试图删除或关闭 `operator` 创建的会话：agent 只能删除自己创建的。用 operator 角色操作，或让 agent 自己创建会话。
- 用 cookie 手工调接口时没有带 `X-CSRF-Token`、值与 `ttyhub_csrf` cookie 不一致，或 `Origin` 与 `Host` 不同源。用 `Authorization: Bearer <token>` 的 curl 不受此限制；浏览器页面会自动带 CSRF 头。
- MCP 的 `close_session` 返回 `isError` 且信息含 `FORBIDDEN`：多半是默认 agent token 在关 operator 创建的会话。改用网页 operator 登录后生成的配置，或 `mcp --token <operator-token>`。
- 错误信息含 `viewer is read-only`（WebSocket 的 `error` 消息）：当前连接是只读角色，输入被丢弃。

## 网页控制台

### 「实时保存不可用」或点了没反应

浏览器只允许安全上下文（`http://localhost` / `http://127.0.0.1` 或 HTTPS）使用 File System Access API。通过局域网地址 `http://<IP>:8848` 打开时该 API 通常不可用，页面会弹出「实时保存不可用」，点「导出完整日志」即可下载同样的 `out` 输出；或在本机用 `http://127.0.0.1:8848` 打开页面再做实时保存。其它不支持该 API 的浏览器同理。

**导出日志**与**实时保存**的区别：导出是一次性下载服务端 journal 里已有的完整输出；实时保存是持续把历史 + 后续新输出追加到本地文件，直到点「停止保存」或关闭标签/页面。

### 终端不动了 / 不刷新

网页的 WebSocket 断开后不会自动重新订阅。点该标签的「重新连接」：本地终端只重建订阅并回放快照，不重启进程；串口会关闭并重开一次端口。若服务已停止，先重新启动并创建会话。刚在会话设置里改了连接参数时，标签栏会显示「串口配置已更新」/「终端配置已更新」。

### 添加会话看不到串口 / 串口列表没更新

确认 USB 转串口设备已插入、驱动正常；点弹窗里的「重新检测」，弹窗打开期间也会每 2 秒自动刷新。仍看不到就在端口下拉里选择「手动输入其他设备节点…」，输入框出现后填完整设备节点（如 `COM11`，不能只填数字）。Linux 上检查当前用户对设备节点的权限。

### 目录选择器报错 / 看不到某个盘

选择器浏览的是 **broker 主机**的目录，不是打开浏览器的这台电脑的目录。错误提示如「目录不存在」「没有权限访问目录」「路径不是目录」时，可点「重试」或「回到默认目录」；初始目录失败时无法确认，先改用输入框手填或修正输入框里的路径再打开。Windows 上断开或超时的网络盘不会出现在盘符快捷按钮里。`viewer` 不能浏览目录。目录选择器只在你点击「选择当前文件夹」时把路径填进输入框，之后还要点「创建」或「保存」才会生效。

### 选区菜单的粘贴/复制异常

- 点「粘贴」提示读取剪贴板被拒绝、剪贴板为空或不可用：浏览器剪贴板权限或页面来源限制，改用键盘 `Ctrl+V`（只读角色不能粘贴）。终端连接断开时不会粘贴并会提示。
- 复制失败提示无法写入剪贴板：手动选中终端里的文本用系统复制；`Ctrl+C` 在终端里是发给远端的输入，不是复制。
- 「剪切」不会删除终端里的输出，只清除选区；这是有意的设计。

### `attach` 按 Ctrl-C 没退出

在 attach 的 raw 模式下，`Ctrl-C` 是发给远端的中断字节（`0x03`）。要脱离本地终端用 `Ctrl-A` 然后 `d`（会话保留）；要关闭会话用 `Ctrl-A` 然后 `q`（删除会话）。`Ctrl-A` 后的其它字节会被原样发送到会话。

## 会话状态与重配

### 会话状态一直是 `failed` 或 `closed`

- `failed`：串口重配/手动重连失败，或终端重配启动新进程失败。检查设备连接、端口是否被占用、参数与 shell 路径后重试。串口重配失败时服务端已尝试用旧参数恢复原端口，恢复不了才 `failed`。
- `closed`：终端进程已退出。`POST /reconnect`（网页「重新连接」）对本地终端**不会**重启进程；在「会话设置」里重新保存终端配置（可改回同样的 shell/cwd）会重启一个新终端进程，或直接删除后新建会话。
- 串口**意外断开**时适配器会自动重连并记录 `sys` 事件，但列表里的 `state` 未必变成 `failed`/`reconnecting`；判断实际是否恢复可看 `/log` 里有没有 `connected`，或直接读/写试探。手动「重新连接」串口会强制关闭再重开一次。

### 保存会话设置后命令被中断

改终端的 `shell` 或 `cwd` 会重启终端进程，正在跑的命令会被结束；改串口的 `path` 或 `baudRate` 会重开串口。只想改名不会影响连接。用 HTTP PATCH 时也只发送真正要改的字段——只要请求体里出现了 `path`/`baudRate` 或 `shell`/`cwd`，即使值与原来相同也会触发重开/重启。

### 关闭会话失败

网页侧栏显示「关闭失败: …」：`viewer` 无权关闭；`agent` 不能关闭 operator 创建的会话（agent 只能关闭自己创建的会话）；会话可能已被另一个客户端删除（404）。换有权限的角色操作即可。

## MCP 与 AI 接入

### `--ensure-server` 拉不起服务

确保已执行 `npm run build` 生成 `dist/index.js`；保证 `node dist/index.js serve` 能手工启动成功。`--ensure-server` 先探测 `<url>/api/v1/health`，不是 cli server 才在后台 spawn `serve` 并最多等约 5 秒；它使用配置里的端口与 token。自定义端口或跨机场景请先手动启动 broker 并让 `--url` 指向它。端口被占、构建缺失或配置损坏时都会失败，错误为 `无法启动 ttyhub serve，请手动运行`。可以用 `node scripts/mcp-probe.mjs` 做基础探测（需已构建且 broker 在运行）。

### 工具返回 `missing id`

当前 MCP 没有设置默认会话且调用没传 `id`。先 `list_sessions` 拿 id 再显式传；或在启动参数/客户端配置里加 `--session <会话id>`（网页「MCP 连接」弹窗生成的配置已包含）。

### 工具返回 `isError` 文本

MCP 工具出错时返回 `isError: true` 的文本（例如 `ApiError: FORBIDDEN: ...`、`SESSION_EXISTS`、`PORT_BUSY` 等），而不是让服务崩溃。按文本里的错误码对照上文处理。常见原因：token 角色不够、端口已被占用、会话已删除、没有 id、`pattern` 正则非法。

### 读不到预期内容 / 等待太久

- `read_session` 的 `cursor` 默认是 0，会读到内存里还保留的历史；只看新输出请传 `list_sessions` 的 `next` 或上次的 `cursor`。`more: true` 应立即续读；`dropped` 非空表示那段已被 ring 淘汰。
- `write_session` 的 `waitPrompt` 依赖提示符行尾检测，对 PowerShell/cmd/bash 等常见提示符有效、对串口不可靠；识别不到时用 `pattern` 匹配输出里的结束标记，或先用 `write_session` 写入，再用 `read_session` 等静默（默认 800 ms）。
- 一次等待超时（`timedOut: true`）不代表失败：已收到的输出仍在 `chunks` 中，用返回的 `cursor` 续读。
- 返回文本里的 `\u001b[...` 是 ANSI 转义序列（MCP 未暴露 `stripAnsi`）；需要纯文本可改用 HTTP 读/写接口并传 `stripAnsi: true`。

### AI 看到的会话删不掉 / 关不掉

默认 `mcp` 用配置里的 `agent` token，只能删除自己创建的会话。要管理任意会话，用 operator 登录网页后从「MCP 连接」复制配置（未配置权限时里面是 operator token），或显式 `--token <operator-token>`；也可以在弹窗里把该连接的权限手动改为 `operator`（首次修改会换成这条连接专属的 token）。提醒：这也会把 operator 权限交给该 MCP 客户端，注意保管配置。

### 中文输出乱码

同上文[中文乱码](#中文乱码)：会话输出当前固定 UTF-8 解码，`encoding` 未接通。

## 构建与运行

### `npm run build` / `node dist/index.js` 报错

- 确认 Node.js 版本为 24+：`node -v`。
- 先执行 `npm install`；若原生模块（`serialport` / `node-pty`）加载失败，重新安装以获取与当前平台/Node 版本匹配的预编译二进制。
- 报找不到 `dist/index.js` 或网页 404：先 `npm run build`，并从项目根目录启动。
- 运行 `node dist/index.js token` 或轮换 token 后配置行为异常：检查 `~/.ttyhub/config.json` 是否为合法 JSON；损坏的配置会被当作空配置重建并生成新 token。

### 看到 `AttachConsole failed` 堆栈

node-pty 的 ConPTY 辅助进程在非交互/后台会话中可能崩溃并打印该堆栈。这不影响 PTY 主功能，但可能留下未清理的子进程；前台正常运行时一般不出现。可用 `run.cmd -Foreground` 前台运行观察。更多边界见 [已知限制](configuration.md#已知限制)。
