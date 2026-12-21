/**
 * MCP 使用说明（本地、无副作用）：连接时 initialize 返回简版 MCP_INSTRUCTIONS，
 * 智能体可随时调用 get_usage 主动查询工具参数、默认值、示例与主题说明。
 * 说明文本由工具定义 + 本文件的精选示例/主题生成，不读取磁盘文档、不访问 broker。
 */

export const USAGE_TOPICS = [
  "quickstart",
  "sessions",
  "reading",
  "writing",
  "lease",
  "events",
  "access",
  "errors",
] as const;

export type UsageTopic = (typeof USAGE_TOPICS)[number];

export interface UsageTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface UsageRequest {
  tool?: string;
  topic?: string;
  defaultSession?: string;
}

interface ParamSpec {
  type?: string | string[];
  enum?: unknown[];
  items?: { type?: string; enum?: unknown[] };
  description?: string;
}

const TOOL_SUMMARIES: Record<string, string> = {
  get_usage: "查询本 MCP 的参数使用说明（本地工具，不访问 broker）",
  create_session: "创建串口或终端会话；返回含新 id 的会话 JSON",
  list_ports: "列出 broker 主机串口及占用状态（打开串口前先调用）",
  list_sessions: "列出当前凭据可见的会话概览（id/state/next/writerPolicy/lease 等）",
  read_session: "读取会话输出：增量读，或 tailLines 取最近 N 行",
  write_session: "向会话写入并可选等待输出（一次调用拿命令结果）",
  signal_session: "向会话发送 Ctrl-C（int）或 break（0x00）",
  close_session: "关闭并销毁会话，释放设备与租约",
  wait_events: "长轮询协作事件（新会话、关闭、状态/改名/重配、租约变化）",
  rename_session: "修改会话显示名（不重连、不重启）",
  reconnect_session: "重连会话：串口重开；终端只记 sys 事件不重启进程",
  reconfigure_session: "重配串口/终端参数或 writerPolicy",
  read_log: "读取磁盘 journal 历史，可按字面子串 grep",
  lease_session: "管理写租约：claim / renew / release / status",
  whoami: "查看当前凭据的实时身份、角色、scope、limits 与 capabilities",
};

