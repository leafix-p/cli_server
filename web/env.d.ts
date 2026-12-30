declare module "*.css";

/** Vite 构建时注入的应用版本（来自根 package.json 的 version）。 */
declare const __APP_VERSION__: string;

// File System Access 的 window 入口不在 lib.dom 里，且只在 secure context（localhost / HTTPS）可用
type FilePickerAcceptType = { description?: string; accept: Record<string, string[]> };

interface SaveFilePickerOptions {
  suggestedName?: string;
  types?: FilePickerAcceptType[];
  excludeAcceptAllOption?: boolean;
}

interface Window {
  showSaveFilePicker?: (options?: SaveFilePickerOptions) => Promise<FileSystemFileHandle>;
}

/** CLI Server 桌面端预加载脚本注入的桥接 API；未注入桌面桥接时不存在。 */
interface DesktopBootstrap {
  token: string;
  profile: { id: string; name: string; kind: "local" | "remote"; subtitle: string };
  version: string;
  platform: string;
  fonts?: { ui: string; term: string };
  sessionMenuShortcuts?: DesktopSessionMenuShortcutMap;
}

type DesktopSessionMenuAction = "copy" | "paste" | "cut" | "select-all" | "search";

interface DesktopSessionMenuShortcutBinding {
  code: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
}

type DesktopSessionMenuShortcutMap = Record<DesktopSessionMenuAction, DesktopSessionMenuShortcutBinding | null>;
type DesktopSessionMenuShortcutOverrides = Partial<Record<DesktopSessionMenuAction, DesktopSessionMenuShortcutBinding | null>>;

interface DesktopSessionMenuShortcutSaveResult {
  ok: boolean;
  bindings?: DesktopSessionMenuShortcutMap;
  error?: string;
  warning?: string;
}

/** 连接管理（本地引擎 / 远程服务）的 IPC 类型；返回值只含视图字段，不含 token。 */
interface DesktopConnectionProfileView {
  id: string;
  name: string;
  url: string;
  updatedAt: string;
  active: boolean;
}

interface DesktopConnectionsLocal {
  active: boolean;
  allowLan: boolean;
  running: boolean;
  mode: "spawned" | "reused" | null;
  port: number | null;
  url: string | null;
  error: string | null;
}

interface DesktopConnectionsState {
  theme: "dark" | "light";
  version: string;
  activeProfileId: string;
  local: DesktopConnectionsLocal;
  profiles: DesktopConnectionProfileView[];
}

interface DesktopConnectionSaveResult {
  ok: boolean;
  profile?: DesktopConnectionProfileView & { created?: boolean };
  created?: boolean;
  error?: string;
}

interface DesktopConnectionRemoveResult {
  ok: boolean;
  error?: string;
  activeChanged?: boolean;
}

interface DesktopConnectionTestResult {
  ok: boolean;
  error?: string;
  role?: string;
  url?: string;
}

interface DesktopConnectionActivateResult {
  ok: boolean;
  error?: string;
}

interface DesktopConnectionLanResult {
  ok: boolean;
  error?: string;
  restarted?: boolean;
  note?: string;
}

interface DesktopConnectionsBridge {
  getState(): Promise<DesktopConnectionsState>;
  save(input: { id?: string; name: string; url: string; token: string }): Promise<DesktopConnectionSaveResult>;
  remove(id: string): Promise<DesktopConnectionRemoveResult>;
  test(input: { id?: string; url: string; token: string }): Promise<DesktopConnectionTestResult>;
  activate(id: string): Promise<DesktopConnectionActivateResult>;
  setLan(enabled: boolean): Promise<DesktopConnectionLanResult>;
}

/** 资源管理器右键“使用 CLI Server 打开”解析后的目标：cwd 为目录或文件所在目录。 */
interface DesktopOpenPathTarget {
  cwd: string;
  name: string;
  path: string;
}

/** 桌面端关于窗口补充的运行环境、连接与窗口偏好信息。 */
interface DesktopAboutInfo {
  runtime: string;
  connection: string;
  engine: string;
  dataDir: string;
  closeAction: string;
  opacity: string;
}

interface DesktopTerminalIconRequest {
  kind: string;
  command?: string;
  distribution?: string;
}

/** 桌面端标题栏应用菜单（自绘，opencode 菜单规范）；由主进程提供项目与动作执行。 */
interface DesktopAppMenuItem {
  id: string;
  label: string;
  kind?: "item" | "radio";
  shortcut?: string;
  checked?: boolean;
  danger?: boolean;
}

type DesktopAppMenuEntry =
  | { kind: "separator" }
  | { kind: "group"; label: string }
  | DesktopAppMenuItem;

interface DesktopAppMenuPayload {
  items: DesktopAppMenuEntry[];
}

interface CliServerDesktopBridge {
  getBootstrap(): Promise<DesktopBootstrap>;
  /** 读取本机终端程序图标并返回 data URL；无法获取时为 null */
  getTerminalIcon?(request: DesktopTerminalIconRequest): Promise<string | null>;
  openConnections(): Promise<void>;
  openMenu(): Promise<void>;
  getAppMenu?(): Promise<DesktopAppMenuPayload>;
  runAppMenuAction?(id: string): Promise<void>;
  getAboutInfo(): Promise<DesktopAboutInfo>;
  setTheme(theme: "dark" | "light"): void;
  /** 监听桌面设置窗口切换的亮暗主题，并同步当前页面与本地主题记忆 */
  onThemeChanged?(callback: (theme: "dark" | "light") => void): () => void;
  /** 监听桌面设置窗口修改的界面/终端字体，并同步当前页面与终端 */
  onFontsChanged?(callback: (fonts: { ui: string; term: string }) => void): () => void;
  /** 保存当前设备的会话菜单快捷键；主进程校验并广播给已打开的主窗口 */
  setSessionMenuShortcuts?(bindings: DesktopSessionMenuShortcutMap): Promise<DesktopSessionMenuShortcutSaveResult>;
  /** 监听独立设置窗口修改快捷键，并立即更新当前页面 */
  onSessionMenuShortcutsChanged?(callback: (bindings: DesktopSessionMenuShortcutMap) => void): () => void;
  setWindowTitle(title: string): void;
  connections?: DesktopConnectionsBridge;
  retry(): Promise<void>;
  openLogs(): Promise<void>;
  appReady(): Promise<void>;
  onOpenPath(callback: (target: DesktopOpenPathTarget) => void): () => void;
  /** 桌面端退出前请求页面收尾（关闭实时保存流并提交）；返回取消监听的函数 */
  onBeforeQuit?: (handler: () => Promise<void> | void) => () => void;
}

interface Window {
  cliServerDesktop?: CliServerDesktopBridge;
}
