# MCP 模板局域网地址默认值增量（2026-12-16）

> [文档索引](../../README.md) · [AI 与 MCP 接入](../../mcp.md) · [MCP 详细用法手册](../../mcp-manual.md) · [HTTP 与 WebSocket API](../../http-api.md)

## 1. 背景

远端智能体用网页「智能体接入 → 接入模板」复制配置时会遇到两类失败：

1. 从 `http://localhost:8848` / `http://127.0.0.1:8848` 打开控制台时，「当前访问地址」生成的 `url` 是回环地址，只在本机可用；复制到远端客户端后 MCP/REST 连接失败。
2. 选「局域网 / 自定义地址」时输入框要求手工填 IP，留空直接校验失败；而自动探测在只监听回环、没有可用 IPv4、或页面不是经设备 IP 打开时也可能得不到可用地址。

## 2. 行为约定

### 2.1 `GET /api/v1/mcp/templates` 新增 `network`

响应在原有 `{targets, tokenPlaceholder, tokenEnvVar}` 基础上增加（无密钥、仍 `Cache-Control: no-store`、不写审计）：

```jsonc
{
  "network": {
    "bind": "0.0.0.0",
    "port": 8848,                       // 实际监听端口：req.socket.localPort || config.port
    "lan": {
      "available": true,
      "url": "http://192.168.1.33:8848", // 当前设备可达的局域网基地址（不含 /mcp）
      "addresses": ["http://192.168.1.33:8848", "...按排序的其它候选"]
    }
  }
}
// 不可用时：{ "available": false, "url": null, "addresses": [], "reason": "仅监听本机地址…/未检测到可用的局域网 IPv4 地址" }
```

- `network.lan` 由 `resolveLanUrl({bind, port, interfaces})` 计算设备侧地址，**不依赖请求 Host**：通配监听（`0.0.0.0`/`::`/空）→ `rankLanAddresses` 排序后的设备 IPv4 候选（实体网卡私有 IPv4 优先，虚拟网卡/VPN/代理/回环/169.254 靠后或排除；`url=addresses[0]`）；具体非回环监听 → `http://<bind>:<port>`；回环监听或未探测到 IPv4 → 不可用并带原因。
- 虚拟网卡识别补充常见 VPN/隧道名（WireGuard、wg*、OpenVPN、utun*、ppp*、vti*、nordlynx、zt* 等）与 Linux 可预测网卡名（enp/eno/ens、wl*、ww*）。仅用于排序，所有非回环 IPv4 仍是候选。
- `buildApp` 新增可选依赖 `lanInterfaces` 供测试注入网卡快照；真实 serve 使用 `os.networkInterfaces()`。

### 2.2 网页模板地址解析

- 前端 `TemplateDirectory` 增加 `lan?: {available,url,addresses,reason?}`（解析 `network.lan`；旧服务缺省 undefined）。
- `resolveTemplateBrokerUrl(form)`：
  - `urlMode="current"` → `normalizeBrokerUrl(window.location.origin)`（行为不变）。
  - `urlMode="custom"`：手填 `customUrl.trim()` 非空 → `normalizeBrokerUrl(customUrl)`（手填优先，非法即报错不回退）；留空/纯空白 → `normalizeBrokerUrl(lanUrl)`；没有可用 `lanUrl` → 返回可操作错误（带 `lanReason`，提示手填或 `--bind 0.0.0.0`）。
- `buildTemplatePayload` 使用上述解析并把错误归到 `agentsTplUrl`；模板生成仍由服务端校验。
- **自动默认**：目录加载完成时，若页面 origin 是回环地址（localhost / 127.* / ::1）且 `lan.available`，且用户尚未手动点选地址来源，则自动把地址来源切为「局域网 / 自定义地址」并保持输入留空 → 直接生成 `http://<当前设备局域网IP>:<端口>`（HTTP 为 `…:端口/mcp`）。用户手动点过「当前访问地址」或「局域网/自定义」后不再覆盖；重新打开面板恢复自动判断。
- **提示与布局**：回环页面在「当前访问地址」模式显示远端不可访问警告；局域网/自定义且可用时把自动地址直接写进输入框 `placeholder`（`留空自动使用 http://…`），不再额外占一行提示，合法自定义地址同样不占提示行；仅在自动地址不可用（带 `lan.reason` 与 `--bind 0.0.0.0` 指引）或手填格式非法时显示提示。模板页纵向间距适度收紧（`#agentsPaneTemplates` gap 6px、`.agents-tpl-controls` 行距 10px），确保「复制配置」按钮在 900px 高度及窄屏下仍在滚动视口内可点击，不遮挡/不挤出。
- 用户手填地址、清空恢复自动、非法地址清空模板并禁用复制；不会在自定义地址非法时悄悄回落到回环或旧地址。

