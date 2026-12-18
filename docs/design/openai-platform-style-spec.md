# cli_server 网页控制台改版设计规范

> **第二轮校正（2026-12-15，优先）**：首轮交付后，用户补充了登录后的 OpenAI Platform 深色界面实拍（项目导航侧栏与大圆角输入卡片）。已登录界面改按 [`openai-platform-authenticated-reference.md`](openai-platform-authenticated-reference.md) 校准：深色为 `#131313` 导航栏 + `#212121` 主画布 + `#303030`/24px 圆角终端卡片，导航行 36px/10px、图标+文字与底部身份区。前文关于已登录 dashboard“未取证”、已登录主界面沿用文档站小圆角/贴边终端的推导仅代表第一轮，已被补充规范覆盖；公开登录页、表单/弹窗与无障碍/品牌/离线边界仍然有效。

> 视觉方向：OpenAI Platform 式开发者平台（中性黑白灰 · 平面 · 细线框 · 单色墨色主操作 · 胶囊形核心控件）
>
> 文档性质：只读取证与可执行设计规范，不包含实现改动。实现阶段只改视觉层与 xterm 颜色常量，不改会话共享、终端交互、鉴权与任何数据流。
>
> 取证日期：2026-12-15（Asia/Shanghai）。参考站是持续部署的线上页面，后续可能变化；所有数值以本目录列出的截图与计算样式 JSON 为准。

---

## 0. 结论先行

`platform.openai.com` 当前公开可达的页面呈现的是一套**单色、平面、边框优先**的开发者平台语言：

- **底色只有中性白 / 中性近黑**：亮色画布 `#ffffff`、文字 `#282828`、标题 `#0d0d0d` / `#181818`、次级文字 `#5d5d5d`；暗色画布 `#131313`（文档站为 `#000000`）、正文 `#dcdcdc`、标题 `#ffffff`、次级文字 `#afafaf`～`#b9b9b9`。没有蓝调、没有彩色玻璃、没有发光。
- **强调不靠彩色**：一等操作是**墨色反相**——亮色下近黑胶囊 `#181818` 配白字，暗色下近白胶囊 `#f3f3f3` 配深字 `#0d0d0d`。选中/悬停是极克制的中性灰填充，唯一明显的阴影是分段控件滑块上约 1px 的投影。
- **形体分工明确**：核心输入与主/次操作按钮是**全圆角胶囊（9999px）**，高度 48px（登录页）/ 36px（文档操作）；分段控件是 32px 高、8px 圆角的浅槽 + 6px 圆角滑块；代码块、紧凑工具按钮是 8px 圆角；卡片/提示框是 12px 圆角、1px 细描边。
- **排版是中性 grotesk**：字重只用 400 / 500 / 600，正文 16px/24px（行高 1.5）字距约 `-0.01em`，大标题 30px、600、字距 `-0.02em`；小字用于元数据而非把整页做成 11px 大写小标签。参考站字体是专有的 "OpenAI Sans"，**不可复用**；cli_server 使用本机系统字体栈保持离线。
- **动效只做颜色过渡**：约 150ms 的 color / background-color / border-color / opacity 过渡，没有按压缩放、没有入场位移、没有玻璃模糊；分段滑块是唯一观察到的位移型过渡（300ms，可缓动）。
- **图标是细线描边**：24px 卡片图标、44px 圆形图标按钮，单色 `currentColor`，约 1.75–2px 描边，圆头圆角；没有渐变、辉光、彩色底。

因此本次改版不是把蓝色令牌改成黑色，而是**换一套造型语法**：去掉毛玻璃、渐变高光、蓝色光晕、大圆角浮起卡片、按压缩放和半透明材质；改为不透明白/近黑表面、发丝分隔线、单色反相胶囊主按钮、紧凑圆角工具栏、灰度选中态与更清晰的字号层级。完整差异见第 4 节。

---

## 1. 取证方法、参考 URL 与访问事实

### 1.1 环境

- 本机安装的真实 Google Chrome：`158.0.8127.108`，以 `--headless=new` 启动，通过 CDP 驱动；`deviceScaleFactor=1`。
- 桌面视口 `1440×900`，移动视口 `390×844`（`mobile=true`）。移动端是 Chrome 的设备指标模拟，不是实体手机。
- 亮/暗偏好用 `Emulation.setEmulatedMedia` 设置 `prefers-color-scheme: light|dark`；未点击任何主题控件。
- **没有登录、没有输入邮箱或 token、没有提交任何表单、没有绕过认证或反爬**。只读取公开渲染结果、截图与 `getComputedStyle`。
- 脚本位于 `tmp/style-reference/_tools/`：`probe.mjs`（导航 + 截图 + 网络/重定向记录）、`outline.mjs`（可见 DOM 概况）、`run-eval.mjs`（只读计算样式采样，可强制 `:hover` 等伪类读取真实 CSS 结果）、`styles-*.js` / `*-deep.js`（采样点）。

### 1.2 公开可达性与重定向事实

| 请求 URL | 实际结果（HTTP / 浏览器最终 URL） | 取证用途 |
| --- | --- | --- |
| `https://platform.openai.com/` | HTTP 200；Chrome 客户端跳到 `https://platform.openai.com/login`，title `OpenAI Platform` | 登录页桌面亮色参考 |
| `https://platform.openai.com/login` | HTTP 200，最终 URL 不变 | 登录页亮/暗/移动、控件计算样式 |
| `https://platform.openai.com/api-keys` | HTTP 200 SPA 外壳；浏览器最终 `https://platform.openai.com/login?next=%2Fapi-keys` | 确认受保护控制台不可匿名访问 |
| `https://platform.openai.com/overview` | 浏览器最终 `https://developers.openai.com/api/docs`，title `OpenAI API Platform Documentation` | 确认产品入口跳官方文档 |
| `https://platform.openai.com/docs/overview` | `curl` HTTP 302 → `https://platform.openai.com/` | 旧文档入口回主页 |
| `https://platform.openai.com/docs/quickstart` | HTTP 301 → `https://developers.openai.com/api/docs/quickstart`，200，title `Developer quickstart \| OpenAI API` | 官方公开开发者文档桌面/移动/亮暗、控件与代码块 |
| `https://platform.openai.com/docs/api-reference` | 301 链路后 `https://developers.openai.com/api/reference/overview`，title `API Overview \| OpenAI API Reference` | 交叉确认文档站布局与导航形态 |

**访问限制（重要）**：`platform.openai.com` 的登录后控制台（API keys 列表、用量图表、组织设置、Playground 等）需要 OpenAI 账号，本次**未观察**。本规范只基于可直接公开访问的：

1. `platform.openai.com/login`（含亮色、`prefers-color-scheme: dark` 暗色、390px 移动布局）；
2. 由 platform 文档入口 301 到达的官方公开开发者站 `developers.openai.com/api/docs/quickstart` 与 `.../api/reference/overview`（含亮/暗、移动、悬停态、分段控件、代码面板、侧栏、TOC）。

凡是“登录后控制台可能如何”的内容一律不臆测；cli_server 的侧栏、终端、弹窗等参考站没有的界面，均按上述已观测的造型语法做**有据可查的映射**，并在第 5 节明确标注“实测值”或“派生建议值”。

### 1.3 证据清单（全部在 `tmp/style-reference/`）

| 类别 | 文件 | 说明 |
| --- | --- | --- |
| 截图 · 平台 | `platform-home.png` | 1440×900 亮色，`/` 跳转后的登录页 |
| 截图 · 平台 | `platform-login-dark.png` | 1440×900 暗色（emulated prefers-color-scheme） |
| 截图 · 平台 | `platform-login-mobile.png` | 390×844 亮色移动 |
| 截图 · 文档 | `docs-quickstart.png` / `docs-quickstart-dark.png` / `docs-quickstart-mobile.png` | 1440×900 亮、1440×900 暗、390×844 亮 |
| 截图 · 文档 | `docs-code-light.png` / `docs-code-dark.png` | 滚动到代码示例区域，展示分段控件、代码面板头部、行号与语法色 |
| 截图 · 文档 | `docs-apiref.png` | API Reference 页，交叉验证三栏布局 |
| 报告 | `platform-home.report.json`、`platform-login-dark.report.json`、`platform-login-mobile.report.json`、`platform-api-keys.report.json`、`platform-overview.report.json` | 最终 URL、title、请求/响应、视口、截图路径 |
| 报告 | `docs-quickstart.report.json`、`docs-quickstart-dark.report.json`、`docs-quickstart-mobile.report.json`、`docs-apiref.report.json`、`docs-code-light.report.json`、`docs-code-dark.report.json` | 同上（含 301 链路） |
| 计算样式 | `platform-login-light.styles.json`、`platform-login-dark.styles.json`、`platform-login-mobile.styles.json` | base + 强制伪类（hover/active/focus-visible）结果 |
| 计算样式 | `platform-login-deep-light.json`、`platform-login-deep-dark.json` | 按钮 `::before` 实际底色、输入框内嵌描边、卡片边框、placeholder 等 |
| 计算样式 | `docs-quickstart-light.styles.json`、`docs-quickstart-dark.styles.json`、`docs-quickstart-mobile.styles.json` | 页头、二级导航、侧栏、正文、按钮、分段控件、代码块、TOC |
| 计算样式 | `docs-deep-light.json`、`docs-deep-dark.json`、`docs-hover.styles.json` | 按钮伪元素底色、分段轨道/滑块尺寸、代码块背景、TOC 指示条、悬停态 |
| 原始轮廓 | `platform-login-light.outline.json`、`docs-desktop-light.outline.json` | 元素树、位置、尺寸、文本摘要（定位采样点用） |
| 工具脚本 | `_tools/*.mjs`、`_tools/styles-*.js`、`_tools/*-deep.js` | 可重跑的只读取证脚本；浏览器缓存已清理 |

> 这些截图与报告中可能含参考站的商标、字体渲染与少量页面文字，仅作内部设计取证留在 `tmp/`，**不得复制进 `web/`、`public/`、产品文档截图或任何发布物**。

---

## 2. 参考站观测事实（计算样式与截图）

以下颜色除特别说明外均为 Chrome `getComputedStyle` 的 `rgb(...)` 原值换算为十六进制；`oklab(… / α)` 是 Chrome 对 `color-mix`/相对色的计算结果，表中给出等价 sRGB 描述并保留原始 α。

### 2.1 `platform.openai.com/login` 桌面 1440×900

#### 2.1.1 表面与色彩

| 观察点 | 亮色（实测） | 暗色（实测） |
| --- | --- | --- |
| `html` / `body` 背景、文字 | `#f3f3f3` / `#282828` | `#131313` / `#dcdcdc` |
| 实际可见整页表面（根容器 `div.OUvvn`） | `#ffffff` 实色，无背景图 | 透明，露出 `#131313`；无背景图 |
| 主标题 `h1` | `#0d0d0d` | `#ffffff` |
| 副标题 / 次级文字 | `#5d5d5d` | `#afafaf` |
| 卡片标题 / 卡片描述 | `#181818` / `#5d5d5d` | `#ededed` / `#afafaf` |
| 卡片图标 | `#0d0d0d`（`currentColor`） | `#ffffff` |
| placeholder | `#8f8f8f` | `#8f8f8f` |
| 主按钮 `Continue` | `::before` 背景 `#181818`，文字 `#ffffff` | `::before` 背景 `#f3f3f3`，文字 `#0d0d0d` |
| 次按钮（Google 等） | 背景透明；`::before` 内嵌 1px 灰环 `rgba(24,24,24,.16)`；文字 `#5d5d5d` | 背景透明；`::before` 内嵌 1px 白环 `rgba(255,255,255,.25)`；文字 `#afafaf` |
| 输入框 | 背景透明；外层包裹 `div.Kepsx` 用 `box-shadow: inset 0 0 0 1px rgba(24,24,24,.16)`；文字 `#282828` | 透明；内嵌 1px `rgba(255,255,255,.25)`；文字 `#dcdcdc` |
| “Or” 分隔线 | 1px 高，`rgba(24,24,24,.12)`，每段约 198.7px | 1px 高，`rgba(255,255,255,.12)` |
| 底部四张卡片 | 背景透明；`::before` 1px 实线 `rgba(24,24,24,.12)`；`border-radius:16px`；无阴影 | 同结构；描边 `rgba(255,255,255,.12)` |

#### 2.1.2 排版

| 元素 | 字体族（实测） | font-size / weight / line-height | letter-spacing | 其它 |
| --- | --- | --- | --- | --- |
| html/body 基准 | `"OpenAI Sans", helvetica, sans-serif` | 16px / 400 / 24px | `-0.16px`（`-0.01em`） | color `#282828` / `#dcdcdc` |
| H1 “Build on the OpenAI API Platform” | 同上 | 30px / 600 / 33px | `-0.6px`（`-0.02em`） | 列宽 440px，两行共 66px 高 |
| 副标题 | 同上 | 16px / 400 / 24px | `-0.16px` | 440×48px，局部两行 |
| 主/次按钮文字 | 同上 | 16px / 500 / 16px | `-0.16px` | — |
| 输入框文字 | 同上 | 16px / 400 / 24px | `-0.16px` | 水平内边距约 21.28px |
| “Or” | 同上 | 11px / 600 / 16.5px | `+1.32px`（`0.12em`） | 大写样式仅用于此分隔装饰 |
| 法务链接 | 同上 | 14px / 400 / 21px | `-0.16px` | `#5d5d5d`、带下划线 |
| 卡片标题 | 同上 | 16px / 500 / 20px | `normal` | `#181818` / `#ededed` |
| 卡片描述 | 同上 | 14px / 400 / 21px | `-0.16px` | `#5d5d5d` / `#afafaf` |

> 字体事实：页面 `document.fonts` 显示实际加载了 `OpenAI Sans` 400/500/600 等字重。它是**专有字体**，本规范禁止下载、内嵌或分发；cli_server 使用 5.1 的系统字体栈。`SF Mono` 在文档代码区出现，同样是本机字体回退而非可打包资产。

#### 2.1.3 几何、间距与形态（桌面 1440×900）

| 元素 | 实测尺寸/位置 | 形态 |
| --- | --- | --- |
| 左上品牌字标（不复制） | `x=24,y=24`，169×24 | 单色纯文字/矢量字标，无底、无阴影 |
| 内容列 | `x=500`，宽 440px，居中 | H1 顶 `y=104`，底 `y=170`；副标题 `y=182`，底 `y=230` |
| 输入框包裹层 | 440×48，`y=262` | 全胶囊 `border-radius:9999px`，1px 内嵌灰环，透明底 |
| 主按钮 | 440×48，`y=322` | 距输入框 12px；全胶囊；无阴影；文字居中 |
| “Or” 分隔行 | 约 `y=398–415`，两线 + 20px 文字槽 | 线高 1px |
| 次按钮组 | 440×48 每个，首项 `y=442.5`，次项起每 60px 一项（间距 12px），共 4 项 | 全胶囊；透明底 + 1px 内嵌环；无阴影 |
| 法务行 | `y=694.5`，链接高 21px | 居中，两枚灰字下划线链接，中间竖线分隔 |
| 底部卡片容器 | `x=143.8,y=779.5`，1152.5×134 | 4 列，每卡 276.125×134，列间距 16px |
| 单张卡片 | 276.125×134 | padding 20px；圆角 16px；1px 细边；无阴影；图标 24×24，标题与描述左对齐；无底色变化 |
| 垂直节奏 | H1→副标题 12px；副标题→输入框 32px；输入→按钮 12px；按钮组内 12px；卡片之间 16px | 以 4/8/12/16/20/24/32/48 为节奏 |

#### 2.1.4 焦点与伪类（实测）

