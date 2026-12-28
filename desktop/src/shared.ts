/**
 * 桌面端与渲染层共用的纯函数（不依赖 Electron，可用 node:test 直接验证）。
 */

export const APP_NAME = "CLI Server";
export const DESKTOP_VERSION = "0.1.3";
export const LOCAL_PROFILE_ID = "local";
export const DEFAULT_ENGINE_PORT = 8848;
export const ENGINE_PORT_SPAN = 20;
/** 与 web/style.css 的 --desktop-titlebar-h 保持一致（原生窗口控制按钮高度） */
export const TITLEBAR_HEIGHT = 44;
export const WINDOW_BG_DARK = "#101010";
export const WINDOW_BG_LIGHT = "#fafafa";
export const MIN_OPACITY = 20;
export const MAX_OPACITY = 100;
export const DEFAULT_OPACITY = 99;
/** 偏好文件结构版本：v2 起会把旧版本默认不透明度（80/90）一次性迁移到 99。 */
export const PREFS_SCHEMA_VERSION = 2;
/** v0.2.3 及更早版本的默认不透明度（旧版没有区分默认值与用户显式设置，都会随窗口状态一起落盘）。 */
export const LEGACY_DEFAULT_OPACITIES = [80, 90] as const;
/** 安装/升级程序请求正在运行的桌面端优雅退出时传入的命令行开关。 */
export const QUIT_REQUEST_FLAG = "--quit-request";
/** 资源管理器右键“使用 CLI Server 打开”传入的路径开关。 */
export const OPEN_PATH_FLAG = "--open-path";
/** 资源管理器右键菜单动词名（注册键最后一段）。 */
export const CONTEXT_MENU_VERB = "CLIServer";
/** 资源管理器右键菜单显示文本。 */
export const CONTEXT_MENU_LABEL = "使用 CLI Server 打开";

/** 规范化字体名称/字体栈输入：去掉控制字符、压缩空白并限制长度；空字符串表示使用默认字体。 */
export function normalizeFontInput(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120).trim();
}

/** 读取桌面设置窗口与主窗口共享的界面/终端字体偏好视图。 */
export function normalizeFontPrefs(input: { ui?: unknown; term?: unknown }): { ui: string; term: string } {
  return { ui: normalizeFontInput(input.ui), term: normalizeFontInput(input.term) };
}

/**
 * 解析 --open-path <path> / --open-path=<path>（可重复），用于首次启动参数与 second-instance 转发。
 * 只接受显式开关后的路径，忽略 Electron / Chromium 自身参数。
 */
export function parseOpenPathArgs(argv: readonly string[]): string[] {
  const paths: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === OPEN_PATH_FLAG) {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        paths.push(next);
        i += 1;
      }
    } else if (arg.startsWith(`${OPEN_PATH_FLAG}=`)) {
      const value = arg.slice(OPEN_PATH_FLAG.length + 1);
      if (value) paths.push(value);
    }
  }
  return paths;
}

export interface ExplorerContextMenuEntry {
  /** HKCU\Software\Classes 下的相对键路径。 */
  key: string;
  label: string;
  icon: string;
  command: string;
}

/**
 * 生成 Windows 资源管理器右键菜单（文件夹、文件夹空白处、盘符、任意文件）的注册项。
 * 目录类占位符后追加两个反斜杠：即使路径以单个反斜杠结尾（如 C:\），引号内的反斜杠也不会被
 * CommandLineToArgvW 当成转义引号；普通目录多出的末尾反斜杠会被 path.resolve 归一化。
 */
export function buildExplorerContextMenuEntries(launcherExe: string): ExplorerContextMenuEntry[] {
  const quotedExe = `"${launcherExe}"`;
  const icon = `"${launcherExe}",0`;
  const label = CONTEXT_MENU_LABEL;
  const verb = CONTEXT_MENU_VERB;
  return [
    { key: `Directory\\shell\\${verb}`, label, icon, command: `${quotedExe} ${OPEN_PATH_FLAG} "%1\\\\"` },
    { key: `Directory\\Background\\shell\\${verb}`, label, icon, command: `${quotedExe} ${OPEN_PATH_FLAG} "%V\\\\"` },
    { key: `Drive\\shell\\${verb}`, label, icon, command: `${quotedExe} ${OPEN_PATH_FLAG} "%1\\\\"` },
    { key: `*\\shell\\${verb}`, label, icon, command: `${quotedExe} ${OPEN_PATH_FLAG} "%1"` },
  ];
}