const TOOL_NOTES: Record<string, string[]> = {
  get_usage: [
    "纯本地工具：不访问 broker、不消耗会话配额、不产生会话操作或 mcp.tool_call 审计；经 stdio 桥调用时即使 broker 不可达也能返回说明（HTTP /mcp 本身依赖 broker 与已建立的 MCP 会话）。",
    "tool 与 topic 最多传一个；同时传返回 BAD_REQUEST。工具名或主题名未知也返回 BAD_REQUEST 并列出可选项。",
  ],
  create_session: [
    "返回的新 id 由服务端随机生成：立即记住返回的 id，不要假设固定 id，不要复用已关闭会话。",
    "shell：cwd 缺省为空时使用服务端默认工作目录（workspace.defaultDir / TTYHUB_WORKDIR，未设置时落到 broker 项目根下 tmp_cli）；cols 默认 120、rows 默认 30；shell 省略用服务端默认终端（Windows 为 powershell，Linux 为 bash）。",
    "serial：path 必填（先 list_ports）；baudRate 未传默认 115200；可传 dataBits(5/6/7/8，默认 8)、stopBits(1/2，默认 1)、parity(none/even/odd/mark/space，默认 none)、rtscts(默认 false)；reuse:true 仅对同一 path 的已有串口会话生效，命中返回已有会话；终端每次新建。",
    "encoding 可选 utf8/gbk/binary（省略用服务端 defaults.encoding，未设置时 utf8）；writerPolicy 可选 shared/exclusive-lease/human-only（省略用服务端 defaults.writerPolicy，未设置时 shared；创建后修改策略仅 operator 可做）。",
  ],
  list_ports: ["只列出 broker 主机检测到的串口及 CLI Server 自身占用；打开串口前先调用。"],
  list_sessions: [
    "只返回当前凭据 scope 可见的会话；next 可直接作为 read_session 只看新输出的初始 cursor。",
    "writerPolicy 是生效策略，lease 是当前租约实时快照；写入前先看这两项。",
  ],
  read_session: [
    "不传 cursor 时默认 0，会读出 ring 中保留的历史；只想看新输出请传 list_sessions 的 next 或上次响应 cursor。",
    "提供 tailLines（1–5000）即进入 tail 模式：忽略 cursor/until/timeout/maxBytes，同步立即返回最近 N 行 out 输出；返回 tail={lines,returnedLines,text,truncated,evicted}，cursor=当前 lastSeq，可继续增量读。",
    "tail.evicted:true 表示 ring 曾淘汰输出，最近 N 行可能不完整，完整历史用 read_log；text 默认保留 ANSI，stripAnsi:true 仅剥离返回文本。",
    "非 tail 模式：silence 默认 800ms；pattern 是正则（匹配去 ANSI 的尾部窗口）；timeout 默认 25000（上限 120000）；maxBytes 默认 256KiB（上限 4MiB）；超时返回 timedOut:true 不算错误。",
    "返回 more:true 时立即用返回的 cursor 续读；dropped:{from,to} 表示该区间已被 ring 淘汰，从返回 cursor 继续或改用 read_log。",
  ],
  write_session: [
    "mode 默认 line（追加配置的行结束符并启用半行保护）；raw 原样写入。等待条件优先级：pattern（非空正则）> waitPrompt:true > silence（>0 毫秒静默；0 等同不等待）；都不给则写完立即返回当前可读输出。",
    "timeoutMs 默认 10000；超时返回 timedOut:true，不算失败，已收到的输出仍在 chunks 里，用返回 cursor 继续读即可。",
    "cursor 可选 number|string，指定本次返回的起始游标（默认从写入前最新 seq 开始，只看写入后的输出）；stripAnsi:true 仅剥离返回文本中的 ANSI。",
    "本地终端推荐 waitPrompt:true；串口或提示符识别不可靠时改用 pattern（如先输出结束标记再匹配）或 silence 等静默。",
    "stripEcho:true 时，若写入后 200ms 内到达的首段输出以本次写入内容开头，会从返回文本中剔除该回显及紧跟的一个换行（不改存储/ring/journal）。",
    "受实时 writerPolicy 约束：exclusive-lease 下 agent 角色写前必须持有该会话租约（先 lease_session claim）；human-only 下 agent 被拒；operator 角色始终豁免。",
  ],
  signal_session: [
    "kind=int 写入 Ctrl-C（0x03）；kind=break 写入 0x00（不是串口线路 BREAK）。",
    "signal 与写入同样受 writerPolicy 约束（exclusive-lease 需持租约，human-only 拒绝 agent）。返回 {ok:true,seq}。",
  ],
  close_session: [
    "销毁会话：关闭设备/进程、清理租约并发 session_closed 事件；关闭后不要复用该 id。",
    "权限：agent 角色只能关闭自己创建的会话；operator 可关闭任意会话；viewer 不可。磁盘 journal 仍保留，后续可按权限用 read_log 查询。",
  ],
  wait_events: [
    "把响应 next 作为下一次的 since 即可不重不漏；省略 since 只看调用之后的新事件；显式 since=0 可回放当前缓冲。",
    "timeoutMs 默认 25000、上限 30000（0 立即返回）；超时返回 timedOut:true 不算错误；limit 默认 100、上限 500。",
    "事件只含可见会话；缓冲 1000 条且只在内存，落后被淘汰时返回 dropped:{from,to}。broker 不主动唤醒模型：要自动接管新会话需智能体自己循环调用 wait_events。",
  ],
  rename_session: ["只改显示名；name trim 后 1–64 字符且不含控制字符；名称实际变化时发 session_renamed 事件，不重开设备/不重启进程。"],
  reconnect_session: ["串口：关闭并按当前参数重新打开；本地终端：只记 sys 事件/重建订阅，不重启进程，也不会复活已退出的终端。"],
  reconfigure_session: [
    "至少提供 path、baudRate、dataBits、stopBits、parity、rtscts、shell、cwd、args、writerPolicy 之一；不接受 name（用 rename_session）。",
    "串口字段 path/baudRate/dataBits/stopBits/parity/rtscts 重开串口（失败保留原参数并尝试恢复原端口）；shell/cwd/args 重启终端进程（正在执行的命令会被结束）；writerPolicy 立即生效且不清除现有租约。",
  ],
  read_log: [
    "读磁盘 journal（含 out/in/sys），UTF-8 文本、不剥 ANSI、不转 GBK；grep 是区分大小写的字面子串（不是正则）。",
    "sinceSeq 默认 1（可传 ≥0 整数），limit 默认 2000（服务端上限 10000），翻页用最后一条 seq+1。",
    "可跨重启/会话删除后仍可读，但受调用者 scope 约束；重启后 owned 连接的旧历史归属不保留。",
  ],
  lease_session: [
    "owner 是调用者 actor（如 agent:<id>、static:agent）；同一连接的多个 MCP 会话共享 owner。ttlMs 为 5000–300000 的整数，默认 30000；省略时 renew 沿用现有 TTL。",
    "claim：无租约/已过期则新建，自己持有则延长；他人持有未过期 → 423 LEASE_HELD。renew：未持有或已过期 → 409 LEASE_NOT_HELD；他人持有 → 423 LEASE_HELD。",
    "release：自己持有则释放；无活跃租约返回 released:false；他人持有 → 423 LEASE_HELD。force:true 仅实时 operator 且仅用于 release，可释放任意人的租约。",
    "status 任何有效身份可查（viewer 可读），返回 {sessionId,writerPolicy,lease}。租约只在当前 broker 进程内存，重启清空；过期惰性判定、无过期事件；会话关闭/删除时清理。",
    "写等待期间若调用者已是活跃 owner，服务端每 1000ms 自动续租直到请求结束；请求结束后不会自动释放，完成后请 release 或等 TTL 过期。",
  ],
  whoami: ["任何有效身份可调用；返回 actor、role、via、credentialKind、connectionId、connectionName、client、scope、sessionIds、limits 与 capabilities。"],
};

