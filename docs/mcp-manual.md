# MCP 详细用法手册

> [文档索引](README.md) · [项目简介（根 README）](../README.md) · [MCP 接口参考](mcp.md) · [HTTP 与 WebSocket API](http-api.md) · [排错](troubleshooting.md)

这是面向使用者的 **MCP 详细用法手册**：从一个正在运行的 broker 开始，教你把 DSH、Claude Desktop、Claude Code、Codex、Cursor 等 MCP 客户端接进来，给每个智能体独立身份，用 15 个工具读写串口/终端会话，并让多个智能体安全地协作。

- 只想最快跑通：看根 README 的 [MCP 基础用法](../README.md#mcp-基础用法)，或本文 [第 2 节](#2-五步跑通推荐路径)。
- 要查每个字段的精确含义、完整错误码和 REST 签名：查 [AI 与 MCP 接入](mcp.md) 与 [HTTP 与 WebSocket API](http-api.md)。本手册侧重“怎么做”。

## 1. 先理解：谁在管会话，谁在调用 MCP

CLI Server 的 broker 进程独占串口/PTY 并持有会话。人通过网页或 CLI 操作，智能体通过 MCP 工具操作，大家看到的是同一条输出流；每个订阅者有自己的游标，不会互相吞字节。

```text
        浏览器 / CLI（人）
               │
DSH（stdio）───┼──→  broker :8848  ──→ 串口会话 / 本地终端（PTY）会话
Claude Code ───┘      ├─ /mcp        （Streamable HTTP，直接接入）
（HTTP /mcp）         └─ /api/v1     （REST；stdio 桥与网页也走这里）
Codex / Cursor / Claude Code 等支持 HTTP 的客户端直接连 /mcp；
DSH、Claude Desktop 这类只用 stdio 的客户端，由客户端拉起 `dist/index.js mcp` 作为本机 stdio 桥。
```

**两种 MCP 入口，同一套能力：**

| | Streamable HTTP `/mcp` | stdio（`ttyhub mcp`） |
| --- | --- | --- |
| 接入地址/命令 | `http://<broker-host>:8848/mcp` | `node <项目目录>/dist/index.js mcp --url http://<broker-host>:8848 --token <token>` |
| 客户端要求 | 支持 Streamable HTTP 的 MCP 客户端 | 支持 stdio 子进程的 MCP 客户端；客户端所在机器要有 Node 与 cli_server 文件 |
| 远程使用 | 客户端机器**无需**安装 Node / cli_server | 需要能访问本机 Node、入口与 broker（跨机时可在有 Node 的机器上做桥接） |
| 工具与指令 | 同一套 15 个工具与 `instructions` | 同一套 15 个工具与 `instructions` |
| 默认会话 | 没有；带 `id` 的工具必须显式传 `id` | 可选 `--session <会话id>`：省略 `id` 时作用于默认会话 |

MCP 客户端通常会在启动时自动完成协议握手（`initialize`、`tools/list`、`tools/call`）。连接时 `initialize` 的 `instructions` 会返回一份**简版参数使用说明**（通用 `id`/权限约定、常用工具参数与默认值、租约流程与错误规则）；智能体还可以随时调用纯本地工具 **`get_usage`** 主动查询全部工具速查、单个工具的完整参数/示例或主题说明（见 [5.8 主动查用法](#58-主动查用法get_usage15-个工具含它自己)）。你只需要配置好命令或 URL 与凭据，然后在对话里用自然语言给智能体下任务。

## 2. 五步跑通（推荐路径）

### 第 1 步：启动/更新 broker

```bash
# 在项目根目录，首次或升级后
npm install
npm run build
node dist/index.js serve --bind 127.0.0.1 --port 8848   # 只给本机客户端用
# 或局域网可访问（远程客户端需要）
node dist/index.js serve --bind 0.0.0.0 --port 8848
```

Windows 也可以直接运行 `run.cmd`（自动挑空闲端口、后台启动、把 operator token 复制到剪贴板）。启动日志会打印静态三角色 token，也可用 `node dist/index.js token` 查看。

> **升级提示**：部署新代码后必须重启 `serve` 才会加载新后端；重启会断开并清空当前内存中的会话、租约、事件与 HTTP MCP 会话（`AgentConnection`、审计与历史 journal 保留）。当前还有旧版本 `serve` 在跑时，请先在网页确认会话可舍弃或另行安排重启时机。

### 第 2 步：用 operator 身份登录网页

浏览器打开 `http://<broker-host>:8848`，粘贴静态 **operator** token 登录。静态 token 查看/轮换用 `node dist/index.js token`；静态 token 轮换后仍需重启 `serve`。

### 第 3 步：准备会话（可选）

可以在网页「添加会话」里先建好终端或串口会话，也可以稍后让智能体自己用 `create_session` 创建。注意：人工在网页/CLI 创建的会话，默认不属于某个智能体连接；要让智能体操作它们，新建连接时 scope 选 `selected` 并勾选会话，或选 `all`。

### 第 4 步：为智能体新建独立连接

侧栏点 **「智能体接入」** → 新建连接：

1. 填唯一的**名称**（如 `builder-1`，trim 后 1–64 字符，不区分大小写；已吊销的名称也占位）。
2. 选**客户端类型**（generic / dsh / claude-desktop / claude-code / codex / cursor，创建后会按该类型直接生成完整配置）。
3. 需要时展开**高级设置**：选角色（一般选 `agent`；只读巡检选 `viewer`；仅可信的管理智能体用 `operator`）、范围 scope（`owned` 默认仅自建 / `selected` 自建+指定 / `all` 全部）与 **maxSessions**（默认 8，范围 1–64）。

创建成功后，页面顶部会**直接显示可复制给智能体的完整配置**（包含一次性明文 token；Codex HTTP 还会显示环境变量），点「复制完整配置」即可；如需换成给另一个工具使用，可在「复制给哪个智能体工具」下拉中切换，配置会立即按所选工具重新生成。**明文 token 只在此时显示一次**，关闭/隐藏/刷新面板后服务端无法恢复，只能再次轮换 token。需要自定义 broker 地址、服务名或限定单会话时，再点「高级选项…」进入接入模板页。

### 第 5 步：粘贴客户端配置并验证

把第 4 步复制的完整配置粘贴到对应客户端配置（Codex HTTP 还需在客户端机器设置环境变量），重启/重载客户端。各客户端的逐项说明见 [第 4 节](#4-客户端配置逐项说明)。

验证时，在已接好的客户端对话里说：

```text
请调用 ttyhub 的 whoami 和 list_sessions，告诉我你的身份、角色、范围和目前可见的会话。
```

能返回身份与空会话列表（或你的会话列表）即接入成功。首次接好建议先看 `whoami`：它会显示 `role`、`scope`、`limits` 与 `capabilities`，避免后面用错权限。

## 3. 给每个智能体独立身份

### 3.1 三种凭据怎么选

| 凭据 | 适合谁 | 关键点 |
| --- | --- | --- |
| 静态 `operator` / `agent` / `viewer` token | 自己登录网页、旧脚本、旧单会话 MCP 配置 | 长期有效，在 `config.json`；权限是全局旧语义；不区分多个智能体是谁做的 |
| **`AgentConnection` token**（`ttyhub_ag_…`） | **每个独立智能体/MCP 客户端（推荐）** | 网页「智能体接入」或 REST 创建；独立角色、范围、配额、审计与吊销；重启后仍有效；明文只出现一次、服务端只存 sha256 |
| 旧单会话「MCP 连接」弹窗的会话专属 token | 只想给某一个会话临时快速接入 | 仅内存；随会话删除或 serve 重启失效；不支持范围/配额/持久化/HTTP 模板；与 `AgentConnection` 互不通用 |

**推荐做法**：每个智能体一条 `AgentConnection`，用最小权限；不要多个智能体共用同一个 token（共享 token 会共享 actor、租约 owner 与配额，审计分不清谁做的）。静态 `agent` token 仍是旧的全局权限，要严格隔离请改用独立连接。

### 3.2 角色、范围与配额怎么选

| 字段 | 取值 | 含义与注意事项 |
| --- | --- | --- |
| `role` | `viewer` | 只读：可看可见会话、tail/读/等事件，写入/信号/管理被拒 |
| | `agent`（默认） | 读写可见会话、可创建会话；只能删除自己创建的会话；写同一终端时受 `writerPolicy` 与租约约束 |
| | `operator` | 管理员：可关闭任意会话、管理智能体连接、查看审计、生成含真实 token 的模板；**豁免 `writerPolicy`**（能穿插写入、可 `force` 释放他人租约）。只给可信智能体 |
| `scope` | `owned`（默认） | 只可见该连接在当前 broker 进程中自己创建的会话；归属不跨重启保留（重启后要查旧历史请用 `all`/`selected` 或 operator） |
| | `selected` | 可见 `sessionIds` 里显式列出的会话，以及该连接自己新建的会话 |
| | `all` | 可见全部会话（如“接管全部会话”的全能助手） |
| `limits.maxSessions` | 1–64，默认 8 | 该连接名下仍处于 `starting / running / reconnecting` 的会话数上限；满了再创建返回 `429 AGENT_LIMIT_REACHED`；`closed/failed` 不占额；`reuse:true` 命中已有串口不占新额 |

常见组合：

- **只读巡检/汇报助手**：`role:"viewer"` + `scope:"all"`（看全部）或 `selected`（只看指定会话）。
- **自动建会话执行任务的本机助手**：`role:"agent"` + `scope:"owned"` + `maxSessions` 按需（如 2–4）；它创建的会话自己天然可见。
- **操作人工已建好的会话**：`role:"agent"` + `scope:"selected"`，在 `sessionIds` 里勾选已有会话。
- **接管全部会话的全能调度智能体**：通常 `role:"agent"` + `scope:"all"` 已能读写全部会话并新建；若要关闭他人创建的会话还需 `operator` 角色（仅可信环境）。注意 `operator` 不受 `human-only / exclusive-lease` 约束。

修改 `role`、`scope`、`maxSessions` **不需要轮换 token**，下一个请求立即生效（已建立的 HTTP MCP 会话也实时按新身份执行）。

### 3.3 网页「智能体接入」面板能做什么

用 operator 登录后可见完整管理能力：

- **连接列表**：名称、`ag_…` id、客户端、角色、状态（有效/已吊销）、范围、配额与进行中会话数、最后使用/创建/更新时间；可勾选显示已吊销记录。
- **新建/编辑**：新建默认只需名称与客户端类型，角色/范围/配额在「高级设置」中；编辑只提交变化字段，不会换 token。
- **创建后直接显示完整配置**：新建或轮换成功后，顶部面板自动生成并展示当前客户端可直接使用的完整配置（含真实 token；Codex HTTP 同时显示环境变量），可一键复制完整配置，也可用「复制给哪个智能体工具」下拉切换到其他工具并重新生成配置，或复制 PowerShell/Bash 环境变量设置。点「我已保存，隐藏并清除」、关闭面板、轮换、吊销或刷新后明文与配置不再可见。
- **轮换/吊销**：轮换立即让旧 token 失效；吊销立即让旧 token 与已建立的 HTTP MCP 会话失效（含打开的 SSE），旧客户端配置需换新 token 重新接入。吊销不会销毁该连接已创建的会话。已吊销记录保留、不可再编辑或轮换。
- **接入模板（高级选项）**：需要调整 6 种目标客户端、stdio/HTTP、服务器名、broker 地址（当前页面地址或局域网自定义 origin）或仅 stdio 的默认会话时使用；这些可选参数折叠在高级选项中，支持占位符与一次性真实 token 两种模式。
- **审计日志**：按动作/身份/会话/结果筛选、分页加载更早记录、展开详情。

`viewer`/`agent` 登录打开面板只有只读提示与占位符模板，不会发送 `/agents`、`/audit` 请求；含真实 token 的模板只有实时 `role === "operator"` 可以请求。

### 3.4 用 REST 管理连接（可选）

不使用网页时，operator 也可以调 REST（Windows PowerShell 可把 `curl` 换成 `curl.exe`）：

```bash
OP=<静态-operator-token>
BASE=http://<broker-host>:8848/api/v1

# 新建一个受限的智能体连接；响应里的 token 只返回这一次
curl -s -X POST "$BASE/agents" \
  -H "authorization: Bearer $OP" -H "content-type: application/json" \
  -d '{"name":"builder-1","client":"codex","role":"agent","scope":"owned","limits":{"maxSessions":4}}'

# 列出连接（不含 token/哈希）
curl -s "$BASE/agents" -H "authorization: Bearer $OP"

# 查看当前 token 对应的身份（任何有效凭据）
curl -s "$BASE/whoami" -H "authorization: Bearer <AGENT_TOKEN>"
```

| 操作 | 方法与路径（均在 `/api/v1` 下） | 权限 |
| --- | --- | --- |
| 列出 / 新建连接 | `GET /agents`、`POST /agents` | operator |
| 查看 / 修改 / 吊销连接 | `GET /agents/:id`、`PATCH /agents/:id`、`DELETE /agents/:id` | operator |
| 轮换 token | `POST /agents/:id/rotate-token` | operator |
| 当前身份 | `GET /whoami` | 任意有效凭据 |
| 审计查询 | `GET /audit` | operator |
| 客户端模板目录/渲染 | `GET /mcp/templates`、`POST /mcp/templates`（含真实 token 仅实时 operator） | 目录任意身份；真实 token 仅 operator |

字段名、请求体与响应结构见 [HTTP 与 WebSocket API](http-api.md)。`AgentConnection` 数据保存在当前配置文件同目录的 `agents.json`（只含 token 哈希，不含明文）。

### 3.5 token 生命周期速查

- 格式 `ttyhub_ag_` 开头；明文只在**创建**和**轮换**响应里出现，列表/详情/审计/日志均无明文或哈希。
- 客户端只用 `Authorization: Bearer <token>`；`AgentConnection` token 不能用于网页 `/login` cookie、WebSocket 或旧单会话 `/sessions/:id/mcp`。
- 轮换：旧 token 立即失效，已建立的 HTTP MCP 会话也被关闭；客户端配置换新 token 后重新接入（HTTP 需重新 `initialize`）。
- 吊销：同上，并拒绝后续认证（MCP 工具调用返回 `ApiError: AGENT_REVOKED` 类错误）。已吊销连接仍占名称。
- 修改角色/范围/配额不改变 token；降为 `viewer` 后下一次写操作立即被拒。
- 这些凭据请当作密码保管：不写进仓库、不贴到共享文档、不要放进可被他人读取的脚本历史。

## 4. 客户端配置逐项说明

### 4.1 先选传输与客户端

| 客户端 | 可用 transport | 配置位置（常见默认） | 建议 |
| --- | --- | --- | --- |
| DeepSeek Harness（DSH） | 仅 stdio | `~/.dsh/profiles/<profile>/cordis.patch.yml`（Windows：`C:\Users\<user>\.dsh\profiles\<profile>\cordis.patch.yml`） | 本机 stdio；远程场景需本机有 Node + cli_server |
| Claude Desktop | 仅 stdio | Windows `%APPDATA%\Claude\claude_desktop_config.json`；macOS `~/Library/Application Support/Claude/claude_desktop_config.json`；Linux `~/.config/Claude/claude_desktop_config.json` | 本机 stdio；远程请用支持 HTTP 的客户端 |
| Claude Code | stdio、http | 项目根 `.mcp.json` 或用户级 `~/.claude.json` 的 `mcpServers` | 远程推荐 HTTP `/mcp` |
| Codex | stdio、http | `~/.codex/config.toml`（或 `$CODEX_HOME/config.toml`） | 远程推荐 HTTP，token 放环境变量 |
| Cursor | stdio、http | 项目 `.cursor/mcp.json` 或 `~/.cursor/mcp.json` | 远程推荐 HTTP |
| 任意支持 `mcpServers` 的客户端 | stdio 或 http | 客户端自己的配置文件 | 用「通用」模板 |

> 各客户端会随版本调整配置位置/字段，以上为模板采用的通用格式；以你安装的客户端文档为准。模板只生成可粘贴文本，不自动安装或改写客户端文件。

### 4.2 最省事：让网页生成完整配置

1. 以 operator 登录网页 →「智能体接入」。
2. 新建连接（或轮换已有连接），选择客户端类型；创建后顶部会直接显示完整配置。
3. 默认配置已按目标客户端选择传输方式：支持 HTTP 的客户端（通用 / Claude Code / Codex / Cursor）**默认就是 Streamable HTTP**——远端/Linux 机器无需 Node 或 cli_server，也不会生成 Windows 路径；DSH / Claude Desktop 仅 stdio。回环页面会自动优先使用当前设备局域网 IP。需要改地址、服务名或限定单会话时，点「高级选项…」展开模板页高级选项（也可手动选当前访问地址或自定义 origin）。
4. 点「复制完整配置」；Codex HTTP 会把 token 单独放进环境变量区，再复制 PowerShell/Bash 环境变量设置命令。
5. 粘贴到客户端对应配置并设置环境变量，重载客户端。

**远端连接失败的常见原因与地址规则**：

- 若用 `http://localhost:<端口>` 或 `http://127.0.0.1:<端口>` 打开控制台，页面地址只在本机可达，复制出的 MCP/HTTP 配置发给远端必然失败。
- 只要 broker 不是只监听回环（推荐 `--bind 0.0.0.0`，并放行防火墙端口），在回环页面打开时模板会**自动切到「局域网 / 自定义地址」且留空**，直接使用后端探测到的当前设备局域网 IP（例如 `http://192.168.1.33:8848`，HTTP 为 `http://192.168.1.33:8848/mcp`）。输入框的 placeholder 会直接显示实际自动地址（合法地址时不再额外占一行提示，确保复制按钮无需滚动即可点击）；也可以手动填写其它可达 origin（优先于自动值），清空后恢复自动值；格式非法或自动地址不可用时显示错误/指引提示。
- **远端 Claude Code（Linux 等）**：不要使用 stdio 模板里的 Windows 路径（`C:\Program Files\nodejs\node.exe`、`E:\...\dist\index.js` 在 Linux 不存在）。保持默认 Streamable HTTP（或手动点「Streamable HTTP」），复制 `"type":"http"` + `"url":"http://<当前设备IP>:8848/mcp"` + `"headers":{"Authorization":"Bearer <真实token>"}` 到远端 `~/.claude.json` 的 `mcpServers`（或项目 `.mcp.json`）并重载。`http://<IP>:8848` 根地址返回 200 只是 Web 页面；MCP 必须走 `/mcp`。若工具列表没有 ttyhub 或 401，核对远端配置里的 token 与当前 broker 有效 token 是否一致（旧消息/其他文件里的 token 可能已失效，重新创建或轮换连接后用模板中的真值）。
- 若确实只想本机使用，可点「当前访问地址」显式生成 `127.0.0.1` 配置，界面会警告远端不可访问。
- 若只看到 `--bind 127.0.0.1` 等回环监听，自动局域网不可用：界面会提示原因。请以 `--bind 0.0.0.0` 重启 broker（会断开现有内存会话），或改用反向代理/端口转发并手填远端可达的地址；自动探测失败时不会伪造 IP。
- 探测顺序：实体网卡的私有 IPv4 优先，虚拟网卡/VPN/代理网段靠后，回环与 169.254 链路本地地址不会使用；监听具体非回环地址时直接使用该地址。

占位符模板（如未持有一次性明文时）用 `<YOUR_TTYHUB_TOKEN>`；粘贴前替换为真实 token。真实模板不写审计/日志/持久文件，但会出现在你的剪贴板，请注意不要误发。

### 4.3 Streamable HTTP `/mcp`（推荐远程/多智能体）

- URL 固定为 broker **根路径 `/mcp`**：`http://<broker-host>:8848/mcp`，不要写成 `/api/v1/mcp`。
- 只接受 `Authorization: Bearer <token>`；不读 cookie、不接受 query token。
- 有状态：客户端初始化拿到 `Mcp-Session-Id` 后每次请求自动带回；换 token 不会继承旧会话。
- 客户端所在机器无需 Node 与 cli_server；但 HTTP 是明文且无内置 TLS/OAuth/CORS，只用于本机或可信局域网，跨不可信网络请放在 TLS 反向代理/受控来源之后。

通用 JSON（适用于接受 `type: "http"` + `url` + `headers` 的客户端）：

```json
{
  "mcpServers": {
    "ttyhub": {
      "type": "http",
      "url": "http://<broker-host>:8848/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TTYHUB_TOKEN>"
      }
    }
  }
}
```

### 4.4 本机 stdio（兼容所有桌面 MCP 客户端）

客户端会以子进程方式拉起 stdio 桥，再由桥通过 REST 访问 broker。通用写法：

```json
{
  "mcpServers": {
    "ttyhub": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "<项目目录>/dist/index.js",
        "mcp",
        "--url",
        "http://<broker-host>:8848",
        "--token",
        "<YOUR_TTYHUB_TOKEN>"
      ]
    }
  }
}
```

说明：

- `command` 建议写 Node 的**绝对路径**（Windows 用 `node.exe`；Linux/macOS 用 `which node` 的结果），部分桌面客户端不继承终端 PATH。Windows 路径在 JSON 中可用正斜杠或双反斜杠。
- 入口 `<项目目录>/dist/index.js` 也写客户端可访问的绝对路径；网页模板会按 broker 当前进程的真实路径自动填好。跨机器复制时必须改成客户端所在机器的实际路径。
- 客户端必须在 broker 所在机器（或能访问这些本机文件与 broker 的机器）上运行；完全不想安装 Node/cli_server 的远程客户端请改用支持 HTTP 的客户端。
- `--url`、`--token` 显式指定 broker 与凭据；都给出时不会读写本机 `~/.ttyhub/config.json`。只传 `--ensure-server` 的旧写法仍可用：服务未运行时按本机默认配置/端口自动拉起 `serve`，约 5 秒内健康检查不通过则报错。
- 可选 `--session <会话id>`：设为默认会话，`read_session`、`write_session`、`signal_session`、`close_session`、`rename_session`、`reconnect_session`、`reconfigure_session`、`read_log`、`lease_session` 省略 `id` 时作用于它；显式 `id` 始终优先。不是“锁定在这个会话”，仍可用显式 `id` 操作范围内其他会话并创建新会话。
- stdio server 是给 MCP 客户端拉起的协议进程，通过标准输入输出通信，**不要当作交互式终端直接运行**。

### 4.5 DeepSeek Harness（DSH）

把下面 YAML 追加到 `~/.dsh/profiles/<profile>/cordis.patch.yml` 的 `insert` 列表（保留现有 id 与注释），重载 profile 后生效：

```yaml
# ttyhub-mcp: begin
# TTYHub MCP（stdio 桥接；需已运行 ttyhub serve）
- insert:
    - id: ttyhub-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: "ttyhub"
        transport: "stdio"
        command: "C:\\Program Files\\nodejs\\node.exe"
        args:
          - "<项目目录>/dist/index.js"
          - "mcp"
          - "--url"
          - "http://<broker-host>:8848"
          - "--token"
          - "<YOUR_TTYHUB_TOKEN>"
        cwd: "<项目目录>"
        failOnStartupError: false
# ttyhub-mcp: end
```

- DSH 当前按 stdio 桥接使用；`command`、入口脚本与 `cwd` 必须指向运行 DSH 的机器上真实存在的 Node 与 cli_server 文件（Linux/macOS 把 `command` 换成 `which node` 的绝对路径）。
- `serverName: ttyhub` 时工具名在对话/日志里带前缀 `mcp__ttyhub__<tool>`（如 `mcp__ttyhub__list_sessions`）。
- 模板 `dsh` 仅提供 stdio；旧版只有 `--ensure-server` 的条目仍兼容，但跨机或自定义 token 时请显式写 `--url`/`--token` 并先启动 broker。

### 4.6 Claude Desktop（stdio）

编辑 `claude_desktop_config.json`（不存在则创建，路径见 4.1；与其它 MCP server 合并而不是覆盖整个文件）：

```json
{
  "mcpServers": {
    "ttyhub": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "<项目目录>/dist/index.js",
        "mcp",
        "--url",
        "http://<broker-host>:8848",
        "--token",
        "<YOUR_TTYHUB_TOKEN>"
      ]
    }
  }
}
```

保存后完全重启 Claude Desktop。该客户端仅提供 stdio 模板；若 Claude Desktop 在另一台机器，stdio 桥在那台机器上运行，需要那台机器有 Node 与 cli_server，并改好绝对路径；否则请改用支持 HTTP 的客户端。

### 4.7 Claude Code（stdio / HTTP）

项目根 `.mcp.json`（或用户级 `~/.claude.json` 的 `mcpServers` 内）HTTP 写法：

```json
{
  "mcpServers": {
    "ttyhub": {
      "type": "http",
      "url": "http://<broker-host>:8848/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TTYHUB_TOKEN>"
      }
    }
  }
}
```

也可用 CLI 添加：

```bash
claude mcp add --transport http ttyhub http://<broker-host>:8848/mcp \
  --header "Authorization: Bearer <YOUR_TTYHUB_TOKEN>"
```

本机 stdio 则把条目换成 `"type":"stdio"` + `"command"` + `"args"`（参考 4.4 或直接用网页生成的 `claude-code` stdio 模板）。保存后重启 Claude Code 或按其提示重新加载 MCP 配置。

### 4.8 Codex（stdio / HTTP，TOML）

编辑 `~/.codex/config.toml`（或 `$CODEX_HOME/config.toml`）追加 HTTP 配置：

```toml
# 推荐远程使用：Streamable HTTP；客户端机器无需安装 Node/cli_server
[mcp_servers.ttyhub]
url = "http://<broker-host>:8848/mcp"
bearer_token_env_var = "TTYHUB_TOKEN"
```

然后在**启动 codex 的环境**中设置 token（变量名与 `bearer_token_env_var` 相同，按你的模板可自定义）：

```powershell
# Windows PowerShell
$env:TTYHUB_TOKEN = "<YOUR_TTYHUB_TOKEN>"
codex
```

```bash
# bash
export TTYHUB_TOKEN="<YOUR_TTYHUB_TOKEN>"
codex
```

**不要把真实 token 写进 TOML 主串**；保持 `bearer_token_env_var` 引用环境变量。

本机 stdio 的 TOML 写法（客户端机器需 Node 与 cli_server）：

```toml
[mcp_servers.ttyhub]
command = "C:\\Program Files\\nodejs\\node.exe"
args = [
  "<项目目录>/dist/index.js",
  "mcp",
  "--url",
  "http://<broker-host>:8848",
  "--token",
  "<YOUR_TTYHUB_TOKEN>"
]
```

保存后新开 Codex 会话使其加载配置。网页生成的 `codex` 模板会自动填入路径；HTTP 模板的环境变量值放在单独 env 区，提供 PowerShell / Bash 复制按钮。

### 4.9 Cursor（stdio / HTTP）

项目 `.cursor/mcp.json` 或用户级 `~/.cursor/mcp.json` 的 HTTP 写法：

```json
{
  "mcpServers": {
    "ttyhub": {
      "url": "http://<broker-host>:8848/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TTYHUB_TOKEN>"
      }
    }
  }
}
```

stdio 写法用 `"command"` + `"args"`（同 4.4，不含 `type`）。保存后在 Cursor 设置中确认该 MCP server 已启用；工具列表出现 `ttyhub` 的工具即接入成功。

### 4.10 验证接入是否成功

在客户端对话中让智能体调用 `whoami`、`list_sessions`，再让它调用 `get_usage({})` 或 `get_usage({"tool":"write_session"})`，确认能拿到参数用法。`whoami` 的返回示意（id 已脱敏）：

```json
{
  "actor": "agent:ag_xxxxxxxxxxxx",
  "role": "agent",
  "via": "bearer",
  "credentialKind": "agent",
  "connectionId": "ag_xxxxxxxxxxxx",
  "connectionName": "builder-1",
  "client": "codex",
  "scope": "owned",
  "sessionIds": [],
  "limits": { "maxSessions": 4 },
  "capabilities": {
    "read": true,
    "write": true,
    "manageAgents": false,
    "readAudit": false,
    "renderRealTokenTemplates": false
  }
}
```

若客户端看不到工具：检查配置文件路径/JSON 或 TOML 语法、重启客户端、Node/入口路径与 broker 可达性；若工具返回 `UNAUTHORIZED`/`AGENT_REVOKED`：检查 token 是否抄错、已轮换或已吊销。

## 5. 工具速查与调用示例

工具名在客户端里通常带服务器前缀（`serverName: ttyhub` 时为 `mcp__ttyhub__<工具名>`）。下面用裸工具名展示；参数以 JSON 对象形式传给工具（示例省略了客户端特有的包装字段）。成功时业务工具返回格式化 JSON 文本（`get_usage` 返回 Markdown 参数说明文本）；失败返回 `isError: true` 的文本，包含 `ApiError: <错误码>: <说明>`，不会让 broker 崩溃。

| 工具 | 用途 | 关键参数（省略 `id` 仅 stdio `--session` 有效；HTTP 必须显式传） |
| --- | --- | --- |
| `whoami` | 当前身份、角色、scope、limits、capabilities | 无 |
| `get_usage` | 主动查询本 MCP 的参数使用说明（纯本地工具，不访问 broker、不产生会话审计） | `tool?`（工具名，如 `write_session`）；`topic?`（主题名：`quickstart` / `sessions` / `reading` / `writing` / `lease` / `events` / `access` / `errors`）；都不传返回全部 15 个工具速查；两者最多传一个 |
| `list_ports` | 列出 broker 主机的串口与占用 `busy/sessionId` | 无 |
| `list_sessions` | 列出调用者可见会话（id、state、next、活动时间、writerPolicy、lease 等） | 无 |
| `read_session` | 增量读取或取最近 N 行 | `id?`、`cursor?`（默认 0）、`silence?`、`pattern?`、`timeout?`、`maxBytes?`、`stripAnsi?`、`tailLines?`（1–5000） |
| `write_session` | 写入并可选等待输出 | `data`（必填）、`id?`、`mode?`（line 默认/raw）、`waitPrompt?`、`pattern?`、`silence?`（>0 毫秒）、`timeoutMs?`（默认 10000）、`cursor?`、`stripAnsi?`、`stripEcho?` |
| `signal_session` | 发送 Ctrl-C（`int`）或 `break`（0x00） | `kind`（必填）、`id?` |
| `create_session` | 创建串口或终端会话 | `kind`（必填 serial/shell）、`path`、`baudRate`、`dataBits?`、`stopBits?`、`parity?`、`rtscts?`、`encoding?`、`writerPolicy?`、`name`、`reuse`、`shell`、`args`、`cwd`、`cols`、`rows` |
| `rename_session` | 改名（不重开设备/不重启进程） | `id?`、`name`（必填，trim 后 1–64 字符无控制字符） |
| `reconnect_session` | 串口重开；终端只记 sys 事件不重启进程 | `id?` |
| `reconfigure_session` | 重配串口/终端参数或 `writerPolicy` | `id?` + `path?`/`baudRate?`/`dataBits?`/`stopBits?`/`parity?`/`rtscts?`/`shell?`/`cwd?`/`args?`/`writerPolicy?` 至少一项 |
| `close_session` | 关闭并销毁会话（释放设备与租约） | `id?` |
| `wait_events` | 长轮询协作事件 | `since?`、`kinds?`、`sessionId?`、`timeoutMs?`、`limit?` |
| `read_log` | 读取磁盘 journal 历史，可 grep | `id?`、`sinceSeq?`、`limit?`、`grep?` |
| `lease_session` | 租约 `claim` / `renew` / `release` / `status` | `id?`、`action`（必填）、`ttlMs?`、`force?` |

### 5.1 发现与概览

```jsonc
// whoami
{}
```

```jsonc
// list_ports
{}
```

```jsonc
// list_sessions
{}
```

先看 `list_ports` 的 `busy` 与 `sessionId`，再决定是否新建串口会话。`list_sessions` 只返回当前凭据 scope 内可见的会话；`next` 是“只看此后新输出”的初始游标；`writerPolicy` 与 `lease` 是写入前必看的两项。

### 5.2 查看输出：tailLines 与增量游标

刚接手一个会话、想快速知道“现在屏幕上是什么”：

```jsonc
// read_session：最近 40 行、去掉 ANSI 颜色
{ "id": "<会话id>", "tailLines": 40, "stripAnsi": true }
```

- `tailLines` 取 `out` 输出最近 N 行（整数 1–5000），同步立即返回；忽略 `cursor/until/timeout/maxBytes`。
- 返回的 `tail` 为 `{lines, returnedLines, text, truncated, evicted}`；`tail.text` 就是最近行文本，`cursor` 为当前最后 seq，之后可直接拿它做增量读，不会重读旧块。
- `truncated:true` 表示保留输出多于 N 行、被截取了；`evicted:true` 表示内存 ring 已淘汰过输出，此时请求的 N 行可能不完整（`dropped` 可能给出缺口区间），完整历史用 `read_log`。

增量读新输出：

```jsonc
// 首次只想看新输出：cursor 用 list_sessions 返回的 next
{ "id": "<会话id>", "cursor": 1, "silence": 800, "timeout": 25000, "stripAnsi": true }
```

- 不传 `cursor` 时 MCP `read_session` 默认 **0**，会把 ring 里保留的历史全部读出；自动化巡检通常先用 `tailLines` 或 `next`，之后每次传上次响应里的 `cursor`。
- 返回 `more:true` 时立刻用返回的 `cursor` 续读；`dropped:{from,to}` 表示该区间已被 ring 淘汰，从 `to`/返回的 `cursor` 继续，或改用 `read_log`。
- 等待条件：默认静默 800ms；可给 `silence`、`pattern`（正则，匹配去 ANSI 文本尾部窗口）；`timeout` 默认 25000（上限 120000），超时返回 `timedOut:true` 不算错误，已收到内容仍在 `chunks` 里。

### 5.3 写入与等待：一次调用拿到命令结果

本地终端通常等提示符：

```jsonc
// write_session：向终端写入命令并等待提示符出现
{ "id": "<终端会话id>", "data": "ls -l", "mode": "line", "waitPrompt": true, "timeoutMs": 10000 }
```

串口或提示符识别不可靠时用 `pattern`（等输出匹配正则）或 `silence`（等输出静默指定毫秒），也可先写后用 `read_session` 等静默：

```jsonc
// write_session：写入后等到输出出现 __OK__ 标记
{ "id": "<会话id>", "data": "echo __OK__", "pattern": "__OK__", "timeoutMs": 10000 }
```

```jsonc
// 只写不等待
{ "id": "<会话id>", "data": "help", "mode": "line" }
```

- `mode:"line"`（默认）追加配置的行结束符并启用半行保护（人类在终端输入到一半时先补回车，避免两条命令粘连）；`mode:"raw"` 原样发送。等待条件优先级：`pattern`（非空正则）> `waitPrompt:true` > `silence`（>0 毫秒；0 等同不等待）。
- `cursor` 可选 number/string，指定本次返回从哪个游标开始（默认只看本次写入后的新输出）；`stripAnsi:true` 仅剥离返回文本中的 ANSI（不改存储）；`stripEcho:true` 剔除 200ms 内以本次写入内容开头的回显。
- `timeoutMs` 默认 10000；超时返回 `timedOut:true`，已收到的输出仍在 `chunks`，不要从头重读。返回还含 `written`（实际写入字节数）与 `cursor`。
- 发送信号：`{ "id": "<会话id>", "kind": "int" }` 发 Ctrl-C（0x03）；`kind:"break"` 发 0x00（不是串口线路 BREAK）。写入与信号同样受 `writerPolicy` 约束（见第 6 节）。

### 5.4 创建、改名、重配、重连与关闭

```jsonc
// 创建本地终端；cwd 省略时使用服务端默认工作目录（未设置时为 broker 项目根下的 tmp_cli）
{ "kind": "shell", "shell": "pwsh", "name": "build", "cwd": "<可选工作目录>" }
```

```jsonc
// 创建串口；先 list_ports 拿端口名，baudRate 省略默认 115200
{ "kind": "serial", "path": "COM11", "baudRate": 115200, "reuse": true }
```

- `shell` 可省略（用 broker 配置的默认终端：Windows 为 powershell，Linux 为 bash），也可填预设 `powershell/pwsh/cmd/bash/wsl` 或可执行路径；`args` 传启动参数，`cols/rows` 省略为 120/30。
- `reuse:true` 仅对串口 `path` 生效：同一设备已有会话且调用者可见时复用并返回已有会话，不占新配额；终端每次新建。
- 返回的会话 JSON 包含新 `id`。**创建成功后立即记住返回的 `id`**，不要假设 id 固定、不要复用已关闭会话；之后显式传 `id` 操作它；新会话不会变成 stdio 默认会话。
- 串口细参数可直接在创建时传：`dataBits`（5/6/7/8，默认 8）、`stopBits`（1/2，默认 1）、`parity`（none/even/odd/mark/space，默认 none）、`rtscts`（默认 false）；`encoding`（utf8/gbk/binary）与创建时 `writerPolicy`（shared/exclusive-lease/human-only）同样可直接传。

```jsonc
// 改名：只改显示名
{ "id": "<会话id>", "name": "构建终端" }
```

```jsonc
// 重配：改工作目录（终端会重启进程，正在跑的命令会被结束）
{ "id": "<会话id>", "cwd": "<新目录>" }
```

```jsonc
// 重配：把会话写策略设为独占租约
{ "id": "<会话id>", "writerPolicy": "exclusive-lease" }
```

```jsonc
// 手动重连：串口按当前参数重开；终端仅重建订阅/记 sys 事件，不重启进程
{ "id": "<会话id>" }
```

```jsonc
// 关闭并销毁会话，释放设备与租约；关闭后不要复用该 id
{ "id": "<会话id>" }
```

`reconfigure_session` 的 `path`/`baudRate`/`dataBits`/`stopBits`/`parity`/`rtscts` 会重开串口；`shell`/`cwd`/`args` 会重启终端进程；`writerPolicy` 立即生效且不清除现有租约；不接受 `name`（用 `rename_session`）。`close_session` 的权限：agent 角色只能关闭自己创建的会话，operator 可关闭任意会话；关闭不会删除磁盘 journal，历史仍可用 `read_log` 查询（受范围约束）。

### 5.5 事件长轮询：发现新会话与状态变化

```jsonc
// 等待最多 25 秒，接收全部类型的可见事件，每次最多 100 条
{ "since": 0, "timeoutMs": 25000, "limit": 100 }
```

```jsonc
// 只关注新会话与租约事件
{ "kinds": ["session_created", "lease_claimed", "lease_released"], "timeoutMs": 30000 }
```

- 7 种事件：`session_created`、`session_closed`、`session_state`、`session_renamed`、`session_reconfigured`、`lease_claimed`、`lease_released`。每条事件含 `{id, type, ts, sessionId, actor, data}`；`id` 在 broker 进程内单调递增。
- 返回 `{events, next, timedOut, dropped?}`。把响应里的 **`next` 作为下一次的 `since`** 即可不重不漏；省略 `since` 只看调用之后的新事件；显式 `since:0` 可回放当前缓冲。
- `timeoutMs` 默认 25000、上限 30000；`timeoutMs:0` 立即返回；超时返回 `timedOut:true` 与空事件（或已收集事件）不是错误。`limit` 默认 100、上限 500。
- 缓冲容量 1000 条、只在内存；长时间落后可能出现 `dropped:{from,to}` 缺口，从 `next` 继续即可。只返回调用者 scope 可见会话的事件。

> **“自动接管新会话”的关键**：broker 不会主动唤醒模型。智能体需要自己（或被提示词/定时任务安排）在循环中调用 `wait_events`，收到 `session_created` 后把事件里的 `sessionId` 当作新会话 id 去 `read_session`/`write_session`；这不是后台守护进程自动替你执行。

### 5.6 查历史：read_log

```jsonc
// 从磁盘 journal 查包含 panic 的历史块（区分大小写的字面子串，不是正则）
{ "id": "<会话id>", "grep": "panic", "limit": 200 }
```

```jsonc
// 从第 1201 条之后继续翻页
{ "id": "<会话id>", "sinceSeq": 1201, "limit": 2000 }
```

返回 `{chunks:[{seq, ts, dir, source, text}]}`，包含 out/in/sys，不剥 ANSI、不转 GBK。`grep` 是区分大小写的字面子串；`sinceSeq` 默认 1（可传 ≥0 整数）；`limit` 默认 2000、上限 10000。翻页用最后一条的 `seq + 1` 作为下次 `sinceSeq`。日志可跨 broker 重启、会话删除后仍可读，但仍受连接 scope 约束：重启后 `owned` 归属只对当前进程内新建的会话有效，要查更早历史用 `all`/`selected` 连接或 operator。

### 5.7 租约

见下一节 `lease_session` 的完整说明。

### 5.8 主动查用法：`get_usage`（15 个工具含它自己）

连接后智能体已收到简版 `instructions`；遇到不确定的参数、默认值、错误码或协作流程时，让它调用 `get_usage` 自己查：

```jsonc
// 全部工具速查（15 个工具的签名、一句话用途）、通用规则、当前调用环境（stdio 默认会话）
{}
```

```jsonc
// 单个工具：完整参数表（必填/可选、类型、枚举、参数说明）、调用形式、示例与注意事项
{ "tool": "write_session" }
```

```jsonc
// 主题说明：quickstart / sessions / reading / writing / lease / events / access / errors
{ "topic": "lease" }
```

- **纯本地**：`get_usage` 不调用 broker REST、不访问会话、不消耗配额、不改会话状态、不产生 `mcp.tool_call` 或其他会话审计；经 stdio 桥调用时即使 broker 未启动或暂时不可达也能返回说明。HTTP `/mcp` 本身依赖 broker，仍需有效 Bearer 才能建立 MCP 会话。任何有效角色（含 viewer）可调用。
- **返回格式**：内容是可读的 Markdown 文本（不是 JSON）。`tool` 查询覆盖全部 15 个工具（包括 `get_usage` 自己）；每项的示例都按真实入参对象书写，可直接改为工具调用参数。文本末尾会提示当前环境：stdio 带 `--session` 时显示默认会话 id（省略 `id` 时使用、显式 `id` 优先），HTTP 或未传 `--session` 时提示“没有默认会话，带 `id` 的工具必须显式传 `id`”。
- **主题说明**：`quickstart`（最短上手流程）、`sessions`（创建/管理会话与访问规则）、`reading`（读取与历史）、`writing`（写入、等待、信号与写策略）、`lease`（租约完整语义与错误码）、`events`（事件长轮询）、`access`（角色/范围/配额/凭据）、`errors`（错误码与处理）。
- **错误**：`tool` 与 `topic` 同时传、传入非字符串、未知工具名或未知主题名都会返回 `isError: true` 的 `ApiError: BAD_REQUEST: …`，并列出可选工具/主题；不调用任何 broker API。参数以 `tools/list` 的 inputSchema 为准，`get_usage` 文本是面向智能体的简版。
- **在提示词里引导**：可以在智能体的系统提示或首个任务里加一句——“不确定 ttyhub MCP 工具的参数、默认值或错误处理时，先调用 `get_usage`（可指定 `tool` 或 `topic`）查询用法后再执行；不要凭猜测重试。”

## 6. 多智能体协作与权限

### 6.1 `writerPolicy` 写策略

每个会话的有效策略来自 `params.writerPolicy`，缺省取配置 `config.defaults.writerPolicy`（默认 `shared`）。可用 `reconfigure_session({id, writerPolicy})` 或 REST `PATCH /api/v1/sessions/:id` 修改，立即生效。角色按请求时的实时角色判定（连接被改为 `viewer` 立即只读，改为 `operator` 立即豁免）。

| 策略 | `operator` 角色（静态 operator、cookie、operator 角色连接） | `agent` 角色（静态 agent、agent 角色 AgentConnection、旧会话专属 agent token） |
| --- | --- | --- |
| `shared`（默认） | 允许写入/信号，无需租约 | 允许写入/信号，无需租约（并发写只是串行化，不会阻止交叉输入） |
| `exclusive-lease` | 允许，无需租约、不续租也不抢占他人租约 | 必须持有该会话自己的活跃租约：无租约/已过期 → `423 LEASE_REQUIRED`；被他人持有 → `423 LEASE_HELD`；持有则允许 |
| `human-only` | 允许 | 写入与信号一律 `403 WRITER_POLICY_DENIED`，不写入任何字节 |

- 策略只约束**字节写入**（`write_session`/REST write/signal/WS input）；不限制改名、重配、重连、关闭与租约管理。
- `operator` 角色始终豁免，意味着它可作为管理员穿插输入或强制释放租约——这是管理权限，不是硬隔离；不要把 `operator` 角色交给不受信任的智能体。需要严格只允许人工输入时用 `human-only`，但 operator 连接仍能写。

### 6.2 租约：`lease_session`

| `action` | 行为 | 失败/注意 |
| --- | --- | --- |
| `claim` | 无活跃租约或已过期则新建（默认 TTL 30000ms）；自己是持有者则延长；发 `lease_claimed` | 他人持有且未过期 → `423 LEASE_HELD`（detail 含 holder/expiresAt） |
| `renew` | 仅当自己持有且未过期时延长，否则 → `409 LEASE_NOT_HELD`；他人持有 → `423 LEASE_HELD`；省略 `ttlMs` 沿用现有 TTL | 过期后需重新 `claim`；被 operator 强制释放后不能靠 renew 复活 |
| `release` | 自己持有则释放并发 `lease_released`；无活跃租约返回 `released:false`（幂等） | 他人持有 → `423 LEASE_HELD`；`force:true` 仅实时 `operator` 可用，可释放任何人的租约（否则 `403 FORBIDDEN`） |
| `status` | 只读查询 `{sessionId, writerPolicy, lease}` | 任何有效身份可查（viewer 也可） |

- `id`：会话 id（stdio 可省略用默认会话）；`action` 必填；`ttlMs` 为整数 5000–300000，默认 30000；`force` 仅 `release` 且 operator 可用。
- `owner` 是调用者 `actor`（如 `agent:ag_…`、`static:agent`）；同一连接的多个 MCP 会话共享 owner。会话同一时刻只有一个活跃持有者；TTL 过期按需惰性判定，没有过期事件。
- **写等待自动续租**：写入（`write_session`/REST write/WS input）期间，若调用者当时已是该会话活跃租约的 owner，服务端每 1000ms 自动把 `expiresAt` 延长 `now + 现有 ttlMs`，覆盖写入与 `waitFor` 等待，直到请求完成/失败/客户端断开。**完成后不会自动释放显式租约**，需要你 `release`（或等 TTL 过期）。如果期间被 operator 强制释放或过期，后续续租不会复活租约。
- 租约只在 broker 进程内存在；重启清空；会话被 `close_session`/`DELETE` 删除时清理并发出 `lease_released`（`reason:"session_closed"`）。
- 返回结构：`status` → `{sessionId, writerPolicy, lease}`；`claim`/`renew` 返回同形且 `lease` 非空；`release` 额外返回 `released`、`releasedOwner`、`lease:null`。

典型调用序列：

```json
{ "id": "<会话id>", "action": "claim", "ttlMs": 60000 }
```

```json
{ "id": "<会话id>", "action": "renew" }
```

```json
{ "id": "<会话id>", "action": "release" }
```

operator 清理掉线持有者的租约：

```json
{ "id": "<会话id>", "action": "release", "force": true }
```

### 6.3 完整协作演练：两个智能体共用一个人工打开的终端

1. 人工在网页建好一个终端会话（如名为 `build`），用 operator 记下它的 `id`。
2. operator 新建两个 `AgentConnection`：`builder-a` 与 `builder-b`，都设 `role:"agent"`、`scope:"selected"`、`sessionIds:["<该会话id>"]`、`maxSessions` 按需；各自保存一次性 token 并配置到对应客户端。
3. operator 把该会话设为 `writerPolicy:"exclusive-lease"`（可用 `reconfigure_session`，或网页编辑会话设置/HTTP PATCH；若希望从创建时就用，也可 HTTP `POST /sessions` 带 `writerPolicy`）。
4. 让 `builder-a` 执行任务：它在写之前先 `lease_session {id, action:"claim"}`，拿到租约后 `write_session` 执行命令；长任务等待期间服务端自动续租；任务完成后 `lease_session {id, action:"release"}`。
5. 同时 `builder-b` 仍然可以 `read_session`/`tailLines` 读同一会话的输出与日志，但若它在 A 持租约时直接 `write_session`/`signal_session`，会得到 `423 LEASE_HELD`（若无人持租约则是 `423 LEASE_REQUIRED`）；它可以先 `status` 查看持有者。
6. 若 A 掉线/卡住，operator 可 `lease_session {id, action:"release", force:true}` 立即收回，让 B 领取；否则等 TTL 过期。审计里可按连接看到谁在何时领租、写入、释放。

给两个智能体的提示词要点：

```text
使用 ttyhub 的 MCP 工具操作会话 <id>：列表和读取随时可做；写入或发信号前先 lease_session status，
若 writerPolicy 是 exclusive-lease：没有租约就 claim，被他人持有（423 LEASE_HELD）就等待或先汇报，
不要反复重试写入；持有租约时执行：<你的命令/任务>；完成后 release。每次写入/信号前确认自己仍是持有者。
```

### 6.4 范围、配额与审计的实际表现

- **范围过滤**：`list_sessions` 与 `/events` 只反映调用者 scope 可见的会话；对可见范围外的会话做读、写、信号、日志、导出、租约、改名/重配/删除等返回 `403 SESSION_OUT_OF_SCOPE`（不泄露其内容）。`owned` 连接看不到人工在网页创建的会话是常见“为什么 list_sessions 是空的”原因——改用 `selected`/`all`，或让它自己 `create_session`。
- **配额**：`AgentConnection` 新建会话时统计该连接名下 `starting/running/reconnecting` 的会话，达到该连接的 `limits.maxSessions` 返回 `429 AGENT_LIMIT_REACHED`；关闭自己的会话或等终端退出（`closed`）即释放额度。`reuse:true` 复用已有串口不占新额。另有全局会话配额（配置项 `limits.maxSessions`，默认 16；超出返回 `429 QUOTA_EXCEEDED`）。
- **审计**：记录写/读/管理/租约动作与 MCP 工具调用（`mcp.tool_call`），包含 actor、连接、动作、会话、结果、错误码等；不记录 token；`session.write` 的 `dataPreview` 保留写入内容前约 200 码点。operator 可在网页审计页或 `GET /api/v1/audit` 分页筛选。`audit.jsonl` 只追加、不自动轮转，长期运行请保护并定期归档；`tmp/` 不属交付，但 `audit.jsonl` 可能含业务内容，不应随意分享。

## 7. 场景配方（可直接改写的提示词）

### 7.1 让一个智能体“接管全部会话”

- 连接建议：`role:"agent"` + `scope:"all"`，足以读取/写入/新建/关闭自己创建的会话；若确实需要它关闭**别人创建的**会话，才用 `role:"operator"` + `scope:"all"`（仅可信智能体）。
- broker 不会主动唤醒智能体：需要在客户端里开一个会话给它这段提示词，或由客户端的定时任务/循环反复调度它。

```text
你是 ttyhub 的会话调度助手。请按下面流程工作：
1. 先调用 whoami，确认你的角色、scope 与 maxSessions；再调用 list_sessions 和 list_ports。
2. 对每个可见且 running 的会话，用 read_session({id, tailLines: 40, stripAnsi: true}) 看最近输出，汇报各会话状态。
3. 对需要执行任务的会话 <id 或名称>：先看 writerPolicy 与 lease；若为 exclusive-lease，先 lease_session claim，成功后 write_session 执行
   <具体任务>，完成（或失败）后 release；若返回 LEASE_HELD/LEASE_REQUIRED，不要反复重试写，先汇报或等待。
4. 如果需要一个新终端，用 create_session 创建 shell 会话，立刻记住返回的 id，再用 write_session 操作；串口会话先 list_ports 选空闲端口。
5. 只操作：<明确列出允许你改动的会话/命令范围>。完成后汇报每一步的结果；不要泄露 token。
```

若要让它**持续**发现新会话：在它的工作流里加一步“记录 wait_events 返回的 next，循环调用 wait_events({since: next, kinds:['session_created','session_closed'], timeoutMs: 30000})；收到 session_created 后把事件中的 sessionId 当作新会话 id 去读/操作”。注意这是智能体主动轮询事件，不是服务端推送唤醒模型。

### 7.2 让智能体自动创建会话并完成一次性任务

- 连接建议：`role:"agent"` + `scope:"owned"`（它只需看到自己新建的会话）+ `maxSessions` 足够（如 2–4）。
- 任务结束它可 `close_session` 关闭自己创建的会话以释放设备和配额；人工的会话不受影响。

```text
请用 ttyhub 的 MCP 工具完成一次性任务：<任务描述>。
先 whoami 和 list_ports；用 create_session 创建一个适合的会话（需要 shell 时指定 shell 与 cwd；需要串口时选空闲端口并传 path 与 baudRate），
记住返回的新 id，用 write_session 下发命令并等待结果，必要时 read_session 续读；任务完成后关闭你创建的会话并汇报输出摘要和你使用的 id。
```

### 7.3 只读巡检助手

- 连接建议：`role:"viewer"` + `scope:"all"`。它不能写、发信号、创建、关闭会话，适合定时汇报或手机/旁观场景。

```text
你是只读巡检助手。调用 list_sessions 列出所有会话，对每个 running 会话调用 read_session({id, tailLines: 30, stripAnsi: true})，
检查是否有错误关键字：<列表>；如发现异常，汇报会话名称、id 与相关行，不要尝试写入或修复。
```

## 8. 排障与已知边界

### 8.1 常见错误与处理

| 现象/工具返回（文本包含） | 含义与处理 |
| --- | --- |
| `missing id：当前 MCP 没有 --session 默认会话…` | stdio 没配 `--session` 且调用时没传 `id`；先 `list_sessions` 拿 id 显式传入，或给 stdio 加 `--session` |
| `ApiError: UNAUTHORIZED` | token 错/已轮换/未带 Bearer；检查配置是否用了新 token、是否为 `AgentConnection` token（不能用于 `/login`/WS） |
| `ApiError: AGENT_REVOKED`（401） | 连接已吊销；新建连接或换用有效凭据 |
| `ApiError: SESSION_OUT_OF_SCOPE`（403） | 会话不在该连接 scope 内：改 `selected`/`all`，或让连接自己创建会话 |
| `ApiError: WRITER_POLICY_DENIED`（403） | 会话是 `human-only`，agent 角色被拒绝写入/信号；换 operator 角色或改策略 |
| `ApiError: LEASE_REQUIRED`（423） | `exclusive-lease` 会话当前无人持租约，agent 写入前先 `lease_session claim` |
| `ApiError: LEASE_HELD`（423） | 别人正持有租约；读仍可继续，等待/协调或让 operator `force` 释放，不要重试风暴 |
| `ApiError: LEASE_NOT_HELD`（409） | `renew` 时自己的租约已过期或被释放；重新 `claim` |
| `ApiError: AGENT_LIMIT_REACHED`（429） | 达到 `maxSessions`；关闭自己不再用的会话、等终端退出或调高上限 |
| `ApiError: AGENT_NAME_CONFLICT`（409）/`AGENT_INACTIVE`（409） | 名称重复（含已吊销）/对已吊销连接编辑或轮换；换名或新建 |
| HTTP `/mcp` 返回 `404 Session not found` | MCP 会话在 broker 重启/被关闭后失效，通常重启客户端或重新初始化连接即可 |
| `401`/`403` 模板含真实 token 请求被拒 | 只有实时 `operator` 能请求真实 token 模板；非 operator 使用占位符模板 |
| 终端 `waitPrompt` 常超时 | 提示符识别不到：改用 `pattern` 结束标记或先 write 再用 `read_session` 等静默；串口不要依赖 `waitPrompt` |
| 列表里没有已有会话 | 连接 scope 为 `owned` 只看自建会话；改 `selected`/`all` 或检查是否被吊销/会话已关闭 |

更完整的错误码与平台问题（串口打不开、驱动、实时保存等）见 [排错](troubleshooting.md) 与 [AI 与 MCP 接入的错误速查](mcp.md#工具错误速查)。

### 8.2 已知限制（使用前请知悉）

1. **HTTP `/mcp` 外层断开取消等待（已实现）**：直连 REST/WS/stdio 以及经 Streamable HTTP `/mcp` 内嵌的 `write_session`/`wait_events`，在客户端断开或外层请求取消后会取消内嵌等待并停止续租（HTTP 通过内部 `x-ttyhub-abort-id` 关联 inject 请求）。请求正常完成后仍不会自动释放显式租约；掉线后若要立即让出租约，由 operator 调 `lease_session {action:"release", force:true}` 或等 TTL 过期。
2. **进程内状态不持久化**：会话本身、ring 缓冲、租约、事件缓冲/游标、HTTP MCP 会话、`owned` 归属历史只在当前 broker 进程内存在，重启 `serve` 后清空（客户端需重新初始化，租约需重新 claim）。持久化的只有配置/静态 token、`agents.json`、`audit.jsonl` 与各会话的磁盘 journal（`read_log` 可查历史）。
3. **operator 不是硬隔离**：`operator` 角色（含 operator 角色连接）豁免 `writerPolicy`，可关闭任意会话、管理连接、看审计、`force` 释放租约。请只给可信智能体；普通智能体使用 `agent` 或 `viewer`。静态 `agent` token 仍是旧的全局权限，要隔离请用独立 `AgentConnection`。
4. **模板与实际第三方客户端**：模板只生成文本并做格式校验；不自动安装/改写客户端配置。DSH 与 Claude Desktop 只提供 stdio 模板；stdio 模板里的 `command`/入口/`cwd` 取自 broker 进程真实路径，只适用于能访问这些路径且装有 Node 的机器。Codex HTTP 的真实 token 只放环境变量。各客户端配置字段可能随版本变化，以客户端文档为准。
5. **传输安全**：`/mcp` 与 REST 为明文，无内置 TLS/OAuth/CORS/DCR；默认监听 `0.0.0.0`。只建议本机或可信局域网使用；对外请加 TLS 反代与来源限制，并绑 `127.0.0.1`（如仅本机）。token 就是凭据。
6. **租约与写策略的边界**：`exclusive-lease`/`human-only` 只约束 agent 角色的写入/信号；不限制改名、重配、重连/关闭与租约管理。`shared` 下服务端只保证单次写入原子串行，不阻止多个智能体交叉输入；需要协作请显式使用 `exclusive-lease`。自动续租为 1 秒节拍最佳努力；过期无事件（懒判定）。
7. **`/mcp` 会话**：默认空闲 10 分钟回收；重启 broker、轮换或吊销凭据都需要客户端重新初始化；同一凭据默认每分钟最多 600 次请求（`limits.mcpRequestsPerMinute`，`0` 关闭）。GET SSE 仅协议兼容，broker 不推送资源通知，协作事件用 `wait_events`。
8. **审计**：`audit.jsonl` 按 `limits.auditMaxBytes`（默认 10 MiB）轮转为 `audit.jsonl.1` 并只保留 1 份备份（`0` 关闭），没有按时间清理；异步写盘失败可能缺条，损坏行跳过不修复；`dataPreview` 含写入内容前约 200 码点，可能敏感。请保护并归档审计文件。
9. **旧单会话 MCP 与会话专属 token**：只存在内存，随会话删除或 serve 重启失效；不含范围/配额/持久化/HTTP 模板。静态 token 轮换后仍需重启 serve 才生效。
10. **其他边界**：历史 `/log`、`/export` 仍按 UTF-8 解码原始字节；`stripEcho`、会话输出编码、`--restore`、`idleTimeoutMs`、串口重连配置、journal/audit 按大小轮转（保留 1 份 `.1`）均已实现。串口硬件与真实第三方桌面客户端未纳入自动化端到端验证，详见 [配置、数据与限制的已知限制](configuration.md#已知限制) 与 [最终验收报告 §6](superpowers/specs/2026-12-15-mcp-multi-client-acceptance.md)。

### 8.3 上线前的快速检查清单

- [ ] 已重启 `serve` 加载新版本；客户端 URL/命令指向正确的端口与 `/mcp` 或 `dist/index.js mcp`。
- [ ] 每个智能体有独立 `AgentConnection`，token 只从一次性响应/模板获取，未写进仓库或共享文档。
- [ ] `whoami` 显示的角色、scope、maxSessions 符合最小权限；不需要的管理权限没有给。
- [ ] 需要多人写同一会话时已设 `exclusive-lease` 并在提示词里约定 claim/release；HTTP 客户端设置了合理的 `timeoutMs`。
- [ ] `/mcp` 只在可信网络或 TLS 反代后暴露；`agents.json`、`audit.jsonl` 与 `config.json` 所在目录访问受控。
- [ ] 已知限制（特别是 HTTP 外层断开不取消内嵌等待、重启清空内存状态）已告知使用者。

---

**相关文档**：[MCP 接口参考（工具参数/错误码/模板字段）](mcp.md) · [HTTP 与 WebSocket API](http-api.md) · [网页控制台：智能体接入面板](web-console.md#智能体接入面板) · [配置、数据与限制](configuration.md) · [排错](troubleshooting.md) · [最终验收交付报告](superpowers/specs/2026-12-15-mcp-multi-client-acceptance.md)
