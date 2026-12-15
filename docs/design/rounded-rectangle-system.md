# 第六轮规范：全站统一圆角矩形，不再使用胶囊

> 日期：2026-12-15。用户指出“发现很多胶囊和按钮圆角角度不统一，统一使用圆角矩形，不用胶囊”。这是一次覆盖全站（公开登录页、已登录界面、全部主题与弹窗）的**最新形态规则**；此前各轮文档里的胶囊/圆形按钮及零散圆角仅作为历史实拍记录，现行实现以本文件为准。
>
> 本轮产品源码只修改了 [`web/style.css`](../../web/style.css)，未改任何交互、状态或后端逻辑，未创建 Git 提交。

## 1. 统一圆角阶梯

| 令牌 | 数值 | 适用范围 |
| --- | --- | --- |
| `--radius-xs` | **4px** | 仅复选框方块 `.remember-box`；不是按钮，不能做成圆形 |
| `--radius-sm` / `--radius-md` / `--btn-radius` | **8px** | **全部交互控件**：主/次/紧凑按钮、登录按钮、图标按钮、导航动作、会话行、输入框、原生/自定义下拉触发器与选项、分段按钮、终端工具条、状态徽标、标签 chip、小菜单项、图标底标 |
| `--radius-lg` | **16px** | 浮层面板：会话/MCP/目录等 `dialog.sheet`、下拉菜单（桌面与 ≤390px 小屏同一半径） |
| `--radius-xl` | **24px** | 主工作台终端大卡片 `.tab`；桌面与移动端保持一致（移动端不再降到 20px） |
| `50%` | 纯圆形 | **只保留给非交互指示元素**：状态小圆点、工作目录加载指示等伪元素；不是按钮或输入控件 |
| 滚动条滑块 | 1px（全局）/ 2px（下拉内部） | 仅细装饰条，不再使用圆头胶囊半径 |

**删除**了 `--radius-pill: 9999px` 令牌。全站没有 `9999px`、`999px` 或任何半高半径的胶囊控件。字号、按钮高度、内距保持原值，因此 24/28/32/36/40/44/48px 高的按钮都共用同一 **8px** 圆角，而不是随高度变成半圆。

## 2. 具体替换清单

### 2.1 从胶囊/半圆变为 8px 圆角矩形

| 位置 | 修改前 | 现在 |
| --- | --- | --- |
| 基础 `button`（公开登录主按钮、目录、空态等） | `9999px` 全胶囊 | 8px；登录主按钮仍高 48px，但为 8px 圆角矩形 |
| 公开页顶部 GitHub / 主题图标按钮 | 44px 圆形热区（`9999px`） | 44×44px、8px 圆角方形按钮；已登录的 32px 版本同样 8px |
| `.brand-mark` 品牌标 | 普通 6px / 已登录 7px | 统一 8px（各尺寸均用同一角度） |
| `#status.status-chip` 登录/连接状态徽标 | 高 28px 全胶囊 | 8px 圆角矩形，高度与内距不变 |
| `.add-session` 添加会话 | 公开样式 `9999px`，已登录 10px | 统一 8px；已登录仍为 36px 高透明导航行 |
| 所有 `input` / `select`（含登录 token、会话名、波特率自定义值、串口节点、目录路径） | `9999px` 胶囊字段 | 8px 圆角矩形，高度/内距/焦点环不变 |
| `.cwd-browse` 选择工作目录图标按钮 | 40px 正圆 | 40×40px、8px 圆角方形描边按钮 |
| `.port-single` 单端口只读字段 | `9999px` | 8px |
| `.mcp-chip` “已就绪”状态标签 | `9999px` | 8px 紧凑圆角矩形 |
| 全局滚动条滑块 | `9999px` 圆头 | 1px 微圆角直条 |

### 2.2 各不相同的半径收拢到统一阶梯

| 位置 | 修改前 | 现在 |
| --- | --- | --- |
| `#refresh` 刷新、`.cwd-item` 目录项、`.term-menu-item` 终端选区动作、`.seg-btn` 分段按钮 | 6px | 8px |
| `.ui-select-trigger` 自定义下拉触发器（按钮） | 12px，和其他 8px 按钮不一致 | 8px，与输入框/按钮同角度 |
| 已登录 `#addSession`、`aside li` 会话行、`.close` 齿轮/关闭 | 10px、10px、8px 混用 | 全部 8px；gear/close 保持 24px 热区 |
| 下拉选项 `.ui-select-option`、终端选区菜单项 `.term-menu-item` | 8px / 6px 混用 | 统一 8px |
| `.ui-select-menu::-webkit-scrollbar-thumb` | `999px` | 2px 微圆角直条 |
| `dialog.sheet` 弹窗 | 12px | **16px**（与浮层同阶） |
| `.ui-select-menu` 桌面 / ≤390px | 16px / 14px | **均 16px** |
| `.tab` 终端大卡片桌面 / ≤720px | 24px / 20px | **均 24px** |

### 2.3 不视为胶囊、保持原语义的元素