/** 判断进程参数是否包含安装器的退出请求（支持 --quit-request 与 --quit-request=1）。 */
export function isQuitRequestArg(argv: readonly string[]): boolean {
  return argv.some((arg) => arg === QUIT_REQUEST_FLAG || arg.startsWith(`${QUIT_REQUEST_FLAG}=`));
}

/** 窗口不透明度（百分比整数）：允许 20–100；旧偏好缺失或损坏时回退默认 99。 */
export function normalizeOpacity(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_OPACITY && value <= MAX_OPACITY ? value : DEFAULT_OPACITY;
}

/**
 * 旧版偏好文件（version 缺失或为 1）里遗留的默认不透明度 80/90 迁移为 99：
 * 旧版本在窗口移动/关闭时会把当时的默认值写进 desktop-prefs.json，用户从未调过滑块也会留下旧值。
 * 新版（version >= 2）保存的 80/90 视为用户显式设置，不再迁移。
 */
export function migrateLegacyOpacity(value: unknown, version: unknown): number {
  const current = normalizeOpacity(value);
  const legacy = version === undefined || version === null || version === 1;
  if (legacy && (LEGACY_DEFAULT_OPACITIES as readonly number[]).includes(current)) return DEFAULT_OPACITY;
  return current;
}

/** 点击窗口关闭按钮时的行为：每次询问 / 最小化到托盘并保持后台服务 / 直接退出。 */
export type CloseAction = "ask" | "tray" | "quit";

/** 旧版本偏好文件没有 closeAction 字段或值损坏时一律回到安全的“每次询问”。 */
export function normalizeCloseAction(value: unknown): CloseAction {
  return value === "tray" || value === "quit" ? value : "ask";
}

export interface RemoteProfileInput {
  name?: unknown;
  url?: unknown;
  token?: unknown;
}

export interface NormalizedProfile {
  name: string;
  url: string;
  token: string;
}

export type NormalizeResult =
  | { ok: true; value: NormalizedProfile }
  | { ok: false; error: string };

function charLength(value: string): number {
  return Array.from(value).length;
}

/**
 * 把用户填写的地址规范成 broker 根地址：
 * - 允许省略协议（默认 http://）；
 * - 只接受 http / https；
 * - 拒绝内嵌账号密码、查询串、锚点与非根路径（API 与 Web UI 都挂在站点根）。
 */