const TOOL_EXAMPLES: Record<string, { title: string; args: Record<string, unknown> }[]> = {
  get_usage: [
    { title: "全部工具速查", args: {} },
    { title: "查单个工具的完整参数与示例", args: { tool: "write_session" } },
    { title: "查主题说明", args: { topic: "lease" } },
  ],
  create_session: [
    { title: "本地终端", args: { kind: "shell", shell: "pwsh", name: "build", cwd: "<工作目录>" } },
    { title: "串口（先 list_ports；reuse:true 可复用同一端口的已有会话）", args: { kind: "serial", path: "COM11", baudRate: 115200, reuse: true } },
    { title: "串口细参数与写策略", args: { kind: "serial", path: "COM11", baudRate: 9600, dataBits: 7, stopBits: 2, parity: "even", rtscts: true, encoding: "gbk", writerPolicy: "exclusive-lease" } },
  ],
  list_ports: [{ title: "列出串口与占用", args: {} }],
  list_sessions: [{ title: "查看可见会话概览", args: {} }],
  read_session: [
    { title: "看最近 40 行（去 ANSI）", args: { id: "<会话id>", tailLines: 40, stripAnsi: true } },
    { title: "增量读：cursor 用上次返回值或 list_sessions.next", args: { id: "<会话id>", cursor: "<上次 cursor 或 next>", silence: 800, timeout: 25000, stripAnsi: true } },
  ],
  write_session: [
    { title: "本地终端执行并等提示符", args: { id: "<终端会话id>", data: "ls -l", mode: "line", waitPrompt: true, timeoutMs: 10000 } },
    { title: "用结束标记等待（串口/提示符不稳时）", args: { id: "<会话id>", data: "echo __DONE__", pattern: "__DONE__", timeoutMs: 10000 } },
    { title: "等输出静默并剥 ANSI", args: { id: "<会话id>", data: "status", silence: 300, stripAnsi: true, cursor: 0, timeoutMs: 10000 } },
  ],
  signal_session: [{ title: "发送 Ctrl-C", args: { id: "<会话id>", kind: "int" } }],
  close_session: [{ title: "关闭并销毁会话", args: { id: "<会话id>" } }],
  wait_events: [
    { title: "等待任意新事件 25 秒", args: { timeoutMs: 25000, limit: 100 } },
    { title: "从游标续等新会话与租约事件", args: { since: 0, kinds: ["session_created", "lease_claimed", "lease_released"], timeoutMs: 30000 } },
  ],
  rename_session: [{ title: "改名", args: { id: "<会话id>", name: "构建终端" } }],
  reconnect_session: [{ title: "重连", args: { id: "<会话id>" } }],
  reconfigure_session: [
    { title: "切换写策略为独占租约", args: { id: "<会话id>", writerPolicy: "exclusive-lease" } },
    { title: "修改终端工作目录（会重启终端进程）", args: { id: "<会话id>", cwd: "<新工作目录>" } },
  ],
  read_log: [{ title: "按字面子串查历史", args: { id: "<会话id>", grep: "panic", sinceSeq: 0, limit: 200 } }],
  lease_session: [
    { title: "领取（默认 TTL 30s；可显式给 ttlMs）", args: { id: "<会话id>", action: "claim", ttlMs: 60000 } },
    { title: "续租", args: { id: "<会话id>", action: "renew" } },
    { title: "完成后释放", args: { id: "<会话id>", action: "release" } },
    { title: "operator 强制释放", args: { id: "<会话id>", action: "release", force: true } },
    { title: "查看当前策略与租约", args: { id: "<会话id>", action: "status" } },
  ],
  whoami: [{ title: "查看当前身份与能力", args: {} }],
};

