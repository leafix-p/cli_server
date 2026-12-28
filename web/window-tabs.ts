/**
 * 应用内窗口：把原来以模态 <dialog> 弹出的面板统一改成主工作区的会话式标签窗口。
 *
 * - 所有 dialog.sheet（关闭会话的模态确认弹窗除外）在初始化时移入 #tabs，套用会话标签的 .tab 外框，并注入统一标题栏；
 * - 打开时使用非模态 dialog.show()，同一时间只显示一个窗口，可与终端会话标签来回切换；
 * - 会话设置例外：编辑已打开会话时以页面顶层模态弹窗（showModal）覆盖显示，不切走当前终端/窗口；
 *   它的工作目录选择器也作为上层模态弹窗。对话框暂时切到模态形态时移除 .window-tab 类并移出 #tabs，
 *   关闭后再恢复为工作区窗口形态（供「添加会话」继续使用）；
 * - 侧栏「智能体接入」下方提供入口菜单：「添加会话」「智能体接入」强制固定；系统设置、连接管理可按
 *   「更多」折叠区里的图钉固定到侧栏；未固定的入口收在「更多」中，点开后临时移到外层并从「更多」
 *   移出，关闭后收起回「更多」；会话设置只由会话卡片的设置按钮以模态弹窗打开，关于合并在系统设置
 *   弹窗内，均不进入侧栏入口；MCP 连接不常驻侧栏，仅由会话卡片的「MCP」按钮打开（标题带当前会话名）；
 *   其余已打开窗口临时列出，关闭即收起；Esc / 关闭按钮 / 关闭事件都会回到最近使用的目标。
 */

type WindowHistoryEntry =
  | { kind: "terminal"; id: string }
  | { kind: "window"; dialog: HTMLDialogElement };

interface WindowRegistryEntry {
  title: HTMLElement;
}

type PinnableId = "connections" | "settings";

interface PinnableEntry {
  id: PinnableId;
  label: string;
  icon: string;
  dialogId: string;
  unavailableHint: string;
  visible: () => boolean;
  canOpen: () => boolean;
  open: () => void;
}

export interface WindowTabsOptions {
  activateTerminal: (id: string | null) => void;
  isDesktop: () => boolean;
  openConnections: () => void;
  openSettings: () => void;
}

const PIN_STORAGE_KEY = "ttyhub.sidebar.pinned";

const ICON_MCP =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9 3v4M15 3v4M7 7h10v3.5a5 5 0 0 1-10 0V7ZM12 15.5V21"/></svg>';
const ICON_SETTINGS =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h9M17 17h3"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="15" cy="17" r="2"/></svg>';
const ICON_CONNECTIONS =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="3" y="4.5" width="18" height="12" rx="2.2"/><path d="M8 20h8M12 16.5V20"/><path d="M8.2 10.5a4.6 4.6 0 0 1 7.6 0M10.2 12.4a2 2 0 0 1 3.6 0"/></svg>';
const ICON_WINDOW =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="M3.5 9.5h17"/></svg>';
const ICON_PIN =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9 3.5h6l-.8 4.3 2.8 2.7v1.5H7V10.5l2.8-2.7L9 3.5ZM12 12v8.5"/></svg>';
const ICON_CLOSE =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6 6 18"/></svg>';
const ICON_MORE =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"/></svg>';
const ICON_CARET =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m8.5 10 3.5 3.5L15.5 10"/></svg>';

const PINNABLE_IDS: PinnableId[] = ["connections", "settings"];

const registry = new Map<HTMLDialogElement, WindowRegistryEntry>();
const history: WindowHistoryEntry[] = [];
let activeDialog: HTMLDialogElement | null = null;
let options: WindowTabsOptions | null = null;
let initialized = false;
const pinned = new Set<PinnableId>();
let moreExpanded = false;

function tabsEl(): HTMLElement | null {
  return document.getElementById("tabs");
}

function dialogById(id: string): HTMLDialogElement | null {
  const el = document.getElementById(id);
  return el instanceof HTMLDialogElement ? el : null;
}