export function normalizeBrokerUrl(input: string): { ok: true; url: string } | { ok: false; error: string } {
  let raw = input.trim();
  if (!raw) return { ok: false, error: "请填写服务地址" };
  if (/\s/.test(raw)) return { ok: false, error: "服务地址不能包含空白字符" };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `http://${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: "服务地址格式不正确" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "只支持 http:// 或 https:// 地址" };
  }
  if (parsed.username || parsed.password) return { ok: false, error: "不要在地址里写用户名或密码，token 请填在下方" };
  if (!parsed.hostname) return { ok: false, error: "服务地址缺少主机名" };
  if (parsed.search || parsed.hash) return { ok: false, error: "服务地址不要带 ? 查询串或 # 锚点" };
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    return { ok: false, error: "只填写服务根地址，例如 http://192.168.1.10:8848，不要带路径" };
  }
  return { ok: true, url: parsed.origin };
}

/** 校验并规范化一条远程连接资料。requireToken=false 时允许空 token（编辑时表示沿用已保存的 token）。 */
export function normalizeProfileInput(input: RemoteProfileInput, opts: { requireToken?: boolean } = {}): NormalizeResult {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) return { ok: false, error: "请填写连接名称" };
  if (charLength(name) > 40) return { ok: false, error: "连接名称不能超过 40 个字符" };
  if (/[\u0000-\u001f\u007f]/.test(name)) return { ok: false, error: "连接名称不能包含控制字符" };

  const urlResult = normalizeBrokerUrl(typeof input.url === "string" ? input.url : "");
  if (!urlResult.ok) return urlResult;

  const token = typeof input.token === "string" ? input.token.trim() : "";
  if (opts.requireToken !== false && !token) return { ok: false, error: "请填写访问 token" };
  if (token.length > 4096) return { ok: false, error: "token 过长" };
  if (/\s/.test(token)) return { ok: false, error: "token 不能包含空白字符" };

  return { ok: true, value: { name, url: urlResult.url, token } };
}

/** 生成内嵌引擎候选端口：优先上次成功的端口与配置文件端口，其后顺序探测默认端口段。 */
export function candidatePorts(preferred: Array<number | undefined | null>, start = DEFAULT_ENGINE_PORT, span = ENGINE_PORT_SPAN): number[] {
  const out: number[] = [];
  const push = (value: unknown) => {
    const num = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
    if (Number.isInteger(num) && num >= 1 && num <= 65535 && !out.includes(num)) out.push(num);
  };
  for (const p of preferred) push(p);
  for (let i = 0; i < span; i += 1) push(start + i);
  return out;
}

/**
 * 把 broker 日志里可能出现的凭据打码。
 * broker 启动时会打印三类静态 token；任何写日志、写文件、显示到错误页之前都必须经过这里。
 */
export function redactSecrets(text: string, secrets: string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join("***");
  }
  return out
    .replace(/\b(operator|agent|viewer)(\s+)token:\s*\S+/gi, "$1$2token: ***")
    .replace(/(--token(?:=|\s+))(\S+)/gi, "$1***")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1***");
}

/** 只允许把 http/https/mailto 链接交给系统浏览器打开，避免 file:// 或自定义协议被外部页面利用。 */
export function isSafeExternalUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" || u.protocol === "mailto:";
  } catch {
    return false;
  }
}

/** 把可能超长的日志压到最后 maxLines 行、maxChars 个字符，供错误页展示。 */
export function tailText(text: string, maxLines = 24, maxChars = 6000): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let tail = lines.slice(-maxLines).join("\n");
  if (tail.length > maxChars) tail = tail.slice(-maxChars);
  return tail.trim();
}

export interface RectLike {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VisibleBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

/**
 * 恢复上次窗口位置时确保窗口仍落在某块屏幕的可见区域内；
 * 显示器被拔掉或分辨率变化时回退到默认尺寸并居中。
 */
export function ensureVisibleBounds(
  saved: Partial<RectLike> | undefined,
  displays: RectLike[],
  defaults: { width: number; height: number },
  minSize: { width: number; height: number },
): VisibleBounds {
  const width = Math.max(minSize.width, Math.round(saved?.width ?? defaults.width));
  const height = Math.max(minSize.height, Math.round(saved?.height ?? defaults.height));
  if (typeof saved?.x !== "number" || typeof saved?.y !== "number" || !Number.isFinite(saved.x) || !Number.isFinite(saved.y)) {
    return { width, height, ...centered(displays[0], width, height) };
  }
  const x = Math.round(saved.x);
  const y = Math.round(saved.y);
  const visible = displays.some((d) => {
    const overlapW = Math.min(x + width, d.x + d.width) - Math.max(x, d.x);
    const overlapH = Math.min(y + height, d.y + d.height) - Math.max(y, d.y);
    return overlapW >= 160 && overlapH >= 80;
  });
  if (!visible) return { width, height, ...centered(displays[0], width, height) };
  return { x, y, width, height };
}

function centered(display: RectLike | undefined, width: number, height: number): { x?: number; y?: number } {
  if (!display) return {};
  return {
    x: Math.round(display.x + Math.max(0, (display.width - width) / 2)),
    y: Math.round(display.y + Math.max(0, (display.height - height) / 2)),
  };
}