const TOPIC_TEXT: Record<UsageTopic, string> = {
  quickstart: `# 快速上手（quickstart）

1. 先确认身份与范围：\`whoami({})\`、\`list_sessions({})\`、\`list_ports({})\`。
2. 看最近输出：\`read_session({"id":"<会话id>","tailLines":40,"stripAnsi":true})\`；之后用返回的 cursor 或 list_sessions 的 next 做增量读。
3. 在终端执行命令：\`write_session({"id":"<会话id>","data":"ls -l","mode":"line","waitPrompt":true,"timeoutMs":10000})\`。串口或提示符识别不可靠时改用 \`pattern\`（如命令输出 \`__DONE__\` 后传 \`"pattern":"__DONE__"\`），或写后用 read_session 等静默。
4. 没有合适会话时创建：\`create_session({"kind":"shell","shell":"pwsh","name":"build"})\`；串口先 list_ports 再 \`create_session({"kind":"serial","path":"COM11","baudRate":115200})\`；**立即记住返回的新 id**。
5. 多个智能体写同一终端：会话 writerPolicy 为 exclusive-lease 时，agent 角色写前先 \`lease_session({"id":"<会话id>","action":"claim"})\`，完成后 \`lease_session({"id":"<会话id>","action":"release"})\`；human-only 下 agent 角色不能写/信号；operator 角色豁免。
6. 随时调用 \`get_usage({"tool":"<工具名>"})\` 查看该工具完整参数、默认值、示例与注意事项；或 \`get_usage({"topic":"<主题>"})\` 查主题：${USAGE_TOPICS.join(" / ")}。`,

  sessions: `# 会话与访问（sessions）

- 会话是 broker 进程持有的串口或本地终端（PTY）；会话存在于当前 broker 进程内存，重启后清空。\`id\` 随机生成，不要复用已关闭会话。
- \`list_sessions({})\` 只返回当前凭据 scope 可见的会话：\`id/kind/name/state/head/next/createdAt/lastActivityAt/lastOutputAt/createdBy/createdByActor/createdByConnectionId/params/writerPolicy/lease\` 等。\`next\` 可作为只看新输出的初始 cursor。
- \`list_ports({})\` 列出 broker 主机串口及占用（\`busy/sessionId\`）；只反映 CLI Server 自身占用。
- \`create_session({kind:"serial"|"shell", ...})\`：
  - shell：\`shell\` 可填 powershell/pwsh/cmd/bash/wsl 或可执行路径，省略用服务端默认；\`args\` 为字符串数组；\`cwd\` 省略为空时使用服务端默认工作目录（\`workspace.defaultDir\` / \`TTYHUB_WORKDIR\`，未设置时为 broker 项目根下 \`tmp_cli\`）；\`cols\` 默认 120、\`rows\` 默认 30；\`name\` 可选。
  - serial：\`path\` 必填（先 list_ports）；\`baudRate\` 默认 115200；\`reuse:true\` 仅对同 path 的已有串口会话生效，命中返回已有会话；同一端口同一时刻只能一个会话；终端每次新建。
  - serial 细参数：\`dataBits\`（5/6/7/8，默认 8）、\`stopBits\`（1/2，默认 1）、\`parity\`（none/even/odd/mark/space，默认 none）、\`rtscts\`（默认 false）；\`encoding\` 可选 utf8/gbk/binary；\`writerPolicy\` 可选 shared/exclusive-lease/human-only（创建后仅 operator 可改）。
- \`rename_session({id?,name})\`：trim 后 1–64 字符且无控制字符；只改名，不重开设备/不重启进程。
- \`reconfigure_session({id?, ...})\`：至少提供 \`path/baudRate/dataBits/stopBits/parity/rtscts/shell/cwd/args/writerPolicy\` 之一；串口字段重开串口，shell/cwd/args 重启终端进程；writerPolicy 为 shared|exclusive-lease|human-only，立即生效且不清除现有租约；不接受 name。
- \`reconnect_session({id?})\`：串口按当前参数重开；终端只记 sys 事件/重建订阅，不重启进程，也不会复活已退出的终端。
- \`close_session({id?})\`：销毁会话、释放设备与租约、发 session_closed；agent 角色只能关闭自己创建的会话，operator 可关闭任意会话。关闭后不要复用 id；磁盘 journal 仍可用 read_log 查询（受 scope 限制）。
- 权限：viewer 只读；agent 读写可见会话并只能删自己创建的；operator 额外可管理连接、查看审计、关闭任意会话并豁免 writerPolicy。AgentConnection 的 scope 默认 owned、maxSessions 默认 8（1–64）；超出配额返回 AGENT_LIMIT_REACHED。详见 \`get_usage({"topic":"access"})\`。`,

  reading: `# 读取输出与历史（reading）

## read_session：两种模式
1. **最近行（tail）**：传 \`tailLines\`（整数 1–5000），同步立即返回最近 N 行 \`out\` 输出，忽略 cursor/until/timeout/maxBytes。
   - 返回 \`tail:{lines,returnedLines,text,truncated,evicted}\`；\`cursor=当前 lastSeq\`，之后从这个 cursor 做增量读不会重读旧块。
   - 只统计 ring 中仍保留的 out 文本（按 \\n 切行，\\r\\n 视为一个行结束符，末尾未换行的提示符也算一行）；不含 in/sys。
   - \`truncated:true\` 表示保留输出多于 N 行被截取；\`evicted:true\` 表示 ring 曾淘汰输出，此时最近 N 行可能不完整，\`dropped\` 可能给出缺口，完整历史用 read_log。
   - \`stripAnsi:true\` 只剥离返回文本的 ANSI，不改存储与 seq。
2. **增量读**：\`cursor\` 默认 0（会读出 ring 中保留的历史）；只想看新输出传 \`list_sessions\` 的 \`next\` 或上次响应里的 \`cursor\`。
   - \`silence\` 默认 800（毫秒）；\`pattern\` 是正则，对去 ANSI 文本的尾部约 4KB 窗口跨 chunk 匹配；同时给 silence 与 pattern 时先满足任一即返回。
   - \`timeout\` 默认 25000（服务端上限 120000）；\`maxBytes\` 默认 256KiB（上限 4MiB）；超时返回 \`timedOut:true\` 不算错误，已收输出仍在 \`chunks\`。
   - 返回 \`chunks/cursor/dropped/more/matched/timedOut/state\`；\`more:true\` 立即用返回的 cursor 续读；\`dropped:{from,to}\` 表示这一段已被 ring 淘汰，从 to/返回 cursor 继续或改用 read_log。
   - \`stripAnsi:true\` 只影响返回文本（默认 false）。

## read_log：磁盘历史
- 读 \`GET /log\` 的磁盘 journal，返回 \`{chunks:[{seq,ts,dir,source,text}]}\`，含 out/in/sys，UTF-8 文本、不剥 ANSI、不转 GBK。
- \`grep\` 是区分大小写的**字面子串**（不是正则）；\`sinceSeq\` 默认 1（可传 ≥0 整数）；\`limit\` 默认 2000（服务端上限 10000）；翻页用最后一条 \`seq + 1\` 作为下次 sinceSeq。
- 可跨 broker 重启、会话删除后仍可查，但受调用者 scope 约束；重启后 owned 连接的旧历史归属不保留。

## 示例
- \`read_session({"id":"<会话id>","tailLines":40,"stripAnsi":true})\`
- \`read_session({"id":"<会话id>","cursor":"<上次返回的下一游标>","silence":800,"timeout":25000})\`
- \`read_log({"id":"<会话id>","grep":"panic","sinceSeq":0,"limit":200})\``,

  writing: `# 写入与信号（writing）

- \`write_session({data, id?, mode?, waitPrompt?, pattern?, silence?, timeoutMs?, cursor?, stripAnsi?, stripEcho?})\`：\`data\` 必填字符串；\`id\` 省略时用 stdio 默认会话（HTTP 必须显式传）。
  - \`mode\`：\`line\`（默认）追加配置的行结束符并启用半行保护（人在终端输入到一半时先补回车，避免命令粘连）；\`raw\` 原样写入。
  - 等待条件优先级：\`pattern\`（非空正则）> \`waitPrompt:true\`（提示符）> \`silence\`（>0 毫秒静默；0 等同不等待）；都不给则写完立即返回当前可读输出。
  - \`timeoutMs\` 默认 10000；超时返回 \`timedOut:true\` 不算失败，已收输出仍在 \`chunks\`。
  - \`cursor\` 可选 number|string，指定返回起始游标（默认只看本次写入后的新输出）；\`stripAnsi:true\` 仅剥离返回文本中的 ANSI。
  - \`stripEcho:true\`：写入后 200ms 内到达且以本次写入内容开头的首段输出视为终端回显，从返回文本中剔除（不改存储）。
  - 返回 \`written\`（实际写入字节数）与 \`chunks/cursor/dropped/more/matched/timedOut/state\`。
- 使用建议：本地终端用 \`waitPrompt:true\`；串口不要依赖 waitPrompt（提示符识别不可靠），改用 \`pattern\`（先输出唯一结束标记如 \`__DONE__\` 再匹配它）或 \`silence\` 等静默。
- \`signal_session({id?, kind})\`：\`kind:"int"\` 发 Ctrl-C（0x03）；\`kind:"break"\` 发 0x00（不是串口线路 BREAK）；返回 \`{ok:true,seq}\`。
- \`writerPolicy\`（按请求时实时角色判定，策略只约束写入/信号/WS input，不限制改名/重配/重连/关闭/租约管理）：
  - \`shared\`（默认）：operator 与 agent 都允许，无需租约（服务端只做串行原子写，不阻止交叉输入）。
  - \`exclusive-lease\`：agent 角色必须持有该会话自己的活跃租约——无租约/过期 → \`423 LEASE_REQUIRED\`；被他人持有 → \`423 LEASE_HELD\`；operator 角色豁免（无需租约、不续租也不抢占）。
  - \`human-only\`：agent 角色的写入与信号一律 \`403 WRITER_POLICY_DENIED\`（不写入任何字节）；operator 角色仍允许。
  - writerPolicy 可用 \`reconfigure_session({id,writerPolicy})\`（或 REST PATCH）立即修改，缺省取配置 defaults.writerPolicy。
- 写等待自动续租：若写入/等待期间调用者当时已是该会话活跃租约 owner，服务端每 1000ms 自动延长 \`now + 现有 ttlMs\` 直到请求完成/失败/断开；**请求结束后不自动释放**，完成后请 \`lease_session release\`（或等 TTL 过期）。若被 operator 强制释放或过期，后续续租不会复活租约。
- 断开取消：直连 REST/WS/stdio 以及经 Streamable HTTP \`/mcp\` 的写入，在客户端断开/请求取消后会停止内嵌等待并停止续租（HTTP /mcp 通过内部 abort 关联 inject 请求）。请求正常完成后仍不会自动释放显式租约；掉线后需立即让出租约时由 operator \`lease_session {action:"release",force:true}\` 或等 TTL 过期。`,

  lease: `# 租约与互斥写（lease）

- 何时需要：仅当会话 \`writerPolicy="exclusive-lease"\` 且调用者实时角色为 \`agent\` 时，\`write_session\`/\`signal_session\` 前必须持有该会话的活跃租约。\`operator\` 角色始终豁免；\`shared\` 不需要租约；\`human-only\` 对 agent 的写入/信号一律拒绝（领租约也没用）。
- \`lease_session({id?, action, ttlMs?, force?})\`：
  - **claim**：无活跃租约或已过期则新建（默认 TTL 30000ms）；自己是持有者则延长（不重发 lease_claimed）；他人持有且未过期 → \`423 LEASE_HELD\`（detail 含 holder/expiresAt）。
  - **renew**：只有自己持有且未过期才延长；否则 \`409 LEASE_NOT_HELD\`（已过期需重新 claim）；他人持有 → \`423 LEASE_HELD\`；省略 ttlMs 沿用现有 TTL；被 operator 强制释放或过期后不能靠 renew 复活。
  - **release**：自己持有则释放并发 \`lease_released\`；无活跃租约返回 \`released:false\`（幂等）；他人持有 → \`423 LEASE_HELD\`。\`force:true\` 仅实时 \`operator\` 且仅用于 release，可释放任何人的租约（否则 \`403 FORBIDDEN\`）。
  - **status**：任何有效身份可查（viewer 也可读），返回 \`{sessionId,writerPolicy,lease}\`；claim/renew 返回同形且 lease 非空；release 额外返回 released、releasedOwner、lease:null。
- 参数与约束：\`ttlMs\` 为整数 5000–300000（默认 30000）；\`force\` 只允许 release 且为布尔；\`action\` 必填四选一。\`owner\` 是调用者 actor（如 \`agent:<id>\`、\`static:agent\`）；同一连接的多个 MCP 会话共享 owner。
- 生命周期：同一会话仅一个活跃持有者；过期按需惰性判定、**没有过期事件**；租约只在当前 broker 进程内存中，重启清空；会话被关闭/删除时清理并发 \`lease_released {reason:"session_closed"}\`。
- 自动续租：写入（write/signal/WS input）期间若调用者当时已是该会话活跃 owner，服务端每 1000ms 自动把 expiresAt 延长 now+现有 ttlMs，覆盖 waitFor 等待，直到请求完成/失败/客户端断开（HTTP /mcp 外层断开的边界见 topic writing）。完成后不会自动释放，请显式 release。
- 典型流程：\`lease_session({"id":"<会话id>","action":"claim","ttlMs":60000})\` → \`write_session(...)\` → \`lease_session({"id":"<会话id>","action":"release"})\`；掉线/卡住时 operator：\`lease_session({"id":"<会话id>","action":"release","force":true})\`。`,

  events: `# 事件长轮询（events）

- \`wait_events({since?, kinds?, sessionId?, timeoutMs?, limit?})\`：长轮询调用者可见会话的协作事件；不消耗事件，多个调用者各自用游标续读；返回 \`{events, next, timedOut, dropped?}\`。
- \`since\`：省略时只看调用之后的新事件；显式 since（≥0 整数）返回 id > since 的事件（since=0 回放当前缓冲）。每次把响应 \`next\` 作为下一次的 \`since\` 即可不重不漏；next 可能因过滤/不可见跨过未返回的事件。
- \`kinds\` 可选值（数组）：\`session_created\`、\`session_closed\`、\`session_state\`、\`session_renamed\`、\`session_reconfigured\`、\`lease_claimed\`、\`lease_released\`；省略或空数组为全部。\`sessionId\` 可选过滤；只返回调用者 scope 可见会话的事件。
- \`timeoutMs\` 默认 25000，上限 30000；\`0\` 表示立即返回；超时返回 \`timedOut:true\` 不算错误。\`limit\` 默认 100、上限 500。
- 每条事件：\`{id, type, ts, sessionId, actor, data}\`；id 在 broker 进程内从 1 单调递增；事件只在内存，缓冲 1000 条、重启清空。落后被淘汰时返回 \`dropped:{from,to}\` 表示 [from,to) 缺口，从 next 继续即可。
- 常见 data：\`session_created {kind,name,state,createdBy,createdByConnectionId}\`；\`session_closed {reason:"deleted"|"process_exit"}\`；\`session_state {from,to}\`；\`session_renamed {oldName,newName}\`；\`session_reconfigured {changes,writerPolicy}\`；\`lease_claimed {owner,role,ttlMs,expiresAt}\`；\`lease_released {owner,reason:"released"|"forced"|"session_closed"}\`。
- 接管新会话：broker 不会主动唤醒模型。要持续发现新会话，由智能体自己循环调用 wait_events，收到 session_created 后把事件里的 sessionId 当作新会话 id 去 read_session/write_session（必要时 create_session 要记住新 id）。
- 示例：\`wait_events({"since":0,"kinds":["session_created","session_closed"],"timeoutMs":25000,"limit":100})\`。`,

  access: `# 身份、范围与权限（access）

- \`whoami({})\` 返回当前凭据的实时身份：\`actor、role、via、credentialKind、connectionId、connectionName、client、scope、sessionIds、limits、capabilities:{read,write,manageAgents,readAudit,renderRealTokenTemplates}\`。写入/管理前建议先调用确认身份与能力。
- 角色 role：
  - \`viewer\`：只读；可查看可见会话、tail/读/等事件/查租约 status；写入、信号、创建、改名、重配、重连、关闭、删改连接均被拒。
  - \`agent\`（AgentConnection 默认）：读写可见会话、可创建会话；只能关闭自己创建的会话；写入/信号受 writerPolicy 与租约约束。
  - \`operator\`：完全控制；可关闭任意会话、管理智能体连接、查看审计、生成含真实 token 的模板；豁免 writerPolicy（可穿插写入、可 force 释放租约）。只给可信智能体。
- 范围 scope（AgentConnection）：\`all\` 全部会话；\`owned\`（默认）只可见该连接在当前 broker 进程中自己创建的会话；\`selected\` 可见显式 sessionIds 中的会话以及自己新建的会话（自动可见）。列表与事件按范围过滤；范围外会话的读写/租约/日志/导出/管理/删除等返回 \`403 SESSION_OUT_OF_SCOPE\`。\`list_sessions\` 为空时先检查是否 scope=owned 没有自建会话。
- 配额 limits.maxSessions（AgentConnection）：该连接名下处于 starting/running/reconnecting 的会话数上限，默认 8、范围 1–64；达到后新建返回 \`429 AGENT_LIMIT_REACHED\`；closed/failed 不占额；reuse:true 命中已有串口不占新额；静态三角色 token 不受连接配额限制；全局会话总数另有上限（默认 16，超出 \`429 QUOTA_EXCEEDED\`）。
- 凭据与生效：推荐每个智能体独立 AgentConnection token（网页「智能体接入」或 REST /api/v1/agents 由 operator 创建）；角色/范围/配额修改实时生效无需换 token；轮换/吊销后旧 token 立即失效，已建立的 HTTP MCP 会话也被关闭。AgentConnection token 只用于 Authorization Bearer，不能用于网页登录 cookie 或 WebSocket。静态 operator/agent/viewer token 保留旧行为。
- 本说明工具 \`get_usage\` 不读取、不返回任何凭据，也不访问 broker；不要向日志/消息泄露 token。`,

  errors: `# 错误与处理（errors）

工具失败时返回 \`isError: true\` 的文本（业务错误仍是 JSON-RPC result，不是协议错误）：通常形如 \`ApiError: <CODE>: <message>\`；缺 id 时为固定文本 \`missing id：当前 MCP 没有 --session 默认会话，请显式传 id（先 list_sessions 拿会话 id）\`。根据错误码调整，不要对同一错误反复重试。

| 错误码 | 含义与处理 |
| --- | --- |
| \`UNAUTHORIZED\` | 401 token 错/已轮换/缺失；改用有效 token（AgentConnection token 仅 Bearer） |
| \`AGENT_REVOKED\` | 401 连接已吊销；换有效连接或新建 |
| \`FORBIDDEN\` | 403 角色不足（viewer 写、非 operator 管理/审计、agent 删非自有会话、禁用 force 等） |
| \`SESSION_OUT_OF_SCOPE\` | 403 会话不在该连接 scope；改用 owned/selected/all 合适的连接或 operator |
| \`WRITER_POLICY_DENIED\` | 403 human-only 拒绝 agent 写入/信号；用 operator 角色或改策略 |
| \`LEASE_REQUIRED\` / \`LEASE_HELD\` | 423 exclusive-lease 下 agent 未持租约（先 claim）/ 被他人持有（等待、协调或 operator force） |
| \`LEASE_NOT_HELD\` | 409 renew/release 时自己没有活跃租约（已过期/被释放）→ 重新 claim |
| \`SESSION_NOT_FOUND\` / \`AGENT_NOT_FOUND\` | 404 会话/连接不存在或已删除 |
| \`SESSION_EXISTS\` / \`PORT_BUSY\` / \`PORT_NOT_FOUND\` | 设备被占用/打开失败/设备不存在 |
| \`AGENT_NAME_CONFLICT\` / \`AGENT_INACTIVE\` | 409 名称冲突（含已吊销）/对已吊销连接编辑或轮换 |
| \`AGENT_LIMIT_REACHED\` | 429 超出该连接 maxSessions；关闭自己的会话、等终端退出或调高上限 |
| \`QUOTA_EXCEEDED\` | 429 全局会话数或 ring 内存预算超限 |
| \`BAD_REQUEST\` | 400 参数不合法（非法枚举、范围、正则或未知工具/主题） |

- \`timedOut:true\` 是等待超时而不是失败：已收到的输出仍在 chunks 里，凭 cursor 继续。
- 权限/配额/策略错误不要通过换工具绕过；请调用 \`whoami()\` 确认角色、scope 与 limits，或让 operator 调整。`,
};

