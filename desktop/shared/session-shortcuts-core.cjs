/*
 * 会话右键菜单快捷键的共享核心。
 * Web 系统设置、桌面独立设置窗口与 Electron 主进程使用同一套校验、匹配和录制逻辑，
 * 避免两处设置对默认值、冲突判断或持久化格式产生偏差。
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.CliServerSessionShortcuts = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const ACTIONS = Object.freeze(["copy", "paste", "cut", "select-all", "search"]);
  const ACTION_META = Object.freeze({
    copy: {
      label: "复制",
      description: "复制终端当前选中的文本；没有选区时保留终端原本的按键行为。",
    },
    paste: {
      label: "粘贴",
      description: "把剪贴板文本粘贴到当前会话；只读会话不执行。",
    },
    cut: {
      label: "剪切",
      description: "复制并清除终端选区，不会删除终端里的内容。",
    },
    "select-all": {
      label: "全选",
      description: "选中当前会话缓冲区中的全部文本。",
    },
    search: {
      label: "搜索",
      description: "打开会话内搜索；有选中文本时自动带入。",
    },
  });

  const MODIFIER_KEYS = new Set(["Control", "Meta", "Alt", "Shift", "AltGraph"]);
  const PUNCTUATION_CODES = new Set([
    "Minus",
    "Equal",
    "BracketLeft",
    "BracketRight",
    "Backslash",
    "Semicolon",
    "Quote",
    "Backquote",
    "Comma",
    "Period",
    "Slash",
    "IntlBackslash",
  ]);
  const KEY_LABELS = Object.freeze({
    Minus: "-",
    Equal: "=",
    BracketLeft: "[",
    BracketRight: "]",
    Backslash: "\\",
    Semicolon: ";",
    Quote: "'",
    Backquote: "`",
    Comma: ",",
    Period: ".",
    Slash: "/",
    IntlBackslash: "\\",
  });

  function allowedCode(code) {
    return (
      typeof code === "string" &&
      (/^Key[A-Z]$/.test(code) ||
        /^Digit[0-9]$/.test(code) ||
        /^F(?:[1-9]|1[0-2])$/.test(code) ||
        PUNCTUATION_CODES.has(code))
    );
  }

  function normalizedModifiers(value) {
    return {
      ctrl: value.ctrl === true,
      alt: value.alt === true,
      shift: value.shift === true,
      meta: value.meta === true,
    };
  }

  function normalizeBinding(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !allowedCode(raw.code)) return null;
    const binding = { code: raw.code, ...normalizedModifiers(raw) };
    // 单独 Shift 会与普通大写输入冲突；没有主修饰键的组合不作为会话菜单快捷键。
    if (!binding.ctrl && !binding.meta && !binding.alt) return null;
    return binding;
  }

  function cloneBinding(binding) {
    return binding ? { ...binding } : null;
  }

  function defaultBindings(isMac) {
    const primary = isMac ? { meta: true } : { ctrl: true };
    return {
      copy: normalizeBinding({ code: "KeyC", ...primary, shift: true }),
      paste: normalizeBinding({ code: "KeyV", ...primary, shift: true }),
      cut: normalizeBinding({ code: "KeyX", ...primary, shift: true }),
      "select-all": normalizeBinding({ code: "KeyA", ...primary, shift: true }),
      search: normalizeBinding({ code: "KeyF", ...primary }),
    };
  }

  function bindingSignature(binding) {
    if (!binding) return "disabled";
    return [binding.ctrl ? "C" : "", binding.meta ? "M" : "", binding.alt ? "A" : "", binding.shift ? "S" : "", binding.code].join("|");
  }

  /** 持久化的是覆盖项：未出现的动作继续跟随平台默认值，null 表示用户明确禁用。 */
  function normalizeOverrides(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out = {};
    for (const action of ACTIONS) {
      if (!Object.prototype.hasOwnProperty.call(raw, action)) continue;
      const value = raw[action];
      if (value === null) {
        out[action] = null;
        continue;
      }
      const binding = normalizeBinding(value);
      if (binding) out[action] = binding;
    }
    return out;
  }

  function resolveBindings(overrides, isMac) {
    const out = defaultBindings(isMac);
    const saved = normalizeOverrides(overrides);
    for (const action of ACTIONS) {
      if (Object.prototype.hasOwnProperty.call(saved, action)) out[action] = cloneBinding(saved[action]);
    }
    return out;
  }

  function resolveBindingsFromRaw(raw, isMac) {
    let overrides = raw;
    if (typeof raw === "string") {
      try {
        overrides = JSON.parse(raw);
      } catch {
        overrides = null;
      }
    }
    return resolveBindings(overrides, isMac);
  }

  function overridesFromBindings(bindings, isMac) {
    const defaults = defaultBindings(isMac);
    const out = {};
    for (const action of ACTIONS) {
      if (!Object.prototype.hasOwnProperty.call(bindings, action)) continue;
      const value = bindings[action];
      const binding = value === null ? null : normalizeBinding(value);
      if (value !== null && !binding) continue;
      if (bindingSignature(binding) !== bindingSignature(defaults[action])) out[action] = cloneBinding(binding);
    }
    return out;
  }

  function validateBindings(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, error: "快捷键设置格式不正确" };
    }
    const out = {};
    for (const action of ACTIONS) {
      if (!Object.prototype.hasOwnProperty.call(raw, action)) {
        return { ok: false, error: `缺少「${ACTION_META[action].label}」快捷键设置` };
      }
      const value = raw[action];
      if (value === null) {
        out[action] = null;
        continue;
      }
      const binding = normalizeBinding(value);
      if (!binding) return { ok: false, error: `「${ACTION_META[action].label}」快捷键无效` };
      out[action] = binding;
    }
    const conflict = findConflict(out);
    if (conflict) {
      return {
        ok: false,
        error: `「${ACTION_META[conflict.action].label}」与「${ACTION_META[conflict.conflictsWith].label}」不能使用同一个快捷键`,
      };
    }
    return { ok: true, bindings: out };
  }

  function findConflict(bindings) {
    const seen = new Map();
    for (const action of ACTIONS) {
      const binding = bindings[action];
      if (!binding) continue;
      const signature = bindingSignature(binding);
      const previous = seen.get(signature);
      if (previous) return { action, conflictsWith: previous };
      seen.set(signature, action);
    }
    return null;
  }

  function isPureModifierEvent(event) {
    return !!event && (MODIFIER_KEYS.has(event.key) || /^(Control|Meta|Alt|Shift)(Left|Right)$/.test(String(event.code || "")));
  }

  function bindingFromKeyboardEvent(event) {
    if (!event || event.isComposing) return null;
    try {
      if (typeof event.getModifierState === "function" && event.getModifierState("AltGraph")) return null;
    } catch {
      /* 测试事件或旧环境可能不提供 getModifierState */
    }
    return normalizeBinding({
      code: event.code,
      ctrl: event.ctrlKey,
      alt: event.altKey,
      shift: event.shiftKey,
      meta: event.metaKey,
    });
  }

  function matchesEvent(binding, event) {
    if (!binding || !event || event.isComposing) return false;
    try {
      if (typeof event.getModifierState === "function" && event.getModifierState("AltGraph")) return false;
    } catch {
      /* 测试事件或旧环境可能不提供 getModifierState */
    }
    return (
      event.code === binding.code &&
      !!event.ctrlKey === binding.ctrl &&
      !!event.altKey === binding.alt &&
      !!event.shiftKey === binding.shift &&
      !!event.metaKey === binding.meta
    );
  }

  function matchAction(bindings, event) {
    for (const action of ACTIONS) {
      if (matchesEvent(bindings[action], event)) return action;
    }
    return null;
  }

  function keyLabel(code) {
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    return KEY_LABELS[code] || code;
  }

  function formatShortcut(binding, isMac) {
    if (!binding) return "未设置";
    const key = keyLabel(binding.code);
    if (isMac) {
      return `${binding.ctrl ? "⌃" : ""}${binding.alt ? "⌥" : ""}${binding.shift ? "⇧" : ""}${binding.meta ? "⌘" : ""}${key}`;
    }
    const parts = [];
    if (binding.ctrl) parts.push("Ctrl");
    if (binding.meta) parts.push("Meta");
    if (binding.alt) parts.push("Alt");
    if (binding.shift) parts.push("Shift");
    parts.push(key);
    return parts.join("+");
  }

  function ariaKeyShortcuts(binding) {
    if (!binding) return "";
    const parts = [];
    if (binding.ctrl) parts.push("Control");
    if (binding.meta) parts.push("Meta");
    if (binding.alt) parts.push("Alt");
    if (binding.shift) parts.push("Shift");
    parts.push(keyLabel(binding.code));
    return parts.join("+");
  }

  function sameBindings(left, right) {
    for (const action of ACTIONS) {
      if (bindingSignature(left[action]) !== bindingSignature(right[action])) return false;
    }
    return true;
  }

  /**
   * 生成一套可复用的快捷键设置区。调用方只需实现 onChange(nextBindings)，
   * 返回 { ok, bindings?, error?, warning? }；Web 设置与桌面设置窗口各自接入自己的持久化通道。
   */
  function mountShortcutEditor(options) {
    const container = options && options.container;
    if (!container) throw new Error("缺少快捷键设置容器");
    const isMac = !!options.isMac;
    let current = resolveBindings(options.bindings || {}, isMac);
    let busy = false;

    const section = document.createElement("section");
    section.className = "settings-group shortcut-settings";
    section.dataset.settingsShortcuts = "true";

    const head = document.createElement("div");
    head.className = "shortcut-settings-head";
    const heading = document.createElement("div");
    const title = document.createElement("h3");
    title.className = "settings-group-title";
    title.textContent = "会话右键菜单快捷键";
    const description = document.createElement("p");
    description.className = "settings-group-desc";
    description.textContent = "点击快捷键框后直接按新组合键；Backspace 或 Delete 禁用，Esc 取消。修改保存在当前设备，并立即反映到会话右键菜单。";
    heading.append(title, description);
    const resetAll = document.createElement("button");
    resetAll.type = "button";
    resetAll.className = "shortcut-reset shortcut-reset-all";
    resetAll.textContent = "全部恢复默认";
    head.append(heading, resetAll);

    const list = document.createElement("div");
    list.className = "setting-list shortcut-list";
    const status = document.createElement("div");
    status.className = "shortcut-status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    status.textContent = "点击快捷键框后按组合键；支持 Ctrl、Alt、Shift 与 Cmd。";
    section.append(head, list, status);
    container.replaceChildren(section);

    const rows = new Map();

    function setStatus(text, state) {
      status.textContent = text;
      if (state) status.dataset.state = state;
      else delete status.dataset.state;
    }

    function refresh() {
      const defaults = defaultBindings(isMac);
      for (const action of ACTIONS) {
        const row = rows.get(action);
        if (!row) continue;
        const binding = current[action];
        if (document.activeElement !== row.input || !row.input.classList.contains("is-recording")) {
          row.input.value = formatShortcut(binding, isMac);
        }
        row.input.setAttribute("aria-label", `设置「${ACTION_META[action].label}」快捷键，当前为 ${formatShortcut(binding, isMac)}`);
        row.input.disabled = busy;
        row.reset.disabled = busy || bindingSignature(binding) === bindingSignature(defaults[action]);
      }
      resetAll.disabled = busy || sameBindings(current, defaults);
    }

    async function commit(next, input) {
      if (busy) return;
      const conflict = findConflict(next);
      if (conflict) {
        setStatus(`「${ACTION_META[conflict.action].label}」与「${ACTION_META[conflict.conflictsWith].label}」不能使用同一个快捷键。`, "error");
        return;
      }
      busy = true;
      refresh();
      setStatus("正在保存…", "saving");
      try {
        const result = await options.onChange(next);
        if (!result || !result.ok) {
          setStatus((result && result.error) || "保存快捷键失败", "error");
          return;
        }
        current = resolveBindings(overridesFromBindings(result.bindings || next, isMac), isMac);
        setStatus(result.warning || "已保存并立即生效。", result.warning ? "warning" : "ok");
        if (input) input.blur();
      } catch (err) {
        setStatus(`保存快捷键失败：${(err && err.message) || err}`, "error");
      } finally {
        busy = false;
        refresh();
      }
    }

    for (const action of ACTIONS) {
      const meta = ACTION_META[action];
      const row = document.createElement("div");
      row.className = "setting-row shortcut-row";
      row.dataset.shortcutAction = action;
      const info = document.createElement("div");
      info.className = "setting-info";
      const label = document.createElement("label");
      label.className = "setting-label";
      const inputId = `shortcut-${action}`;
      label.htmlFor = inputId;
      label.textContent = meta.label;
      const desc = document.createElement("div");
      desc.className = "setting-desc";
      desc.textContent = meta.description;
      info.append(label, desc);

      const controls = document.createElement("div");
      controls.className = "shortcut-controls";
      const input = document.createElement("input");
      input.type = "text";
      input.id = inputId;
      input.readOnly = true;
      input.className = "setting-control shortcut-input";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.dataset.action = action;
      const reset = document.createElement("button");
      reset.type = "button";
      reset.className = "shortcut-reset";
      reset.textContent = "恢复默认";
      reset.title = `恢复「${meta.label}」的默认快捷键`;
      controls.append(input, reset);
      row.append(info, controls);
      list.appendChild(row);
      rows.set(action, { input, reset });

      input.addEventListener("focus", () => {
        if (busy) return;
        input.classList.add("is-recording");
        input.value = "请按新组合键…";
        setStatus(`正在设置「${meta.label}」：按组合键，Esc 取消，Backspace 或 Delete 禁用。`, "recording");
      });
      input.addEventListener("blur", () => {
        input.classList.remove("is-recording");
        input.value = formatShortcut(current[action], isMac);
      });
      input.addEventListener("keydown", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (busy) return;
        if (event.key === "Escape") {
          input.blur();
          setStatus("已取消修改。", "");
          return;
        }
        if (event.key === "Backspace" || event.key === "Delete") {
          const next = { ...current, [action]: null };
          void commit(next, input);
          return;
        }
        if (isPureModifierEvent(event)) {
          input.value = "请继续按主键…";
          return;
        }
        const binding = bindingFromKeyboardEvent(event);
        if (!binding) {
          setStatus("快捷键必须包含 Ctrl、Alt 或 Cmd，并搭配字母、数字、F1–F12 或受支持的标点。", "error");
          return;
        }
        const next = { ...current, [action]: binding };
        void commit(next, input);
      });
      reset.addEventListener("click", () => {
        if (busy) return;
        const next = { ...current, [action]: cloneBinding(defaultBindings(isMac)[action]) };
        void commit(next);
      });
    }

    resetAll.addEventListener("click", () => {
      if (busy) return;
      void commit(defaultBindings(isMac));
    });

    refresh();
    return {
      setBindings(bindings) {
        current = resolveBindings(overridesFromBindings(bindings || {}, isMac), isMac);
        refresh();
      },
      getBindings() {
        return resolveBindings(overridesFromBindings(current, isMac), isMac);
      },
    };
  }

  return Object.freeze({
    ACTIONS,
    ACTION_META,
    normalizeBinding,
    normalizeOverrides,
    resolveBindings,
    resolveBindingsFromRaw,
    overridesFromBindings,
    validateBindings,
    defaultBindings,
    findConflict,
    bindingFromKeyboardEvent,
    isPureModifierEvent,
    matchAction,
    formatShortcut,
    ariaKeyShortcuts,
    mountShortcutEditor,
  });
});
