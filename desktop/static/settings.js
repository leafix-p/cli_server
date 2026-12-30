(() => {
  "use strict";
  const api = window.cliServerPreferences;
  const shortcutsCore = window.CliServerSessionShortcuts;
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const theme = params.get("theme") === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  $("settingsVersion").textContent = `v${params.get("version") || ""}`;

  const WORKDIR_HINT_LOCAL = "修改只影响之后新开的终端，不会移动已有终端的当前目录，也不会移动已有文件。留空保存可恢复默认目录。目录不存在时会自动创建。";
  const WORKDIR_HINT_REMOTE = "当前连接远程服务：请输入运行该服务的机器上的可写绝对路径，并点「保存并应用」在该服务上生效。不会移动已有终端的当前目录；留空保存恢复该服务的默认目录。";
  const GROUP_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="m7.5 9.5 3 2.5-3 2.5M13 14.5h3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  const notice = $("notice");
  const workdirInput = $("workdirInput");
  const workdirHint = $("workdirHint");
  const workdirEffective = $("workdirEffective");
  const workdirUnavailable = $("workdirUnavailable");
  const chooseWorkdirBtn = $("chooseWorkdirBtn");
  const resetWorkdirBtn = $("resetWorkdirBtn");
  const opacityRange = $("opacityRange");
  const opacityValue = $("opacityValue");
  const engineGroups = $("engineGroups");
  const saveState = $("saveState");
  const saveBtn = $("saveBtn");
  const cancelBtn = $("cancelBtn");
  const themeSwitch = $("themeSwitch");
  const themeValue = $("themeSwitchValue");
  const uiFontInput = $("uiFontInput");
  const termFontInput = $("termFontInput");
  const UI_FONT_FALLBACK =
    '"Inter", "Segoe UI Variable Text", "Segoe UI", ui-sans-serif, system-ui, -apple-system, "PingFang SC", "Microsoft YaHei UI", sans-serif';
  const GENERIC_FONT_FAMILIES = new Set([
    "serif",
    "sans-serif",
    "monospace",
    "cursive",
    "fantasy",
    "system-ui",
    "ui-serif",
    "ui-sans-serif",
    "ui-monospace",
    "ui-rounded",
    "emoji",
    "math",
    "fangsong",
  ]);
  let fonts = { ui: "", term: "" };
  let shortcutEditor = null;

  function normalizeFontInput(value) {
    if (typeof value !== "string") return "";
    return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120).trim();
  }

  function buildFontStack(value, fallback) {
    const normalized = normalizeFontInput(value);
    if (!normalized) return "";
    const parts = normalized
      .split(",")
      .map((part) => {
        let name = part.trim();
        if (!name) return "";
        if (/^".*"$/.test(name) || /^'.*'$/.test(name)) name = name.slice(1, -1).trim();
        if (!name) return "";
        if (GENERIC_FONT_FAMILIES.has(name.toLowerCase())) return name;
        return `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      })
      .filter(Boolean);
    return parts.length ? `${parts.join(", ")}, ${fallback}` : "";
  }

  function applyUiFont(value) {
    const stack = buildFontStack(value, UI_FONT_FALLBACK);
    if (stack) document.documentElement.style.setProperty("--font", stack);
    else document.documentElement.style.removeProperty("--font");
  }

  function syncFontInputs() {
    if (uiFontInput && document.activeElement !== uiFontInput) uiFontInput.value = fonts.ui;
    if (termFontInput && document.activeElement !== termFontInput) termFontInput.value = fonts.term;
  }

  let model = null;
  let busy = false;
  let dirty = false;
  /** 服务端驱动的设置控件记录：{ item, control, initial, editable } */
  let records = [];

  function setSaveState(text, state = "") {
    saveState.textContent = text;
    if (state) saveState.dataset.state = state;
    else delete saveState.dataset.state;
  }

  function clearError() {
    notice.hidden = true;
    notice.textContent = "";
  }

  function showError(text) {
    notice.textContent = text;
    notice.hidden = false;
  }

  function renderThemeSwitch() {
    const light = document.documentElement.dataset.theme === "light";
    if (themeSwitch) themeSwitch.setAttribute("aria-checked", String(light));
    if (themeValue) themeValue.textContent = light ? "亮色" : "暗色";
  }

  async function toggleTheme() {
    if (!api) return;
    const previous = document.documentElement.dataset.theme === "light" ? "light" : "dark";
    const next = previous === "dark" ? "light" : "dark";
    if (typeof api.setTheme !== "function") {
      showError("当前环境不支持在设置窗口切换主题");
      return;
    }
    document.documentElement.dataset.theme = next;
    renderThemeSwitch();
    try {
      const result = await api.setTheme(next);
      if (!result || !result.ok) {
        document.documentElement.dataset.theme = previous;
        renderThemeSwitch();
        showError((result && result.error) || "切换主题失败");
        return;
      }
      clearError();
    } catch (err) {
      document.documentElement.dataset.theme = previous;
      renderThemeSwitch();
      showError(`切换主题失败：${(err && err.message) || err}`);
    }
  }
  themeSwitch?.addEventListener("click", () => void toggleTheme());
  renderThemeSwitch();

  async function saveFonts(next) {
    if (!api || typeof api.setFonts !== "function") {
      showError("当前环境不支持在设置窗口修改字体");
      return false;
    }
    try {
      const result = await api.setFonts(next);
      if (!result || !result.ok) {
        showError((result && result.error) || "保存字体设置失败");
        return false;
      }
      const saved = result.fonts || next;
      fonts = { ui: normalizeFontInput(saved.ui), term: normalizeFontInput(saved.term) };
      syncFontInputs();
      clearError();
      return true;
    } catch (err) {
      showError(`保存字体设置失败：${(err && err.message) || err}`);
      return false;
    }
  }

  async function commitFontInput(kind) {
    const input = kind === "ui" ? uiFontInput : termFontInput;
    if (!input) return;
    const normalized = normalizeFontInput(input.value);
    if (normalized === fonts[kind]) {
      input.value = normalized;
      return;
    }
    const previous = { ui: fonts.ui, term: fonts.term };
    const next = { ui: fonts.ui, term: fonts.term };
    next[kind] = normalized;
    input.value = normalized;
    if (kind === "ui") applyUiFont(normalized);
    const ok = await saveFonts(next);
    if (!ok) {
      fonts = previous;
      input.value = previous[kind];
      if (kind === "ui") applyUiFont(previous.ui);
    }
  }

  function renderSessionShortcuts(bindings) {
    const host = $("sessionShortcutsHost");
    if (!host) return;
    if (!shortcutsCore) {
      showError("快捷键设置组件未加载，请重新打开设置窗口");
      return;
    }
    if (!shortcutEditor) {
      shortcutEditor = shortcutsCore.mountShortcutEditor({
        container: host,
        isMac: /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent),
        bindings: bindings || {},
        onChange: async (next) => {
          if (!api || typeof api.setSessionMenuShortcuts !== "function") {
            return { ok: false, error: "当前环境不支持在设置窗口修改快捷键" };
          }
          return api.setSessionMenuShortcuts(next);
        },
      });
    } else {
      shortcutEditor.setBindings(bindings || {});
    }
  }

  for (const [kind, input] of [
    ["ui", uiFontInput],
    ["term", termFontInput],
  ]) {
    if (!input) continue;
    input.addEventListener("change", () => void commitFontInput(kind));
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        input.blur();
      }
    });
  }

  const aboutOpenUsageBtn = $("aboutOpenUsageBtn");
  aboutOpenUsageBtn?.addEventListener("click", () => {
    if (!api || typeof api.openUsage !== "function") {
      showError("当前环境不支持打开用法文档");
      return;
    }
    void api.openUsage().catch((err) => showError(`无法打开用法文档：${(err && err.message) || err}`));
  });

  function renderAbout() {
    const about = (model && model.about) || {};
    const version = (model && model.version) || params.get("version") || "";
    const versionEl = $("aboutVersion");
    if (versionEl) versionEl.textContent = `v${version}`;
    const setFact = (id, value) => {
      const el = $(id);
      if (el) el.textContent = value || "—";
    };
    setFact("aboutRuntimeEnv", about.runtime);
    setFact("aboutConnection", about.connection);
    setFact("aboutEngine", about.engine);
    setFact("aboutDataDir", about.dataDir);
    setFact("aboutCloseAction", about.closeAction);
    const opacityEl = $("aboutOpacity");
    if (opacityEl) opacityEl.textContent = model ? `${model.opacity.value}%` : about.opacity || "—";
  }

  function syncControls() {
    const has = !!model;
    const workdirEditable = has && model.workdir.editable && !busy;
    workdirInput.disabled = !workdirEditable;
    chooseWorkdirBtn.hidden = !model || !model.workdir.editable || !model.workdir.browsable;
    chooseWorkdirBtn.disabled = !workdirEditable || !model.workdir.browsable;
    resetWorkdirBtn.disabled = !workdirEditable;
    for (const rec of records) rec.control.disabled = busy || !rec.editable;
    opacityRange.disabled = !has || busy;
    saveBtn.disabled = !has || busy || !dirty;
    cancelBtn.disabled = busy || !api;
  }

  function renderOpacityLabel() {
    opacityValue.textContent = `${opacityRange.value}%`;
  }

  function renderWorkdir() {
    const view = model.workdir;
    workdirInput.value = view.value;
    workdirUnavailable.textContent = "";
    if (view.editable) {
      workdirUnavailable.hidden = true;
      workdirEffective.hidden = !view.effective;
      workdirEffective.textContent = view.effective ? `当前生效目录：${view.effective}` : "";
      workdirHint.textContent = view.browsable ? WORKDIR_HINT_LOCAL : WORKDIR_HINT_REMOTE;
    } else {
      workdirEffective.hidden = true;
      workdirHint.textContent = WORKDIR_HINT_LOCAL;
      workdirUnavailable.hidden = false;
      workdirUnavailable.textContent = `暂时不能修改服务设置：${view.reason || "当前连接尚未就绪"}`;
    }
  }

  function readRecord(rec) {
    if (rec.item.type === "number") {
      const raw = rec.control.value.trim();
      if (raw === "") return null;
      return Number(raw);
    }
    if (rec.item.type === "toggle") return rec.control.checked;
    return rec.control.value;
  }

  function computeDirty() {
    if (!model) return false;
    if (Number(opacityRange.value) !== model.opacity.value) return true;
    if (model.workdir.editable && workdirInput.value.trim() !== String(model.workdir.value).trim()) return true;
    for (const rec of records) {
      if (!rec.editable) continue;
      const next = readRecord(rec);
      if (rec.item.type === "number") {
        if (next === null || !Number.isFinite(next) || next !== rec.initial) return true;
      } else if (next !== rec.initial) {
        return true;
      }
    }
    return false;
  }

  function onEdited(message = "") {
    if (busy || !model) return;
    clearError();
    dirty = computeDirty();
    setSaveState(dirty ? message || "有未保存的更改" : "");
    syncControls();
  }

  function buildEngineGroups() {
    engineGroups.replaceChildren();
    records = [];
    const canEdit = model.connection ? model.connection.canEdit : false;
    let groupIndex = 0;
    for (const group of model.groups || []) {
      if (!group || typeof group !== "object" || !Array.isArray(group.items)) continue;
      // 默认临时工作目录已有上方专用卡片（输入 + 文件夹选择 + 恢复默认），其余系统设置全部在这里渲染。
      const items = group.items.filter((item) => item && typeof item.key === "string" && item.key !== "workspace.defaultDir");
      if (items.length === 0) continue;

      const section = document.createElement("section");
      section.className = "pref-card card engine-card";
      const titleId = `engineGroupTitle${groupIndex}`;
      section.setAttribute("aria-labelledby", titleId);

      const head = document.createElement("div");
      head.className = "pref-head";
      const icon = document.createElement("div");
      icon.className = "pref-icon";
      icon.innerHTML = GROUP_ICON;
      const heading = document.createElement("div");
      heading.className = "pref-heading";
      const title = document.createElement("h2");
      title.id = titleId;
      title.textContent = String(group.title || "终端与读写");
      heading.append(title);
      if (group.description) {
        const desc = document.createElement("p");
        desc.textContent = String(group.description);
        heading.append(desc);
      }
      head.append(icon, heading);
      if (!canEdit) {
        const tag = document.createElement("span");
        tag.className = "readonly-tag";
        const actualReadOnly = !model.roleError && model.workdir && model.workdir.reason === "当前会话为只读角色，不能修改服务设置";
        tag.textContent = actualReadOnly ? "只读" : "不可用";
        head.append(tag);
      }
      section.append(head);

      const fields = document.createElement("div");
      fields.className = "engine-fields";
      for (const item of items) {
        const controlId = `setting-${item.key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
        const descId = `${controlId}-desc`;
        const row = document.createElement("div");
        row.className = "engine-field";
        row.dataset.key = item.key;

        const text = document.createElement("div");
        text.className = "engine-field-text";
        const label = document.createElement("label");
        label.className = "engine-field-label";
        label.htmlFor = controlId;
        label.textContent = String(item.label || item.key);
        text.append(label);
        if (item.description) {
          const desc = document.createElement("p");
          desc.className = "engine-field-desc";
          desc.id = descId;
          desc.textContent = String(item.description);
          text.append(desc);
        }

        const holder = document.createElement("div");
        holder.className = "engine-field-control";
        let control;
        if (item.type === "select") {
          control = document.createElement("select");
          control.className = "setting-select";
          for (const option of Array.isArray(item.options) ? item.options : []) {
            const el = document.createElement("option");
            el.value = String(option.value);
            el.textContent = String(option.label ?? option.value);
            if (option.description) el.title = String(option.description);
            control.append(el);
          }
          control.value = String(item.value);
        } else if (item.type === "number") {
          const wrap = document.createElement("div");
          wrap.className = "setting-number";
          control = document.createElement("input");
          control.type = "number";
          control.inputMode = "numeric";
          control.className = "setting-number-input";
          if (item.min !== undefined) control.min = String(item.min);
          if (item.max !== undefined) control.max = String(item.max);
          if (item.step !== undefined) control.step = String(item.step);
          control.value = String(item.value);
          wrap.append(control);
          if (item.unit) {
            const unit = document.createElement("span");
            unit.className = "setting-unit";
            unit.textContent = String(item.unit);
            wrap.append(unit);
          }
          holder.append(wrap);
        } else if (item.type === "toggle") {
          const wrap = document.createElement("div");
          wrap.className = "setting-number";
          control = document.createElement("input");
          control.type = "checkbox";
          control.className = "setting-toggle";
          control.checked = Boolean(item.value);
          wrap.append(control);
          holder.append(wrap);
        } else {
          control = document.createElement("input");
          control.type = "text";
          control.className = "setting-text";
          control.autocomplete = "off";
          control.spellcheck = false;
          if (item.placeholder) control.placeholder = String(item.placeholder);
          control.value = String(item.value);
        }
        control.id = controlId;
        if (item.description) control.setAttribute("aria-describedby", descId);
        const editable = canEdit && model.connection !== null;
        control.disabled = busy || !editable;
        control.addEventListener(item.type === "select" || item.type === "toggle" ? "change" : "input", () => onEdited());
        if (holder.childElementCount === 0) holder.append(control);
        records.push({ item, control, initial: item.value, editable });
        row.append(text, holder);
        fields.append(row);
      }
      section.append(fields);
      engineGroups.append(section);
      groupIndex += 1;
    }
    syncEngineNav();
  }

  function renderModel() {
    renderWorkdir();
    opacityRange.min = String(model.opacity.min);
    opacityRange.max = String(model.opacity.max);
    opacityRange.step = "1";
    opacityRange.value = String(model.opacity.value);
    $("opacityMin").textContent = `${model.opacity.min}%`;
    $("opacityMax").textContent = `${model.opacity.max}%`;
    $("opacityDefault").textContent = `${model.opacity.default}%`;
    $("opacityRangeText").textContent = `${model.opacity.min}%–${model.opacity.max}%`;
    renderOpacityLabel();
    buildEngineGroups();
    renderAbout();
    syncControls();
  }

  function collectPayload() {
    const payload = { opacity: Number(opacityRange.value), values: {}, targetKey: model.targetKey ?? null };
    if (!Number.isInteger(payload.opacity) || payload.opacity < model.opacity.min || payload.opacity > model.opacity.max) {
      throw new Error(`窗口透明度必须是 ${model.opacity.min}–${model.opacity.max} 之间的整数百分比`);
    }
    if (model.workdir.editable) {
      const next = workdirInput.value.trim();
      if (next !== model.workdir.value) payload.values["workspace.defaultDir"] = next;
    }
    for (const rec of records) {
      if (!rec.editable) continue;
      const { item, control } = rec;
      if (item.type === "number") {
        const raw = control.value.trim();
        if (raw === "") throw new Error(`${item.label}不能为空`);
        const value = Number(raw);
        if (!Number.isFinite(value) || !Number.isInteger(value)) throw new Error(`${item.label}必须是整数`);
        if ((item.min !== undefined && value < item.min) || (item.max !== undefined && value > item.max)) {
          throw new Error(`${item.label}必须在 ${item.min}–${item.max} 之间`);
        }
        if (value !== rec.initial) payload.values[item.key] = value;
      } else if (item.type === "toggle") {
        if (control.checked !== rec.initial) payload.values[item.key] = control.checked;
      } else if (control.value !== rec.initial) {
        payload.values[item.key] = control.value;
      }
    }
    return payload;
  }

  async function save() {
    if (busy || !model || !dirty) return;
    let payload;
    try {
      payload = collectPayload();
    } catch (err) {
      setSaveState("保存失败", "err");
      showError(String((err && err.message) || err));
      return;
    }
    busy = true;
    clearError();
    syncControls();
    setSaveState("正在保存…", "saving");
    try {
      const result = await api.save(payload);
      if (!result || !result.ok) {
        busy = false;
        setSaveState("保存失败", "err");
        showError((result && result.error) || "保存设置失败");
        syncControls();
        return;
      }
      busy = false;
      dirty = false;
      if (result.settings) {
        model = result.settings;
        renderModel();
      } else if (result.opacityOnly) {
        // 只修改透明度时不再重新 GET 服务端设置，直接更新本地模型。
        model.opacity.value = Number(result.opacity);
        opacityRange.value = String(model.opacity.value);
        renderOpacityLabel();
        renderAbout();
        syncControls();
      } else {
        renderModel();
      }
      setSaveState("已保存并立即生效", "ok");
    } catch (err) {
      busy = false;
      setSaveState("保存失败", "err");
      showError(String((err && err.message) || err || "保存设置失败"));
      syncControls();
    }
  }

  async function chooseWorkdir() {
    if (busy || !model || !model.workdir.editable || !model.workdir.browsable) return;
    try {
      const result = await api.chooseWorkdir(workdirInput.value.trim());
      if (!result || result.canceled || !result.path) return;
      workdirInput.value = result.path;
      onEdited("目录已更改，点击保存后对新终端生效");
    } catch (err) {
      showError(`无法打开文件夹选择器：${(err && err.message) || err}`);
    }
  }

  opacityRange.addEventListener("input", () => {
    renderOpacityLabel();
    const value = Number(opacityRange.value);
    if (api && typeof api.previewOpacity === "function" && Number.isInteger(value)) {
      void api.previewOpacity(value).catch(() => {});
    }
    onEdited();
  });
  workdirInput.addEventListener("input", () => onEdited());
  workdirInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && dirty && !busy) {
      event.preventDefault();
      void save();
    }
  });
  chooseWorkdirBtn.addEventListener("click", () => void chooseWorkdir());
  resetWorkdirBtn.addEventListener("click", () => {
    if (busy || !model || !model.workdir.editable) return;
    workdirInput.value = "";
    onEdited();
    if (dirty) setSaveState("已清空自定义目录；留空保存将恢复默认临时工作目录");
    workdirInput.focus();
  });
  saveBtn.addEventListener("click", () => void save());
  cancelBtn.addEventListener("click", () => {
    if (api) void api.close();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !busy && api) {
      event.preventDefault();
      void api.close();
    }
  });

  async function init() {
    if (!api) {
      model = null;
      showError("设置桥接不可用：请从 CLI Server 打开此窗口");
      setSaveState("读取失败", "err");
      syncControls();
      return;
    }
    try {
      // 加载期间允许取消/Esc 关闭设置窗口，其余控件保持禁用。
      syncControls();
      model = await api.get();
      dirty = false;
      if (model && (model.theme === "light" || model.theme === "dark")) {
        document.documentElement.dataset.theme = model.theme;
        renderThemeSwitch();
      }
      fonts = {
        ui: normalizeFontInput(model && model.fonts && model.fonts.ui),
        term: normalizeFontInput(model && model.fonts && model.fonts.term),
      };
      if (uiFontInput) uiFontInput.value = fonts.ui;
      if (termFontInput) termFontInput.value = fonts.term;
      applyUiFont(fonts.ui);
      renderSessionShortcuts(model && model.shortcuts && model.shortcuts.bindings);
      renderModel();
      document.querySelector(".settings-main")?.focus({ preventScroll: true });
      setSaveState("");
      if (params.get("section") === "about") {
        window.requestAnimationFrame(() => scrollToSettingsSection("section-about"));
      }
    } catch (err) {
      model = null;
      showError(`读取设置失败：${(err && err.message) || err}`);
      setSaveState("读取失败", "err");
      syncControls();
    }
  }
  /* ---------------------------------------------------------------- 左侧导航侧栏 */

  const NAV_OFFSET = 8;
  const navButtons = Array.from(document.querySelectorAll("[data-settings-target]"));
  const contentPane = document.querySelector(".content");
  let navClickLock = 0;

  function setActiveNav(targetId) {
    for (const button of navButtons) {
      const active = button.dataset.settingsTarget === targetId;
      button.classList.toggle("active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
  }

  function syncNavToScroll() {
    if (!contentPane || Date.now() < navClickLock) return;
    const paneTop = contentPane.getBoundingClientRect().top;
    const visible = navButtons.filter((button) => !button.hidden);
    if (
      visible.length > 0 &&
      contentPane.scrollHeight > contentPane.clientHeight + 4 &&
      contentPane.scrollTop + contentPane.clientHeight >= contentPane.scrollHeight - 4
    ) {
      const last = visible[visible.length - 1];
      if (last?.dataset.settingsTarget) setActiveNav(last.dataset.settingsTarget);
      return;
    }
    let current = "";
    for (const button of visible) {
      const target = document.getElementById(button.dataset.settingsTarget || "");
      if (!target || target.hidden) continue;
      if (target.getBoundingClientRect().top - paneTop <= 56) current = button.dataset.settingsTarget || "";
      else if (!current) {
        current = button.dataset.settingsTarget || "";
        break;
      }
    }
    if (current) setActiveNav(current);
  }

  function scrollToSettingsSection(targetId) {
    if (!contentPane) return;
    const target = document.getElementById(targetId);
    if (!target || target.hidden) return;
    setActiveNav(targetId);
    navClickLock = Date.now() + 620;
    const delta = target.getBoundingClientRect().top - contentPane.getBoundingClientRect().top;
    const top = Math.max(0, contentPane.scrollTop + delta - NAV_OFFSET);
    if (typeof contentPane.scrollTo === "function") contentPane.scrollTo({ top, behavior: "smooth" });
    else contentPane.scrollTop = top;
    window.setTimeout(() => {
      navClickLock = 0;
    }, 640);
  }

  function syncEngineNav() {
    const hasEngine = engineGroups.childElementCount > 0;
    const section = document.getElementById("section-engine");
    const button = navButtons.find((item) => item.dataset.settingsTarget === "section-engine");
    if (section) section.hidden = !hasEngine;
    if (button) button.hidden = !hasEngine;
    if (!hasEngine) syncNavToScroll();
  }

  function initSettingsNav() {
    for (const button of navButtons) {
      button.addEventListener("click", () => {
        const targetId = button.dataset.settingsTarget;
        if (targetId) scrollToSettingsSection(targetId);
      });
    }
    if (contentPane) {
      let ticking = false;
      contentPane.addEventListener(
        "scroll",
        () => {
          if (ticking) return;
          ticking = true;
          window.requestAnimationFrame(() => {
            ticking = false;
            syncNavToScroll();
          });
        },
        { passive: true },
      );
    }
    setActiveNav(navButtons.find((button) => !button.hidden)?.dataset.settingsTarget || "section-workdir");
    syncEngineNav();
    syncNavToScroll();
  }

  initSettingsNav();
  if (api && typeof api.onShowSection === "function") {
    api.onShowSection((section) => {
      if (section === "about") scrollToSettingsSection("section-about");
    });
  }
  void init();
})();