function typeLabel(p: ParamSpec): string {
  let base = Array.isArray(p.type) ? p.type.join(" | ") : (p.type ?? "any");
  if (p.type === "array" && p.items?.type) base = `${p.items.type}[]`;
  if (Array.isArray(p.enum)) base += `，可选值: ${p.enum.join(" / ")}`;
  if (p.items && Array.isArray(p.items.enum)) base += `，可选值: ${p.items.enum.join(" / ")}`;
  return base;
}

function signatureOf(tool: UsageTool): string {
  const schema = tool.inputSchema as { required?: string[]; properties?: Record<string, ParamSpec> };
  const required = new Set(schema.required ?? []);
  return Object.keys(schema.properties ?? {})
    .map((name) => (required.has(name) ? name : `${name}?`))
    .join(", ");
}

function environmentLine(defaultSession?: string): string {
  return defaultSession
    ? `当前调用环境：stdio 默认会话 \`${defaultSession}\`（带 id 的工具省略 id 时使用；显式 id 优先）。`
    : "当前调用环境：没有默认会话（HTTP /mcp 或 stdio 未传 --session）；带 id 的工具必须显式传 id（可先调用 list_sessions）。";
}

function renderOverview(tools: UsageTool[], defaultSession?: string): string {
  const lines: string[] = [];
  lines.push("# TTYHub MCP 参数使用说明");
  lines.push("");
  lines.push("TTYHub 是终端与串口会话 broker：人、多个智能体共享串口与本地终端会话。所有 MCP 工具的参数都是一个 JSON 对象（无参数工具传 {}）。");
  lines.push("");
  lines.push(environmentLine(defaultSession));
  lines.push("");
  lines.push("通用约定：");
  lines.push("- 带 `id` 的工具先用 `list_sessions({})` 取 id；stdio 可省略 id 使用 `--session` 默认会话，HTTP /mcp 必须显式传 id。`create_session` 返回的新 id 要立即记住，不要假设固定 id 或复用已关闭会话。");
  lines.push("- 权限由当前凭据实时决定：先 `whoami({})` 看 role/scope/limits；`list_sessions` 只返回可见会话。工具失败返回 `isError:true` 文本（通常 `ApiError: <CODE>: <message>`）；根据错误码处理，不要盲目重试。");
  lines.push("- 读写流程：先 `list_sessions` 概览（关注 `state/next/writerPolicy/lease`）→ 用 `read_session({id,tailLines:N,stripAnsi:true})` 看最近输出 → 增量读传上次 `cursor` 或 `next` → `write_session({id,data,...})` 写并可选等待。");
  lines.push("- 写入策略：`shared` 可直接写；`exclusive-lease` 下 agent 角色写/信号前先 `lease_session({id,action:\"claim\"})`，完成后 `release`；`human-only` 拒绝 agent 写/信号；`operator` 角色豁免。租约默认 TTL 30000ms（范围 5000–300000）；写等待期间自动续租，结束后不自动释放。");
  lines.push("- 事件：`wait_events` 长轮询，把返回的 `next` 作为下次 `since`；`read_log` 用字面子串 `grep` 查磁盘历史。");
  lines.push("");
  lines.push(`## 工具速查（${tools.length} 个）`);
  for (const tool of tools) {
    const summary = TOOL_SUMMARIES[tool.name] ?? tool.description.split("\n")[0]!.slice(0, 80);
    lines.push(`- \`${tool.name}(${signatureOf(tool)})\` — ${summary}`);
  }
  lines.push("");
  lines.push("## 主动查询详细用法");
  lines.push("- `get_usage({\"tool\":\"<工具名>\"})`：返回该工具完整参数表（类型/必填/描述）、默认值、示例与注意事项，例如 `get_usage({\"tool\":\"read_session\"})`。");
  lines.push(`- \`get_usage({\"topic\":\"<主题>\"})\`：主题说明，可用主题：${USAGE_TOPICS.join(" / ")}。`);
  lines.push("- `get_usage({})` 返回本速查；`tool` 与 `topic` 最多传一个。");
  lines.push("- 各工具参数以 `tools/list` 返回的 inputSchema 为准；本说明为智能体使用提供简版与示例，不读取任何凭据。");
  return lines.join("\n");
}

