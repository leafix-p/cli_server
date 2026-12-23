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
| `dataDir` | `~/.ttyhub/data` | journal 与数据落盘目录；相对路径按 broker 工作目录解析。桌面端内嵌引擎启动前若发现它是相对路径或解析到安装目录内，会自动迁到安装目录外并写回绝对路径（并导入安装升级前备份的旧会话数据） | 生效；可由 `TTYHUB_DATA_DIR` 覆盖 |
| `tokens.operator` / `tokens.agent` / `tokens.viewer` | 首次启动随机生成 | 三种角色的 token（base64url） | 生效 |
| `defaults.ringBytes` | `8388608`（8 MB） | 每个会话的内存环形缓冲容量 | 生效 |
| `defaults.readTimeoutMs` | `25000` | `read` / `write` 未显式指定超时时的默认等待上限（ms） | 生效；服务端上限 120000 |
| `defaults.silenceMs` | `800` | read / write 未给出任何 `until` / `waitFor` 条件时的默认静默判定毫秒数 | 生效；显式传入 `silence`/`pattern`/`bytes`/`idle`/`prompt` 时以请求为准；`0` 表示不自动使用静默条件 |
| `defaults.maxBytes` | `262144`（256 KB） | 单次读取的默认字节上限 | 生效；服务端上限 4 MiB |
| `defaults.writerPolicy` | `"shared"` | 新建会话未在 `params.writerPolicy` 指定时的默认写策略：`shared` / `exclusive-lease` / `human-only` | 生效；会话可用 `PATCH /sessions/:id` 或 `reconfigure_session` 单独覆盖并即时生效（已创建会话的写策略仅 `operator` 可修改）；修改配置文件本身需重启 serve 才加载 |
| `defaults.lineEnding` | `"cr"` | `mode: "line"` 写入时追加的行结束符，可选 `cr`（`0x0D`）、`crlf`、`lf` | 生效；可在网页「系统设置」修改 |
| `defaults.encoding` | `"utf8"` | 创建会话时的默认输出文本编码，可选 `utf8` / `gbk` / `binary` | 生效；`POST /sessions` 可传 `encoding` 覆盖；历史 `/log`、`/export` 仍按 UTF-8 解码原始字节 |
| `limits.maxSessions` | `16` | 全局同时存在的会话数上限 | 生效；超出返回 `QUOTA_EXCEEDED`。另有每个 `AgentConnection` 自己的 `limits.maxSessions`（默认 8，1–64）保存在 `agents.json`，只统计该连接名下 `starting/running/reconnecting` 会话 |
| `limits.ringBytesTotal` | `268435456`（256 MB） | 所有会话 ring 的内存预算 | 生效；创建时按 `(当前会话数 + 1) × ringBytes` 估算，超出返回 `QUOTA_EXCEEDED` |
| `limits.mcpRequestsPerMinute` | `600` | 单个 MCP 凭据每分钟允许的 `/mcp` 请求数 | 生效；超限返回 HTTP 429、`Retry-After: 60` 与 JSON-RPC `Too Many Requests`；`0` 关闭限流 |
| `limits.idleTimeoutMs` | `0` | 会话超过该毫秒数没有任何 `out`/`in`/`sys` 活动时自动关闭并释放资源 | 生效；`0` 表示禁用；自动关闭广播 `session_closed`（`reason:"idle"`）并清理租约/会话专属 token |
| `limits.auditMaxBytes` | `10485760`（10 MiB） | `audit.jsonl` 当前文件大小上限（字节） | 生效；追加前若会超过上限则把当前文件轮转为 `audit.jsonl.1`（只保留 1 份备份）再写新文件，查询/分页会依次读取 `.1` 与当前文件；`0` 关闭轮转 |
| `limits.journalMaxBytes` | `52428800`（50 MiB） | 每个会话 `journal.jsonl` 当前文件大小上限（字节） | 生效；flush 前若会超过上限则把当前文件轮转为 `journal.jsonl.1`（只保留 1 份备份），`/log`、`/export`、恢复与 `readTail` 会依次读取 `.1` 与当前文件；`0` 关闭轮转 |
| `serial.reconnect.enabled` | `true` | 串口意外断开时是否自动重连 | 生效；`false` 时不重连，会话置 `failed`；手动 `reconnect` 仍可用 |
| `serial.reconnect.maxDelayMs` | `5000` | 串口自动重连指数退避的最大间隔（毫秒） | 生效；从 200 ms 起翻倍，受该值限制 |
| `shell.default` | Windows `"powershell"`，其他 `"bash"` | 创建终端会话但未指定 `shell` 时的默认预设 | 生效；可在网页「系统设置」修改 |
| `workspace.defaultDir` | `""` | 新建终端/目录选择器未显式指定工作目录时的默认目录；必须是本机可写的绝对路径，非空时自动创建 | 生效；可在网页「系统设置」或桌面「设置」修改并立即作用于之后新建的会话，已有终端不变；优先于 `TTYHUB_WORKDIR`；留空清除覆盖。若持久化路径之后变得不可用，启动/创建会话/目录浏览会回退到环境变量目录或 `<项目根>/tmp_cli` 并记录告警，配置值保留以便在设置中修正 |

