(() => {
  "use strict";
  const core = window.CliServerConnectionsCore;
  const api = window.cliServerConnections;
  const $ = (id) => document.getElementById(id);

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