- 输入框 `:focus-visible`：浏览器实际计算 `outline: rgb(16,16,16) auto 2px; outline-offset: 0px`（暗色 `rgb(238,238,238)`），不改变输入框宽度；亮/暗都保留清晰可见的焦点外轮廓。输入框自身 `border:0`，视觉边框来自包裹层的内嵌环。
- 品牌链接 `:focus-visible`：`outline: rgb(16,16,16) auto 1px; outline-offset:1px`。
- 主按钮/次按钮声明 `transition: opacity 0.15s, color 0.15s`；主按钮视觉底色在 `::before`，采到的 button 本体 `background-color` 恒透明，这是实现细节，不改变“实心反相胶囊”的视觉事实。悬停具体底色未从 `::before` 取得确定值，规范中的 hover/active 值为派生建议。
- 所有实测元素 `box-shadow` 为 `none`，只有输入框/卡片用 inset 细环或 1px 边框；无 `backdrop-filter`、无 `transform`、无入场动画记录。

### 2.2 `platform.openai.com/login` 暗色与移动

- 暗色由 `prefers-color-scheme: dark` 自动得到，页面没有在首屏提供可见的主题切换控件；整体结构、尺寸与亮色完全一致，只有上表令牌切换。视觉上：近黑画布、白标题、灰副标题、近白实心胶囊按钮（深色文字）、描边次按钮、透明底描边卡片。
- 390×844 移动亮色实测：
  - 品牌字标居中，`x=120,y=32`，150×21.3（桌面在左上）；卡片容器 `display:none`，4 张卡片在移动端不显示。
  - 内容可用宽 358px（左右各 16px 边距）。H1 仍为 `30px/600/33px`、字距 `-0.6px`，两行 66px 高，`y≈81.3`；副标题变为 `14px/400/21px`，`y≈159.3`、宽 358。
  - 输入框 358×48，`y≈233.3`；主按钮 358×48，`y≈293.3`；分隔线 `y≈377`；首枚次按钮 `y≈413.8`，间距仍 12px；法务行 `y≈665.8`。
  - 结论：移动端不压缩控件高度（仍 48px），改为减小左右留白、缩小副标题、隐藏营销卡片；视觉顺序保持单列。

### 2.3 官方公开开发者文档（`developers.openai.com/api/docs/quickstart`）

#### 2.3.1 顶部全局栏与二级导航

| 元素 | 亮色实测 | 暗色实测 | 尺寸/形态 |
| --- | --- | --- | --- |
| 全局 header | 背景 `#ffffff`，下边 1px `rgba(24,24,24,.05)` | 背景 `#000000`，下边 1px `rgba(255,255,255,.08)` | 固定顶部，高 64px；内层左右 padding 32px（1440）；移动端 16px |
| 品牌区 | 单色字标，锚点 192×44，font-weight 600 | 暗色反白 | 不复用其字标 |
| 居中导航链接 | `#0d0d0d`，14px/400/20px，ls `-0.14px`；当前分组 “API” 背景 `#ededed`，圆角 8px，padding `4px 10px` | 白色/`#dcdcdc`；当前分组背景 `#303030` | 纯文字，无下划线；hover 只变文字更深 |
| 右侧主 CTA “API Dashboard” | 36px 高胶囊，`::before` 背景 `#181818`，白字，14px/500/14px，左右 padding 16px | `::before` 背景 `#f3f3f3`，文字 `#0d0d0d` | `border-radius:9999px`，无阴影 |
| 图标按钮（搜索/设置） | 44×44 圆形，透明底，`#5d5d5d` 描边图标；hover 背景 `rgba(24,24,24,.08)`、文字 `#282828` | `#b9b9b9` | 44px 圆形热区，无边框；仅颜色/底色变化，无 transform |
| 二级导航条 | `#f3f3f3` 背景，1px 下边 `rgba(24,24,24,.05)` | `#000000` 背景，1px 下边白 `.08` | 固定 `y=64`，高 48px，居中横向排列，项间距 4px；390px 时 `display:none` |
| 二级导航项（当前） | 文字 `#282828`，14px/500/20px；底部指示条高 2px，`#181818`，顶部圆角 4px | 文字 `#dcdcdc`；指示条 `#f3f3f3` | 指示条宽度约为文字内宽的 88%，贴在栏底 |
| 二级导航项（非当前） | 文字 `#5d5d5d`；hover 仅文字变 `#282828`，无底色 | 文字 `#b9b9b9` | 仅颜色过渡 |

移动端实测：header 仍 64px、内边距 16px；品牌字标在左（`x=16`，高 44 区域），居中导航、CTA 胶囊全部隐藏（布局尺寸 0×0），仅保留右侧 44×44 搜索、设置及菜单图标。二级导航 `display:none`，因此正文直接从 `y=64` 开始。

#### 2.3.2 三栏布局与左侧会话式导航（桌面）

| 观察点 | 实测 |
| --- | --- |
| 布局 | 三栏：左侧导航 + 主内容 + 右侧章节目录；无卡片外壳包围正文，全部平面排在白底上 |
| 左侧导航容器 | 占位宽约 218px；`nav` 实际 `x=12,y=120`，194×756，可独立滚动；左右 `padding: 12px` |
| 导航分组标题 | 14px / 600 / 20px，`#181818`，词距正常，位置 `x=24`，与条目同左对齐并缩进 12px |
| 导航条目 | 14px / 400 / 20px，字距 `-0.14px`，颜色 `#282828`（暗色 `#dcdcdc`）；高度 32px，padding `6px 12px`，圆角 8px，无下划线 |
| 当前条目 | `aria-current="page"`：背景灰 `rgba(24,24,24,.08)`（暗色 `rgba(255,255,255,.12)`），无描边、无加粗、文字仍 `#282828` / `#dcdcdc` |
| 非当前条目 hover（强制伪类实测） | 背景同样变中性灰 `rgba(24,24,24,.08)`，文字 `#282828`；无位移、无阴影、无下划线 |
| 移动端 | 左导航整栏不显示（不是压缩成图标列）；由页头菜单按钮承载（未进一步点击菜单，抽屉内部未取证） |

#### 2.3.3 正文排版与内容宽度

| 元素 | 实测（桌面亮色；暗色等值切换见括号） |
| --- | --- |
| `main` | 背景 `#ffffff`（暗色 `#000`）；`padding-left:240px`，内容容器最大宽 1152px |
| 文章列 | `x=275`，宽 872px；正文列与右侧 TOC（`x=1195,w=200`）之间留白约 48px |
| H1 | 30px / 600 / 42px，字距 `-0.6px`，`#181818`（暗 `#dcdcdc`）；移动端 26px / 600 / 39px，列宽 326px 自动换行 |
| 副标题 | 18px / 400 / 29px，字距 `-0.18px`，`#5d5d5d`（暗 `#b9b9b9`） |
| 段落 `article p` | 16px / 400 / 25.6px（1.6），字距 `-0.16px`，颜色 `#282828`（暗 `#dcdcdc`）；`margin: 0 0 16px`；暗色 `article` 计算色为 okLCH 灰阶，实际段落为 `#dcdcdc` |
| H2 | 20px / 600 / 26px，`#181818`（暗 `#dcdcdc`），带可复制的锚点按钮（20×20） |
| 行内链接 | 字重 500、带下划线；亮色为极深中性（计算为 `oklch(0.21 0.034 264.665)`，视觉近 `#1f232b`），暗色为 `#ffffff`；仍是低饱和近中性，不是品牌蓝 |
| 行内代码 | 14px / 400 / 25.6px 等宽（`"SF Mono", SFMono-Regular, ui-monospace, consolas, …`）；亮色背景 `rgba(24,24,24,.04)` + 1px inset 环 `.08`，文字近黑；暗色背景 `rgba(255,255,255,.12)` + inset 环 `.12`，文字 `#ffffff`；`border-radius:6px; padding:2px 8px` |
| 移动端正文 | `main` 从 `y=64` 开始；H1 `x=32,y=104,w=210,h=78`（两行）；副标题 `x=32,y=186,w=326,h=58`；首段 `x=32,y=268,w=326,h=179.2`；即左右留白 32px，单列 |

#### 2.3.4 信息卡 / 软操作 / 紧凑按钮

| 控件 | 实测 |
| --- | --- |
| 正文内信息卡 `aside` | 宽 872px，padding `16px 20px`，圆角 12px；亮色背景 `#ffffff`、1px 实线 `rgba(24,24,24,.10)`；暗色背景 `#212121`、1px `rgba(255,255,255,.12)`；**无阴影** |
| 卡片标题 | 14px / 600 / 20px，亮 `#0d0d0d`、暗 `#ffffff` |
| 卡片说明 | 14px / 400 / 24px，亮 `#5d5d5d`、暗 `#b9b9b9` |
| 柔和胶囊按钮（“Install the plugin”） | 高 36px、圆角 9999px、左右 padding 约 15.96px、14px/500/14px；`::before` 背景亮 `rgba(24,24,24,.08)`、文字 `#282828`；暗 `rgba(255,255,255,.12)`、文字 `#dcdcdc`；无阴影；移动端在卡片内拉伸为整行宽 284px |
| 紧凑描边按钮（“Copy Page”） | 100×26px，padding `5px 10px`，圆角 8px，12px/500/12px；背景 `#ffffff`、文字 `rgb(32,33,35)`、1px 边框 `rgb(209,213,219)`；hover 背景 `#f7f7f8`（强制伪类实测），无位移/阴影；暗色下该按钮仍是白底深字（参考站实现细节，不强制照搬） |

#### 2.3.5 分段控件（对应 cli_server 的“调试串口 / 本地终端”）

实测 DOM：`role=group` 轨道 + 一个独立滑块子元素 + 每项 `role=radio` 的 `button[data-state=on|off]`。

| 属性 | 亮色 | 暗色 |
| --- | --- | --- |
| 轨道整体 | 206×32px，`display:inline-flex`，`padding:2px`，圆角 8px，背景 `#ededed`，无边框无阴影 | 同尺寸；背景 `#0d0d0d` |
| 滑块 Thumb | 118×28px，位于 `x=277,y=758.8`，圆角 6px，背景 `#ffffff`，`box-shadow: rgba(0,0,0,.2) 0 1px 4px -1px` | 背景 `#303030`，同样 1px 投影 |
| 选项文字 | 14px / 600，padding `0 12px`；选中 `#0d0d0d`，未选 `#5d5d5d` | 选中 `#ffffff`，未选 `#b9b9b9` |
| 滑块过渡 | `width 300ms cubic-bezier(0.19,1,0.22,1), transform 300ms …`（实测内联样式）；即宽度与位移同步缓动，无弹跳 | 同 |
| 另一组代码语言切换（macOS/Linux、Windows、TypeScript…） | 同轨道语法；选中项白底、深字；更多选项时轨道随内容变宽 | 同语法 |

> cli_server 的 `.seg` 没有滑块 DOM。规范要求用**每个按钮自身的背景切换**实现同样的“浅槽 + 浅色凸起块”外观（见 5.5.4），不为动画新增 JS/HTML 行为；颜色过渡 150ms 即可。

#### 2.3.6 代码面板（对应终端容器 / MCP 配置）

| 观察点 | 亮色实测 | 暗色实测 |
| --- | --- | --- |
| 容器 `.code-sample` | 圆角 8px；1px 边框 `rgba(24,24,24,.05)`；背景图 `linear-gradient(45deg, #f9f9f9 0%, #f7f7f8 100%)`；无阴影 | 圆角 8px；1px 边框 `rgba(255,255,255,.08)`；背景图 `linear-gradient(45deg, rgba(0,0,0,.4) 0%, rgba(0,0,0,.2) 100%)`（叠在纯黑画布上，视觉近黑）；无阴影 |
| 面板头部 | 位于容器顶部高约 38px（容器 `y=812.8`，`pre` 起点 `y=850.8`）；小号等宽说明文字 + 右侧约 16px 复制图标，下方细分隔线 | 同结构反相 |
| `pre` 代码正文 | `font: 14px/20px` 等宽栈；`padding:12px 16px`；下圆角 8px；普通文字 `#282828`（暗 `#dcdcdc`）；透明底（继承容器） | 同 |
| 行号 | 等宽 14px/20px，右侧 padding 16px；计算色亮 `#282828`、暗 `#dcdcdc`，视觉上被降低强调（截图呈灰） | 同 |
| 语法着色 | Shiki 双主题变量，例：关键字 `--shiki-light:#D73A49` / `--shiki-dark:#F97583`；暗色计算 `rgb(249,117,131)`；字符串等其他 token 分别着色 | 同 |
| 结论 | 代码/终端区域是**嵌入式、细描边、小圆角、无阴影**的面板；彩色只服务于代码内容本身，不进入外围 chrome | 同 |

#### 2.3.7 右侧目录（TOC）

- 仅 xl 桌面显示，`x=1195,w=200`；移动 390px 时 `display:none`。
- 轨道是一条 2.15px（可规范为 2px）的竖线，亮色 `#ededed`、暗色 `#303030`；当前位置覆盖同宽、约 40px 高的指示段，亮色 `#181818`、暗色 `#f3f3f3`，`transition` 位移约 200ms。
- 条目 14px / 400 / 20px，左 padding 8px；当前 `#282828`（暗 `#dcdcdc`），其它 `#8f8f8f`。
- 说明：参考站把右侧目录做成“细轨道 + 滑块指示”，与分段控件的滑块语汇一致；cli_server 无此结构，不必新增目录。

#### 2.3.8 文档站悬停 / 焦点过渡汇总

- 侧栏当前项：背景 `rgba(24,24,24,.08)`；强制 hover 非当前项同为 `rgba(24,24,24,.08)`、文字 `#282828`（暗色当前项 `rgba(255,255,255,.12)`）。
- 页头搜索图标按钮 hover：背景 `rgba(24,24,24,.08)`、文字 `#282828`。
- 二级导航非当前项 hover：只把文字从 `#5d5d5d` 变到 `#282828`，无底色。
- 紧凑描边按钮 hover：背景 `#f7f7f8`。
- 大量 Tailwind 控件过渡为 `color / background-color / border-color / outline-color … 0.15s cubic-bezier(0.4,0,0.2,1)`；未观察到按压缩放、阴影膨胀、位移。
- 焦点：文档链接类名使用 `focus-visible:outline-2 focus-visible:outline-offset-[-4px/-2px]` 的单色描边（源码类名可见）；平台登录页实测到原生 2px 自动轮廓。方向一致：**键盘焦点必须有清晰可见的单色轮廓**。

---

## 3. 观察摘要：可迁移的视觉语汇

1. **表面**：亮色白纸，暗色近黑；层级靠 1px 灰/白透明描边和极轻的灰填充，不靠投影与大圆角浮层。参考站的亮色次级表面只有 `#f3f3f3`、`#ededed`、`#f7f7f8`、`#f9f9f9` 这几个近邻灰；暗色只有 `#000`、`#0d0d0d`、`#131313`、`#212121`、`#303030` 几个近邻。
2. **强调**：UI chrome 中没有彩色主色。主操作 = 墨色/纸色反相实心胶囊；选中 = 中性灰位移块或灰底；危险 = 仅错误文字/关闭悬停等小面积低饱和红。彩色面积占比在参考首屏约 0%，只有代码 token 与第三方登录图标出现彩色。
3. **形状**：胶囊用于“输入/主次按钮”，小圆角(8px)用于“工具条按钮、代码/终端面板、导航条目”，中圆角(12px)用于“信息卡/弹窗”，16px 用于参考站底部卡片（cli_server 不需要 16–20px 大圆角）。同一屏中圆角种类克制且各司其职。
4. **线条**：1px 实线/内嵌环承担几乎全部层级；header 下边只有约 5%–8% 的黑/白透明线，卡片 12%，输入框 16%（暗 25%）。没有大于 1px 的装饰边框。
5. **字**：中性 grotesk、正常词距（只有大标题负字距），400 正文、500 按钮/小标题、600 标题；句子式大小写，不做整屏大写小标签；行高从 1.1（大标题）到 1.6（长正文）。
6. **留白**：登录页 440px 单列居中，两侧大量空白；文档三栏固定节奏；移动端保留控件尺寸，减少边距并隐藏次要导航，而不是把控件压缩到 28px。
7. **图标**：单色细线、圆头、24px（卡片）/16–20px（内联）；圆形 44px 图标热区。
8. **动效**：颜色变化即时、短促、无回弹；分段控件滑块是唯一空间运动，且用平滑的 emphasized 缓动；无按压缩放。