### 2.3 远端免本机路径：默认传输方式优先 HTTP

- 此前模板默认 `transport="stdio"`，即使给远端 Claude Code/Codex/Cursor/通用客户端也会生成 Windows `command`/`args`（如 `C:\Program Files\nodejs\node.exe`、`E:\...\dist\index.js`）；Linux 远端无法启动，导致 MCP 工具列表为空/连接失败。
- 新增 `TemplateState.transportChosen`（用户是否手动点选过传输方式）；初始 `transport="http"`。`generic`/`claude-code`/`codex`/`cursor` 支持 HTTP → 默认选中 Streamable HTTP，模板只含 URL（LAN 设备 IP + `/mcp`）与 Bearer/环境变量凭据，**无 Node/cli_server/Windows 路径**。`dsh`/`claude-desktop` 仅支持 stdio → 自动切到 stdio 并保留原路径提示。
- 目标切换：未手选过传输方式时，支持 HTTP 的目标自动选 HTTP（包括从仅 stdio 目标切回）；用户手动点选 `stdio` 或 `http` 后记住其选择，切换到不支持当前方式的目标时才自动降级/升级到可用方式。
- 相关文案：HTTP 传输提示强调「远程客户端无需安装 cli_server 或 Node」；文档补充远端 Claude Code HTTP 配置与 token/URL 排查。Codex HTTP 仍按原设计把真实 token 放 env、TOML 主串只引用 `bearer_token_env_var`。

## 3. 兼容性

- `GET /mcp/templates` 仅加字段；`POST /mcp/templates` 请求/响应契约不变（前端现在总是把解析后的标准 `url` 传给后端）。
- 单会话旧 `GET /api/v1/sessions/:id/mcp` 的 local/lan 逻辑不变。
- 版本仍为 `0.1.0`，无新依赖；不改 `release/`。

## 4. 测试与验收

- `test/template-url.test.ts`：留空/空白自动使用 LAN 地址并归一化（stdio/HTTP）；手填优先；非法手填报错不回退；LAN 不可用原因/通用错误；`isLoopbackOrigin`；旧校验保持。
- `test/network.test.ts`：现有排序/解析测试；`test/mcp-http.test.ts` 新增模板目录 `network` 结构、实际端口、实体网卡优先/虚拟靠后、回环监听不可用、无 IPv4 不可用。
- `test/e2e/verify-template-lan-default.mjs`：真实 Chrome + 隔离 broker（`0.0.0.0`）经 `127.0.0.1` 打开：默认 HTTP + 自动局域网留空、生成当前设备 IP 的 `/mcp` 配置并经官方 MCP SDK 真实连通、显式 stdio 仍使用 LAN IP（非回环）、显式当前地址保留并警告、手填/清空/非法/空白行为；另起仅回环 broker 验证默认当前地址+警告、留空明确报错与 `--bind 0.0.0.0` 指引、手填自定义仍可生成。
- 既有浏览器回归同步到新默认：`verify-copy-buttons-fallback.mjs`（真实 token 自动复制用 Claude Code HTTP；复制按钮真实鼠标点击无遮挡/裁剪；显式 stdio、Claude Desktop、Codex HTTP env 等仍覆盖）与 `verify-web-agents-panel.mjs`（W3 按默认 HTTP 验证 TOML/env/显式 stdio；W8 窄屏模板占位符兼容 env 形式）。
- 全量 `npm run typecheck`、`npm test`、`npm run build` 通过；**后端与前端均有改动，重启 broker 并重载网页后生效**。
