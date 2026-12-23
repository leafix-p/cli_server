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

/** CLI Server 桌面端预加载脚本注入的桥接 API；浏览器直接访问时不存在。 */
interface DesktopBootstrap {
  token: string;
  profile: { id: string; name: string; kind: "local" | "remote"; subtitle: string };
  version: string;
  platform: string;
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

interface CliServerDesktopBridge {
  getBootstrap(): Promise<DesktopBootstrap>;
  openConnections(): Promise<void>;
  openMenu(): Promise<void>;
  getAboutInfo(): Promise<DesktopAboutInfo>;
  setTheme(theme: "dark" | "light"): void;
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