---

## 4. 与当前 cli_server Apple 式蓝调玻璃风格的本质差异

当前实现（`web/style.css`，1822 行）自述取向为“材质分层 + 单一强调色 + 尺寸相关字距 + 按下即反馈 + 克制的深度”。它的问题不是“蓝色值”，而是以下**语法层面的 Apple 式选择**与 OpenAI Platform 语言相反：

| 维度 | 当前 cli_server（Apple 蓝调玻璃） | 参考站事实 | 本质差异 / 改版动作 |
| --- | --- | --- | --- |
| 色彩体系 | 蓝调灰底 `#0a0b0d/#121317/#191b20/#22252c`；系统蓝 `#0a84ff`（暗）`#0071e3`（亮）贯穿品牌、焦点、选中、主按钮、保存态、目录图标、光标、选区 | 白 `#fff` / 近黑 `#131313` / 纯灰阶；主操作黑白反相；实测 UI 无品牌彩色强调 | 删除蓝色作为 chrome 主色；强调改为 `--color-primary-bg` 墨色反相；语义色只留给运行状态/错误；选区、光标、聚焦环全部中性化 |
| 材质与深度 | `backdrop-filter: saturate(180%) blur(20px)` 玻璃页头、半透明 `--header-bg`、`--card-sheen` 渐变高光、inset 顶部高光、大而软的彩色阴影、`--primary-glow`、状态点光晕 | 表面 opaque；无 backdrop-filter；按钮/卡片/弹窗几乎无阴影；仅分段滑块有极小投影；header 仅 1px 细线 | 全部表面改实色；删除 blur、sheen、glow、halo、多层阴影；弹窗/气泡只保留边框 + 必要的中性投影 |
| 强调方式 | 蓝色实心按钮 + 顶部渐变高光 + 蓝色外发光；蓝色软底选中行；蓝色描边保存态 | 主按钮纯色墨/纸反相、无阴影；选中是中性灰底；软按钮是 8%–12% 中性灰 | 主按钮去高光/去光晕，纯色胶囊；选中/悬停用中性灰；`aria-pressed` 的保存态改墨色反相，不用蓝色 soft/border |
| 造型语言 | 16–20px 大圆角浮动卡片；终端卡片 `inset:10px`、圆角 16px、带 `0 28px 60px -40px` 投影；页头 52px；按钮 32px 圆角 8/10px 的灰玻璃块 | 核心输入/按钮是 48px/36px 全胶囊；工具栏按钮是 28px 高 8px 圆角矩形；代码/终端是 8px 圆角贴边面板；弹窗是 12px 圆角描边实体 | 登录/弹窗主次按钮及输入改胶囊；工具条按钮改紧凑描边矩形；终端从“浮起卡片”改为“嵌在工作区里的 8px 圆角细框面板”，去大阴影；页头改 64px 纯色细线栏 |
| 排版 | 大量 10–11.5px、字距 +0.06~0.07em 的大写/半大写小标签（`.panel-title`、`.field-label`、`.state`、`.sub-label`）；字重 630/640；主标题仅 21px | 侧栏分组/卡片标题 14px/600 正常字距；正文 16px/1.5–1.6；H1 30px/600 `-0.02em`；仅装饰性 “Or” 用 11px 大写加字距；字重仅 400/500/600 | 删除微缩大写标签语法；建立 12/14/16/20/30 的字号阶梯与 400/500/600 三档字重；面板标题/字段标签改 14px、正常字距、正常大小写；登录 H1 升到 30px/600 |
| 登录页 | 384px 玻璃卡片，20px 圆角、渐变高光、大投影、径向蓝光背景、46px 渐变应用图标、420ms 缩放入场 | 白/近黑整页上 440px 居中开放列，无卡片外壳、无装饰图标、无入场动画；H1 30px，输入与按钮 48px 胶囊 | 登录区去卡片外壳和背景径向光；`.login-card` 透明无边框；去掉 `.app-mark` 展示；列宽 440px；主按钮宽 48px 反相胶囊；入场动画删除 |
| 反馈与动效 | `button:active { transform: scale(0.97) }`、按下 90ms 缩放；卡片/弹窗/标签入场含 translateY+scale；发光扩散 | 150ms 颜色过渡；hover 仅灰底/文字变深；无 scale/translate 入场；唯一滑块是平滑缓动而非弹跳 | 删除全部按压缩放及入场位移/缩放；仅保留颜色/边框/背景/opacity 150ms 过渡；CWD loading 旋转保留但改中性色并尊重 reduced-motion |
| 图标 | 蓝色渐变方块 logo、带彩色投影；部分图标悬停变蓝（目录图标）；状态点带 3px 色晕 | 单色 `currentColor` 细线/圆形热区；无彩色投影与光晕 | 品牌标改单色反相终端提示符方块（cli_server 自有 `›_`）；所有图标 `currentColor`；去光晕/渐变/蓝色 hover |
| 可发现性/可访问性 | `.close` 默认 opacity 0，`.gear` 默认 0.55；禁用项 opacity 0.2；字号低至 10px | 导航/按钮始终可见，不靠隐藏；辅助文字多为 14px | 设置/关闭按钮常驻可见（低对比中性色），禁用态仍可读；关键提示最小 12px、正文/控件 14–16px；对次要灰做 AA 校正 |

**反例（改版后不应出现）**：只把 `--accent` 改成 `#181818`，但保留玻璃页头、蓝色变灰的渐变、卡片大投影、圆角 20px 弹窗、11px 大写标签、按压缩放。这些仍会被识别为原来的 Apple 风格换色，而不是 OpenAI 开发者平台语言。

---

## 5. cli_server 目标设计系统（可直接落地）

以下所有 `var(--…)` 名称为**新规范令牌名**，实现时整体替换旧令牌；旧变量名无需保留别名。未标注“派生”的色值/度量均来自第 2 节实测值或直接由其实测值取整。

### 5.1 字号、字重与字体栈

```css
--font-ui: "Segoe UI Variable Text", "Segoe UI", "Helvetica Neue", Helvetica, Arial,
  "PingFang SC", "Microsoft YaHei UI", "Noto Sans SC", system-ui, sans-serif;
--font-mono: "SF Mono", SFMono-Regular, ui-monospace, "Cascadia Mono", Menlo, Consolas,
  "Liberation Mono", "Microsoft YaHei UI", monospace;
```

- 全部为系统已有字体，不下载、不引入外部字体/CDN；显式去掉 `"SF Pro Text"`、`-apple-system`、`BlinkMacSystemFont` 及 OpenAI Sans。
- 只用 `400 / 500 / 600`；禁止 630、640 等 Apple 连续字重。

| 角色 | 建议字体简写 | 字距 | 典型颜色 | 用在哪里 |
| --- | --- | --- | --- | --- |
| 品牌名 | `600 18px/24px var(--font-ui)` | `-0.02em` | text-strong | 页头 `.brand strong` |
| 登录 H1 | `600 30px/33px var(--font-ui)` | `-0.02em` | text-strong | `.login-card h1`（桌面/移动同 30px） |
| 弹窗标题 H2 | `600 20px/26px var(--font-ui)` | `-0.01em` | text-strong | `.sheet-head h2` |
| 正文 | `400 16px/24px var(--font-ui)` | `-0.01em` | text | 登录副标题（桌面）；登录移动副标题为 `400 14px/21px` |
| 控件/行文字（基准） | `400 14px/20px var(--font-ui)` | `0` | text | 按钮、字段标签、侧栏条目、选择器、导航 |
| 说明/小标题 | `500 14px/20px` 或 `600 14px/20px` | `0` | text / text-strong | 字段标签、面板标题、卡片标题 |
| 辅助/提示 | `400 12px/18px var(--font-ui)` | `0` | text-tertiary | `.hint`、`remember-hint`、状态元数据 |
| 元数据强调 | `500 12px/16px var(--font-ui)` | `0` | secondary / 语义色 | 状态点旁文字、chip、紧凑按钮文字 |
| 代码/终端 UI | `400 13px/20px var(--font-mono)`（MCP 配置/路径），终端画布 `13px/1`（行高必须为 1，避免块字符 TUI 图案跨行出现背景缝） | `0` | code-text / text | `.mcp-config`、`.cwd-path`、端口 path |
| 大号登录控件 | `500 16px/16px` 按钮 / `400 16px/24px` 输入 | `-0.01em` | primary-text / text | `#tokenInput`、`#loginBtn.wide` |

数字对齐：端口、波特率、字节数、`.hint`、`.term-status`、`.state` 保留 `font-variant-numeric: tabular-nums`。

### 5.2 令牌总表（亮 / 暗建议值）

> 约定：`:root` 默认深色（与现有脚本一致：`data-theme="dark"` 时不命中 light 覆盖）；`:root[data-theme="light"]` 覆盖为亮色。`color-scheme` 同步。所有颜色对比度见 7.1。

#### 5.2.1 表面、边框、文字与主操作

| 令牌 | 暗色默认值 | 亮色覆盖值 | 用途 / 依据 |
| --- | --- | --- | --- |
| `--color-bg` | `#131313` | `#ffffff` | 画布、header 背景；实测 `#131313`/`#fff` |
| `--color-surface` | `#131313` | `#ffffff` | 侧栏、弹窗实色底；与画布同色，由边框分层 |
| `--color-surface-raised` | `#212121` | `#ffffff` | 卡片/信息块/遮罩上层；暗色 `#212121` 实测 |
| `--color-surface-overlay` | `#212121` | `#ffffff` | 弹窗、浮动菜单实色 |
| `--color-surface-muted` | `rgba(255,255,255,.06)` | `#f3f3f3` | chip、提示条、禁用主按钮、软底；亮 `#f3f3f3` 实测，暗为派生 |
| `--color-surface-hover` | `rgba(255,255,255,.08)` | `rgba(24,24,24,.05)` | 行/图标/幽灵按钮 hover；参考 hover 灰约 `.08`，亮色取略轻以区分选中（派生） |
| `--color-surface-active` | `rgba(255,255,255,.12)` | `rgba(24,24,24,.08)` | 选中行、按下态；亮 `.08`/暗 `.12` 实测侧栏当前项 |
| `--color-border` | `rgba(255,255,255,.12)` | `rgba(24,24,24,.12)` | 卡片、弹窗、终端面板外框；实测 |
| `--color-border-subtle` | `rgba(255,255,255,.08)` | `rgba(24,24,24,.06)` | 页头/工具栏下边、代码框细线；实测 `.08/.05`，取整 `.06` |
| `--color-border-strong` | `rgba(255,255,255,.25)` | `rgba(24,24,24,.16)` | 输入/胶囊次按钮/紧凑描边按钮边框；实测 |
| `--color-border-focus` | `#f3f3f3` | `#181818` | 焦点环、输入聚焦边框；由实测焦点轮廓颜色概括 |
| `--color-focus-halo` | `rgba(255,255,255,.22)` | `rgba(24,24,24,.12)` | 输入聚焦时可选外扩柔环（仅 3px 以内，派生；不能替代 2px outline） |
| `--color-text` | `#dcdcdc` | `#282828` | 正文、基准文字；实测 |
| `--color-text-strong` | `#ffffff` | `#0d0d0d` | H1/H2/品牌名/强调标题；实测 |
| `--color-text-secondary` | `#b9b9b9` | `#5d5d5d` | 副标题、标签、次按钮文字；实测 `#afafaf`～`#b9b9b9` |
| `--color-text-tertiary` | `#a3a3a3` | `#6b6b6b` | 辅助说明、图标默认、未激活元数据；参考 `#8f8f8f` 对白过浅，按 AA 校正为派生值 |
| `--color-text-placeholder` | `#969696` | `#707070` | placeholder；参考实测 `#8f8f8f`，为在 `#212121`/白底达到 AA 派生微调 |
| `--color-text-disabled` | `#8a8a8a` | `#8f8f8f` | 禁用按钮文字、关闭/设置禁用图标；亮色沿用实测 `#8f8f8f` |
| `--color-primary-bg` | `#f3f3f3` | `#181818` | 主按钮实心底；实测 |
| `--color-primary-bg-hover` | `#e2e2e2` | `#303030` | 主按钮 hover（派生） |
| `--color-primary-bg-active` | `#cfcfcf` | `#0d0d0d` | 主按钮 active（派生） |
| `--color-primary-text` | `#0d0d0d` | `#ffffff` | 主按钮文字、品牌反相标文字；实测 |
| `--color-primary-border` | `#f3f3f3` | `#181818` | 主按钮/墨色选中边框（派生） |
| `--color-selection` | `rgba(255,255,255,.24)` | `rgba(24,24,24,.18)` | `::selection`；由 Apple 蓝选区改中性（派生） |
| `--color-scrollbar-thumb` | `rgba(255,255,255,.22)` | `rgba(24,24,24,.22)` | 滚动条（派生） |
| `--color-scrollbar-thumb-hover` | `rgba(255,255,255,.36)` | `rgba(24,24,24,.36)` | 滚动条 hover（派生） |
| `--color-backdrop` | `rgba(0,0,0,.64)` | `rgba(0,0,0,.40)` | 模态遮罩，无 blur（派生） |

#### 5.2.2 语义色（只用于状态点、状态文字、错误/成功提示、危险悬停）

| 令牌 | 暗色 | 亮色 | 用途 |
| --- | --- | --- | --- |
| `--color-success` | `#4ade80` | `#0f6b32` | `running` 点、`.term-status[data-kind=ok]`、MCP 就绪/复制成功 |
| `--color-success-soft` | `rgba(74,222,128,.12)` | `rgba(15,107,50,.10)` | `.mcp-chip[data-ok=true]` 背景 |
| `--color-success-border` | `rgba(74,222,128,.28)` | `rgba(15,107,50,.24)` | 成功 chip 边框 |
| `--color-warn` | `#f5c451` | `#8a5300` | `starting`/`reconnecting` 点、端口“已打开” `.port-flag` |
| `--color-warn-soft` | `rgba(245,196,81,.12)` | `rgba(138,83,0,.10)` | 预留（当前无大面积 warn 底；如需要可给 `.port-flag` 软底） |
| `--color-warn-border` | `rgba(245,196,81,.28)` | `rgba(138,83,0,.24)` | 预留 |
| `--color-danger` | `#ff8a80` | `#b42318` | `.err`、错误状态文字、关闭会话悬停图标、失败点 |
| `--color-danger-soft` | `rgba(255,138,128,.14)` | `rgba(180,35,24,.08)` | `.cwd-error` 底、关闭按钮悬停底 |
| `--color-danger-soft-active` | `rgba(255,138,128,.22)` | `rgba(180,35,24,.14)` | 危险按钮按下 |
| `--color-danger-border` | `rgba(255,138,128,.32)` | `rgba(180,35,24,.24)` | `.cwd-error` 边框 |

> 语义色为派生的克制值：参考站 UI 实测没有这些状态组件；色相朝参考站暗色语法 token 的柔和红靠拢，亮色取可读深色。任何情况下不得恢复 Apple 荧光绿 `#30d158`、荧光黄 `#ffd60a`、荧光红 `#ff453a` 与 3px halo。

#### 5.2.3 组件专用色（分段控件、代码、终端）