function windowTitle(dialog: HTMLDialogElement): string {
  const fixed = dialog.dataset.windowTitle?.trim();
  if (fixed) return fixed;
  const labelId = dialog.getAttribute("aria-labelledby");
  const label = labelId ? document.getElementById(labelId)?.textContent?.trim() : "";
  return label || "窗口";
}

function renderTitle(dialog: HTMLDialogElement): void {
  const entry = registry.get(dialog);
  if (!entry) return;
  const title = windowTitle(dialog);
  entry.title.textContent = title;
  entry.title.title = title;
}

function createWindowBar(dialog: HTMLDialogElement): HTMLElement {
  const bar = document.createElement("div");
  bar.className = "window-bar";
  const title = document.createElement("span");
  title.className = "window-title";
  const actions = document.createElement("div");
  actions.className = "window-actions";
  const close = document.createElement("button");
  close.type = "button";
  close.className = "small term-btn window-close";
  close.textContent = "关闭";
  close.title = "关闭窗口";
  close.setAttribute("aria-label", "关闭窗口");
  close.addEventListener("click", () => closeWindowTab(dialog));
  actions.appendChild(close);
  bar.append(title, actions);
  return bar;
}

function registerDialog(dialog: HTMLDialogElement, tabs: HTMLElement): void {
  if (registry.has(dialog)) return;
  dialog.classList.add("tab", "window-tab");
  const bar = createWindowBar(dialog);
  const title = bar.querySelector<HTMLElement>(".window-title");
  if (!title) return;
  dialog.prepend(bar);
  dialog.tabIndex = -1;
  registry.set(dialog, { title });
  tabs.appendChild(dialog);
  renderTitle(dialog);
  dialog.addEventListener("close", () => handleDialogClosed(dialog));
}

function trimHistory(): void {
  if (history.length > 50) history.shift();
}

function rememberTerminal(id: string): void {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (entry?.kind === "terminal" && entry.id === id) history.splice(i, 1);
  }
  history.push({ kind: "terminal", id });
  trimHistory();
}

function rememberWindow(dialog: HTMLDialogElement): void {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (entry?.kind === "window" && entry.dialog === dialog) history.splice(i, 1);
  }
  history.push({ kind: "window", dialog });
  trimHistory();
}

function removeWindowFromHistory(dialog: HTMLDialogElement): void {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (entry?.kind === "window" && entry.dialog === dialog) history.splice(i, 1);
  }
}

function focusDialogDefault(dialog: HTMLDialogElement): void {
  const current = document.activeElement;
  // show() 可能把焦点放在窗口顶栏的关闭按钮上；只有焦点已在正文表单内才保留
  if (current instanceof HTMLElement && dialog.contains(current) && current.closest(".sheet-form") !== null) return;
  const candidates = dialog.querySelectorAll<HTMLElement>(
    '.sheet-form button:not(:disabled), .sheet-form input:not(:disabled):not([type="hidden"]), .sheet-form select:not(:disabled), .sheet-form textarea:not(:disabled), .sheet-form a[href]',
  );
  for (const el of candidates) {
    if (el.hidden || el.offsetParent === null) continue;
    el.focus({ preventScroll: true });
    return;
  }
  dialog.focus({ preventScroll: true });
}

function updateEmptyState(): void {
  const tabs = tabsEl();
  if (!tabs) return;
  const hasActiveTerminal = tabs.querySelector(".tab.active:not(.window-tab)") !== null;
  tabs.classList.toggle("is-empty", !hasActiveTerminal && activeDialog === null);
}

/** 未登录时（登录页通常没有工作区）打开窗口：临时露出主区域承载窗口，关闭后恢复登录页 */
function syncWindowOnlyMode(): void {
  const body = document.body;
  const appBox = document.getElementById("appBox");
  if (!appBox) return;
  if (activeDialog) {
    if (!body.classList.contains("authed")) {
      appBox.hidden = false;
      body.classList.add("window-only");
    } else if (body.classList.contains("window-only")) {
      body.classList.remove("window-only");
    }
  } else if (body.classList.contains("window-only")) {
    body.classList.remove("window-only");
    if (!body.classList.contains("authed")) appBox.hidden = true;
  }
}

