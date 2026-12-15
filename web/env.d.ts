declare module "*.css";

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
