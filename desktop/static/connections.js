(() => {
  "use strict";
  const core = window.CliServerConnectionsCore;
  const api = window.cliServerConnections;
  const $ = (id) => document.getElementById(id);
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

  function normalizeFontInput(value) {
    if (typeof value !== "string") return "";
    return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120).trim();
  }

  function fontFamilyStack(value, fallback) {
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
    const stack = fontFamilyStack(value, UI_FONT_FALLBACK);
    if (stack) document.documentElement.style.setProperty("--font", stack);
    else document.documentElement.style.removeProperty("--font");
  }

  const params = new URLSearchParams(location.search);
  applyUiFont(params.get("uiFont") || "");

  function showUnavailable() {
    const el = $("notice");
    el.className = "notice error";
    el.textContent = "连接管理窗口需要在 CLI Server 中使用。";
    el.hidden = false;
  }

  if (!core || !api) {
    showUnavailable();
    return;
  }

  if (typeof api.onFontsChanged === "function") {
    api.onFontsChanged((fonts) => {
      applyUiFont(fonts && typeof fonts.ui === "string" ? fonts.ui : "");
    });
  }

  const els = {
    notice: $("notice"),
    localCard: $("localCard"),
    profiles: $("profiles"),
    addBtn: $("addBtn"),
    form: $("profileForm"),
    formTitle: $("formTitle"),
    formSub: $("formSub"),
    nameInput: $("profileName"),
    urlInput: $("profileUrl"),
    tokenInput: $("profileToken"),
    tokenHint: $("tokenHint"),
    tokenToggle: $("tokenToggle"),
    formMsg: $("formMsg"),
    saveConnectBtn: $("saveConnectBtn"),
    saveOnlyBtn: $("saveOnlyBtn"),
    testBtn: $("testBtn"),
    cancelFormBtn: $("cancelFormBtn"),
  };
  if (Object.values(els).some((el) => !el)) {
    showUnavailable();
    return;
  }

  const controller = core.createConnectionsController({
    api,
    variant: "standalone",
    els,
    hooks: {
      onState(state) {
        document.documentElement.dataset.theme = state.theme === "light" ? "light" : "dark";
        if (state.version) $("versionText").textContent = `v${state.version}`;
      },
    },
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const result = controller.handleEscape();
    if (result === "ignored") return;
    event.preventDefault();
    if (result === "close") void api.close();
  });

  void controller.refreshOnOpen();
})();