/* ---------------------------------------------------------------- 侧栏入口菜单 */

function loadPinned(): void {
  pinned.clear();
  try {
    const raw = localStorage.getItem(PIN_STORAGE_KEY);
    if (!raw) {
      // 桌面端默认把「连接管理」固定在侧栏，便于在会话卡片中直接打开；用户取消固定后会写入存储，不再自动恢复。
      if (options?.isDesktop()) pinned.add("connections");
      return;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    for (const value of parsed) {
      if (typeof value === "string" && (PINNABLE_IDS as string[]).includes(value)) pinned.add(value as PinnableId);
    }
  } catch {
    /* 存不住或内容损坏时按未固定处理 */
  }
}

function savePinned(): void {
  try {
    localStorage.setItem(PIN_STORAGE_KEY, JSON.stringify(Array.from(pinned)));
  } catch {
    /* 存不住就只在本次页面会话里生效 */
  }
}

function togglePinned(id: PinnableId): void {
  if (pinned.has(id)) pinned.delete(id);
  else pinned.add(id);
  savePinned();
  renderSidebarNav();
}

function pinnableEntries(): PinnableEntry[] {
  if (!options) return [];
  const opts = options;
  return [
    {
      id: "connections",
      label: "连接管理",
      icon: ICON_CONNECTIONS,
      dialogId: "connectionsDialog",
      unavailableHint: "当前不可用",
      visible: () => opts.isDesktop(),
      canOpen: () => true,
      open: () => opts.openConnections(),
    },
    {
      id: "settings",
      label: "系统设置",
      icon: ICON_SETTINGS,
      dialogId: "settingsDialog",
      unavailableHint: "当前不可用",
      visible: () => !opts.isDesktop(),
      canOpen: () => true,
      open: () => opts.openSettings(),
    },
  ];
}

function entryDialog(entry: PinnableEntry): HTMLDialogElement | null {
  const dialog = dialogById(entry.dialogId);
  return dialog && registry.has(dialog) ? dialog : null;
}

/** 只有仍处于工作区窗口形态且打开的对话框才算窗口入口已打开（模态弹窗不进入窗口列表） */
function entryIsOpen(entry: PinnableEntry): boolean {
  const dialog = entryDialog(entry);
  return Boolean(dialog && dialog.open && dialog.classList.contains("window-tab"));
}

function entryIsActive(entry: PinnableEntry): boolean {
  const dialog = entryDialog(entry);
  return Boolean(dialog && dialog.classList.contains("window-tab") && activeDialog === dialog);
}

function iconSpan(icon: string): HTMLSpanElement {
  const span = document.createElement("span");
  span.className = "tool-icon";
  span.setAttribute("aria-hidden", "true");
  span.innerHTML = icon;
  return span;
}

function setButtonActive(button: HTMLElement | null, active: boolean): void {
  if (!button) return;
  button.classList.toggle("active", active);
  if (active) button.setAttribute("aria-current", "page");
  else button.removeAttribute("aria-current");
}

/** 「添加会话」「智能体接入」强制固定：只同步选中态，不提供固定/关闭按钮 */
function syncForcedEntries(): void {
  const sessionDialog = dialogById("sessionDialog");
  const addActive = Boolean(
    sessionDialog &&
      sessionDialog.classList.contains("window-tab") &&
      activeDialog === sessionDialog &&
      sessionDialog.dataset.windowMode !== "edit",
  );
  setButtonActive(document.getElementById("addSession"), addActive);
  setButtonActive(document.getElementById("openAgents"), activeDialog?.id === "agentsDialog");
}

interface EntryRowOptions {
  entry: PinnableEntry;
  active: boolean;
  open: boolean;
  isPinned: boolean;
  inMore: boolean;
}

function createEntryRow(opts: EntryRowOptions): HTMLElement {
  const { entry } = opts;
  const row = document.createElement("div");
  row.className = "tool-row has-actions";
  row.dataset.tool = entry.id;
  if (opts.active) row.classList.add("active");
  if (opts.open) row.classList.add("is-open");
  if (opts.isPinned) row.classList.add("is-pinned");
  if (opts.inMore) row.classList.add("more-item");

  const button = document.createElement("button");
  button.type = "button";
  button.className = "tool-entry";
  const available = opts.open || entry.canOpen();
  button.disabled = !available;
  if (button.disabled) button.title = entry.unavailableHint;
  else button.title = opts.open ? `切换到${entry.label}窗口` : `打开${entry.label}`;
  const label = document.createElement("span");
  label.className = "tool-label";
  label.textContent = entry.label;
  button.append(iconSpan(entry.icon), label);
  button.addEventListener("click", () => {
    if (entryIsOpen(entry)) {
      const dialog = entryDialog(entry);
      if (dialog) openWindowTab(dialog);
      return;
    }
    if (!entry.canOpen()) return;
    entry.open();
  });

  const pin = document.createElement("button");
  pin.type = "button";
  pin.className = "tool-action tool-pin";
  pin.setAttribute("aria-pressed", String(opts.isPinned));
  pin.title = opts.isPinned ? `取消固定${entry.label}` : `固定${entry.label}到侧栏`;
  pin.setAttribute("aria-label", pin.title);
  pin.innerHTML = ICON_PIN;
  pin.addEventListener("click", (ev) => {
    ev.stopPropagation();
    togglePinned(entry.id);
  });
  row.append(button, pin);

  if (opts.open && !opts.inMore) {
    const dialog = entryDialog(entry);
    if (dialog) {
      const close = document.createElement("button");
      close.type = "button";
      close.className = "tool-action tool-close";
      close.title = `关闭${entry.label}窗口`;
      close.setAttribute("aria-label", `关闭${entry.label}窗口`);
      close.innerHTML = ICON_CLOSE;
      close.addEventListener("click", (ev) => {
        ev.stopPropagation();
        closeWindowTab(dialog);
      });
      row.append(close);
    }
  }
  return row;
}

/** 非可固定入口、或临时弹出的已打开窗口（目录选择 / 确认 / 实时保存提示等） */
function createDynamicRow(dialog: HTMLDialogElement): HTMLElement {
  const title = windowTitle(dialog);
  const row = document.createElement("div");
  row.className = "tool-row has-actions is-open is-dynamic";
  row.dataset.window = dialog.id;
  if (dialog === activeDialog) row.classList.add("active");

  const button = document.createElement("button");
  button.type = "button";
  button.className = "tool-entry";
  button.title = `切换到${title}窗口`;
  const label = document.createElement("span");
  label.className = "tool-label";
  label.textContent = title;
  // MCP 连接按会话打开，复用 MCP 图标以便和终端卡片上的 MCP 按钮对应
  button.append(iconSpan(dialog.id === "mcpDialog" ? ICON_MCP : ICON_WINDOW), label);
  button.addEventListener("click", () => openWindowTab(dialog));

  const close = document.createElement("button");
  close.type = "button";
  close.className = "tool-action tool-close";
  close.title = `关闭${title}窗口`;
  close.setAttribute("aria-label", `关闭${title}窗口`);
  close.innerHTML = ICON_CLOSE;
  close.addEventListener("click", (ev) => {
    ev.stopPropagation();
    closeWindowTab(dialog);
  });
  row.append(button, close);
  return row;
}

function createMoreRow(): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "tool-more";
  button.setAttribute("aria-expanded", String(moreExpanded));
  button.setAttribute("aria-controls", "toolMoreList");
  const label = document.createElement("span");
  label.className = "tool-label";
  label.textContent = "更多";
  const caret = document.createElement("span");
  caret.className = "tool-caret";
  caret.setAttribute("aria-hidden", "true");
  caret.innerHTML = ICON_CARET;
  button.append(iconSpan(ICON_MORE), label, caret);
  button.addEventListener("click", () => {
    moreExpanded = !moreExpanded;
    renderSidebarNav();
    document.querySelector<HTMLElement>("#toolNav .tool-more")?.focus({ preventScroll: true });
  });
  return button;
}