网页「系统设置」（点击左下角已登录身份区，窄屏为页头身份区）由 `operator` 修改的技术设置会立即写回当前 `serve` 使用的配置文件并生效：默认终端 `shell.default`、默认行结束符 `defaults.lineEnding`、默认读取等待上限 `defaults.readTimeoutMs`、默认单次读取上限 `defaults.maxBytes`、默认临时工作目录 `workspace.defaultDir`。`agent` / `viewer` 只能只读查看；不带 `-c` 时默认写入 `~/.ttyhub/config.json`。测试或嵌入式 `buildApp` 不传 `configFile` 时设置只保存在内存。`defaults.writerPolicy` 可在配置文件中修改；当前系统设置弹窗不暴露它，运行期由 `operator` 按会话用 PATCH/`reconfigure_session` 调整。

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `TTYHUB_TOKEN_OPERATOR` | 加载配置时覆盖 `tokens.operator` |
| `TTYHUB_TOKEN_AGENT` | 覆盖 `tokens.agent` |
| `TTYHUB_TOKEN_VIEWER` | 覆盖 `tokens.viewer` |
| `TTYHUB_WORKDIR` | 未显式指定工作目录的终端与目录选择器改用该目录作为默认工作目录，替代 `<项目根>/tmp_cli`；桌面端托管内嵌引擎时把它设为应用数据目录下的 `workspace`。若配置或系统设置里保存了非空 `workspace.defaultDir`，以用户设置为准；清除该设置后回到本环境变量/默认目录 |
| `TTYHUB_DATA_DIR` | 覆盖配置中的 `dataDir`（相对路径按 broker 当前工作目录解析为绝对路径）。桌面端启动内嵌引擎时用它把会话数据固定在安装目录外（旧相对目录/安装目录内数据会先迁到新目录），避免覆盖安装清空 `sessions.json` 与 journal；覆盖值随配置加载写回绝对路径 |

