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

1. 确认不是 CLI Server 自己占着：`node dist/index.js ls` / `ports`，看有没有同一 `path` 的会话。已有会话可以直接复用：`open <port>`、创建时 `?reuse=true`（网页添加串口会自动复用），或先删掉旧会话（网页 `×`、`rm <id>`、`DELETE`）。
2. 关掉 SecureCRT / PuTTY / QSerial 等其它占用该口的程序。Windows 无法可靠查出具体占用进程，只能逐个关闭候选程序。
3. Linux 下检查当前用户是否有串口读写权限（如是否在 `dialout` 组）；无权限的 `EACCES` 也会被归为 `PORT_BUSY`，细节看错误的 `detail.cause`。
4. 如果是串口会话自动重连失败或重配失败，确认设备已经重新插好、参数正确后，用网页「会话设置」再次保存、HTTP `PATCH` 或手动 `POST /reconnect` 重试。

### 串口打不开：`PORT_NOT_FOUND`（404）

设备节点不存在：端口名写错、USB 转串口没插好或驱动没装。用 `ports` / `doctor` 对照实际枚举到的设备名；Linux 下确认 `/dev/ttyUSB*`、`/dev/ttyACM*` 是否存在。

### 提示 `SESSION_EXISTS`（409）

这个串口已被另一个会话持有，错误详情里有 `existingId`；或者你在会话设置里把串口改成了别的会话正占用的端口。复用已有会话、关闭占用者，或换一个空闲端口。

### 板子/设备没有输出

- **波特率不对最常见**：先确认板子的调试波特率。改波特率用网页「会话设置」、PATCH 会话，或关闭后按正确波特率重建；重配会重开串口，日志继续写入同一会话。
- **串口参数**：网页、CLI（`--data-bits` / `--stop-bits` / `--parity` / `--rtscts`）、MCP `create_session`/`reconfigure_session` 与 HTTP `POST`/`PATCH /sessions` 均可设置 `dataBits` / `stopBits` / `parity` / `rtscts`；设备要求非 8N1 或硬件流控时请确认参数一致，否则可能收不到数据。已有会话可在网页「会话设置」里修改后保存（会重开串口）。
- **试探是否还在响应**：`node dist/index.js send <id> "" --wait-prompt` 发一个空行，看是否返回提示符。注意 `prompt` 检测对串口不可靠，串口更建议看默认静默等待返回的数据，或用 `pattern` 匹配已知输出。
- **查看是否有写入与系统事件**：用 `GET /sessions/:id/log`（包含 `out` / `in` / `sys`）；`sys` 事件可以告诉你串口是否经历过 `disconnected` / `reconnecting` / `connected`。网页终端和网页「导出日志」只呈现 `out` 方向，看不到 `sys` / `in`。
- **是否打开了错的端口**：`ls --json` 或 `GET /sessions/:id` 检查 `params.path`、`params.baudRate`。

### 中文乱码

会话输出编码由创建请求的 `encoding` 或 `defaults.encoding` 决定，支持 `utf8` / `gbk` / `binary`（例如设备输出 GBK 中文时创建 `{"kind":"serial","path":"COM11","encoding":"gbk"}`）。历史 `/log`、`/export` 仍按 UTF-8 解码 journal 原始字节；GBK 历史需离线按原始字节解码。

- 优先把设备/终端侧输出切到 UTF-8；无法切换时创建会话时指定 `encoding:"gbk"`。
- 历史日志或导出内容乱码时，读取 `<dataDir>/sessions/<id>/journal.jsonl`，把每行 `data` 从 base64 还原成原始字节后按实际编码离线解码。

### 终端预设解析不对（如 `bash` 进了 WSL）

Windows 上 `bash` 预设优先找 Git 安装目录下的 Git Bash，找不到才回退 PATH 里的 `bash.exe`（可能是 `System32` 的 WSL）。用 `node dist/index.js shells` 看实际解析到的路径；需要精确指定时直接传可执行文件绝对路径（例如 `create shell --shell "<Git 安装目录>/bin/bash.exe"` 或 HTTP 的 `"shell"` 字段）。`pwsh` 未安装时也会显示不可用，可用 `powershell`（5.1）或 `cmd`。