| 令牌 | 暗色 | 亮色 | 依据 |
| --- | --- | --- | --- |
| `--color-seg-track` | `#0d0d0d` | `#ededed` | 文档分段轨道实测 |
| `--color-seg-thumb` | `#303030` | `#ffffff` | 滑块实测 |
| `--color-seg-active-text` | `#ffffff` | `#0d0d0d` | 选中选项实测 |
| `--color-seg-inactive-text` | `#b9b9b9` | `#5d5d5d` | 未选选项实测 |
| `--color-code-bg` | `#0d0d0d` | `#f7f7f8` | 代码面板实测近邻色（亮 `#f9f9f9→#f7f7f8`，暗近黑） |
| `--color-code-text` | `#dcdcdc` | `#282828` | 代码正文实测 |
| `--color-term-bg` | `#0d0d0d` | `#f9f9f9` | 终端画布；亮取代码面板渐变起点，暗取深色面板；**必须与 main.ts 的 xterm `background` 相等** |
| `--color-term-bar-bg` | `#141414` | `#f7f7f8` | 终端工具栏，代码面板头部同语汇（派生） |
| `--color-term-text` | `#dcdcdc` | `#282828` | 终端工具栏标题；xterm foreground 见 5.6 |

#### 5.2.4 阴影、几何、间距、动效令牌

```css
:root {
  /* 阴影：只给浮层与一个 1px 级滑块投影 */
  --shadow-thumb: 0 1px 4px -1px rgba(0, 0, 0, 0.2);                 /* 实测分段滑块 */
  --shadow-popover: 0 12px 32px rgba(0, 0, 0, 0.55), 0 2px 8px rgba(0, 0, 0, 0.35); /* 派生，暗 */
  --shadow-dialog: 0 24px 64px rgba(0, 0, 0, 0.60);                  /* 派生，暗 */

  /* 圆角：四种就够 */
  --radius-xs: 4px;       /* 勾选框 */
  --radius-sm: 6px;       /* 分段滑块、菜单项/目录项内层 */
  --radius-md: 8px;       /* 紧凑按钮、终端面板、代码块、目录列表 */
  --radius-lg: 12px;      /* 弹窗、信息卡 */
  --radius-pill: 9999px;  /* 输入、主/次胶囊按钮、chip、圆形图标按钮 */

  /* 几何常量 */
  --header-h: 64px;       /* 实测文档 header；平台登录无栏，取其品牌 inset 24px 为横向留白 */
  --sidebar-w: 320px;     /* cli_server 适配：参考导航 218px 不含状态/操作，320px 保留信息密度 */
  --control-h-sm: 28px;   /* 紧凑描边按钮：参考 Copy Page 26px 取整到 8px 节奏 */
  --control-h: 36px;      /* 弹窗次级/主操作、页头 pill */
  --control-h-md: 40px;   /* 对话框内输入/选择框（派生，位于 36 与 48 之间） */
  --control-h-lg: 48px;   /* 登录输入与主按钮、次按钮：实测 */
  --icon-btn-size: 44px;  /* 桌面圆形图标热区：实测 */
  --icon-btn-size-mobile: 40px;

  /* 间距阶：4 的倍数，来自实测节奏 */
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 20px;
  --space-6: 24px;
  --space-8: 32px;
  --space-10: 40px;
  --space-12: 48px;
  --space-16: 64px;

  /* 动效：只过渡颜色类属性，短、无回弹 */
  --duration-fast: 120ms;
  --duration: 150ms;                              /* 参考站实测 0.15s */
  --ease: cubic-bezier(0.4, 0, 0.2, 1);           /* 参考站按钮/导航实测 cubic-bezier(0.4,0,0.2,1) */
  --ease-emphasized: cubic-bezier(0.19, 1, 0.22, 1); /* 参考站滑块 300ms；仅在确有位置过渡时使用 */
}

:root[data-theme="light"] {
  --shadow-popover: 0 8px 24px rgba(0, 0, 0, 0.12), 0 2px 6px rgba(0, 0, 0, 0.06); /* 派生，亮 */
  --shadow-dialog: 0 16px 48px rgba(0, 0, 0, 0.16), 0 2px 6px rgba(0, 0, 0, 0.06);  /* 派生，亮 */
}
```

> 不建议再引入 `--header-bg`（半透明）、`--card-sheen`、`--edge-hi`、`--glow`、`--primary-sheen`、`--primary-glow`、`--field-inset`、`--mark-*` 等 Apple 材质令牌。**全站零 `backdrop-filter`、零渐变背景、零按钮/卡片投影**；仅 `.term-menu` 与 `dialog.sheet` 用上表的中性投影。

### 5.3 全局基础与可访问性基线

```css
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }            /* 必须保留：作者样式会覆盖原生 hidden */
html, body { height: 100%; }
body {
  margin: 0; height: 100vh; height: 100dvh;
  display: flex; flex-direction: column;
  background-color: var(--color-bg); color: var(--color-text);
  font: 400 16px/24px var(--font-ui); letter-spacing: -0.01em;
  -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale;
}
::selection { background-color: var(--color-selection); }
button, input, select { font-family: inherit; }
:focus-visible { outline: 2px solid var(--color-border-focus); outline-offset: 2px; }
```

- `.err`：`color: var(--color-danger); font: 500 13px/20px var(--font-ui); letter-spacing: 0;`
- `.hint`：`color: var(--color-text-tertiary); font: 400 12px/18px var(--font-ui); letter-spacing: 0; font-variant-numeric: tabular-nums;`
- `.err:empty, .hint:empty { display: none; }` 保留。
- `button:disabled, input:disabled, select:disabled { cursor: not-allowed; }`；每个组件另见禁用配方。
- 滚动条保持细中性：`scrollbar-width: thin; scrollbar-color: var(--color-scrollbar-thumb) transparent;` WebKit 宽高 10px、滑块 3px 透明边 + `background-clip: content-box`、全圆角、hover 用 `--color-scrollbar-thumb-hover`。

### 5.4 顶部工具栏 `header`

**配方**（替换旧 `header` 规则及其下所有 header 特例）：

```css
header {
  flex: none; z-index: 3; display: flex; align-items: center; gap: 12px;
  height: var(--header-h); padding: 0 24px;
  background-color: var(--color-bg);             /* 实色，无半透明 */
  border-bottom: 1px solid var(--color-border-subtle);
  backdrop-filter: none; -webkit-backdrop-filter: none;
}
```

- `.brand`：`display:flex; align-items:center; gap:10px; flex:none;`
- `.brand-mark`：`width:24px; height:24px; border-radius:6px; background-color:var(--color-primary-bg); background-image:none; box-shadow:none; display:grid; place-items:center; color:var(--color-primary-text); font:600 11px/1 var(--font-mono);`，用 `::after { content: "›_"; }` 或 HTML 内联文本画出 cli_server 自有终端提示符（二选一，见 9.2）；**不引用任何 OpenAI 标志**。暗色自动变成近白方块 + 深色提示符。
- `.brand strong`：`font:600 18px/24px var(--font-ui); letter-spacing:-0.02em; color:var(--color-text-strong); white-space:nowrap;`
- `header .github-link`、`#themeToggle.icon-btn`：同规格圆形图标热区 `width:44px; height:44px; border-radius:var(--radius-pill); display:inline-flex; align-items:center; justify-content:center; padding:0; border:0; background-color:transparent; box-shadow:none; color:var(--color-text-secondary); text-decoration:none; transition: background-color var(--duration) var(--ease), color var(--duration) var(--ease);`
  - hover：`background-color: var(--color-surface-hover); color: var(--color-text);`
  - active：`background-color: var(--color-surface-active); transform:none;`
  - `header .github-link svg`：18×18，`fill:currentColor`（GitHub 是实心标记，保留现有 inline SVG）。
  - `#themeToggle svg`：20×20，`fill:none; stroke:currentColor; stroke-width:1.75; stroke-linecap:round; stroke-linejoin:round;`；保留 `.icon-moon/.icon-sun` 按 `data-theme` 的显示切换。可给 `.icon-sun circle` 仍 `fill:currentColor`（视觉为细线太阳）。
- `.spacer { flex:1; }` 保留。
- `#status.status-chip`：`display:inline-flex; align-items:center; gap:6px; height:28px; padding:0 12px 0 10px; border:1px solid var(--color-border); border-radius:var(--radius-pill); background-color:transparent; box-shadow:none; color:var(--color-text-secondary); font:500 12px/16px var(--font-ui); letter-spacing:0; white-space:nowrap; transition: color var(--duration) var(--ease), border-color var(--duration) var(--ease);`
  - `::before`：6×6 圆点，默认 `background-color: var(--color-text-disabled); box-shadow:none; transition: background-color var(--duration) var(--ease);`
  - `[data-authed]`：`color:var(--color-text); border-color:var(--color-border-strong);`；`::before { background-color: var(--color-success); box-shadow:none; }`（无绿色光晕）。
  - 文案由 JS 决定：未登录显示“未登录”；登录后 `operator`/`agent` 为“已登录: operator/agent”，`viewer` 为“已登录: viewer（只读）”。样式不得截断该文本（移动端详见第 6 节换行）。
- `#logout`（`.ghost`）：高 36px，padding `0 16px`，胶囊描边（见 5.5.1 通用按钮）。`[hidden]` 仍生效。
- 旧 `header button { height:26px; font-size:12px }` 删除，避免压扁 `#logout`。

### 5.5 按钮家族、输入、分段、复选

#### 5.5.1 通用按钮

```css
button {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  height: var(--control-h); padding: 0 18px;
  border: 1px solid transparent; border-radius: var(--radius-pill);
  background-color: transparent; color: var(--color-text);
  font: 500 14px/1 var(--font-ui); letter-spacing: 0;
  cursor: pointer; user-select: none; -webkit-tap-highlight-color: transparent;
  transition: background-color var(--duration) var(--ease), border-color var(--duration) var(--ease),
    color var(--duration) var(--ease), opacity var(--duration) var(--ease);
}
button:active { transform: none; }                 /* 明令禁止按压缩放 */
button:disabled { cursor: not-allowed; }
```

| 变体 / 选择器 | 默认 | hover | active / 按下 | disabled |
| --- | --- | --- | --- | --- |
| `button.primary`（登录“登录”、创建/保存、复制配置、选择当前文件夹、导出完整日志） | `background:var(--color-primary-bg); color:var(--color-primary-text); border-color:var(--color-primary-border); box-shadow:none;` font `500 14px/1`；胶囊 | `background:var(--color-primary-bg-hover)` | `background:var(--color-primary-bg-active)`；`transform:none` | `background:var(--color-surface-muted); color:var(--color-text-disabled); border-color:var(--color-border-subtle);` |
| `button.primary.wide`（`#loginBtn`） | `width:100%; height:48px; font:500 16px/16px var(--font-ui); letter-spacing:-0.01em;` 其余同 primary | 同上 | 同上 | 同上（当前 JS 不主动禁用登录按钮，样式仍需定义） |
| `button.ghost`（退出、取消、关闭、“显示/隐藏 token”、重试、回到默认目录、知道了） | `background:transparent; border-color:var(--color-border-strong); color:var(--color-text); box-shadow:none;` | `background:var(--color-surface-hover); color:var(--color-text); border-color:var(--color-border-strong);` | `background:var(--color-surface-active);` | `color:var(--color-text-disabled); border-color:var(--color-border-subtle); background:transparent;` |
| `button.small`（`#refresh`、`#sheetPortRefresh`、`#cwdPickerUp`、`.cwd-error .ghost`、`#mcpToggleToken`） | `height:28px; padding:0 10px; border-radius:var(--radius-md); font:500 12px/1 var(--font-ui); letter-spacing:0;`；若同时 `.ghost`：`border-color:var(--color-border-strong); background:transparent; color:var(--color-text);`；无 `.ghost` 的 `.small` 同样走紧凑描边 | `background:var(--color-surface-hover)`（参考 Copy Page hover `#f7f7f8`；派生灰底等价） | `background:var(--color-surface-active)` | 同 ghost |
| `.add-session`（侧栏“＋ 添加会话”） | `width:100%; height:40px; justify-content:center; gap:6px; padding:0 16px; border-color:var(--color-primary-border); background:var(--color-primary-bg); color:var(--color-primary-text); font:500 14px/20px var(--font-ui); border-radius:var(--radius-pill); box-shadow:none;`；内部 `span` `font:400 16px/1 var(--font-ui); color:inherit;` | 背景 `--color-primary-bg-hover` | 背景 `--color-primary-bg-active`；`transform:none` | `background:var(--color-surface-muted); color:var(--color-text-disabled); border-color:var(--color-border-subtle);`（viewer 只读）。无 hover 提亮 |
| `.gear` / `.close`（列表行内图标） | `width:28px; height:28px; padding:0; border:0; border-radius:var(--radius-md); background:transparent; box-shadow:none; color:var(--color-text-tertiary); display:grid; place-items:center; opacity:1;`（**常驻可见**）。`.gear svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;}`；`.close{font:400 18px/1 var(--font-ui);}` | `.gear:hover{background:var(--color-surface-hover); color:var(--color-text);}`；`.close:hover{background:var(--color-danger-soft); color:var(--color-danger);}` | `.gear:active{background:var(--color-surface-active);}`；`.close:active{background:var(--color-danger-soft-active);}` | `.gear:disabled{color:var(--color-text-disabled); opacity:.55; background:transparent;}`（viewer 设置禁用）；`.close` 无 disabled 逻辑，viewer 关闭由服务端拒绝并显示 `#sessionErr` |
| `.cwd-browse`（工作目录文件夹图标按钮） | `flex:none; width:40px; height:40px; padding:0; border:1px solid var(--color-border-strong); border-radius:var(--radius-pill); background:transparent; color:var(--color-text-secondary); box-shadow:none;` svg 18×18 stroke 1.75 | `background:var(--color-surface-hover); color:var(--color-text);` | `background:var(--color-surface-active);` | — |
| `.term-btn`（`button.small.term-btn` 重连/导出/实时保存/MCP） | 继承 `.small` 紧凑描边：高 28px、左右 10px、8px 圆角、`border:1px solid var(--color-border-strong); background:transparent; color:var(--color-text); font:500 12px/1;` | 背景 `--color-surface-hover`；边框不变 | 背景 `--color-surface-active`；`transform:none` | `color:var(--color-text-disabled); border-color:var(--color-border-subtle); background:transparent;`（viewer 禁用重连） |
| `.term-btn[aria-pressed="true"]`（实时保存进行中，文案由 JS 改“停止保存”） | `background:var(--color-primary-bg); color:var(--color-primary-text); border-color:var(--color-primary-border);`（墨色反相，表示激活） | 保持反相；背景可 `--color-primary-bg-hover` | `background:var(--color-primary-bg-active);` | — |
| `.term-menu-item`（复制/粘贴/剪切） | 见 5.8 | — | — | 见 5.8 |
| `.cwd-root` / `.cwd-item` / `.seg-btn` / `.port-single` | 各自见下文，不继承胶囊默认 | — | — | — |

#### 5.5.2 输入框、下拉、字段标签

```css
input, select {
  width: 100%; height: var(--control-h-md); padding: 0 16px;
  border: 1px solid var(--color-border-strong); border-radius: var(--radius-pill);
  background-color: transparent; box-shadow: none;
  color: var(--color-text); font: 400 14px/20px var(--font-ui); letter-spacing: 0;
  outline: none;
  transition: border-color var(--duration) var(--ease), background-color var(--duration) var(--ease), outline-color var(--duration) var(--ease);
}
input::placeholder { color: var(--color-text-placeholder); opacity: 1; }
input:hover, select:hover { border-color: var(--color-text-tertiary); }
input:focus, select:focus { border-color: var(--color-border-focus); outline: 2px solid var(--color-border-focus); outline-offset: 1px; }
select {
  appearance: none; padding-right: 40px; cursor: pointer;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' fill='none' stroke='%23737373' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
  background-repeat: no-repeat; background-position: right 16px center;
}
select option { background-color: var(--color-surface-overlay); color: var(--color-text); }
```