除 `workspace.defaultDir` 外，环境变量优先级高于配置文件；被覆盖后的值也会随配置加载写回配置文件。若用环境变量注入 token，应以环境变量为准。`workspace.defaultDir` 是用户显式保存的设置，优先于 `TTYHUB_WORKDIR`；该值为空时才使用 `TTYHUB_WORKDIR` 或默认目录；`TTYHUB_WORKDIR` 首尾的成对引号会被剥离。桌面端托管内嵌引擎时的数据目录自动迁移与升级备份见[桌面端手册](desktop.md#会话保存与恢复)。

## token、智能体连接与权限

```bash
node dist/index.js token                    # 查看三个 token
node dist/index.js token rotate [角色]      # 轮换，角色省略为 operator；写回配置文件
```

- 轮换后必须**重启 serve** 才生效（服务启动时读取 token 到内存；重启前旧 token 仍有效、新 token 无效）。
- 不同入口默认使用的角色：CLI 的 `send` 用 agent token，其余面向 broker 的 CLI 命令用 operator token；`mcp` 默认用 agent token（`--token` 可覆盖）；网页登录用你粘贴的那个 token。网页「MCP 连接」弹窗未配置连接权限时按当前登录角色生成配置；`operator` 手动配置该连接的权限后改为使用该会话的独立连接 token（角色可随时修改并立即生效，会话删除或服务重启后失效）。详见 [AI 与 MCP 接入](mcp.md) 的凭据与旧弹窗说明、[网页控制台](web-console.md#mcp-连接弹窗)。
- `operator` / `agent` / `viewer` 的能力见 [安装与启动](getting-started.md#静态三角色-token-与智能体连接) 与 [HTTP API 的权限矩阵](http-api.md#鉴权与权限)。
- 浏览器勾选「记住 token」后，token 以明文存在该浏览器 localStorage，同时 cookie 有效期 30 天；公用电脑不要勾选。

### 智能体连接 `AgentConnection`

- 静态三角色 token 继续保留；需要给多个 AI/远程客户端分别发身份时，在网页「智能体接入」或 `/api/v1/agents` 创建连接（仅 operator）。字段：唯一 `name`（trim 后 1–64 字符、不区分大小写，已吊销仍占名）、`client`（`generic` / `dsh` / `claude-desktop` / `claude-code` / `codex` / `cursor`，默认 `generic`）、`role`（`operator` / `agent` / `viewer`，默认 `agent`）、`scope`（`all` / `owned` / `selected`，默认 `owned`）、`sessionIds`（仅 `selected` 非空，≤256）、`limits.maxSessions`（默认 8，1–64）。
- **token**：创建/轮换响应返回一次明文 `ttyhub_ag_` + 43 位 base64url（256 位熵）；服务端只保存 sha256。列表/详情/审计/日志/`agents.json` 不含明文；`tokenHash` 只在 `agents.json`。`lastUsedAt` 在成功认证时更新（不改 `updatedAt`），首次立即持久化，之后同一连接 30 秒内的认证合并写盘。明文不可找回，丢失只能轮换。
- **生效规则**：改角色/范围/配额不轮换 token，下一个请求立即生效（包括已建立的 `/mcp` 会话）；轮换后旧 token 立即失效；吊销后旧 token 得 `401 AGENT_REVOKED` 且该连接的 HTTP MCP 会话立即关闭。吊销记录保留、不可恢复/编辑/轮换；吊销不结束它已创建的会话。
- **角色实时权限**：`viewer` 只读；`agent` 读写 scope 内会话，但 `AgentConnection` 的 agent 只能删自己创建的会话；`operator` 可管理连接、审计、生成含真实 token 的模板，并豁免 `writerPolicy`。静态 `agent` 仍是旧全局权限，严格隔离必须用独立连接。`AgentConnection` token 只接受 `Authorization: Bearer`，不能登录网页 cookie 或连接 WebSocket。
- **范围**：`all` 全部会话；`owned` 只可见自己创建的；`selected` 显式列表 + 自己新建的自动可见。越界 `403 SESSION_OUT_OF_SCOPE`。`/mcp` 与 REST 共用同一身份与 scope；`/events` 只看可见会话的事件。
- **配额**：新建会话前统计自己名下仍为 `starting/running/reconnecting` 的会话，达到 `limits.maxSessions` → `429 AGENT_LIMIT_REACHED`；`closed/failed` 不占额，`reuse=true` 命中不占新额；operator 角色连接同样受限；全局 `limits.maxSessions`（16）与 ring 预算继续约束所有会话。
- 旧「MCP 连接」弹窗的会话专属 token 是内存态旧机制，不是 `AgentConnection`；`AgentConnection` token 不能访问 `/sessions/:id/mcp`。

## 数据落盘

| 内容 | 位置 | 说明 |
| --- | --- | --- |
| 配置与静态 token | `~/.ttyhub/config.json` | 见上；`serve -c <path>` 时为指定文件 |
| 智能体连接 | 与当前配置文件同目录的 `agents.json`（默认 `~/.ttyhub/agents.json`） | `{"version":1,"agents":[...]}`；每条含 `id/name/client/role/scope/sessionIds/limits/tokenHash/createdAt/updatedAt/lastUsedAt/revokedAt`，**只存 token 的 sha256**，无明文。先写同目录临时文件再 rename 原子替换；首次变更时才创建；缺失视为空；损坏/版本不符时启动失败而不覆盖。`AppDeps.agentsFile` 可注入，`null` 纯内存；`buildApp` 未传 `configFile`/`agentsFile` 时纯内存 |
| 审计日志 | 与当前配置文件同目录的 `audit.jsonl`（默认 `~/.ttyhub/audit.jsonl`） | 追加式 JSONL，每行一条 `AuditRecord`（连接管理、会话操作、租约、MCP 工具调用）；token 脱敏、写入内容截断前 200 码点；异步批量落盘（请求响应发出前 flush），当前文件超过 `limits.auditMaxBytes` 后轮转为 `audit.jsonl.1` 并只保留 1 份备份；查询/分页自动覆盖 `.1` 与当前文件；损坏行读取时跳过、追加时自动补换行；追加失败不影响业务。`AppDeps.auditFile` 可注入，`null` 纯内存；无配置文件时纯内存 |
| 每个会话的 journal | `<dataDir>/sessions/<sessionId>/journal.jsonl` | 每行一个 JSON：`seq`、`ts`、`dir`、`source`、`data`（原始字节的 base64）。`out` / `in` / `sys` 全部方向都会记录；当前文件超过 `limits.journalMaxBytes` 后轮转为 `journal.jsonl.1`（只保留 1 份备份） |
| 会话元数据 | `<dataDir>/sessions.json` | `Record<sessionId, {id,kind,name,params,createdBy,state,lastSeq,createdAt,createdByActor,createdByConnectionId}>`；会话创建/改名/重配/状态变化/删除时写临时文件再 rename 原子替换，供 `serve --restore` 恢复活跃会话并续接 seq |
| 一键脚本状态 | `<项目目录>/.ttyhub/run-state.json` | 仅 `run.cmd` 后台启动时写：pid、port、bind、startedAt、log、errLog |
| 一键脚本日志 | `<项目目录>/.ttyhub/logs/serve-<port>-<时间戳>.log` 与 `.err.log` | 仅 `run.cmd` 后台启动时写 |
| 默认终端工作目录 | `<项目根>/tmp_cli` | 未选择工作目录时自动创建并作为本地终端（及目录选择器缺省入口）的运行临时路径，已在 `.gitignore` 忽略；可被 `workspace.defaultDir` 或 `TTYHUB_WORKDIR` 覆盖，失效时自动回退到可用目录 |

- **journal 写入方式**：会话每产生一个 chunk 就追加到内存缓冲；缓冲达到 64 KB 立即落盘，否则最多等 50 ms 定时落盘。查询历史、导出和删除会话前都会先 flush。
- **保留策略**：当前文件超过 `limits.journalMaxBytes`（默认 50 MiB）时在下次 flush 前轮转为 `journal.jsonl.1`，只保留 1 份备份，因此单会话磁盘占用约为上限的 2 倍；`/log`、`/export`、`--restore` 回放与 `readTail` 会依次读取 `.1` 与当前文件。没有按时间过期清理；会话被 `DELETE` / `rm` 后文件仍留在磁盘（`GET /log` 仍可查这段历史），必要时停服后手工归档或删除旧会话目录。
- **跨重启**：journal 在磁盘上，`GET /sessions/:id/log` 直接读文件，重启后仍可查询历史输出；原始字节在 base64 `data` 里，可离线按需要的编码解码。不带 `--restore` 重启时，会话本身（内存对象、ring、串口/PTY 连接）不持久化，会话列表为空、`seq` 从 1 重新开始；带 `--restore` 时按下条恢复。
- **会话元数据与 `--restore`**：会话创建、改名、改连接参数、`writerPolicy`/状态变化与删除时持续写入 `<dataDir>/sessions.json`（临时文件 + rename 原子写，字段 `id/kind/name/params/createdBy/state/lastSeq/createdAt/createdByActor/createdByConnectionId`）。`serve --restore`（桌面端内嵌引擎默认启用）在开始接收请求前读取元数据，跳过 `state:"closed"` 与已删除会话，对其余会话用原 id 重建：从 journal 尾部回放最近 `ringBytes` 历史到 ring，`seq` 取 `max(meta.lastSeq, journal 最大 seq)` 续接；本地终端按原 shell/args/cwd 启动新的 PTY 进程，串口按原参数重新打开；重开失败置 `failed` 并保留历史，不阻塞其他会话。终端进程内部状态、租约、事件缓冲与 HTTP MCP 会话不恢复。
- 页面的主题、记住的 token、上次会话类型/串口/波特率/终端预设、侧栏固定入口、打开/活动的终端标签（`ttyhub.openTabs` / `ttyhub.activeTab`）存在浏览器 localStorage，不在服务端；系统设置则保存在服务端配置文件中。

## 安全提示

- **默认监听 `0.0.0.0`**，且使用明文 HTTP/WebSocket（没有内置 TLS）。不要在不可信网络或公网直接暴露端口；只在本机使用请 `--bind 127.0.0.1`。
- **token 即全部权限**：`operator` 和 `agent` 都能读写任意会话，也都能调用 `GET /fs/dirs` 枚举 broker 主机的目录结构。`viewer` 只读。token 以明文存在 `config.json`、启动日志和网页弹窗里；请按凭据保护。
- **多智能体最小权限**：每个智能体独立 `AgentConnection`，通常给 `role:"agent"`、`scope:"owned"` 或 `selected`、合适的 `maxSessions`；不要共享 token。`operator` 角色的连接等同于管理员并可豁免写策略，`AgentConnection` 被授予 operator 需谨慎。静态 `agent` token 保留全局旧权限，不宜再分发。
- **一次性明文与模板**：`AgentConnection` 明文只在创建/轮换响应出现一次；含真实 token 的接入模板仅实时 operator 可请求，模板请求/响应不写审计与日志、不落盘；面板只把明文保存在当前页面内存，关闭/隐藏/轮换/吊销/刷新即清除。不要提交含真实 token 的配置到仓库或共享文档。
- **凭据载体边界**：`AgentConnection` token 仅 Bearer，不走 `/login` cookie、WebSocket、`/sessions/:id/mcp`；`/mcp` 永不读 cookie。HTTP/WS 与 `/mcp` 均为明文且无内置 TLS/OAuth/CORS，默认 `0.0.0.0` 仅建议可信局域网；公网/不可信网络请自行加 TLS 反向代理并限制来源。
- **审计内容**：审计不记录 token/请求头/模板内容，但 `session.write` 的 `dataPreview` 保留写入内容前 200 个 Unicode 码点，可能含业务敏感数据；审计当前文件超过 `limits.auditMaxBytes`（默认 10 MiB）会轮转并只保留 1 份 `.1` 备份，仍请保护审计文件并定期归档。
- 旧的网页「复制本地配置」「复制局域网配置」与 `GET /sessions/:id/mcp` 返回的会话 MCP 配置**带真实 token**（登录角色的静态 token 或该会话的独立连接 token）；不要提交进仓库、贴到公开渠道或放进共享文档。只有 `operator` 能修改该旧连接权限；把连接降为 `viewer` 会立即收回写/删能力，会话删除后该会话专属 token 失效。
- 默认无 CORS 放行；Cookie 为 `SameSite=Strict` + 写请求 CSRF/同源校验。跨站页面不应能借用你的登录态。
- 会话日志可能包含设备输出中的敏感信息；`dataDir` 的访问权限跟随操作系统文件权限，归档和分享日志前请先检查内容。
- 控制台用 `token rotate` 轮换静态 token 后记得重启 serve 使旧 token 失效；`AgentConnection` 的轮换/吊销在管理 API/面板立即生效，无需重启。

## 已知限制

CLI Server 目前是一个本地/可信局域网工具，下面这些地方设计稿与实现有差距或本身是边界，使用前请知悉：

| 项 | 现状 |
| --- | --- |
| `writerPolicy`（shared / exclusive-lease / human-only） | **已实际生效**。`shared` 保持旧行为；`exclusive-lease` 要求 agent 角色写入/信号时持有自己的活跃租约（`LEASE_REQUIRED`/`LEASE_HELD`）；`human-only` 拒绝 agent 角色写入/信号（`WRITER_POLICY_DENIED`）。按实时角色判定，`operator` 角色（含 cookie 人类与 operator 角色 `AgentConnection`）始终豁免，可穿插输出或 force 释放租约，因此不是对管理员的硬隔离。策略只约束字节写入/信号，不限制改名/重配/重连/关闭/租约管理；但 `writerPolicy` 本身只有 `operator` 可修改（agent 调用 PATCH/`reconfigure_session` 改策略返回 `403 FORBIDDEN`），避免 agent 自行解除 `human-only`。被拒无字节副作用。 |
| 租约、事件与 owner 历史 | 租约（TTL 5–300 秒、默认 30 秒，写等待每 1 秒自动续租，不自动释放）、事件缓冲（1000 条）、`GET /events` 游标、会话所有权历史都只在当前 broker 进程内，重启清空；过期惰性判定，无 `lease_expired` 事件；`force` 释放/客户端断开/请求结束不会取消已在途写入；续租为 1 秒节拍的最佳努力；同一连接的多个会话共享 owner 租约与配额。直连 REST/WS/stdio 以及经 Streamable HTTP `/mcp` 内嵌的 `write_session`/`wait_events`，在外层请求断开后都会取消等待并停止续租 |
| `AgentConnection` 作用域与吊销 | 持久化的只有连接身份（含 token 哈希、角色/范围/配额/吊销/`lastUsedAt`），会话本身不持久化。吊销/轮换不结束该连接已创建的会话；已销毁会话的 owned 日志归属只在当前进程记得，重启后 owned 连接无法按归属读取旧日志（用 all/selected 或 operator）。静态 `agent` token 保留全局旧权限，可操作/删除 `createdBy:"agent"` 会话（含连接自建的 agent 会话）；严格隔离请每智能体一个连接。`operator` 角色连接等同管理员并豁免写策略 |
| MCP Streamable HTTP `/mcp` | 有状态会话只存在内存、单 broker 进程，无跨节点/重启恢复，默认空闲 10 分钟回收（DELETE、吊销、轮换或 broker 关闭时也销毁）；重启/吊销/轮换/回收后客户端须重新 `initialize`。按凭据默认每分钟 600 次请求限流（`limits.mcpRequestsPerMinute`，`0` 关闭）。仅 `Authorization: Bearer`（cookie/query 不接受）；无 OAuth/DCR/CORS；POST 返回 JSON、GET 仅协议兼容 SSE，broker 不主动推 MCP 通知；外层畸形 JSON/非 JSON Content-Type 由 Fastify 处理，错误体可能不是 JSON-RPC。无内置 TLS，明文仅适合可信局域网 |
| 接入模板 | 只生成文本，不安装或改写客户端配置、不验证客户端能否连接。`dsh` 与 `claude-desktop` 只提供 stdio 配置（未确认其 HTTP 配置能力，不臆造）；远程场景用它们时 stdio 桥所在机器仍需 Node + cli_server，并自行改绝对路径。`claude-code`、`codex`、`cursor`、`generic` 提供 HTTP 变体。Codex HTTP 通过 `bearer_token_env_var` 从环境变量读 bearer，不在 TOML 主串写 token；其余模板把凭据写在 args/headers/env 展示区。模板请求/响应不写审计/日志；真实 token 仅实时 operator 可生成，关闭/刷新页面后服务端无法恢复明文，只能轮换或用占位符。模板不带 `--ensure-server`，假定 broker 已运行 |
| 审计 | 当前文件超过 `limits.auditMaxBytes`（默认 10 MiB）时轮转为 `audit.jsonl.1` 并只保留 1 份备份，磁盘占用最多约上限的 2 倍；查询逐行流式读取 `.1` 与当前文件。追加为异步缓冲落盘（响应发出前等待本请求落盘，不阻塞事件循环），失败静默忽略可能缺条；损坏行被跳过不修复。被排除的读请求（`/events` 普通轮询、`whoami`、模板、`/audit` 自身、日志/导出、旧 MCP 弹窗等）无普通审计，只有经由 MCP 工具且触达 REST 的调用有 `mcp.tool_call`；本地校验失败（缺 id、未知工具）未触达 REST 时不记。`mcp.tool_call.ok` 取底层 REST HTTP 状态；`session.write.dataPreview` 保留前 200 码点，仍可能含敏感业务内容。脱敏为键名/前缀兜底，不是内容审计系统 |
| `stripEcho` | 已实现：写入请求（含 MCP `write_session`）传 `stripEcho:true` 时，若写入后 200ms 内到达的首段输出以本次写入内容开头，会从返回文本中剔除该回显及紧跟的一个换行；仅影响返回视图，不修改 ring/journal 存储 |
| `serve --restore` | **已实现**：启动时恢复上次仍活跃（非 `closed`、未删除）的会话，复用原 id、回放 journal 尾部历史并续接 seq；本地终端重启新 PTY、串口重新打开，失败会话置 `failed` 保留历史。不带 `--restore` 时行为不变（重启后会话列表为空、`seq` 从 1 重新计数）。不恢复 PTY 内部运行状态、租约、事件缓冲与 HTTP MCP 会话 |
| 输出编码（UTF-8 / GBK / binary） | 已接入会话：`Session` 创建时按请求 `encoding` 或 `defaults.encoding` 选择流式解码器，支持 UTF-8、GBK、binary；历史 `/log`、`/export` 仍按 UTF-8 解码原始字节 |
| 串口自动重连与会话状态 | 已接入：意外断开/错误时按 `serial.reconnect` 配置退避重连（可关闭、可调最大间隔），记录 `sys` 事件与会话状态（`reconnecting` → `running`；关闭重连时置 `failed`），并广播 `session_state` |
| 串口 `prompt: true` | 提示符检测只匹配常见行尾（PowerShell、盘符路径、行尾 `$ # >`），对串口不可靠；串口会话请用 `silence` 或 `pattern` |
| ring 容量 | 默认每会话 8 MB，115200 8N1 下约 12 分钟输出；超出后最早的 chunk 被淘汰，读取返回 `dropped`（journal 仍保留）；ring 至少保留最新的一个 chunk；broker 重启后 ring 清空 |
| 历史日志查询与导出 | `/log` 与 `/export` 都把 journal 原始字节按 UTF-8 直接解码；`/export` 只输出 `out` 方向，`in`/`sys` 只在 `/log` 与磁盘 journal 中。GBK 等场景需离线按原编码处理 base64 数据 |
| MCP 暴露的参数 | 工具总数 15：旧 7 个保留并增强 `list_sessions`/`read_session`（`stripAnsi`、`tailLines`），新增 `wait_events`/`rename_session`/`reconnect_session`/`reconfigure_session`/`read_log`/`lease_session`/`whoami` 与本地 `get_usage`。`create_session` 已暴露串口 `dataBits`/`stopBits`/`parity`/`rtscts`、`encoding` 与创建时 `writerPolicy`；`reconfigure_session` 同样支持这些串口字段与 shell `args`；`write_session` 已暴露 `cursor`、`silence` 等待、`stripAnsi` 与 `stripEcho`（等待优先级 `pattern` > `waitPrompt` > `silence`） |
| 旧会话 MCP 连接权限与局域网配置 | 网页单会话「MCP 连接」弹窗的会话专属 token 与手动权限只保存在当前服务进程内存，服务重启即失效，需要时重新配置；它不是持久化的 `AgentConnection`，`AgentConnection` token 不能访问该接口。局域网旧配置与本地配置只有 `--url` 不同，`command`/入口脚本仍是 broker 本机的 Node 与项目路径，复制到其他机器需相同安装路径或自行调整；仅监听回环时无法生成局域网配置 |
| 网页串口面板 | 已支持数据位/停止位/校验/硬件流控（8N1 仍为默认），创建/编辑时按需提交；CLI 的 `create`/`open` 也支持 `--data-bits`/`--stop-bits`/`--parity`/`--rtscts` |
| 网页自定义终端 | 终端下拉已提供「自定义可执行路径…」，可填可执行文件路径与启动参数；编辑时回填并只提交变化字段，切回预设会清空旧自定义参数 |
| `bash` 预设 | Windows 上优先 Git 安装目录下的 Git Bash；找不到时回退 PATH 中的 `bash.exe`（可能是 System32 的 WSL）。可用 `shells` 查看实际解析到的路径，或直接传可执行文件绝对路径 |
| 网页 WebSocket 断线 | 页面会自动按 500ms 起、上限 10 秒的指数退避重新订阅并显示状态，重连成功后清屏回放快照；也可点「重新连接」手动触发。手动重连串口会重开一次端口；本地终端只重建订阅、不重启进程 |
| 实时保存 | 仅支持 File System Access API 的浏览器、且页面来源为 localhost 或 HTTPS 时可用；局域网 `http://<IP>:8848` 打开时会提示「实时保存不可用」，请改用「导出日志」 |
| ConPTY 辅助进程 | node-pty 的 ConPTY 辅助进程在非交互会话中可能崩溃并打印 `AttachConsole failed` 堆栈；不影响 PTY 主功能，但可能留下未清理的子进程。前台正常运行时一般不出现 |
| 日志与审计清理 | 两者按大小轮转并各保留 1 份 `.1` 备份（`limits.journalMaxBytes` / `limits.auditMaxBytes`，`0` 关闭），没有按时间过期清理；详见[数据落盘](#数据落盘) |
| TLS | 不内置；明文 HTTP/WebSocket/`/mcp` 只适合本机或可信局域网，不要直接暴露到不可信网络；需要时自行加 TLS 反向代理并限制来源 |

更完整的“为什么这样工作”见 [架构与核心概念](architecture.md)；报错处理见 [排错](troubleshooting.md)。