## 服务与启动

### 启动提示「已有 CLI Server 实例监听 <port>」

`serve` 启动时探测 `http://127.0.0.1:<port>/api/v1/health`，发现已有 CLI Server 就退出，避免误启动第二份。换端口：`node dist/index.js serve --port 8849`；或停掉旧实例。Windows 一键脚本 `run.cmd` 遇到已有实例会询问停止/保留，`-Status` 只查看，`-Stop` 停止。

### 端口被其他程序占用

`serve` 只识别 CLI Server 实例；若端口被别的程序占用，Fastify 监听会失败（`EADDRINUSE` 一类错误）。换一个空闲端口即可。`run.cmd` 在未指定 `-Port` 时会从配置端口起自动向后找空闲端口并把新端口写回 `config.json`；手工指定 `-Port` 时不顺延。

### 打开 `http://<IP>:8848` 没有网页 / 404

- 服务只能从**启动时当前目录**下的 `public/` 提供网页。请先在项目根目录执行 `npm run build`，并在项目根目录启动（`cd` 到仓库根再运行 `node dist/index.js serve`；`run.cmd` 已自动切目录）。
- 确认浏览器访问的是正确的主机 IP 与端口；`--bind 127.0.0.1` 时只有本机能访问，局域网访问需要绑定 `0.0.0.0` 或对应网卡地址。
- 防火墙可能拦了入站端口。

### 重启后会话不见了

符合未启用恢复时的设计：不带 `--restore` 的 `serve` 重启后会话不恢复、`seq` 从 1 重新计数，需要重新创建串口/终端会话。需要跨重启保留会话时使用 `serve --restore`：仍活跃的会话会复用原 id 与参数恢复（本地终端启动新的 PTY、串口重新打开，最近历史回放并续接 `seq`），已自然退出或删除的会话不会恢复；桌面端内嵌引擎默认启用该参数，关闭应用后重开会自动恢复会话，并重新打开上次的终端标签。无论是否恢复，磁盘 journal 仍在，`GET /sessions/:id/log` 可按原会话 id 查历史（`/export` 只对当前进程里仍存在的会话有效）。`run.cmd -Restart` 默认不带 `--restore`，会提示将断开全部会话。

### 停止与强制退出

