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

/** cli server 桌面端预加载脚本注入的桥接 API；浏览器直接访问时不存在。 */
interface DesktopBootstrap {
  token: string;
  profile: { id: string; name: string; kind: "local" | "remote"; subtitle: string };
  version: string;
  platform: string;
}

interface CliServerDesktopBridge {
  getBootstrap(): Promise<DesktopBootstrap>;
  openConnections(): Promise<void>;
  openMenu(): Promise<void>;
  setTheme(theme: "dark" | "light"): void;
  retry(): Promise<void>;
  openLogs(): Promise<void>;
}

interface Window {
  cliServerDesktop?: CliServerDesktopBridge;
}
