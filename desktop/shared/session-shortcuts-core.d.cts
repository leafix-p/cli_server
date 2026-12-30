export type SessionMenuAction = "copy" | "paste" | "cut" | "select-all" | "search";

export interface SessionShortcutBinding {
  code: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
}

export type SessionMenuShortcutMap = Record<SessionMenuAction, SessionShortcutBinding | null>;
export type SessionMenuShortcutOverrides = Partial<Record<SessionMenuAction, SessionShortcutBinding | null>>;

export interface ShortcutEditorResult {
  ok: boolean;
  bindings?: SessionMenuShortcutMap;
  error?: string;
  warning?: string;
}

export interface ShortcutEditorOptions {
  container: HTMLElement;
  isMac: boolean;
  bindings?: SessionMenuShortcutOverrides | SessionMenuShortcutMap;
  onChange(next: SessionMenuShortcutMap): Promise<ShortcutEditorResult>;
}

export interface ShortcutEditorController {
  setBindings(bindings: SessionMenuShortcutOverrides | SessionMenuShortcutMap): void;
  getBindings(): SessionMenuShortcutMap;
}

declare const sessionShortcutsCore: {
  ACTIONS: readonly SessionMenuAction[];
  ACTION_META: Record<SessionMenuAction, { label: string; description: string }>;
  normalizeBinding(raw: unknown): SessionShortcutBinding | null;
  normalizeOverrides(raw: unknown): SessionMenuShortcutOverrides;
  resolveBindings(overrides: unknown, isMac: boolean): SessionMenuShortcutMap;
  resolveBindingsFromRaw(raw: unknown, isMac: boolean): SessionMenuShortcutMap;
  overridesFromBindings(bindings: SessionMenuShortcutOverrides | SessionMenuShortcutMap, isMac: boolean): SessionMenuShortcutOverrides;
  validateBindings(raw: unknown): { ok: true; bindings: SessionMenuShortcutMap } | { ok: false; error: string };
  defaultBindings(isMac: boolean): SessionMenuShortcutMap;
  findConflict(bindings: SessionMenuShortcutOverrides | SessionMenuShortcutMap): { action: SessionMenuAction; conflictsWith: SessionMenuAction } | null;
  bindingFromKeyboardEvent(event: KeyboardEvent): SessionShortcutBinding | null;
  isPureModifierEvent(event: KeyboardEvent): boolean;
  matchAction(bindings: SessionMenuShortcutMap, event: KeyboardEvent): SessionMenuAction | null;
  formatShortcut(binding: SessionShortcutBinding | null, isMac: boolean): string;
  ariaKeyShortcuts(binding: SessionShortcutBinding | null): string;
  mountShortcutEditor(options: ShortcutEditorOptions): ShortcutEditorController;
};

export default sessionShortcutsCore;