function renderToolUsage(tool: UsageTool, defaultSession?: string): string {
  const schema = tool.inputSchema as { required?: string[]; properties?: Record<string, ParamSpec> };
  const required = new Set(schema.required ?? []);
  const props = Object.entries(schema.properties ?? {});
  const lines: string[] = [];
  lines.push(`# ${tool.name} — ${TOOL_SUMMARIES[tool.name] ?? "工具参数说明"}`);
  lines.push("");
  lines.push(tool.description);
  lines.push("");
  lines.push(`调用形式：\`${tool.name}(${signatureOf(tool)})\``);
  lines.push("");
  lines.push("参数：");
  if (props.length === 0) {
    lines.push("- 无参数（传 {} 即可）。");
  } else {
    for (const [name, p] of props) {
      const flag = required.has(name) ? "必填" : "可选";
      const type = typeLabel(p);
      const desc = p.description ? `：${p.description}` : "";
      lines.push(`- \`${name}\`（${flag}，${type}）${desc}`);
    }
  }
  const examples = TOOL_EXAMPLES[tool.name] ?? [];
  if (examples.length > 0) {
    lines.push("");
    lines.push("示例：");
    for (const example of examples) {
      lines.push(`- ${example.title}`);
      lines.push(`  \`${tool.name}(${JSON.stringify(example.args)})\``);
    }
  }
  const notes = TOOL_NOTES[tool.name] ?? [];
  if (notes.length > 0) {
    lines.push("");
    lines.push("注意事项：");
    for (const note of notes) lines.push(`- ${note}`);
  }
  lines.push("");
  lines.push(environmentLine(defaultSession));
  return lines.join("\n");
}

function renderTopic(topic: UsageTopic, defaultSession?: string): string {
  const text = TOPIC_TEXT[topic];
  return `${text}\n\n---\n${environmentLine(defaultSession)}\n更多参数：\`get_usage({"tool":"<工具名>"})\`；全部速查：\`get_usage({})\`。`;
}

/** 调用方（tools.ts）已完成参数校验；此处只渲染说明文本。 */
export function renderUsage(tools: UsageTool[], req: UsageRequest): string {
  if (req.tool !== undefined) {
    const tool = tools.find((item) => item.name === req.tool);
    if (!tool) throw new Error(`unknown tool: ${req.tool}`);
    return renderToolUsage(tool, req.defaultSession);
  }
  if (req.topic !== undefined) {
    if (!(USAGE_TOPICS as readonly string[]).includes(req.topic)) throw new Error(`unknown topic: ${req.topic}`);
    return renderTopic(req.topic as UsageTopic, req.defaultSession);
  }
  return renderOverview(tools, req.defaultSession);
}