- 旧规则 `input:focus-visible, select:focus-visible { outline:none; }` 删除；文本输入/下拉即使鼠标点击也显示 focus 轮廓（参考站实测输入聚焦有清晰轮廓）。按钮、链接仍只对 `:focus-visible` 显示全局 2px 轮廓。
- `.field { display:flex; flex-direction:column; gap:8px; margin-bottom:16px; }`；`.sheet-form .field { margin-bottom:0; }`；`.field-row { display:flex; align-items:center; justify-content:space-between; gap:8px; }`
- `.field-label { color:var(--color-text); font:500 14px/20px var(--font-ui); letter-spacing:0; }`（取消 11px / 600 / 0.06em 的大写微标签）。
- `.sub-label { color:var(--color-text-tertiary); font:400 12px/16px var(--font-ui); letter-spacing:0; }`；`.baud-part { gap:6px; }`
- `.baud-picker { display:grid; grid-template-columns:minmax(0,1.08fr) minmax(0,.92fr); align-items:end; gap:8px; }`；`#sheetBaud { font-variant-numeric: tabular-nums; }`。
- `#sheetPortHint`、`#sheetBaudHint` 使用 `.hint` 12px 三级色；不新增状态色逻辑。
- `.port-single`（只检测到一个设备时的可点选一行）：`display:flex; align-items:baseline; justify-content:flex-start; gap:8px; width:100%; height:auto; min-height:var(--control-h-md); padding:8px 16px; border:1px solid var(--color-border-strong); border-radius:var(--radius-pill); background:transparent; color:var(--color-text-secondary); font:400 13px/1.35 var(--font-ui); text-align:left; box-shadow:none;` hover `border-color:var(--color-text-tertiary); color:var(--color-text);`；`[aria-pressed="true"], [aria-pressed="true"]:hover { border-color:var(--color-border-focus); background-color:var(--color-surface-hover); color:var(--color-text); }`；`:active { transform:none; background-color:var(--color-surface-active); }`。内部 `.port-path { flex:none; color:var(--color-text); font:500 13px/1.35 var(--font-mono); }`、`.port-label { flex:1; min-width:0; overflow:hidden; color:var(--color-text-tertiary); font-size:12px; white-space:nowrap; text-overflow:ellipsis; }`、`.port-flag { flex:none; color:var(--color-warn); font:500 12px/1.35 var(--font-ui); }`、`[aria-pressed="true"] .port-label { color:var(--color-text-secondary); }`。
- `.cwd-field { display:flex; align-items:center; gap:8px; min-width:0; }`，`input { flex:1; min-width:0; }`。

#### 5.5.3 记住 token 复选框（`.remember`）

- `.remember { position:relative; display:flex; align-items:center; gap:8px; margin:0 0 16px; padding:2px 0; cursor:pointer; user-select:none; }`；隐藏的原生 input 保留现有绝对定位 + 1×1 + opacity:0 的无障碍写法。
- `.remember-box`：`flex:none; width:18px; height:18px; display:grid; place-items:center; border:1px solid var(--color-border-strong); border-radius:var(--radius-xs); background:var(--color-bg); color:transparent; box-shadow:none; transition: background-color var(--duration) var(--ease), border-color var(--duration) var(--ease), color var(--duration) var(--ease);`；svg 12×12，`stroke:currentColor; stroke-width:2.2; fill:none; stroke-linecap:round; stroke-linejoin:round;`。
- hover `.remember:hover .remember-box { border-color: var(--color-text-tertiary); }`
- checked `:checked + .remember-box { background:var(--color-primary-bg); border-color:var(--color-primary-bg); color:var(--color-primary-text); }`（暗色：近白底深色勾）。
- 键盘焦点：`.remember input:focus-visible + .remember-box { outline:2px solid var(--color-border-focus); outline-offset:2px; }`。
- `.remember-text { color:var(--color-text); font:400 14px/20px var(--font-ui); }`；`.remember-hint { margin-left:auto; color:var(--color-text-tertiary); font:400 12px/16px var(--font-ui); }`。

#### 5.5.4 分段控件（调试串口 / 本地终端）

```css
.seg { display:flex; gap:2px; height:36px; padding:2px; border-radius:var(--radius-md); background-color:var(--color-seg-track); box-shadow:none; }
.seg-btn {
  flex:1; height:32px; padding:0 12px; border:0; border-radius:var(--radius-sm);
  background-color:transparent; box-shadow:none; color:var(--color-seg-inactive-text);
  font:600 14px/1 var(--font-ui); letter-spacing:0;
  transition: background-color var(--duration) var(--ease), color var(--duration) var(--ease);
}
.seg-btn:hover { background-color:transparent; color:var(--color-text); }
.seg-btn[aria-pressed="true"], .seg-btn[aria-pressed="true"]:hover {
  background-color:var(--color-seg-thumb); color:var(--color-seg-active-text); box-shadow:var(--shadow-thumb);
}
.seg-btn:active { transform:none; }
.seg-btn:disabled { opacity:1; cursor:not-allowed; }
.seg-btn[aria-pressed="false"]:disabled { color:var(--color-text-disabled); }
```

- 无滑块 DOM、无 `translateX`；激活块是选中按钮自身的填充。参考实测轨道高 32px；这里为更易点按取 36px（滑块 32px），圆角/配色/阴影保持实测。编辑会话时两按钮都 `disabled`，当前类型仍用浅色凸起块清晰表达（不能被整体降透明度弄糊）。

### 5.6 登录页 `#loginBox`

```css
#loginBox {
  flex:1; min-height:0; position:relative; display:grid; place-items:start center;
  overflow:auto; padding:40px 16px 48px; background-color:var(--color-bg);
}
#loginBox::before { content:none; }                    /* 删除径向蓝光 */
.login-card {
  width:min(440px, 100%); padding:0; border:0; border-radius:0;
  background:transparent; background-image:none; box-shadow:none; animation:none; text-align:center;
}
.app-mark { display:none; }                            /* 页头已有 cli_server 品牌标；参考首屏无装饰图标 */
.login-card h1 { margin:0; font:600 30px/33px var(--font-ui); letter-spacing:-0.02em; color:var(--color-text-strong); }
.login-sub { margin:12px 0 32px; color:var(--color-text-secondary); font:400 16px/24px var(--font-ui); letter-spacing:-0.01em; }
.login-card .field { text-align:left; margin-bottom:12px; gap:8px; }
#tokenInput { height:48px; padding:0 20px; font:400 16px/24px var(--font-ui); letter-spacing:-0.01em; }
.login-card .remember { margin:0 0 16px; }
#loginErr { margin-top:12px; text-align:center; }
.login-hint { margin:20px 0 0; color:var(--color-text-tertiary); font:400 13px/20px var(--font-ui); text-align:center; }
```

- 桌面：header 64px + `#loginBox` 上内边距 40px → H1 顶 `y=104`，对齐参考实测；输入/按钮 48px 胶囊，列宽 440px，居中；输入框下方是 cli_server 必需的原生“记住 token”行（保留功能顺序），其后 16px 是主按钮；主按钮下方错误/提示居中。
- 错误状态 `#loginErr` 用 `.err`（危险色 13/20 500，居中）；出现“token 无效”“记住的 token 已失效，请重新输入”“自动登录失败: …”时不跳布局：错误文本占据下方自然流，卡片不抖动、不变色。
- 移动 ≤600px：`#loginBox { padding:32px 16px 40px; }`，`.login-sub { font:400 14px/21px var(--font-ui); margin:12px 0 28px; }`；H1 仍 30px/33px；`#tokenInput`、`#loginBtn` 仍 48px 高、宽 100%（390px 时 358px），保留实测的控件尺寸。
- 删除 `.login-card` 的 `card-in` 动画和 `--card-sheen`；页面无玻璃、无阴影、无渐变。

**终端配色常量（`web/main.ts`，必须与 CSS 令牌同步）**

保留全部 ANSI 16 色（终端输出语义色）不变，只改画布/文字/光标/选区：

```ts
// TERM_THEME_DARK
background: "#0d0d0d", foreground: "#dcdcdc", cursor: "#f3f3f3", cursorAccent: "#0d0d0d",
selectionBackground: "rgba(255,255,255,0.24)"
// TERM_THEME_LIGHT
background: "#f9f9f9", foreground: "#282828", cursor: "#181818", cursorAccent: "#f9f9f9",
selectionBackground: "rgba(24,24,24,0.18)"
```

`fontFamily` 同步改为 5.1 的 `--font-mono` 对应字符串（`"SF Mono", SFMono-Regular, ui-monospace, "Cascadia Mono", Menlo, Consolas, "Liberation Mono", "Microsoft YaHei UI", monospace`）；`fontSize: 13`、`lineHeight: 1`（保持 1，避免块字符 TUI 图案跨行出现背景缝）、`scrollback:5000` 与全部终端逻辑不变。`applyTheme()` 与 `index.html` 内联脚本里的 `theme-color` 同步改为亮 `#ffffff`、暗 `#131313`；`meta[name=theme-color]` 初始 `content="#131313"`。`ttyhub.theme` 键不变。

### 5.7 主工作区：会话侧栏、列表、终端面板

#### 5.7.1 侧栏 `aside`

```css
aside {
  flex:none; width:var(--sidebar-w); display:flex; flex-direction:column; gap:16px;
  padding:16px 12px 20px; overflow-x:hidden; overflow-y:auto;
  background-color:var(--color-surface); border-right:1px solid var(--color-border-subtle);
}
aside.fade-top, aside.fade-bottom, aside.fade-top.fade-bottom {
  -webkit-mask-image:none; mask-image:none;          /* 去掉渐隐遮罩：平面语言用清晰边界 */
}
.sessions { display:flex; flex-direction:column; gap:12px; }
.list-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.panel-title { color:var(--color-text-strong); font:600 14px/20px var(--font-ui); letter-spacing:0; }
#sessionList { display:flex; flex-direction:column; gap:2px; margin:0; padding:0; list-style:none; }
#sessionList:empty::after { content:"还没有会话"; display:block; padding:12px; color:var(--color-text-tertiary); font:400 13px/20px var(--font-ui); }
#sessionErr { font:500 12px/18px var(--font-ui); color:var(--color-danger); padding:0 4px; }
```

#### 5.7.2 会话行（`aside li`）

```css
aside li {
  display:flex; align-items:center; gap:6px; min-height:40px; padding:6px 6px 6px 12px;
  border-radius:var(--radius-md); background-color:transparent; cursor:pointer;
  transition: background-color var(--duration-fast) var(--ease);
}
aside li::before {
  content:""; flex:none; width:6px; height:6px; border-radius:50%;
  background-color:var(--color-text-disabled); box-shadow:none;
  transition: background-color var(--duration-fast) var(--ease);
}
aside li[data-state="running"]::before { background-color:var(--color-success); box-shadow:none; }
aside li[data-state="starting"]::before,
aside li[data-state="reconnecting"]::before { background-color:var(--color-warn); box-shadow:none; }
aside li[data-state="failed"]::before { background-color:var(--color-danger); box-shadow:none; }
/* closed 及其它未列状态保留默认中性灰点 */
aside li > span:first-child {
  flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  color:var(--color-text); font:400 14px/20px var(--font-ui); letter-spacing:0;
}
.state { flex:none; color:var(--color-text-tertiary); font:500 11px/16px var(--font-ui); letter-spacing:0; text-transform:none; }
aside li:hover { background-color:var(--color-surface-hover); }
aside li.active, aside li.active:hover { background-color:var(--color-surface-active); box-shadow:none; }
aside li.active > span:first-child { color:var(--color-text-strong); }
aside li.active .state { color:var(--color-text-secondary); }
aside li:focus-visible { background-color:var(--color-surface-active); outline:2px solid var(--color-border-focus); outline-offset:-2px; }
```

- 状态文字由 JS 写入原始小写值（`starting/running/reconnecting/closed/failed`），不再 `text-transform:uppercase` 与 0.06em 字距；11px/500 只作为状态元数据，正文标签为 14px。运行状态仍由“点颜色 + 文本”双重编码；去掉所有 3px halo。
- `.gear` / `.close` 常驻可见配方见 5.5.1；不再有 `opacity:0` 隐藏、`opacity:.55` 常驻半隐。
- 刷新按钮 `#refresh.ghost.small` 为 28px 描边紧凑按钮，不再与面板标题抢层级。
- 空列表、`#sessionErr`（例如 viewer 关闭失败显示“关闭失败: …”）自然排在“添加会话”下方；错误出现时列表不下移跳动。

#### 5.7.3 终端面板与工具栏

```css
main { flex:1; min-width:0; position:relative; background-color:var(--color-bg); }
.tab {
  position:absolute; inset:16px; display:none; flex-direction:column; overflow:hidden;
  border:1px solid var(--color-border); border-radius:var(--radius-md);
  background-color:var(--color-term-bg);
  box-shadow:none;                                   /* 取消浮起卡片的大投影与内高光 */
}
.tab.active { display:flex; animation:none; }          /* 只显示，不做淡入/缩放 */
.term-bar {
  flex:none; display:flex; align-items:center; gap:10px; height:44px; padding:0 8px 0 16px;
  background-color:var(--color-term-bar-bg); border-bottom:1px solid var(--color-border-subtle);
}
.term-title { flex:0 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-text); font:500 13px/20px var(--font-ui); letter-spacing:0; }
.term-status { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; text-align:right; color:var(--color-text-tertiary); font:400 12px/16px var(--font-ui); letter-spacing:0; font-variant-numeric:tabular-nums; }
.term-status[data-kind="ok"] { color:var(--color-success); }
.term-status[data-kind="err"] { color:var(--color-danger); }
.term-actions { flex:none; display:flex; gap:6px; }
.term-body { flex:1; min-height:0; padding:12px 16px 10px; }
.xterm { height:100%; }
.xterm .xterm-viewport { background-color:transparent !important; }
#tabs:empty::after { content:"从左侧选择会话，或打开一个端口"; position:absolute; inset:0; display:grid; place-items:center; color:var(--color-text-tertiary); font:400 14px/20px var(--font-ui); pointer-events:none; }
```

- 工具栏高度 44px 是适配值（介于参考代码面板头部实测约 38px 与二级导航 48px 之间）；标题 13px/500，动作按钮用实际测得的 12px/500、28px 紧凑描边矩形，而非胶囊。
- 状态文案与颜色：默认 info 为三级灰；`ok` 用于“串口已重新打开”“数据订阅正常（终端进程未重启）”“串口配置已更新”“终端配置已更新”“已开始下载 …”“已停止保存 …”“已复制选中文本”“已复制并清除选区”“已粘贴剪贴板内容”等；`err` 用于“重连失败: …”“复制失败…”“只读会话不能粘贴”“终端连接已断开，无法粘贴”“保存中断: …”等；保存中/读取历史等为默认三级灰。颜色只落在 `.term-status`，不得把错误整栏染红。
- `.term-btn[aria-pressed="true"]` 反相填充见 5.5.1；实时保存进行中按钮文字变“停止保存”，状态栏文本“保存中 · 文件名 · 字节数”保持三级灰。
- 选中标签对应侧栏 `.active`；JS 只给当前标签加 `.active`，CSS 不得同时显示多个 tab。

### 5.8 终端选区浮动菜单 `.term-menu`