function renderSidebarNav(): void {
  syncForcedEntries();
  const nav = document.getElementById("toolNav");
  if (!nav) return;
  nav.replaceChildren();
  const entries = pinnableEntries().filter((entry) => entry.visible());
  const represented = new Set<HTMLDialogElement>();

  // 强制固定的入口本身代表这些窗口：创建/编辑会话共用 sessionDialog，智能体接入代表 agentsDialog
  const sessionDialog = dialogById("sessionDialog");
  if (sessionDialog && sessionDialog.dataset.windowMode !== "edit") represented.add(sessionDialog);
  const agentsDialog = dialogById("agentsDialog");
  if (agentsDialog) represented.add(agentsDialog);

  // 1. 已固定入口：始终显示，即使窗口未打开
  for (const entry of entries) {
    if (!pinned.has(entry.id)) continue;
    const dialog = entryDialog(entry);
    if (dialog) represented.add(dialog);
    nav.appendChild(
      createEntryRow({ entry, active: entryIsActive(entry), open: entryIsOpen(entry), isPinned: true, inMore: false }),
    );
  }

  // 2. 未固定但已打开的入口：临时显示，关闭窗口后自动收起
  for (const entry of entries) {
    if (pinned.has(entry.id) || !entryIsOpen(entry)) continue;
    const dialog = entryDialog(entry);
    if (dialog) represented.add(dialog);
    nav.appendChild(
      createEntryRow({ entry, active: entryIsActive(entry), open: true, isPinned: false, inMore: false }),
    );
  }

  // 3. 其它已打开窗口（目录选择 / 确认 / 实时保存提示等）：只作为临时切换项；模态弹窗不进入工作区窗口列表
  for (const dialog of Array.from(registry.keys())) {
    if (!dialog.open || !dialog.classList.contains("window-tab") || represented.has(dialog)) continue;
    nav.appendChild(createDynamicRow(dialog));
  }

  // 4. 「更多」折叠区只列出未固定且当前未打开的入口：已固定的只在外层；未固定但已打开的已临时显示在外层，不再重复列出
  const moreEntries = entries.filter((entry) => !pinned.has(entry.id) && !entryIsOpen(entry));
  if (moreEntries.length === 0) return;
  nav.appendChild(createMoreRow());
  if (!moreExpanded) return;
  const moreList = document.createElement("div");
  moreList.id = "toolMoreList";
  moreList.className = "tool-more-list";
  for (const entry of moreEntries) {
    moreList.appendChild(
      createEntryRow({
        entry,
        active: false,
        open: false,
        isPinned: false,
        inMore: true,
      }),
    );
  }
  nav.appendChild(moreList);
}

