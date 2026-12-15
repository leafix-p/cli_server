# 配置、数据与限制

> [文档索引](README.md) · [项目简介](../README.md) · [安装与启动](getting-started.md) · [排错](troubleshooting.md)

## 配置文件

默认位置：`~/.ttyhub/config.json`（Windows 为用户目录下的 `.ttyhub\config.json`，Linux 为 `$HOME/.ttyhub/config.json`）。首次启动自动生成；`serve -c <path>` 可使用另一份配置，但只作用于该 serve 进程。

服务每次加载配置都会把补全默认值后的结果写回文件，因此：

- 手改配置时保持合法 JSON，建议先备份；**JSON 解析失败会按空配置处理并重写文件，token 会重新随机生成**。
- 部分字段目前只在配置里保留，运行时并未生效；见下方字段表的「现状」列和[已知限制](#已知限制)。

### 字段表

| 字段 | 默认值 | 说明 | 现状 |
| --- | --- | --- | --- |
| `bind` | `"0.0.0.0"` | 监听地址；只本机用改 `"127.0.0.1"` | 生效（`serve --bind` 可覆盖） |
| `port` | `8848` | 监听端口 | 生效（`serve --port` 可覆盖；`run.cmd` 也会读取并可能写回新端口） |
| `dataDir` | `~/.ttyhub/data` | journal 与数据落盘目录 | 生效 |
| `tokens.operator` / `tokens.agent` / `tokens.viewer` | 首次启动随机生成 | 三种角色的 token（base64url） | 生效 |
| `defaults.ringBytes` | `8388608`（8 MB） | 每个会话的内存环形缓冲容量 | 生效 |
| `defaults.readTimeoutMs` | `25000` | `read` / `write` 未显式指定超时时的默认等待上限（ms） | 生效；服务端上限 120000 |
| `defaults.silenceMs` | `800` | 设计为默认静默判定毫秒数 | **未生效**：HTTP 需要在 `until` / `waitFor` 里显式写 `silence`；CLI `read` 与 MCP `read_session` 内置默认 800 ms 是各自的默认值，不读这个字段 |
| `defaults.maxBytes` | `262144`（256 KB） | 单次读取的默认字节上限 | 生效；服务端上限 4 MiB |
| `defaults.writerPolicy` | `"shared"` | 设计为写入策略 | **未生效**：写入始终是 shared 行为 |
| `defaults.lineEnding` | `"cr"` | `mode: "line"` 写入时追加的行结束符，可选 `cr`（`0x0D`）、`crlf`、`lf` | 生效；可在网页「系统设置」修改 |
| `defaults.encoding` | `"utf8"` | 设计为派生文本编码，可选 `utf8` / `gbk` / `binary` | **未接通**：会话输出实际固定按 UTF-8 解码，详见限制表 |
| `limits.maxSessions` | `16` | 同时存在的会话数上限 | 生效；超出返回 `QUOTA_EXCEEDED` |
| `limits.ringBytesTotal` | `268435456`（256 MB） | 所有会话 ring 的内存预算 | 生效；创建时按 `(当前会话数 + 1) × ringBytes` 估算，超出返回 `QUOTA_EXCEEDED` |
| `limits.idleTimeoutMs` | `0` | 设计为空闲会话自动回收 | **未实现**：不会自动回收会话 |
| `serial.reconnect.enabled` | `true` | 设计为串口自动重连开关 | **未接入**：意外断开后的自动重连始终开启，无法用配置关闭（主动关闭的会话除外，见限制表） |
| `serial.reconnect.maxDelayMs` | `5000` | 设计为自动重连最大退避间隔 | **未接入**：实际上限固定 5000 ms |
| `shell.default` | Windows `"powershell"`，其他 `"bash"` | 创建终端会话但未指定 `shell` 时的默认预设 | 生效；可在网页「系统设置」修改 |

网页「系统设置」（点击左下角已登录身份区，窄屏为页头身份区）由 `operator` 修改的技术设置会立即写回当前 `serve` 使用的配置文件并生效：默认终端 `shell.default`、默认行结束符 `defaults.lineEnding`、默认读取等待上限 `defaults.readTimeoutMs`、默认单次读取上限 `defaults.maxBytes`。`agent` / `viewer` 只能只读查看；不带 `-c` 时默认写入 `~/.ttyhub/config.json`。测试或嵌入式 `buildApp` 不传 `configFile` 时设置只保存在内存。

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `TTYHUB_TOKEN_OPERATOR` | 加载配置时覆盖 `tokens.operator` |
| `TTYHUB_TOKEN_AGENT` | 覆盖 `tokens.agent` |
| `TTYHUB_TOKEN_VIEWER` | 覆盖 `tokens.viewer` |

环境变量优先级高于配置文件；被覆盖后的值也会随配置加载写回配置文件。若用环境变量注入 token，应以环境变量为准。

## token 与权限

```bash
node dist/index.js token                    # 查看三个 token
node dist/index.js token rotate [角色]      # 轮换，角色省略为 operator；写回配置文件
```

- 轮换后必须**重启 serve** 才生效（服务启动时读取 token 到内存；重启前旧 token 仍有效、新 token 无效）。
- 不同入口默认使用的角色：CLI 的 `send` 用 agent token，其余面向 broker 的 CLI 命令用 operator token；`mcp` 默认用 agent token（`--token` 可覆盖）；网页登录用你粘贴的那个 token。网页「MCP 连接」弹窗未配置连接权限时按当前登录角色生成配置；`operator` 手动配置该连接的权限后改为使用该会话的独立连接 token（角色可随时修改并立即生效，会话删除或服务重启后失效）。详见 [AI 与 MCP 接入](mcp.md#每条-mcp-连接的权限)。
- `operator` / `agent` / `viewer` 的能力见 [安装与启动](getting-started.md#三种-token) 与 [HTTP API 的权限矩阵](http-api.md#鉴权与权限)。
- 浏览器勾选「记住 token」后，token 以明文存在该浏览器 localStorage，同时 cookie 有效期 30 天；公用电脑不要勾选。

## 数据落盘

| 内容 | 位置 | 说明 |
| --- | --- | --- |
| 配置与 token | `~/.ttyhub/config.json` | 见上 |
| 每个会话的 journal | `<dataDir>/sessions/<sessionId>/journal.jsonl` | 每行一个 JSON：`seq`、`ts`、`dir`、`source`、`data`（原始字节的 base64）。`out` / `in` / `sys` 全部方向都会记录 |
| 一键脚本状态 | `<项目目录>/.ttyhub/run-state.json` | 仅 `run.cmd` 后台启动时写：pid、port、bind、startedAt、log、errLog |
| 一键脚本日志 | `<项目目录>/.ttyhub/logs/serve-<port>-<时间戳>.log` 与 `.err.log` | 仅 `run.cmd` 后台启动时写 |
| 默认终端工作目录 | `<项目根>/tmp_cli` | 未选择工作目录时自动创建并作为本地终端（及目录选择器缺省入口）的运行临时路径，已在 `.gitignore` 忽略 |

- **journal 写入方式**：会话每产生一个 chunk 就追加到内存缓冲；缓冲达到 64 KB 立即落盘，否则最多等 50 ms 定时落盘。查询历史、导出和删除会话前都会先 flush。
- **保留策略**：journal 只增不减，没有自动轮转、大小上限或过期清理；会话被 `DELETE` / `rm` 后文件仍留在磁盘（`GET /log` 仍可查这段历史）。长期运行请关注 `dataDir` 所在磁盘的占用，必要时停服后手工归档或删除旧会话目录。
- **跨重启**：journal 在磁盘上，`GET /sessions/:id/log` 直接读文件，重启后仍可查询历史输出；原始字节在 base64 `data` 里，可离线按需要的编码解码。会话本身（内存对象、ring、串口/PTY 连接）不持久化，重启后需要重新创建会话，`seq` 从 1 重新开始。
- **会话元数据**：会话列表只存在内存中；`serve --restore` 目前接受参数但不恢复任何内容，也不会自动写入 `sessions.json`。
- 页面的主题、记住的 token、上次会话类型/串口/波特率/终端预设存在浏览器 localStorage，不在服务端；系统设置则保存在服务端配置文件中。

## 安全提示

- **默认监听 `0.0.0.0`**，且使用明文 HTTP/WebSocket（没有内置 TLS）。不要在不可信网络或公网直接暴露端口；只在本机使用请 `--bind 127.0.0.1`。
- **token 即全部权限**：`operator` 和 `agent` 都能读写任意会话，也都能调用 `GET /fs/dirs` 枚举 broker 主机的目录结构。`viewer` 只读。token 以明文存在 `config.json`、启动日志和网页弹窗里；请按凭据保护。
- 网页「复制本地配置」「复制局域网配置」与 `GET /sessions/:id/mcp` 返回的 MCP 配置**带真实 token**（未配置权限时是登录角色的静态 token，配置后是该会话的独立连接 token）；不要提交进仓库、贴到公开渠道或放进共享文档。为 MCP 连接配置权限时，只有 `operator` 能修改；把连接降为 `viewer` 会立即收回其写/删能力，会话删除后该连接 token 失效。
- 默认无 CORS 放行；Cookie 为 `SameSite=Strict` + 写请求 CSRF/同源校验。跨站页面不应能借用你的登录态。
- 会话日志可能包含设备输出中的敏感信息；`dataDir` 的访问权限跟随操作系统文件权限，归档和分享日志前请先检查内容。
- 控制台轮换 token 后记得重启 serve，使旧 token 立即失效。

## 已知限制

cli server 目前是一个本地/可信局域网工具，下面这些地方设计稿与实现有差距或本身是边界，使用前请知悉：

| 项 | 现状 |
| --- | --- |
| `writerPolicy`（shared / exclusive-lease / human-only） | 可通过 PATCH 写入会话 `params` 记录，但不会改变写入行为，始终是 shared；配置里的 `defaults.writerPolicy` 与租约管理（`LEASE_HELD`）未接入写链路。写入仅按会话串行锁排队，不拒绝并发客户端 |
| `stripEcho` | 请求字段/类型预留，未实现；存在回显时 AI 仍会看到自己写入内容的回显 |
| `serve --restore` | 参数被接受但未实现；重启后会话不恢复、`seq` 从 1 重新计数 |
| `idleTimeoutMs` | 配置存在但未实现自动回收，会话需要手动 `rm` / `DELETE` |
| 输出编码（UTF-8 / GBK / binary） | 解码器本身支持流式 UTF-8、GBK、binary 与二进制启发式标记，但**未接到会话**：`Session` 创建时固定使用 UTF-8，`defaults.encoding`、创建请求里的 `encoding` 都不会改变解码结果。GBK 等非 UTF-8 设备的中文输出会显示乱码；原始字节仍完整保存在 journal 的 base64 `data` 里，可离线按实际编码解码 |
| `defaults.silenceMs` | 该配置项不参与运行时判定；HTTP 的 `read` / `write` 需要自己传 `until.silence` / `waitFor.silence` |
| `serial.reconnect.enabled` / `maxDelayMs` | 配置项未接入适配器；串口自动重连始终开启，固定从 200 ms 开始指数退避、上限 5000 ms，暂时无法通过配置关闭或调整 |
| 串口自动重连与会话状态 | 意外断开/错误时串口适配器自动按退避重连，并记录 `sys` 事件（`disconnected` → `reconnecting` → `connected`）；但会话列表的 `state` 不会随之变成 `reconnecting`/`failed`。手动 `reconnect` 或串口重配过程才会置 `reconnecting`，失败置 `failed` |
| 串口 `prompt: true` | 提示符检测只匹配常见行尾（PowerShell、盘符路径、行尾 `$ # >`），对串口不可靠；串口会话请用 `silence` 或 `pattern` |
| ring 容量 | 默认每会话 8 MB，115200 8N1 下约 12 分钟输出；超出后最早的 chunk 被淘汰，读取返回 `dropped`（journal 仍保留）；ring 至少保留最新的一个 chunk；broker 重启后 ring 清空 |
| 历史日志查询与导出 | `/log` 与 `/export` 都把 journal 原始字节按 UTF-8 直接解码；`/export` 只输出 `out` 方向，`in`/`sys` 只在 `/log` 与磁盘 journal 中。GBK 等场景需离线按原编码处理 base64 数据 |
| MCP 暴露的参数 | `create_session` 未暴露串口 `dataBits` / `stopBits` / `parity` / `rtscts` / `encoding`，`read_session` / `write_session` 未暴露 `stripAnsi`，`write_session` 未暴露静默等待；需要时改用 HTTP |
| MCP 连接权限与局域网配置 | 每个会话的 MCP 连接专属 token 与手动配置的权限只保存在当前服务进程内存中，服务重启即失效，需要时在网页弹窗重新配置。局域网配置与本地配置只有 `--url` 不同，`command` / 入口脚本路径仍是 broker 本机的 Node 与项目路径；复制到其他机器使用时需保证目标机器有相同安装路径或自行调整。仅监听回环地址时无法生成局域网配置 |
| 网页串口面板 | 固定 8N1、无流控，只提交 `kind`/`path`/`baudRate`/`name`；需要其他串口参数用 HTTP 创建（CLI 也未暴露） |
| 网页自定义终端 | 终端下拉只列服务端预设，不能填自定义可执行路径或启动参数；可用 HTTP `POST /sessions` 的 `shell` / `args` |
| `bash` 预设 | Windows 上优先 Git 安装目录下的 Git Bash；找不到时回退 PATH 中的 `bash.exe`（可能是 System32 的 WSL）。可用 `shells` 查看实际解析到的路径，或直接传可执行文件绝对路径 |
| 网页 WebSocket 断线 | 页面不会自动重新订阅；断开后需点「重新连接」。手动重连串口会重开一次端口；本地终端只重建订阅、不重启进程 |
| 实时保存 | 仅支持 File System Access API 的浏览器、且页面来源为 localhost 或 HTTPS 时可用；局域网 `http://<IP>:8848` 打开时会提示「实时保存不可用」，请改用「导出日志」 |
| ConPTY 辅助进程 | node-pty 的 ConPTY 辅助进程在非交互会话中可能崩溃并打印 `AttachConsole failed` 堆栈；不影响 PTY 主功能，但可能留下未清理的子进程。前台正常运行时一般不出现 |
| 日志清理 | journal 无自动轮转/清理，见[数据落盘](#数据落盘) |
| TLS | 不内置；明文 HTTP/WebSocket 只适合本机或可信局域网，不要直接暴露到不可信网络 |

更完整的“为什么这样工作”见 [架构与核心概念](architecture.md)；报错处理见 [排错](troubleshooting.md)。