- `.remember-box` 18px 复选方框为 4px 小圆角；隐藏的原生 checkbox 不可见，不构成第二个外形。
- `#status::before` 等状态点、`.cwd-status[data-loading="true"]::before` 加载指示是 50% 的圆点/旋转器，不是按钮或输入框；不把状态点拉成方形，否则会丢失原本的指示语义。
- `dialog` 内的分段轨道 `.seg` 与外层选项按钮都使用 8px；不再使用 6px 内半径形成两套角度。
- `.login-card` 的 `border-radius:0` 是透明布局容器，无可见盒形；`.ui-select` 包装器本身无背景/边框。
- `.sheet-note` 等预留/次要说明块同为 8px 圆角矩形；未使用的样式也一并收拢，避免以后回流出异形。
- 所有按钮的边框/底色/字重/悬停/按下、终端的 24px 大卡片语言、下拉浮层投影、亮暗配色均保留；变的是圆角几何，而非交互密度或功能。

## 3. 自动化验证

全部验证在最终构建 `index-u1zQ5xkm.css` 上进行，真实 Chrome 158 + 隔离 broker `127.0.0.1:18984`（一次性 token、独立 dataDir/chrome profile）；未接触真实 `8848` 或 `~/.ttyhub`。

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| **全 DOM 圆角审计**：13 个状态、逐元素读取四角 `getComputedStyle`；所有可见 `button / a[href] / input / select / [role=combobox] / [role=option] / [role=tab]` 必须四角同为 8px（仅原生 checkbox 例外）；所有可见非零圆角仅允许 8/16/24px + 复选方框 4px + 纯圆标识 | **67/67 通过**；无任何控件为 4/6/10/12/14/20px/9999px/50% | `tmp/round6/radius-results.json`、`tmp/round6/radius-audit.log` |
| 被审计状态 | 公开登录暗/亮 2 态；operator 主界面暗/亮空态；串口会话弹窗暗/亮；下拉开合（波特率暗、端口亮）；本地终端弹窗；创建真实 `cmd` 后的终端主界面；MCP 弹窗；390×844 移动主界面/弹窗 | 13 态；所有可见控件数量与逐项计算值保存在 `radius-results.json` |
| 按钮/亮暗/角色回归 | **32/32 通过**（由原断言 9999px/12px/10px/6px 更新为统一 8px 后，其余色值/点击/热区断言不变） | `tmp/round6/results.json`、`buttons.log` |
| 下拉键盘/点选/定位/创建回归 | **33/33 通过**（触发器圆角 12→8，浮层16/选项8不变） | `tmp/round6/dropdown-results.json`、`dropdown.log` |
| 主界面全尺寸捕获 | 1600/1440/1024/768/721/720/390 宽暗亮各态无裁剪异常；390/720 的卡片实测仍为 24px；仅既有 favicon 404，无 JS 异常 | `tmp/round6/capture-main.log`、`tmp/round6/shots/` |
| 静态样式审计 | `style.css` 的 53 处圆角声明全部来自统一令牌/明确例外；没有 `--radius-pill`、`9999px` 或 `999px` 的 `border-radius`；`web/main.ts` / `web/index.html` 无内联圆角改写 | `tmp/round6/static-radius-audit.log` |
| 类型、单测、构建 | `npm run typecheck` 退出 0；`npm test` 26 文件、126 项通过；`npm run build` 通过 | `tmp/round6/*final.log` |

### 3.1 浏览器实测样例

- 公开登录：`#tokenInput`、`#loginBtn`、`.github-link`、`#themeToggle`、`#status` 均为 **8px**；`#loginBtn` 仍为 440×48px，输入框 440×48px，仅角由全圆改为小圆角。
- 已登录空态：`#addSession`、`#refresh`、`#logout`、`.github-link`、`#themeToggle`、`.brand-mark` 均 **8px**。
- 串口弹窗：`dialog#sessionDialog` **16px**；`.seg`/两个 `.seg-btn`、`#sheetName`、`#sheetPortSelect-trigger`、`#sheetBaudPreset-trigger`、`#sheetPortRefresh`、取消/创建全部 **8px**；原生隐藏 select 的样式值也为 8px，没有残留胶囊。
- 下拉展开：`.ui-select-menu` **16px**，所有 `.ui-select-option`、触发器 **8px**；亮/暗与两处控件一致。
- 本地终端弹窗：`.cwd-browse` **8px**，不再是 40px 圆形按钮。
- 真实终端：`.tab` **24px**（390px 移动端同样 24px）；四个工具条按钮、重新连接等禁用态、MCP 的“显示 token / 复制配置 / 关闭”、`.mcp-chip`、`.mcp-config` 全部 **8px**。

## 4. 截图

- 文档主图已更新为最终圆角：`docs/images/main.png`（深色 1600×900）、`docs/images/main-light.png`（亮色 1440×900）。
- 公开登录：`tmp/round6/shots/r6-login-light-1440x900.png`、`r6-login-dark-1440x900.png`。
- 弹窗与下拉：`tmp/round6/shots/r6-dropdown-port-light-1440x900.png`、`r6-dialog-light-1440x900.png`、`r6-dialog-mobile-dark-390x844.png`、`b-01-dialog-serial-dark-1440x900.png`、`b-02-dialog-serial-light-1440x900.png`。
- 移动/MCP：`tmp/round6/shots/r6-main-dark-390x844.png`、`r6-mcp-dark-1440x900.png`、`07-main-dark-390x844.png`、`08-main-light-390x844.png`。