前台 `serve` 用 Ctrl+C 停止；后台或 MCP 拉起的用 `run.cmd -Stop`，或按端口找 PID 结束（见 [安装与启动](getting-started.md#停止服务)）。强制杀进程时串口句柄由系统回收；终端子进程可能不会立即结束，极端情况下需要手工清理残留的 shell 进程。需要保留最新日志时优先用正常关闭/删除会话。

## 鉴权：401 / 403

### 401 `UNAUTHORIZED`

- token 缺失、拼错，或与服务启动时加载的 token 不一致。
- 刚用 `token rotate` 轮换过：**重启 serve** 才生效，重启前新 token 不被认可；重启后旧 token 失效，需要更新客户端/MCP 配置里的 token。
- 用 `--url` 连另一台 broker 时，本机配置的 token 与远端不一致；`mcp` 用 `--token` 指定，其它 CLI 让本机配置或 `TTYHUB_TOKEN_*` 与远端一致。
- 网页上记住的 token 失效时会提示重新输入；重新粘贴当前有效 token。
- 使用的是 `AgentConnection` token 且刚被轮换：旧 token 立即失效（不需要重启），改用创建/轮换响应里保存的新 token；如果新明文丢了，以 operator 在「智能体接入」重新轮换一次。
- `/mcp` 请求带了 cookie 或 query token 但没带 `Authorization: Bearer`：HTTP MCP 只接受 Bearer 头，401 会带 `WWW-Authenticate: Bearer realm="ttyhub"`。`/login` 返回 401 也可能是试图用 `AgentConnection` token 登录——它不能换 cookie。

### 401 `AGENT_REVOKED`

该 `AgentConnection` 已被 DELETE（吊销）：旧 token 与它建立的 HTTP MCP 会话立即失效，记录保留且不能恢复/编辑/轮换。用 operator 在「智能体接入」新建一个连接（注意已吊销记录仍占用原名称，需要换名），或确认是否误操作了「吊销」。

### 403 `FORBIDDEN`

- `viewer` token 试图写入、删除、重配、重连或访问 `/fs/dirs`：换用 `operator` / `agent`。
- `agent` token 试图删除或关闭 `operator` 创建的会话：agent 只能删除自己创建的。用 operator 角色操作，或让 agent 自己创建会话。
- 用 cookie 手工调接口时没有带 `X-CSRF-Token`、值与 `ttyhub_csrf` cookie 不一致，或 `Origin` 与 `Host` 不同源。用 `Authorization: Bearer <token>` 的 curl 不受此限制；浏览器页面会自动带 CSRF 头。
- MCP 的 `close_session` 返回 `isError` 且信息含 `FORBIDDEN`：多半是默认 agent token 在关 operator 创建的会话。改用网页 operator 登录后生成的配置，或 `mcp --token <operator-token>`。
- 错误信息含 `viewer is read-only`（WebSocket 的 `error` 消息）：当前连接是只读角色，输入被丢弃。
- `403 SESSION_OUT_OF_SCOPE`：用的是 `AgentConnection`，目标会话不在它的 scope。`owned` 只能操作自己创建的；`selected` 还需要把会话 id 加入 `sessionIds`；`all` 才可见全部。以 operator 修改该连接的 scope/sessionIds，或换有权限的连接。
- `403 WRITER_POLICY_DENIED`：会话 `writerPolicy="human-only"` 且调用者是 agent 角色（静态 agent、agent 角色的 `AgentConnection`/会话 token）。用 operator 角色写入，或把会话策略改回 `shared`/`exclusive-lease` 后再按租约写。被拒不产生任何字节，不要循环重试。
- 管理连接/查看审计/请求真实 token 模板返回 `FORBIDDEN`：只有实时 `role==="operator"` 的身份可以（静态 operator、operator 登录 cookie、operator 角色 `AgentConnection`）。`agent`/`viewer` 只能只读/占位模板。
- 旧单会话 `/sessions/:id/mcp` 返回 `403 agent connections cannot access session MCP credentials`：`AgentConnection` token 不能读取/配置该旧接口，请用「智能体接入」的模板；旧弹窗只给静态/旧会话 token 用。

## 智能体连接、租约与事件排错

### `409 AGENT_NAME_CONFLICT` / `409 AGENT_INACTIVE`

- 名称 trim 后不区分大小写唯一，且**已吊销的连接仍占名**：换一个名称。前端会先本地预检同名（含已吊销），服务端仍会返回权威 `AGENT_NAME_CONFLICT`。
- `AGENT_INACTIVE`：目标连接已吊销，不能 PATCH 或 rotate-token，也不可恢复；新建连接即可。重复 DELETE 是幂等的 200，不会报此错。

### `429 AGENT_LIMIT_REACHED`

该 `AgentConnection`（含 operator 角色连接）名下仍为 `starting/running/reconnecting` 的自建会话达到 `limits.maxSessions`（默认 8，可在 1–64 内 PATCH 调整）。DELETE 不需要的会话，或等 shell 进程退出/串口会话关闭（`closed/failed` 不再占额）；`POST /sessions?reuse=true` 命中已有可见会话不占新名额。仍受全局最多 16 个会话的 `QUOTA_EXCEEDED` 约束。界面/`GET /agents` 的 `activeSessions` 可看当前占用。

### `423 LEASE_REQUIRED` / `423 LEASE_HELD` / `409 LEASE_NOT_HELD`

- `LEASE_REQUIRED`：会话策略是 `exclusive-lease`，agent 角色当前没有自己的活跃租约。先 `lease_session({action:"claim"})` 或 `POST /sessions/:id/lease/claim`，再写入/信号；长等待期间服务端会每 1 秒自动续租，但请求结束后**不会自动释放**，完成后记得 `release`。
- `LEASE_HELD`：租约被其他 actor 持有（`detail.holder`、`detail.expiresAt`）。等其 `release`/TTL 过期，或由 operator 角色调用 `release {force:true}` 强制释放；非 operator 带 `force:true` 会先得 `403 FORBIDDEN`。同一 `AgentConnection` 的多个 MCP 会话共享 owner（`agent:<id>`），同 owner 的 claim/renew 是延长而不是冲突；不同连接即使同名也会冲突（owner 用 id）。
- `LEASE_NOT_HELD`：`renew` 时自己没有活跃租约（从未 claim、已 release 或已过 TTL）。重新 `claim` 即可；`renew` 不会帮别人或过期租约续命。
- 租约过期是惰性判定、不发事件；`status`/`GET lease` 返回 `lease:null`。被 operator 强制释放后，原持有者正在进行的写入仍会完成，但自动续租不会再复活租约，下一次写入/信号会重新被门禁拒绝直到重新 claim。
- TTL 非法（非 5000–300000 的整数）返回 `400 BAD_REQUEST`；默认 30000 ms。

### 写入了但没等到 / 被策略拒绝 / 看不到事件

- `timedOut:true` 不是失败：已收到的输出在 `chunks`，用返回 `cursor` 续读即可。等待期间租约由服务端续，无需客户端额外心跳；直连 REST/WS 或经 HTTP MCP `/mcp` 的外层请求断开后，等待都会结束并清理续租定时器；需要立刻让出租约仍可由 operator 执行 `release {force:true}` 或等待 TTL 过期。
- 租约被意外长期占用且不确定原 HTTP MCP 调用方是否还活着：用 operator 查询 `GET /sessions/:id/lease`，确认后可 `lease_session({action:"release",force:true})` / `POST .../release {"force":true}` 强制释放。强制释放不会取消已经在途的写入，但之后自动续租不会复活租约。
- 写策略按**实时角色**判定：`AgentConnection` 被改成 `operator` 后立即豁免 `human-only`/`exclusive-lease` 要求，降为 `viewer` 则写入/信号直接 `403 FORBIDDEN`、读写工具可见性由 scope 决定。角色改动不轮换 token。
- `GET /events` 默认 `timeoutMs=0` 立即返回；`wait_events` 默认 `timeoutMs=25000` 会挂起，`timedOut:true, events:[]` 表示期限到没匹配事件。每次用响应 `next` 作为下次 `since`；`since` 省略只看请求后的新事件，`since=0` 才回放当前缓冲。`kinds`/`sessionId` 写错会 400 或过滤为空。
- `dropped:{from,to}` 表示缓冲（1000 条）已淘汰该 id 区间，不是正常现象；长时间离线的消费者应刷新列表并接受旧事件不可恢复。重启后事件 id 从 1 重新开始、旧 `since` 无意义，重新订阅即可。
- 不可见会话的事件不会出现，而且游标 `next` 会推进越过它们；这是按 scope 的正常过滤，不会泄露存在性。

### `/mcp` 连接失败或会话失效

| 现象 | 原因与处理 |
| --- | --- |
| `401` + `WWW-Authenticate` | 未带/带错 Bearer、token 被轮换（`UNAUTHORIZED`）或被吊销（`AGENT_REVOKED`）；只带 cookie/query 也拒绝。换有效 Bearer |
| `400` JSON-RPC `-32000` "Mcp-Session-Id header is required" | 非 `initialize` 的 POST/GET/DELETE 没带初始化返回的 `Mcp-Session-Id`；或 POST 没带 session 头但 body 不是 initialize。按协议先 initialize 并保存响应头 |
| `404` JSON-RPC `-32001` "Session not found" | 会话 id 未知、已 DELETE、broker 重启过、连接被吊销/轮换、或用不同 token（哈希/连接不匹配）访问旧 id。重新 `initialize`，旧会话不会恢复 |
| `406 Not Acceptable` | POST `Accept` 必须同时含 `application/json` 与 `text/event-stream`；GET SSE 的 `Accept` 必须含 `text/event-stream`。用官方 Streamable HTTP 客户端或按规范补头 |
| `202` 空响应体 | JSON-RPC 通知（如 `notifications/initialized`）的正常响应，不是错误 |
| `404` 访问 `/api/v1/mcp` | MCP 端点在根路径 `/mcp`，不在 `/api/v1` 下 |
| 工具返回 `isError:true` | HTTP 仍可能是 200：这是工具层业务错误（REST 的 4xx 被包装成 MCP result），按文本里的 code 查上表；认证/会话层失败才是 HTTP 401/404 等 |
| GET SSE 一直挂着 | 正常：它是协议兼容的独立通知流，broker 不推送 MCP 通知；协作事件请用 `wait_events`。客户端退出/关 broker 前可 DELETE /mcp；broker 关闭时先关闭全部 MCP 流再退出 |
| 客户端在另一台机器连不上 | 确认 broker `--bind` 不是仅 `127.0.0.1`、端口/防火墙可达、模板 URL 的 origin 正确（HTTP 端点 `${origin}/mcp`）；远程机器无需 Node，但需要客户端支持 Streamable HTTP |

### 模板占位符、权限与客户端限制

- 模板里出现 `<YOUR_TTYHUB_TOKEN>` 说明是占位版本：已有连接服务端只存哈希，找不回明文。粘贴前替换为真实 token，或在面板里对该连接「轮换 token」/新建连接后用一次性明文生成真实模板。模板复制后不会自动生效，也不自动修改客户端配置文件。
- 400 常见原因：`target` 不支持（如给 `dsh`/`claude-desktop` 指定 `http`）、`url` 带路径/查询/凭据、`serverName` 非法、`sessionId` 与 HTTP 联用、`includeToken:true` 却没给合法 `token`、未知字段。错误消息不会回显 token。
- `includeToken:true` 非实时 operator 会 403；`AgentConnection` 若角色被降为 agent 后立即失去该权限。模板请求不写审计/日志，不会出现在「审计日志」中；这是设计行为。
- DSH / Claude Desktop 只提供 stdio：远程客户端使用它们时仍需在本机有 Node 与 cli_server 并改模板绝对路径；要免安装改用 Claude Code/Codex/Cursor/通用 HTTP。
- Codex HTTP 模板显示单独的环境变量值（默认打码，可复制 PowerShell/Bash 设置），只把 `bearer_token_env_var = "TTYHUB_TOKEN"` 写进 TOML 是正确的；不要把 token 手动加进 TOML 主串或提交到仓库。

### 审计看不到 / 403 / 找不到某操作

- 审计查询仅实时 operator；页签默认对非 operator 隐藏，直接 `GET /api/v1/audit` 也 403。确认当前 `/whoami` 的 `role`。
- 只有契约覆盖的请求才写普通审计：agents 管理（含 list/get）、会话 create/delete/rename/reconfigure/reconnect/read/write/signal、租约四操作；模板、`/whoami`、`/events` 普通轮询、日志/导出、旧 MCP、设置等不写。MCP 工具调用通过 `x-ttyhub-mcp-tool` 额外记 `mcp.tool_call`（本地缺 id/未知工具未触达 REST 不记）。`/mcp` 外层 initialize/tools/list 不记。
- `audit.jsonl` 默认在配置文件同目录（`~/.ttyhub/audit.jsonl`，`serve -c` 时为该文件同目录）；未传 `configFile`/`auditFile` 的嵌入式 `buildApp` 是纯内存。重启后文件仍在；手动损坏尾行会被跳过，新记录自动从新行开始。当前文件超过 `limits.auditMaxBytes`（默认 10 MiB）时轮转为 `audit.jsonl.1` 并只保留 1 份旧备份；`GET /api/v1/audit` 会同时查询 `.1` 与当前文件。仍建议停服后定期归档。
- 写入内容只记 `dataPreview`（前 200 个 Unicode 码点 + 是否截断）；token/请求头不会出现在审计，`ttyhub_ag_…` 字面量会被替换为 `[REDACTED_TOKEN]`。

## 网页控制台

### 「实时保存不可用」或点了没反应

浏览器只允许安全上下文（`http://localhost` / `http://127.0.0.1` 或 HTTPS）使用 File System Access API。通过局域网地址 `http://<IP>:8848` 打开时该 API 通常不可用，页面会弹出「实时保存不可用」，点「导出完整日志」即可下载同样的 `out` 输出；或在本机用 `http://127.0.0.1:8848` 打开页面再做实时保存。其它不支持该 API 的浏览器同理。

**导出日志**与**实时保存**的区别：导出是一次性下载服务端 journal 里已有的完整输出；实时保存是持续把历史 + 后续新输出追加到本地文件，直到点「停止保存」（关闭会话标签或桌面端正常退出时也会自动收尾提交）。

### 实时保存一段时间后中断

早期版本每约 250 ms 就重新打开一次 File System Access 写入流，每次都会把整个文件复制到临时交换文件再替换目标；日志变大后写入量按平方增长，Windows 上还可能在替换文件时抛出 `InvalidStateError: An operation that depends on state cached in an interface object was made but the state had changed since it was read from disk.`。现在实时保存每个会话只保持一个长期写入流，按文件大小自适应低频滚动提交；遇到该状态错误时会自动丢弃坏流、从上次成功提交的文件重建并重放未提交数据，状态栏短暂显示「保存重试中」而不是立刻中断。

若仍持续失败并显示「保存中断」，通常意味着目标文件被其他程序占用/替换、磁盘空间不足或权限被收回。错误提示会带上原始原因和已提交字节数；已提交到该文件的部分仍在，可用标签栏的「导出日志」重新导出完整输出后另存。浏览器直接关闭整个标签页时，最后一段尚未滚动提交的缓冲可能来不及写入，建议先点「停止保存」；桌面端正常退出会自动等待收尾（最多 5 秒）。

### 终端不动了 / 不刷新

网页的 WebSocket 断开后会自动按 500ms 起、上限 10 秒的指数退避重新订阅，状态栏会显示重连提示；也可点该标签的「重新连接」手动触发。手动重连本地终端只重建订阅并回放快照，不重启进程；串口会关闭并重开一次端口。若服务已停止，先重新启动并创建会话。刚在会话设置里改了连接参数时，标签栏会显示「串口配置已更新」/「终端配置已更新」。

### 添加会话看不到串口 / 串口列表没更新

确认 USB 转串口设备已插入、驱动正常；点弹窗里的「重新检测」，弹窗打开期间也会每 2 秒自动刷新。仍看不到就在端口下拉里选择「手动输入其他设备节点…」，输入框出现后填完整设备节点（如 `COM11`，不能只填数字）。Linux 上检查当前用户对设备节点的权限。

### 目录选择器报错 / 看不到某个盘

选择器浏览的是 **broker 主机**的目录，不是打开浏览器的这台电脑的目录。错误提示如「目录不存在」「没有权限访问目录」「路径不是目录」时，可点「重试」或「回到默认目录」；初始目录失败时无法确认，先改用输入框手填或修正输入框里的路径再打开。Windows 上断开或超时的网络盘不会出现在盘符快捷按钮里。`viewer` 不能浏览目录。目录选择器只在你点击「选择当前文件夹」时把路径填进输入框，之后还要点「创建」或「保存」才会生效。

### 选区菜单的粘贴/复制异常

- 点「粘贴」提示读取剪贴板被拒绝、剪贴板为空或不可用：浏览器剪贴板权限或页面来源限制，改用键盘 `Ctrl+V`（只读角色不能粘贴）。终端连接断开时不会粘贴并会提示。
- 终端里粘贴图片：本应用不读取剪贴板图片、不保存图片到本地，也不会拦截 `Alt+V`。Windows 下 Claude Code 直接按原生快捷键 `Alt+V` 即可粘贴剪贴板图片（xterm 会把 `Alt+V` 映射为 `ESC v` 发给终端程序，由 Claude Code 自己读取系统剪贴板）；其他终端工具请按其提示使用各自的图片粘贴快捷键。
- `Ctrl+V` 与右键「粘贴」是文本粘贴入口，保持换行归一化与 bracketed paste；图片请使用终端程序自身快捷键（如 Claude Code 的 `Alt+V`），应用不读取也不保存剪贴板图片。
- 复制失败提示无法写入剪贴板：手动选中终端里的文本用系统复制；`Ctrl+C` 在终端里是发给远端的输入，不是复制。
- 「剪切」不会删除终端里的输出，只清除选区；这是有意的设计。

### `attach` 按 Ctrl-C 没退出

在 attach 的 raw 模式下，`Ctrl-C` 是发给远端的中断字节（`0x03`）。要脱离本地终端用 `Ctrl-A` 然后 `d`（会话保留）；要关闭会话用 `Ctrl-A` 然后 `q`（删除会话）。`Ctrl-A` 后的其它字节会被原样发送到会话。

## 会话状态与重配

### 会话状态一直是 `failed` 或 `closed`

- `failed`：串口重配/手动重连失败，或终端重配启动新进程失败。检查设备连接、端口是否被占用、参数与 shell 路径后重试。串口重配失败时服务端已尝试用旧参数恢复原端口，恢复不了才 `failed`。
- `closed`：终端进程已退出。`POST /reconnect`（网页「重新连接」）对本地终端**不会**重启进程；在「会话设置」里重新保存终端配置（可改回同样的 shell/cwd）会重启一个新终端进程，或直接删除后新建会话。
- 串口**意外断开**时适配器会按 `serial.reconnect` 配置自动重连，记录 `sys` 事件并更新会话 `state`（重连中 `reconnecting`、成功 `running`、关闭重连时 `failed`）；也可看 `/log` 里有没有 `connected`，或直接读/写试探。手动「重新连接」串口会强制关闭再重开一次。

### 保存会话设置后命令被中断

改终端的 `shell` 或 `cwd` 会重启终端进程，正在跑的命令会被结束；改串口的 `path` 或 `baudRate` 会重开串口。只想改名不会影响连接。用 HTTP PATCH 时也只发送真正要改的字段——只要请求体里出现了 `path`/`baudRate` 或 `shell`/`cwd`，即使值与原来相同也会触发重开/重启。

### 关闭会话失败

网页侧栏显示「关闭失败: …」：`viewer` 无权关闭；`agent` 不能关闭 operator 创建的会话（agent 只能关闭自己创建的会话）；会话可能已被另一个客户端删除（404）。换有权限的角色操作即可。

## MCP 与 AI 接入

### `--ensure-server` 拉不起服务

确保已执行 `npm run build` 生成 `dist/index.js`；保证 `node dist/index.js serve` 能手工启动成功。`--ensure-server` 先探测 `<url>/api/v1/health`，不是 CLI Server 才在后台 spawn `serve` 并最多等约 5 秒；它使用配置里的端口与 token。自定义端口或跨机场景请先手动启动 broker 并让 `--url` 指向它。端口被占、构建缺失或配置损坏时都会失败，错误为 `无法启动 ttyhub serve，请手动运行`。可以用 `node scripts/mcp-probe.mjs` 做基础探测（需已构建且 broker 在运行）。

### 工具返回 `missing id`

当前 MCP 没有设置默认会话且调用没传 `id`。先 `list_sessions` 拿 id 再显式传；或在启动参数/客户端配置里加 `--session <会话id>`（网页「MCP 连接」弹窗生成的配置已包含）。

### 工具返回 `isError` 文本

MCP 工具出错时返回 `isError: true` 的文本（例如 `ApiError: FORBIDDEN: ...`、`SESSION_EXISTS`、`PORT_BUSY` 等），而不是让服务崩溃。按文本里的错误码对照上文处理。常见原因：token 角色不够、端口已被占用、会话已删除、没有 id、`pattern` 正则非法。

### 读不到预期内容 / 等待太久

- `read_session` 的 `cursor` 默认是 0，会读到内存里还保留的历史；只看新输出请传 `list_sessions` 的 `next` 或上次的 `cursor`。`more: true` 应立即续读；`dropped` 非空表示那段已被 ring 淘汰。
- `write_session` 的 `waitPrompt` 依赖提示符行尾检测，对 PowerShell/cmd/bash 等常见提示符有效、对串口不可靠；识别不到时用 `pattern` 匹配输出里的结束标记，或先用 `write_session` 写入，再用 `read_session` 等静默（默认 800 ms）。
- 一次等待超时（`timedOut: true`）不代表失败：已收到的输出仍在 `chunks` 中，用返回的 `cursor` 续读。
- 返回文本里的 `\u001b[...` 是 ANSI 转义序列；`read_session` 可传 `stripAnsi: true` 只清洗返回文本（不改存储/seq）。只想看最近输出用 `tailLines: N`（忽略 cursor/timeout，立即返回 `tail={lines,returnedLines,text,truncated,evicted}` 和用于续读的 `cursor`）；若 `tail.evicted=true` 且 `tail.returnedLines < N` 会带 `dropped` 提示 ring 淘汰导致可能不完整，用 `read_log` 查磁盘历史。

### AI 看到的会话删不掉 / 关不掉

默认 `mcp` 用静态 `agent` token，只能删除 `createdBy:"agent"` 的会话。推荐在网页「智能体接入」给每个 AI 建独立 `AgentConnection`：`role:"agent"` 时只能删该连接自己创建的会话；`scope:"owned"/"selected"` 可能看不到 operator 或其他连接创建的会话（得到 `SESSION_OUT_OF_SCOPE` 或列表里没有），需要时把连接 PATCH 为合适的 scope 或 `role:"operator"`（授予 operator 等于管理员并豁免写策略，谨慎）。旧方式也可以在 operator 登录网页后从「MCP 连接」复制配置或在弹窗把该会话旧连接的权限改为 operator（内存态，重启失效）。提醒：不要把 operator 角色的凭据交给不受信智能体。

### 中文输出乱码

同上文[中文乱码](#中文乱码)：创建会话时用 `encoding` 指定 `utf8` / `gbk` / `binary`；历史 `/log`、`/export` 仍按 UTF-8 解码。

## 构建与运行

### `npm run build` / `node dist/index.js` 报错

- 确认 Node.js 版本为 24+：`node -v`。
- 先执行 `npm install`；若原生模块（`serialport` / `node-pty`）加载失败，重新安装以获取与当前平台/Node 版本匹配的预编译二进制。
- 报找不到 `dist/index.js` 或网页 404：先 `npm run build`，并从项目根目录启动。
- 运行 `node dist/index.js token` 或轮换 token 后配置行为异常：检查 `~/.ttyhub/config.json` 是否为合法 JSON；损坏的配置会被当作空配置重建并生成新 token。

### 看到 `AttachConsole failed` 堆栈

node-pty 的 ConPTY 辅助进程在非交互/后台会话中可能崩溃并打印该堆栈。这不影响 PTY 主功能，但可能留下未清理的子进程；前台正常运行时一般不出现。可用 `run.cmd -Foreground` 前台运行观察。更多边界见 [已知限制](configuration.md#已知限制)。