```css
.term-menu {
  position:fixed; z-index:1000; display:flex; align-items:center; gap:2px;
  max-width:calc(100vw - 16px); padding:4px;
  border:1px solid var(--color-border); border-radius:var(--radius-md);
  background-color:var(--color-surface-overlay); background-image:none;
  box-shadow:var(--shadow-popover); color:var(--color-text);
  animation:none;
}
.term-menu-item {
  flex:none; height:32px; padding:0 12px; border:0; border-radius:var(--radius-sm);
  background-color:transparent; box-shadow:none; color:var(--color-text);
  font:500 13px/1 var(--font-ui); white-space:nowrap; transform:none;
}
.term-menu-item:hover:not(:disabled) { background-color:var(--color-surface-hover); }
.term-menu-item:active:not(:disabled) { background-color:var(--color-surface-active); transform:none; }
.term-menu-item:disabled { opacity:1; color:var(--color-text-disabled); background-color:transparent; cursor:not-allowed; }
```

- 亮色为白底细边 + 克制中性投影；暗色为 `#212121` 底 + 白 `.12` 边框 + 深中性投影；无渐变高光、无玻璃模糊。viewer 的“粘贴/剪切”通过 `disabled` 与 `aria-disabled` 双呈现为低对比中性灰。

### 5.9 弹窗家族 `dialog.sheet`（添加会话 / 会话设置 / 工作目录选择器 / MCP / 实时保存提示）

```css
dialog.sheet {
  width:min(440px, calc(100vw - 32px)); max-width:none; max-height:calc(100dvh - 48px);
  padding:0; border:1px solid var(--color-border); border-radius:var(--radius-lg);
  background-color:var(--color-surface-overlay); background-image:none; color:var(--color-text);
  box-shadow:var(--shadow-dialog); overflow:hidden;
}
dialog.sheet::backdrop { background-color:var(--color-backdrop); backdrop-filter:none; -webkit-backdrop-filter:none; }
dialog.sheet[open] { animation:none; }
dialog.sheet.cwd-sheet { width:min(580px, calc(100vw - 32px)); }
.sheet-form { display:flex; flex-direction:column; gap:16px; max-height:calc(100dvh - 48px); overflow-y:auto; padding:24px 24px 20px; background:transparent; }
.sheet-head h2 { margin:0; color:var(--color-text-strong); font:600 20px/26px var(--font-ui); letter-spacing:-0.01em; }
.sheet-sub { margin:6px 0 0; color:var(--color-text-secondary); font:400 14px/21px var(--font-ui); letter-spacing:0; }
.sheet-foot { display:flex; align-items:center; justify-content:flex-end; gap:8px; padding-top:4px; }
.sheet-note { margin:0; padding:10px 12px; border:1px solid var(--color-border); border-radius:var(--radius-md); background-color:var(--color-surface-muted); color:var(--color-text-secondary); font:400 13px/20px var(--font-ui); letter-spacing:0; }
.sheet-note code { font:500 12px/20px var(--font-mono); color:var(--color-text); }
```

- 尺寸/形态：弹窗圆角 12px（文档信息卡实测），实色白/`#212121`（暗色实测信息卡底色），1px 12% 边框，无渐变高光；投影仅用于把浮层从页面上分离（派生轻中性阴影）。取消旧 20px 圆角、`sheet-in` 位移动画、`backdrop-filter: blur(2px)`。
- `.sheet-form` gap 16px、padding 24px 24px 20px；`.sheet-form #serialFields, .sheet-form #shellFields { display:flex; flex-direction:column; gap:12px; }`。
- 标题/副标题：`#sheetTitle` 创建时“添加会话”、编辑时“会话设置”；`#sheetSub` 随之变化——样式一致。`#sheetNote` 编辑时显示警示说明（串口重开 / 终端进程重启），用中性灰提示条，不抢主操作。
- 行动区：
  - 会话表单：`取消`（ghost 胶囊 36px）+ `创建/保存`（primary 胶囊 36px）；提交中 JS 禁用 `#sheetSubmit` → primary disabled 灰态。
  - saveHint：`知道了` ghost + `导出完整日志` primary；`#saveHintText` 副标题样式；`.sheet-note` 中的 `http://127.0.0.1:8848` 行内 code 等宽。
  - MCP：`#mcpToggleToken.ghost.small` 左置（`margin-right:auto`）紧凑描边；`#mcpCopy.primary` 36px 反相胶囊；关闭 ghost 胶囊。
  - CWD：`取消` ghost + `#cwdPickerConfirm.primary.cwd-confirm` primary，`min-width:132px` 保留；禁用态见 5.11。
- 错误：`#sheetErr`、`#mcpErr`、`#loginErr` 使用 `.err`；`#mcpErr[data-ok="true"] { color: var(--color-success); }`。错误文本出现只改变自身行高，不改变按钮位置以外的几何抖动。
- 移动 ≤600px：`dialog.sheet, dialog.sheet.cwd-sheet { width:calc(100vw - 24px); max-height:calc(100dvh - 32px); }`；`.sheet-form { max-height:calc(100dvh - 32px); padding:20px 16px 16px; gap:14px; }`；`.sheet-foot { flex-wrap:wrap; } .sheet-foot > button { min-height:44px; }`（触达高度）。`.cwd-foot .cwd-confirm { min-width:0; flex:1 1 auto; }`。

### 5.10 MCP 弹窗细节

```css
.mcp-meta { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.mcp-chip { display:inline-flex; align-items:center; height:24px; padding:0 10px; border:1px solid var(--color-border); border-radius:var(--radius-pill); background-color:var(--color-surface-muted); color:var(--color-text-secondary); font:500 12px/1 var(--font-ui); letter-spacing:0; box-shadow:none; }
.mcp-chip[data-ok="true"] { background-color:var(--color-success-soft); border-color:var(--color-success-border); color:var(--color-success); }
.mcp-label { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-text-secondary); font:400 13px/20px var(--font-ui); }
.mcp-role { color:var(--color-text-tertiary); font:400 12px/16px var(--font-ui); }
.mcp-config { margin:0; max-height:280px; overflow:auto; padding:12px 16px; border:1px solid var(--color-border-subtle); border-radius:var(--radius-md); background-color:var(--color-code-bg); box-shadow:none; color:var(--color-code-text); font:400 13px/20px var(--font-mono); letter-spacing:0; white-space:pre; tab-size:2; user-select:text; }
#mcpToggleToken { margin-right:auto; }
```

- 状态：`#mcpState` 生成中 = 中性灰 soft chip；成功 `data-ok="true"` + “已就绪” = 低饱和绿色软底/边框/文字；失败移除 `data-ok`，显示“生成失败”，配置区清空、`#mcpErr` 红色错误文案；复制成功 `#mcpErr[data-ok=true]` 绿色“已复制到剪贴板”，失败红色“复制失败，请手动选中上面的配置”。按钮“显示 token / 隐藏 token”只切换文本；`<pre>` 始终可滚动、可选中。

### 5.11 工作目录选择器细节

| 元素 | 配方 |
| --- | --- |
| `.cwd-picker` | 继承 `.sheet-form`，`gap:12px` |
| `.cwd-current` | `display:flex; align-items:flex-start; gap:8px; padding:10px 12px; border:1px solid var(--color-border-subtle); border-radius:var(--radius-md); background-color:var(--color-surface-muted); box-shadow:none;` |
| `.cwd-current-icon` | 16×16，`fill:none; stroke:var(--color-text-secondary); stroke-width:1.75; stroke-linecap:round; stroke-linejoin:round;`（不用蓝色） |
| `.cwd-path` | `flex:1; min-width:0; color:var(--color-text); font:500 13px/1.6 var(--font-mono); overflow-wrap:anywhere; word-break:break-word; user-select:text;` |
| `.cwd-roots` / `.cwd-root` | 容器 `display:flex; flex-wrap:wrap; gap:6px;`；按钮 `flex:none; height:28px; padding:0 12px; border:1px solid var(--color-border-strong); border-radius:var(--radius-md); background-color:transparent; color:var(--color-text-secondary); font:500 12px/1 var(--font-mono); box-shadow:none;`；hover `background:var(--color-surface-hover); color:var(--color-text);`；`[aria-pressed="true"], [aria-pressed="true"]:hover { background-color:var(--color-surface-active); border-color:var(--color-border-strong); color:var(--color-text-strong); }` |
| `.cwd-toolbar` | `display:flex; align-items:center; gap:10px; min-height:28px;`；`#cwdPickerUp` 继承 `.ghost.small`，额外 `gap:4px; padding:0 10px;`，内部 svg 12×12 stroke 1.75；`:disabled` 遵守 ghost disabled（灰字淡边框，仍可读） |
| `.cwd-status` | `flex:1; min-width:0; text-align:right;`（`.hint` 12px/18px 三级色）；`[data-loading="true"] { color:var(--color-text-secondary); }` |
| loading spinner `.cwd-status[data-loading="true"]::before` | `content:""; display:inline-block; width:10px; height:10px; margin-right:6px; vertical-align:-1px; border:1.5px solid var(--color-border); border-top-color:var(--color-text); border-radius:50%; animation:cwd-spin 800ms linear infinite;`（蓝色→单色；保留 `@keyframes cwd-spin { to { transform:rotate(360deg); } }`） |
| `.cwd-error` | `display:flex; flex-direction:column; gap:8px; padding:10px 12px; border:1px solid var(--color-danger-border); border-radius:var(--radius-md); background-color:var(--color-danger-soft); color:var(--color-danger); font:400 13px/20px var(--font-ui);`；`.cwd-error-text { overflow-wrap:anywhere; font-weight:500; }`；`.cwd-error-actions { display:flex; flex-wrap:wrap; gap:6px; }`；内部 `.ghost.small` 保持紧凑描边按钮，不再覆盖背景为旧 surface |
| `.cwd-list` | `display:flex; flex-direction:column; gap:2px; min-height:72px; max-height:min(320px,40vh); overflow-y:auto; overscroll-behavior:contain; padding:4px; border:1px solid var(--color-border); border-radius:var(--radius-md); background-color:var(--color-surface-overlay); box-shadow:none; transition:opacity var(--duration-fast) var(--ease);`；`[aria-busy="true"] { opacity:.6; }` |
| `.cwd-empty` | `display:grid; place-items:center; flex:1; min-height:80px; padding:16px 10px; color:var(--color-text-tertiary); font:400 13px/20px var(--font-ui); text-align:center;` |
| `.cwd-item` | `display:flex; flex:none; align-items:center; justify-content:flex-start; gap:8px; width:100%; height:36px; padding:0 12px; border:0; border-radius:var(--radius-sm); background-color:transparent; box-shadow:none; color:var(--color-text); font:400 14px/20px var(--font-ui); text-align:left; transform:none;`；hover `background:var(--color-surface-hover); color:var(--color-text);`；active `background:var(--color-surface-active); transform:none;`；`:focus-visible` 继承全局轮廓（可在 `.cwd-list` 内使用 `outline-offset:-2px`） |
| `.cwd-item-icon` | 16×16，`fill:none; stroke:var(--color-text-tertiary); stroke-width:1.75; stroke-linecap:round; stroke-linejoin:round; transition:stroke var(--duration-fast) var(--ease);`；hover 时 `stroke:var(--color-text)`（不变成蓝/强调色） |
| `.cwd-item-name` | `flex:1; min-width:0; overflow:hidden; white-space:nowrap; text-overflow:ellipsis;` |
| `.cwd-item-chevron` | `flex:none; color:var(--color-text-tertiary); font-size:16px; line-height:1;` |
| `.cwd-foot` | 继承 `.sheet-foot`；`#cwdPickerConfirm` 禁用时走 primary disabled 灰态，正常时为墨色胶囊；loading 时列表仍可见（降透明）且错误条可同时存在，保留现有结构 |

### 5.12 状态选择器速查（JS 已写入的钩子，CSS 必须全部覆盖）

| 钩子 | 出现位置 | 期望视觉 |
| --- | --- | --- |
| `html[data-theme="dark"|"light"]` | 首屏内联脚本 / `applyTheme` | 两套令牌完整、无闪烁；`#themeToggle` 图标/tooltip 由 JS 切换 |
| `[hidden]` | 登录/应用切换、`#logout`、串口设备布局、shell/serial 字段、sheetNote、错误容器、选区菜单等 | 必须 `display:none !important`；不得被组件 `display:flex/grid` 覆盖 |
| `#status[data-authed="1"]` | 登录成功 | 文字变主文字色、边框略强、点变 `--color-success`；无光晕 |
| `aside li[data-state=running|starting|reconnecting|closed|failed]` | 会话行 | 6px 点：绿/黄/黄/中性灰/红；无 halo；文字 `.state` 小写元数据三级灰 |
| `aside li.active`；`.tab.active` | 当前会话/标签 | 行：灰底无边框；标签：`display:flex`、无动画 |
| `.close` / `.gear` `:hover` `:focus-within` `:focus-visible` `:disabled` | 列表行 | 两按钮始终可见；hover/focus 各自配方；gear 禁用低对比但仍可辨 |
| `.term-status[data-kind="ok"|"err"]`、空 `:empty` | 终端工具栏 | 绿/红/默认三级灰；空不占可见装饰；移动可隐藏空状态行 |
| `.term-btn[aria-pressed="true"]` | 实时保存中 | 墨色反相（暗色近白底深字），无蓝色 soft/border |
| `.term-menu-item:disabled` / `[aria-disabled]` | viewer 选区菜单 | 中性灰不可用、无删除线、无蓝 |
| `.seg-btn[aria-pressed="true"|"false"]:disabled` | 编辑会话类型不可改 | 当前项仍是浅色凸起块（亮白/暗 `#303030`），另一项禁用灰 |
| `.port-single[aria-pressed="true"]`、`.port-single .port-flag` | 检测到 1 个串口设备 | 选中描边用 `--color-border-focus` + 轻悬停底；已打开标记 warn 色 12px |
| `.cwd-root[aria-pressed="true"]` | 当前根目录 | 中性灰 active 填充，不是蓝底 |
| `.cwd-status[data-loading="true"]`、`.cwd-list[aria-busy="true"]` | 目录读取中 | 单色旋转器 + 文字“正在读取目录…”；列表 0.6 透明 |
| `#cwdPickerError[hidden]` 切换、`.cwd-error` | 目录读取失败 | 危险色浅底 + 1px 危险色边框 + 重试/回到默认目录紧凑按钮 |
| `.mcp-chip[data-ok="true"]`、`#mcpErr[data-ok="true"]`、`[data-ok="false"]` 默认 | MCP 生成/复制反馈 | 成功低饱和绿软底/绿字；失败/加载中性或危险红 |
| `.remember input:checked + .remember-box`、`:focus-visible + .remember-box` | 登录“记住 token” | 墨色反相勾选框；键盘焦点单色轮廓 |
| `::backdrop` | 所有 `dialog.sheet` | 中性黑半透明遮罩，无 blur |

---

## 6. 响应式规则（精确断点与改写）

保留现有功能对布局的要求（侧栏在窄屏堆叠到上方、波特率预设/自定义在超窄屏上下排、所有弹窗原生 `showModal` 与焦点管理不变），只重写视觉值。删除旧 `@media (max-width:400px)`、`(max-width:350px)` 的 Apple 页头压缩规则，改用以下四档：

### 6.1 断点总表