function activateDialog(dialog: HTMLDialogElement): void {
  if (!registry.has(dialog) || !dialog.classList.contains("window-tab")) return;
  renderTitle(dialog);
  if (!dialog.open) dialog.show();
  const tabs = tabsEl();
  tabs?.querySelectorAll<HTMLElement>(".tab.active").forEach((el) => el.classList.remove("active"));
  for (const other of registry.keys()) {
    if (other !== dialog) other.classList.remove("active");
  }
  dialog.classList.add("active");
  const alreadyActive = activeDialog === dialog;
  activeDialog = dialog;
  for (const el of document.querySelectorAll("aside #sessionList li.active")) el.classList.remove("active");
  rememberWindow(dialog);
  renderSidebarNav();
  syncWindowOnlyMode();
  updateEmptyState();
  if (!alreadyActive) focusDialogDefault(dialog);
}

function restorePreviousTarget(): void {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (!entry) continue;
    if (entry.kind === "window") {
      if (entry.dialog.open) {
        activateDialog(entry.dialog);
        return;
      }
    } else {
      options?.activateTerminal(entry.id);
      syncWindowOnlyMode();
      updateEmptyState();
      return;
    }
  }
  activeDialog = null;
  options?.activateTerminal(null);
  syncWindowOnlyMode();
  updateEmptyState();
}

