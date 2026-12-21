export {};

interface ConnectionsCoreElements {
  notice: HTMLElement;
  localCard: HTMLElement;
  profiles: HTMLElement;
  addBtn: HTMLButtonElement;
  form: HTMLFormElement;
  formTitle: HTMLElement;
  formSub: HTMLElement;
  nameInput: HTMLInputElement;
  urlInput: HTMLInputElement;
  tokenInput: HTMLInputElement;
  tokenHint: HTMLElement;
  tokenToggle: HTMLButtonElement;
  formMsg: HTMLElement;
  saveConnectBtn: HTMLButtonElement;
  saveOnlyBtn: HTMLButtonElement;
  testBtn: HTMLButtonElement;
  cancelFormBtn: HTMLButtonElement;
}

interface ConnectionsCoreHooks {
  isOpen?: () => boolean;
  canFocus?: () => boolean;
  onState?: (state: DesktopConnectionsState) => void;
}

interface ConnectionsCoreOptions {
  api: DesktopConnectionsBridge;
  variant: "inline" | "standalone";
  els: ConnectionsCoreElements;
  hooks?: ConnectionsCoreHooks;
}

interface ConnectionsCoreController {
  refreshOnOpen(): Promise<void>;
  handleEscape(): "ignored" | "closed-form" | "closed-confirm" | "close";
  reset(): void;
  refreshState(render?: boolean): Promise<void>;
}

interface CliServerConnectionsCoreApi {
  createConnectionsController(options: ConnectionsCoreOptions): ConnectionsCoreController;
  REMOTE_ICON: string;
  EMPTY_ICON: string;
  esc(value: unknown): string;
  errorMessage(err: unknown): string;
}

declare global {
  var CliServerConnectionsCore: CliServerConnectionsCoreApi;
}