| 断点 | 变化 |
| --- | --- |
| `> 1100px`（默认桌面） | header 高 64px、左右 24px、gap 12px；图标热区 44px；sidebar 320px；终端 `.tab { inset:16px }` 单行工具栏 44px；弹窗 440px / 目录 580px；登录列 440px |
| `721px–1100px` | `aside { width:280px; }`；header `padding:0 20px; gap:8px;`；图标热区改为 40px（为宽度让位）；其余桌面规则不变（工具栏仍单行） |
| `≤ 720px` | `#appBox { flex-direction:column; }`；`aside { width:100%; max-height:42vh; padding:12px 16px 14px; gap:12px; border-right:0; border-bottom:1px solid var(--color-border-subtle); }`；`main { min-height:0; }`；header `padding:0 16px; gap:8px;`；`.github-link` 与 `#themeToggle` 40×40；`.tab { inset:12px; }`；`.term-bar { padding:0 6px 0 12px; gap:8px; }` |
| `≤ 600px`（移动） | header 改为两行网格（见 6.2）；`.term-bar` 堆叠（见 6.3）；登录区上内边距 32px、副标题 14px/21px；弹窗与目录宽度 `calc(100vw - 24px)`、内边距 `20px 16px 16px`、底部按钮最小高 44px；`.sheet-foot` 可换行 |
| `≤ 420px` | 保留 `.baud-picker { grid-template-columns:minmax(0,1fr); }`，预设与自定义上下排 |

> `421–600px` 的波特率仍为两列，与现状一致；`.term-actions` 四按钮在 ≤600px 变四等分网格，每个仍可点。

### 6.2 移动页头（≤600px，必须保留全部入口）

不能隐藏 GitHub、主题切换、退出或截断只读角色文本。采用 CSS Grid 两行：

```css
@media (max-width: 600px) {
  header {
    display: grid; height: auto;
    grid-template-columns: auto auto 1fr auto auto;
    grid-template-areas: "brand github . theme logout" "status status status status status";
    align-items: center; column-gap: 6px; row-gap: 6px; padding: 10px 16px;
  }
  .brand { grid-area: brand; }
  header .github-link { grid-area: github; width: 40px; height: 40px; }
  .spacer { display: none; }
  #status { grid-area: status; justify-self: start; height: 26px; padding: 0 10px 0 8px; font-size: 12px; }
  #themeToggle { grid-area: theme; width: 40px; height: 40px; }
  #logout { grid-area: logout; height: 36px; padding: 0 12px; }
}
```

- 390px 校验：第一行品牌标 24 + 10 + 文本约 78 ≈112px，GitHub 40，主题 40，退出约 52，列间距 18，合计约 262px < 可用 358px；第二行状态胶囊完整显示“已登录: viewer（只读）”。`#logout[hidden]` 时该网格区为空，不影响其它列。

### 6.3 移动终端工具栏（≤600px）

```css
@media (max-width: 600px) {
  .term-bar { height:auto; min-height:44px; flex-wrap:wrap; padding:10px 12px; gap:8px; }
  .term-title { order:1; flex:1 1 100%; }
  .term-status { order:2; flex:1 1 100%; text-align:left; }
  .term-status:empty { display:none; }
  .term-actions { order:3; flex:1 1 100%; display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:6px; }
  .term-btn { width:100%; height:40px; padding:0 6px; font-size:12px; }
  .term-body { padding:10px 12px 8px; }
}
```

- 空状态（无选中会话）`#tabs:empty::after` 居中提示，字号 14px；移动上三行工具栏只在有会话/状态文本时出现对应行；`.term-status:empty { display:none }` 防止空行占位。

### 6.4 移动弹窗与登录

- 弹窗宽度 `calc(100vw - 24px)`，在 390px 得 366px；内边距 20/16/16 → 内容宽 334px；`.cwd-confirm { min-width:0; flex:1 1 auto; }`；`.sheet-foot > button { min-height:44px; }`；`.sheet-foot .primary, .sheet-foot .ghost { flex:1 1 auto; }` 可让两枚按钮等宽铺满（MCP 三个按钮时“显示 token”仍在左，`margin-right:auto` 保留）。
- `.baud-picker` 在 ≤420px 单列；输入均为 40px 高胶囊，间距 8px。
- 登录移动 `#tokenInput`、`#loginBtn` 仍 48px 高；`.remember-hint` 允许换行但不被截断；`.login-hint` 可自然折两行。

---

## 7. 可访问性与减弱动效

### 7.1 对比度（建议令牌实测计算，WCAG 2.x 相对亮度）

| 前景 / 背景 | 对比度 | 结论 |
| --- | --- | --- |
| 亮 `#282828` / `#ffffff` | 14.74:1 | AAA 正文 |
| 亮 `#0d0d0d` / `#ffffff` | 19.44:1 | 标题 |
| 亮 `#5d5d5d` / `#ffffff` · / `#f3f3f3` · / `#f9f9f9` | 6.58 · 5.93 · 6.25 | AA 正常字 |
| 亮 `#6b6b6b` / `#ffffff` · / `#f3f3f3` · / `#f9f9f9` | 5.33 · 4.80 · 5.06 | AA 小字/提示 |
| 亮 placeholder `#707070` / `#ffffff` · / `#f9f9f9` | 4.95 · 4.70 | AA（参考站 `#8f8f8f` 仅约 3.3:1，故微调） |
| 亮主按钮 `#ffffff` / `#181818`；hover `#303030` | 17.76 · 13.20 | AAA/AA |
| 亮 success `#0f6b32` / 白 · / success-soft 10% 叠白 | 6.63 · 5.70 | AA |
| 亮 warn `#8a5300` / 白 · / warn-soft 10% 叠白 | 6.33 · 5.48 | AA |
| 亮 danger `#b42318` / 白 · / danger-soft 8% 叠白 · / `#f3f3f3` | 6.57 · 5.75 · 5.92 | AA |
| 暗 `#dcdcdc` / `#131313` · / `#212121` | 13.55 · 11.74 | AAA 正文 |
| 暗 `#ffffff` / `#131313` | 18.58:1 | 标题 |
| 暗 `#b9b9b9` / `#131313` · / `#212121` · / `#2d2d2d` | 9.47 · 8.21 · 7.02 | AA 正常字 |
| 暗 `#a3a3a3` / `#131313` · / `#212121` · / `#2d2d2d` | 6.94 · 6.38 · 5.46 | AA 小字 |
| 暗 placeholder `#969696` / `#212121` · / `#131313` | 5.44 · 6.28 | AA |
| 暗主按钮 `#0d0d0d` / `#f3f3f3`；hover `#e2e2e2`；active `#cfcfcf` | 17.52 · 15.00 · 12.48 | AAA/AA |
| 暗 success `#4ade80` / `#131313` · / 12% 叠 `#212121` | 10.66 · 7.15 | AA |
| 暗 warn `#f5c451` / `#131313` | 11.41:1 | AA |
| 暗 danger `#ff8a80` / `#131313` · / 14% 叠 `#212121` | 8.14 · 5.47 | AA |

### 7.2 焦点与键盘

- 全局 `:focus-visible` 单色 2px 轮廓 + 2px offset；深色背景配 `#f3f3f3` 环，浅色配 `#181818` 环，对比明确；禁止 `outline:none` 且无替代。
- 输入/下拉：`:focus` 同时改变边框并加 2px 轮廓 offset1；参考站实测输入聚焦显示 2px 轮廓。
- 侧栏行 `li:focus-visible` 保留行内焦点轮廓（offset:-2px）；`.cwd-item`、`.term-menu-item`、`button` 使用全局或组件内等效焦点环；原生 `<dialog>` 的焦点陷阱/Esc/`cancel` 处理完全保留。
- 选中/未选、运行/重连/失败均不只靠颜色：分段用浅色凸起块形状，状态用“有色点 + 文本”，错误有文字；颜色不是唯一信息通道。
- `.gear`、`.close` 不再默认透明隐藏；触屏和键盘用户可直接看到并可聚焦。Viewer 的 `#addSession`、`.gear`、重连按钮 disabled 状态仍清晰可辨（文字/图标低对比但可见），`title`/`aria-label` 不改。
- 触控热区：桌面 header 图标 44px，移动 40px；终端工具条桌面 28px（高密度桌面指针操作），移动 40px 高 × 四等分；弹窗移动端按钮 ≥44px；列表图标 28px（桌面行内，保留现有 DOM 尺寸；若后续改为触控布局可加大，不在本次范围）。

### 7.3 动效与降级

- 基线：无任何 `@keyframes` 入场（删除 `card-in`、`sheet-in`、`tab-in`、`term-menu-in` 等使用或置 `animation:none`）；无 `transform: scale()/translateY()` 于按钮/卡片/弹窗/tab；只保留颜色类 `150ms cubic-bezier(0.4,0,0.2,1)`；`.cwd-status` 的旋转器是功能性 loading 提示，保留旋转。
- `@media (prefers-reduced-motion: reduce)`：

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 1ms !important; animation-iteration-count: 1 !important;
    transition-duration: 1ms !important; scroll-behavior: auto !important;
  }
  .cwd-status[data-loading="true"]::before { animation: none !important; }
  button:active { transform: none; }
}
```

  旋转器停止后仍显示静态单色圆环，旁边文字“正在读取目录…”继续传达 loading；不因关闭动画丢失状态。
- `@media (prefers-reduced-transparency: reduce)`：基线已无 backdrop-filter、无半透明表面（仅灰填充与遮罩用 alpha）；保留规则把 `--color-surface-hover/active` 解析为实色替代：亮色 hover `#f3f3f3`、active `#e8e8e8`；暗色 hover `#1f1f1f`、active `#2a2a2a`，并 `dialog.sheet::backdrop { background-color: rgba(0,0,0,.8); }`。任何情况下 `backdrop-filter:none`。
- `@media (prefers-contrast: more)`（两套外观各覆盖令牌；不改变布局）：
  - 亮：`--color-text-secondary:#3d3d3d; --color-text-tertiary:#4a4a4a; --color-text-disabled:#5c5c5c; --color-text-placeholder:#595959; --color-border-subtle:rgba(0,0,0,.4); --color-border:rgba(0,0,0,.55); --color-border-strong:rgba(0,0,0,.7); --color-surface-hover:rgba(0,0,0,.09); --color-surface-active:rgba(0,0,0,.15);`
  - 暗：`--color-text:#f5f5f5; --color-text-secondary:#e0e0e0; --color-text-tertiary:#d0d0d0; --color-text-disabled:#bdbdbd; --color-text-placeholder:#c7c7c7; --color-border-subtle:rgba(255,255,255,.42); --color-border:rgba(255,255,255,.58); --color-border-strong:rgba(255,255,255,.8); --color-surface-hover:rgba(255,255,255,.14); --color-surface-active:rgba(255,255,255,.2);`
  - 同时 `:focus-visible { outline-width: 3px; }`，卡片/弹窗/终端外框统一 `border-color: var(--color-border-strong)`。参考站未提供降级令牌，本项为沿用现有降级能力并适配新令牌的派生值。
- 未新增 `forced-colors` 支持（与现状一致），列为已知限制。

---

## 8. 禁止项、品牌与离线约束

1. **不复制 OpenAI 商标/字标/结形 logo/“OpenAI Platform”“OpenAI Developers”等品牌元素**；产品名仍是 `cli server`，页头品牌标使用 cli_server 现有终端提示符 `›_` 的单色方块/文字；登录页不出现 OpenAI 字标、不复制其品牌字体或图形。
2. **不使用 OpenAI Sans 或任何专有字体文件**：不下载、不 base64 内嵌、不在 CSS `@font-face` 引用；不引入 Google Fonts、Fontshare、Adobe Fonts、任何 CDN。只用 5.1 本机系统字体栈。
3. **不复制参考站的插画、24px 卡片图标、供应商图标、营销文案、占位文字、API Dashboard/Ask AI/Copy Page 等英文文案、底部四张营销卡**。现有 cli_server 的中文文案（“添加会话”“会话设置”“实时保存”“导出完整日志”“正在读取目录…”等）原样保留；参考站仅提供视觉语言。
4. **不新增外部运行时资源**：无外部 CSS/JS/字体/图片/图标库/分析脚本；所有图标沿用 `web/index.html` 与 `web/main.ts` 的内联 SVG；`select` 箭头继续用内联 data URI SVG；离线/内网 `http://<IP>:8848` 可用性不变。
5. **不改变功能与数据流**：不得修改 API 调用、CSRF、token 存储/记住逻辑、权限判断、角色可见性、WebSocket、xterm 输入/输出/尺寸/选区/剪贴板、journal 导出、实时保存、目录接口、对话框开关与焦点恢复、键盘快捷键/ARIA live/role。不得为了滑动滑块新增 JS。
6. **不复制 Apple 材质**：不得保留或变相恢复 `backdrop-filter: blur/saturate`、半透明 header、渐变 sheen、彩色/白色高光 `::before`、发光 `box-shadow`（含主按钮）、按压缩放、入场 scale/translate、`SF Pro Text` 显式字体名、10–11px 粗字距大写微标签、16–20px 大圆角浮卡。
7. **不让 chroma 回流**：UI chrome 中不得出现蓝/青/紫品牌强调；语义绿/黄/红只限状态点、状态文字、错误/成功提示、危险悬停小面积；terminal ANSI/代码 token 的彩色只属于终端/代码内容。

---

## 9. 逐文件实施边界

### 9.1 `web/style.css`（主要改动面）

- 重写范围：`:root` / `:root[data-theme="light"]` 全部令牌；从 `*` 基础到文件末的组件规则按第 5、6、7 节配方替换；旧 Apple 令牌和规则删除，不做兼容别名。
- **必须保留的钩子/选择器行为**（JS、可访问性与验收依赖）：
  - `[hidden] { display:none !important }`、`.err:empty/.hint:empty` 隐藏、`html, body` 高度与 `body` flex 列布局、`#appBox { flex:1; min-height:0; display:flex }`、`main` position relative、`.tab` 默认 `display:none` 且 `.active {display:flex}`。
  - `#loginBox`、`.login-card`、`.app-mark`、`#loginErr`、`.login-hint`、`.field-label`、`#tokenInput`、`.remember*`、`#loginBtn.wide`、`#loginErr` 的 `role=status` 不改。
  - `header .icon-sun/.icon-moon` 的 `[data-theme]` 显隐；`.github-link`、`.spacer`、`#status.status-chip[data-authed]`、`#themeToggle`、`#logout[hidden]`。
  - `aside`、`.sessions`、`.list-head`、`.panel-title`、`#refresh`、`#addSession.add-session`、`#sessionErr`、`#sessionList`、`#sessionList:empty::after`、`aside li`、`li::before`、`li[data-state=…]`、`li > span:first-child`、`.state`、`.gear`（含 `:disabled`、`svg`）、`.close`。`fade-top/fade-bottom` 类仍由 JS 切换，CSS 可将 mask 置 none，但不要删除类名逻辑。
  - `#tabs:empty::after`、`.tab`、`.tab.active`、`.term-bar`、`.term-title`、`.term-status[data-kind]`、`.term-actions`、`.term-btn[aria-pressed]`、`.term-body`、`.xterm`、`.xterm .xterm-viewport`。
  - `.term-menu`、`.term-menu-item`（`:disabled` 由 JS 设 `disabled`+`aria-disabled`，hover/active 用 `:not(:disabled)`）。
  - 所有 `dialog.sheet`、`dialog.sheet::backdrop`、`.sheet-form`、`.sheet-head h2`、`.sheet-sub`、`.sheet-foot`、`.sheet-note`、`#sessionForm` 的 `#serialFields/#shellFields`、`.field-row`、`.seg/.seg-btn[aria-pressed]`、`.port-select`、`.port-single[aria-pressed]`、`.port-path/.port-label/.port-flag`、`.baud-picker/.baud-part/.sub-label`、`.cwd-field/.cwd-browse`。
  - `.mcp-meta/.mcp-chip[data-ok]/.mcp-label/.mcp-role/.mcp-config`、`#mcpToggleToken`、`#mcpErr[data-ok]`。
  - 目录选择器：`.cwd-picker`、`.cwd-current/.cwd-current-icon/.cwd-path`、`.cwd-roots/.cwd-root[aria-pressed]`、`.cwd-toolbar/.cwd-up/.cwd-status[data-loading]::before/@keyframes cwd-spin`、`.cwd-error/.cwd-error-text/.cwd-error-actions`、`.cwd-list[aria-busy]`、`.cwd-empty`、`.cwd-item/.cwd-item-icon/.cwd-item-name/.cwd-item-chevron`、`.cwd-foot/.cwd-confirm`。
  - 通用 `button/.primary/.ghost/.small/.wide/:disabled/:focus-visible`、`button` 无类默认不再有灰玻璃底/内描边；所有按钮视觉由类配方给出。