function handleDialogClosed(dialog: HTMLDialogElement): void {
  // close 事件是异步派发的：若对话框在事件到达前已被重新打开，不能把新状态当成关闭清理
  if (dialog.open) return;
  dialog.classList.remove("active");
  const wasActive = activeDialog === dialog;
  if (wasActive) activeDialog = null;
  removeWindowFromHistory(dialog);
  renderSidebarNav();
  if (wasActive) {
    restorePreviousTarget();
  } else {
    syncWindowOnlyMode();
    updateEmptyState();
  }
}

function handleKeydown(ev: KeyboardEvent): void {
  if (ev.key !== "Escape" || ev.isComposing || ev.defaultPrevented) return;
  // 有顶层模态弹窗（会话设置/目录选择/关闭确认等）打开时，Esc 只由该弹窗处理，不能关闭后台窗口
  if (document.querySelector("dialog.sheet[open]:not(.window-tab)")) return;
  const dialog = activeDialog;
  if (!dialog) return;
  const cancel = new Event("cancel", { cancelable: true });
  dialog.dispatchEvent(cancel);
  if (cancel.defaultPrevented) return;
  ev.preventDefault();
  closeWindowTab(dialog);
}

/** 初始化：接管页面内所有 dialog.sheet（关闭会话的模态确认弹窗除外），并注册 Esc 关闭与全局状态同步 */
export function initWindowTabs(nextOptions: WindowTabsOptions): void {
  if (initialized) return;
  initialized = true;
  options = nextOptions;
  loadPinned();
  const tabs = tabsEl();
  if (!tabs) return;
  for (const dialog of Array.from(
    document.querySelectorAll<HTMLDialogElement>("dialog.sheet:not(.close-session-dialog)"),
  )) {
    registerDialog(dialog, tabs);
  }
  window.addEventListener("keydown", handleKeydown);
  renderSidebarNav();
  updateEmptyState();
}

/** 在工作区中以会话式窗口打开（或切回）一个面板 */
export function openWindowTab(dialog: HTMLDialogElement): void {
  activateDialog(dialog);
}

/**
 * 把已登记对话框从工作区窗口切到页面顶层模态弹窗形态（移出 #tabs、隐藏窗口顶栏）。
 * 调用前应确保对话框已关闭；打开动作由调用方通过 showModal() 完成。
 */
export function detachDialogAsModal(dialog: HTMLDialogElement): void {
  if (!registry.has(dialog)) return;
  dialog.classList.remove("tab", "window-tab", "active");
  dialog.classList.add("sheet-modal");
  if (dialog.parentElement !== document.body) document.body.appendChild(dialog);
  if (activeDialog === dialog) activeDialog = null;
  renderSidebarNav();
  updateEmptyState();
}

/** 把切到模态形态的对话框恢复为工作区窗口（不打开），供「添加会话」等工作区窗口继续使用 */
export function attachDialogAsWindow(dialog: HTMLDialogElement): void {
  if (!registry.has(dialog)) return;
  dialog.classList.remove("sheet-modal");
  dialog.classList.add("tab", "window-tab");
  const tabs = tabsEl();
  if (tabs && dialog.parentElement !== tabs) tabs.appendChild(dialog);
  renderSidebarNav();
  updateEmptyState();
}

/** 关闭指定窗口 */
export function closeWindowTab(dialog: HTMLDialogElement): void {
  if (dialog.open) dialog.close();
}

/** 终端会话被激活时由 openTab 调用：收起窗口激活态并记录最近目标 */
export function noteTerminalActivated(id: string): void {
  activeDialog = null;
  for (const dialog of registry.keys()) dialog.classList.remove("active");
  rememberTerminal(id);
  renderSidebarNav();
  syncWindowOnlyMode();
  updateEmptyState();
}

/** 终端会话被销毁时从历史里移除，避免关闭窗口后回退到已不存在的会话 */
export function forgetTerminal(id: string): void {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (entry?.kind === "terminal" && entry.id === id) history.splice(i, 1);
  }
}

/** 会话列表、活动会话或角色变化后刷新侧栏入口的可用状态与列表 */
export function refreshWindowSidebar(): void {
  renderSidebarNav();
}

/** 当前是否有窗口处于前台激活态 */
export function hasActiveWindow(): boolean {
  return activeDialog !== null;
}