- 禁止在 CSS 中出现外部 `url(http…)`、`@import`、`@font-face`；只允许现有内联 data URI 箭头与 SVG。避免 `!important` 泛用，仅 `[hidden]` 与 reduced-motion/contrast 覆盖需要。
- 回归检查：任何 selector 被 JS `querySelector(All)` 使用的类名/属性名不得改名（见 9.3 清单）。

### 9.2 `web/index.html`

- 允许且仅建议：
  1. `meta[name="theme-color"]` 初始 `content` 改 `#131313`；内联首屏脚本里改为 `light ? "#ffffff" : "#131313"`（否则状态栏/标题栏颜色仍是旧蓝灰调）。
  2. 可选：把 `<span class="brand-mark" aria-hidden="true"></span>` 内联为 `<span class="brand-mark" aria-hidden="true">›_</span>`；若这样做，CSS `.brand-mark` 直接排版文字，不用 `::after`（二选一，不能同时产生两个 `›_`）。登录页 `.app-mark` 继续保留原 DOM（CSS 隐藏），不动其 `aria-hidden`。
  3. 不改其余：`lang`、viewport、meta color-scheme、标题 `cli server`、所有 `id`/`class`/`name`/`for`/`role`/`aria-*`/`hidden`/`title`/`placeholder`/文案/按钮顺序/脚本入口。不新增 `<link>` 字体或外部资源，不加入 OpenAI 标志/文案/卡片。
- 若实现者不改 HTML 的品牌标文本，用 CSS `.brand-mark::after { content:"›_"; }` 同样通过。

### 9.3 `web/main.ts`

- **只允许颜色/字体常量同步**：
  - `TERM_THEME_DARK`：`background`, `foreground`, `cursor`, `cursorAccent`, `selectionBackground` 按 5.6；ANSI 16 色保持原值不动。
  - `TERM_THEME_LIGHT`：同上；ANSI 16 色保持原值不动。
  - `fontFamily`（`new Terminal({...})` 内硬编码字符串）同步为 5.1 `--font-mono` 栈；`fontSize:13`, `lineHeight:1`, `scrollback:5000` 及其余 Terminal 选项不动。
  - `applyTheme()` 中 `meta#themeColor` 的亮/暗色值改 `#ffffff` / `#131313`；`toggle.title/aria-label` 文本逻辑不动。
- **禁止改动**：任何 `api()`、`login()`、`rememberToken()`、`applyRole()`、`attachSocket()`、`openTab/createTab/disposeTab/closeSession`、`submitSheet`、`openSheet`、`setBarStatus`、`copyText`、`showSelectionMenu`、`bindTerminalSelectionUi`、`openCwdPicker/loadCwdDir/renderCwdPicker`、`openMcp/renderMcp`、事件处理器、存储键、状态字符串、动态 class 名（`active/fade-top/fade-bottom/state/gear/close/port-path/port-label/port-flag/cwd-*`）、`aria-*`/`dataset` 写入、文本提示。
- 不需要改 `web/env.d.ts`、`vite.config.ts`、`tsconfig.json`、`package.json`。

### 9.4 `public/`、`dist/`、`docs/`、`tmp/`

- `public/` 是 Vite 输出（`vite.config.ts`：`root:"web"`, `outDir: public`, `emptyOutDir:true`），**禁止手改**；实现完成后运行 `npm run build:web` 重新生成 `public/index.html` 与 `public/assets/*`。
- `dist/` 为 CLI 构建产物，本次样式无需改它；如流程需要可跑全量 `npm run build`。
- 不修改 `docs/images/*.png` 旧截图来伪造新状态；本规范与证据留在 `docs/design/`、`tmp/style-reference/`。后续如更新文档截图，应使用完成后的真实界面另开任务。
- 不改 `src/`、`test/`、`scripts/`。若实现发现需要改 JS 行为才能达到某视觉状态，先回到规范/lead 评估，不在本任务中顺手改逻辑。

---

## 10. 验收清单（实现完成 / 复核时逐项勾选）

### A. 令牌与“非换色”检查

- [ ] `web/style.css` 顶层令牌与 5.2 一致；暗色默认、亮色 `:root[data-theme="light"]` 均完整；`color-scheme` 正确；组件规则无硬编码品牌色（只有令牌、`transparent`、`currentColor`、SVG data URI 的内联路径色、可选透明遮罩 alpha）。
- [ ] 全文件不再出现 `#0a84ff`、`#0071e3`、`#369bff`、`#005cbf`、`rgba(10, 132, 255`、`rgba(0, 113, 227` 等旧蓝；不出现 `backdrop-filter: blur/saturate`、`--card-sheen`、`--primary-glow`、`--glow`、`SF Pro Text`、`OpenAI` 字样或外部资源 URL。
- [ ] 全文件无 `button:active { transform: scale(...) }`、无入场 `translateY/scale` 动画；颜色/背景/边框过渡统一 ~150ms；仅 `.cwd-status` spinner 有旋转 `@keyframes`。
- [ ] 表面实色：header 无 glass；dialog、terminal、card 无渐变 sheen/蓝光；全站阴影仅 `.term-menu` / `dialog.sheet` 的中性投影与 `.seg-btn[aria-pressed=true]` 的 `--shadow-thumb`。

### B. 视觉表面与状态（亮/暗两套 + 1440×900 / 390×844）

- [ ] 登录页：无卡片外壳/径向光/应用图标；H1 30/33 600、副标题 16/24（移动 14/21）；输入与主按钮 48px 胶囊；主按钮亮色 `#181818`+白字、暗色 `#f3f3f3`+`#0d0d0d`；错误文案出现时居中危险色、不破坏布局；记住 token 未勾/勾选/键盘焦点清晰。
- [ ] 页头：64px 纯色细线栏；品牌单色反相 `›_` 方块 + `cli server` 18/24 600；GitHub/主题 44px 圆形（移动 40px）；hover 中性灰底、无位移；状态胶囊未登录/已登录/operator/agent/viewer（只读）均完整可读，绿点无光晕；退出为描边胶囊；390px 两行页头五个入口齐全无溢出。
- [ ] 侧栏：白/近黑与主区同色、右侧细线；标题 14/20 600 非大写微标签；添加会话为墨色反相实心胶囊（暗色为近白），viewer 禁用为可读灰态；空列表“还没有会话”；会话行 hover/active 均为中性灰无蓝底/蓝边；五态点色正确、closed 灰、无 halo；运行状态文案小写且不被截断到不可读；齿轮/关闭常驻可见、hover/active/focus/disabled 正确；viewer 关闭失败错误文本危险色显示在列表上方。
- [ ] 主区空态提示 14px 三级色居中；终端面板 `inset:16px`（移动 12px）、8px 圆角、1px 细框、无外阴影；工具栏 44px 标题 13/500、状态 12px 默认三级/ok 绿/err 红；四按钮为 28px 紧凑描边矩形；hover/active/focus/disabled；实时保存中按钮反相为“停止保存”，状态栏保存字节信息可读；light 终端 `#f9f9f9`、dark 终端 `#0d0d0d`，xterm 光标/选区不再蓝色，ANSI 输出仍正常着色；`.tab.active` 无淡入缩放。
- [ ] 选区菜单：亮色白底细边、暗色 `#212121` 底细边；圆角 8px；三项 32px 高 hover/active；viewer 粘贴/剪切灰显不可用；`fixed` 定位/夹紧行为不变。
- [ ] 添加/编辑会话弹窗：12px 圆角实色 + 细边 + 中性投影，无 blur/sheen/入场；标题 20/26 600、副标题 14/21 二级色；分段控件浅槽（亮 `#ededed`/暗 `#0d0d0d`）+ 激活项浅色凸起（亮白/暗 `#303030`，6px 圆角，1px 投影）+ 14/600；编辑态两段禁用但激活项仍清楚；字段标签 14/500 正常大小写、输入/下拉 40px 胶囊、聚焦轮廓可见、placeholder AA；串口预设/自定义、单设备 `.port-single` 普通/hover/选中/已打开旗标、手动输入框、检测错误提示均正确；本地终端 shell 选择、cwd 输入与 40px 圆形文件夹按钮；提示条 `.sheet-note` 中性灰；`#sheetErr` 红色；取消 ghost 胶囊/创建保存 primary 胶囊 36px（移动 44px），提交中禁用灰态可见。
- [ ] 目录选择器：宽 580px（移动自适应）、12px 圆角；当前路径块中性灰 + 等宽 13px + 单色文件夹图标（非蓝）；根快捷 chips 默认/悬停/当前灰底；上一级按钮禁用/悬浮/键盘焦点；加载中单色 spinner + “正在读取目录…” + 列表降透明；正常“共 N 个子目录”；空目录提示；错误条危险软底/危险边框 + 重试/回到默认目录紧凑按钮；目录项 hover/active/focus 无蓝色图标；确认按钮禁用/可用/移动铺满。
- [ ] MCP 弹窗：生成中中性 chip/“正在生成…”；就绪绿色软 chip、会话标签与角色文本层级清楚；配置 `<pre>` 为深/浅中性代码面板、等宽 13/20、圆角 8px、细边、无阴影、可滚动可选中；显示/隐藏 token ghost 紧凑按钮；复制配置 primary 胶囊；成功复制绿色反馈/失败红色反馈；三个按钮窄屏不溢出。
- [ ] 保存不可用弹窗：标题/副标题/中性提示条与 code 样式、知道了 ghost + 导出完整日志 primary；文案与原有 `http://127.0.0.1:8848` code 完好。
- [ ] 两套主题在 `prefers-color-scheme` 初始与手动切换后立即一致；`meta theme-color` 亮 `#ffffff`/暗 `#131313`；xterm 已有标签切换主题时背景/光标/选区同步（`applyTheme` 原逻辑验证）；无首屏主题闪烁。

### C. 响应式

- [ ] 1440×900：无横向滚动；登录内容列 440px 居中；sidebar 320px；终端面板四边 16px；工具栏单行不换行不遮挡按钮。
- [ ] 1024px 左右：sidebar 280px；页头仍单行；工具栏单行；弹窗居中。
- [ ] 390×844：页头两行且品牌/GitHub/状态/主题/退出全部可见可点；侧栏堆叠在上方 `max-height:42vh` 可滚动；终端工具栏标题/状态/四等分动作按钮不溢出；`.tab` inset12px；登录控件仍 48px 高、宽度贴 16px 边距；弹窗宽 366px、内边距 20/16/16、按钮可点 ≥44px；波特率 ≤420px 单列；无横向溢出。
- [ ] 720px、600px、420px 边界附近逐一切换无布局跳坏；`[hidden]` 元素始终不占位。

### D. 可访问性 / 降级

- [ ] 键盘 Tab 顺序：页头 GitHub→主题→退出（登录后）→登录输入/记住/登录 或 侧栏刷新/添加/行/齿轮/关闭→工具栏按钮→弹窗内控件；所有焦点可见（2px 单色环）；输入聚焦轮廓在亮/暗都清晰。
- [ ] 对比度按 7.1 抽查通过；语义状态不只靠颜色；禁用态文字可读；无隐藏的可聚焦操作按钮。
- [ ] `prefers-reduced-motion: reduce`：无过渡位移/缩放，spinner 停止但 loading 文字仍在；`prefers-reduced-transparency: reduce`：无模糊，悬停/选中为实色；`prefers-contrast: more`：文字/边框增强，两套主题均生效。
- [ ] 屏幕阅读器语义未退化：`role=status/alert`、`aria-live`、`aria-pressed`、`aria-busy`、label 关联、dialog `aria-labelledby` 与焦点恢复保持原样。

### E. 功能与工程回归

- [ ] `web/index.html` diff 仅 theme-color（及可选 brand-mark 装饰文本）；`web/main.ts` diff 仅 xterm 主题颜色常量、`fontFamily`、theme-color 字符串；`src/`、`test/` 零改动。
- [ ] `npm run typecheck` 通过；`npm run build:web` 成功并刷新 `public/`；`npm test`（vitest，现有 25 个测试文件）全通过。
- [ ] 现有端到端/功能验收脚本（登录/记住 token/主题持久化/角色只读/添加编辑会话/串口复用/重连/导出/实时保存/选区菜单/MCP 复制/目录选择器）结果与改版前一致；CSS 改动未影响任何选择器、键盘/焦点、终端尺寸或可点击性。
- [ ] 离线验证：打开 DevTools Network 仅本机 `127.0.0.1:8848` 资源；无新增外部请求；断网/无 CDN 下字体回退、图标、主题均正常。无 OpenAI 商标/字体/文案进入 `web/` 或 `public/`。

---

## 11. 已知限制与待确认事项

1. **登录后控制台未取证**：platform.openai.com 的 dashboard/API keys/用量/设置等均需要账号并重定向到登录；本规范没有伪造或推测这些页面。侧栏、弹窗、终端、目录选择器等 cli_server 独有界面是按已取证的登录页/公开文档设计语言做的映射，相关“派生值”均已在表中注明。
2. **参考站持续变化**：本次取样于 2026-12-15 11:51–12:03（Asia/Shanghai），文档站中英文/主题可能随部署变化；计算样式 JSON 是数值依据，截图用于视觉核对。`platform.openai.com` 根路径的 200 是 SPA 外壳，实际可见的是 `/login`。
3. **字体差异**：参考站实际加载专有 `OpenAI Sans`；cli_server 使用系统字体栈，Windows 主要是 Segoe UI Variable/Segoe UI + Microsoft YaHei UI，macOS 回退 Helvetica Neue/PingFang SC，Linux 回退 Arial/Liberation/Noto。同一字号的实际字宽与行高可能略有差异；布局不依赖精确字宽（使用 max-width、flex 收缩、省略号）。`SF Mono` 在非 Mac 上回退 Cascadia Mono/Consolas 等等宽字体。**严禁为了“更像参考站”而引入 OpenAI Sans 或外部字体。**
4. **动效/悬停观测边界**：参考站按钮视觉底色位于 `::before`，本次强制伪类只读到了 button 本体（透明），没有取得其 hover/active 的精确背景值；`--color-primary-bg-hover/active`、遮罩/弹窗投影、语义色、降级令牌为派生建议。参考站未观察到按压缩放/入场动画，但不排除其登录后产品有未公开的过渡；本规范按已观察到的公共页面语言执行。
5. **分段滑块动画**：参考站有一个独立滑块 DOM，能宽/位移 300ms 过渡；cli_server 不改 JS/HTML 行为，所以用选中按钮自身背景表达，不复制滑动动画。若未来允许新增装饰性 DOM，可再评估，但不属于本次。
6. **`forced-colors`、页面缩放 200%**：沿用现有能力，未新增高对比模式专项规则；建议实现后用 Windows 高对比/浏览器强制颜色做一次人工冒烟，但不阻塞本次视觉改版。
7. **截图中的参考站品牌与文字**：`tmp/style-reference/` 仅内部取证，不进入构建；不要将参考截图贴入 PR/发布物或产品 UI。交付实现时以本规范令牌与配方重新绘制 cli_server 自己的界面。
8. **旧文档截图**：`docs/images/main.png` 等仍展示旧 Apple 蓝调界面；规范阶段不改动它们。按已批准的实施任务，改版完成并用真实浏览器核对后，仅用新版主控制台的真实截图刷新 `docs/images/main.png`；其余旧截图不在本次范围。
