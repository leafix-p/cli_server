(() => {
  "use strict";
  const api = window.cliServerConnections;
  const $ = (id) => document.getElementById(id);

  let state = null;
  let formOpen = false;
  let editingId = null;
  let busy = null;
  let confirmDeleteId = null;
  let noticeTimer = null;
  let showToken = false;

  const REMOTE_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4.5" width="18" height="12" rx="2.2"/><path d="M8 20h8M12 16.5V20"/><path d="M8.2 10.5a4.6 4.6 0 0 1 7.6 0M10.2 12.4a2 2 0 0 1 3.6 0"/></svg>';
  const EMPTY_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.8 12h16.4M12 3.5c2.4 2.4 3.6 5.3 3.6 8.5s-1.2 6.1-3.6 8.5c-2.4-2.4-3.6-5.3-3.6-8.5S9.6 5.9 12 3.5Z"/></svg>';

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  }

  function errorMessage(err) {
    return err && err.message ? String(err.message) : String(err ?? "未知错误");
  }

  function setNotice(text, type) {
    clearTimeout(noticeTimer);
    const el = $("notice");
    if (!text) {
      el.hidden = true;
      el.textContent = "";
      return;
    }
    el.className = `notice${type === "error" ? " error" : ""}`;
    el.textContent = text;
    el.hidden = false;
    if (type !== "error") {
      noticeTimer = setTimeout(() => {
        if (el.textContent === text) el.hidden = true;
      }, 6500);
    }
  }

  function setFormMsg(text, type) {
    const el = $("formMsg");
    if (!text) {
      el.hidden = true;
      el.textContent = "";
      el.className = "form-msg";
      return;
    }
    el.className = `form-msg ${type === "ok" ? "ok" : "err"}`;
    el.textContent = text;
    el.hidden = false;
  }

  function clearInvalid() {
    for (const id of ["profileName", "profileUrl", "profileToken"]) $(id).removeAttribute("aria-invalid");
  }

  function applyTheme() {
    if (!state) return;
    document.documentElement.dataset.theme = state.theme === "light" ? "light" : "dark";
    if (state.version) $("versionText").textContent = `v${state.version}`;
  }

  function renderLocal() {
    const l = state.local;
    const active = !!l.active;
    let modePill;
    if (l.running) {
      modePill =
        l.mode === "reused"
          ? '<span class="pill neutral">复用已有服务</span>'
          : '<span class="pill ok"><span class="status-dot"></span>内嵌运行中</span>';
    } else {
      modePill = '<span class="pill muted">未启动</span>';
    }
    let desc;
    if (l.running && l.mode === "reused") {
      desc = `检测到本机已有 CLI Server 在运行，桌面端直接复用，不重复拉起。地址：<code>${esc(l.url)}</code>`;
    } else if (l.running) {
      desc = `由桌面端随应用启动${active ? "" : "（当前在后台运行）"} · <code>${esc(l.url)}</code> · ${l.allowLan ? "已允许局域网访问" : "仅本机回环访问"}`;
    } else {
      desc = "切换到本地引擎时自动启动，无需填写地址、端口或 token。";
    }
    const activating = busy === "activate:local";
    const action = active
      ? ""
      : `<div class="local-action"><button type="button" class="btn primary small${activating ? " busy" : ""}" data-activate="local" ${busy ? "disabled" : ""}><span class="spin" aria-hidden="true"></span>${activating ? "启动中…" : "连接此引擎"}</button></div>`;
    $("localCard").innerHTML = `
      <div class="card local-card${active ? " active" : ""}">
        <div class="local-main">
          <div class="card-icon local"><img src="../assets/icon.png" alt="" draggable="false" /></div>
          <div class="local-body">
            <div class="title-row">
              <h3>本地引擎</h3>
              ${active ? '<span class="pill accent">当前使用</span>' : ""}
              ${modePill}
            </div>
            <p class="local-desc">${desc}</p>
          </div>
          ${action}
        </div>
        <div class="lan-row">
          <div class="lan-text">
            <label class="lan-title" for="lanSwitch">允许局域网访问内嵌引擎</label>
            <p class="lan-desc">关闭时只监听 <strong>127.0.0.1</strong>。开启后监听 <strong>0.0.0.0</strong>，其他设备才能通过本机 IP 接入会话或 MCP；修改会重启由桌面端启动的引擎，内存中的会话将结束。</p>
          </div>
          <input type="checkbox" role="switch" class="switch" id="lanSwitch" aria-label="允许局域网访问内嵌引擎" ${l.allowLan ? "checked" : ""} ${busy ? "disabled" : ""} />
        </div>
      </div>`;
    const sw = $("lanSwitch");
    if (sw) sw.addEventListener("change", () => void onLanChange(sw.checked));
  }

  function renderProfiles() {
    const profiles = state.profiles || [];
    if (!profiles.length) {
      $("profiles").innerHTML = `
        <div class="empty">
          <div class="empty-icon">${EMPTY_ICON}</div>
          <strong>尚未添加远程服务</strong>
          <p>桌面端也可以显示另一台机器上运行的 CLI Server。添加后在这里一键切换；token 由系统安全存储加密，只保存在这台电脑上。</p>
        </div>`;
      return;
    }
    $("profiles").innerHTML = profiles
      .map((p) => {
        const active = p.active === true || p.id === state.activeProfileId;
        const confirming = confirmDeleteId === p.id;
        const activating = busy === `activate:${p.id}`;
        const deleting = busy === `delete:${p.id}`;
        let actions;
        if (confirming) {
          actions = `
            <span class="confirm-text">${active ? "删除当前连接并切回本地引擎？" : "确认删除这个连接？"}</span>
            <button type="button" class="btn danger small${deleting ? " busy" : ""}" data-action="confirm-delete" ${busy ? "disabled" : ""}><span class="spin" aria-hidden="true"></span>${deleting ? "删除中…" : "确认删除"}</button>
            <button type="button" class="btn ghost small" data-action="cancel-delete" ${busy ? "disabled" : ""}>取消</button>`;
        } else {
          actions = `
            ${active ? "" : `<button type="button" class="btn primary small${activating ? " busy" : ""}" data-action="activate" ${busy ? "disabled" : ""}><span class="spin" aria-hidden="true"></span>${activating ? "连接中…" : "连接"}</button>`}
            <button type="button" class="btn ghost small" data-action="edit" ${busy ? "disabled" : ""}>编辑</button>
            <button type="button" class="btn ghost small danger-ghost" data-action="delete" ${busy ? "disabled" : ""}>删除</button>`;
        }
        return `
          <article class="card profile-card${active ? " active" : ""}" data-id="${esc(p.id)}">
            <div class="profile-main">
              <div class="card-icon">${REMOTE_ICON}</div>
              <div class="profile-text">
                <div class="title-row">
                  <h3>${esc(p.name)}</h3>
                  ${active ? '<span class="pill accent">当前使用</span>' : ""}
                </div>
                <div class="profile-url">${esc(p.url)}</div>
              </div>
            </div>
            <div class="profile-actions">${actions}</div>
          </article>`;
      })
      .join("");
  }

  function renderFormChrome() {
    const form = $("profileForm");
    form.hidden = !formOpen;
    $("addBtn").disabled = busy !== null;
    if (!formOpen) return;
    const editing = !!editingId;
    $("formTitle").textContent = editing ? "编辑远程服务" : "添加远程服务";
    $("formSub").textContent = editing ? "修改地址或 token 后保存；token 留空表示沿用已保存的值" : "连接另一台机器上运行的 CLI Server";
    $("profileToken").placeholder = editing ? "留空表示沿用已保存的 token" : "粘贴远程服务的 token";
    $("profileToken").type = showToken ? "text" : "password";
    $("tokenToggle").textContent = showToken ? "隐藏" : "显示";
    $("tokenToggle").setAttribute("aria-pressed", showToken ? "true" : "false");
    const saving = busy === "save-connect" || busy === "save-only";
    const inputsDisabled = saving || busy === "activate:local" || (busy || "").startsWith("activate:");
    for (const id of ["profileName", "profileUrl", "profileToken"]) $(id).disabled = inputsDisabled;
    $("tokenToggle").disabled = inputsDisabled;

    const setBtn = (id, isBusy, label) => {
      const btn = $(id);
      btn.disabled = busy !== null;
      btn.classList.toggle("busy", isBusy);
      btn.innerHTML = `<span class="spin" aria-hidden="true"></span>${esc(label)}`;
    };
    setBtn("saveConnectBtn", busy === "save-connect", busy === "save-connect" ? "正在保存…" : "保存并连接");
    setBtn("saveOnlyBtn", busy === "save-only", busy === "save-only" ? "正在保存…" : "仅保存");
    setBtn("testBtn", busy === "test", busy === "test" ? "正在测试…" : "测试连接");
    $("cancelFormBtn").disabled = busy !== null;
  }

  function renderAll() {
    if (!state) return;
    renderLocal();
    renderProfiles();
    renderFormChrome();
  }

  async function refreshState(render) {
    const next = await api.getState();
    state = next;
    applyTheme();
    if (render !== false) renderAll();
  }

  function clearForm() {
    $("profileName").value = "";
    $("profileUrl").value = "";
    $("profileToken").value = "";
    showToken = false;
    clearInvalid();
    setFormMsg("");
  }

  function openForm(profile) {
    if (busy) return;
    formOpen = true;
    editingId = profile ? profile.id : null;
    confirmDeleteId = null;
    clearForm();
    if (profile) {
      $("profileName").value = profile.name;
      $("profileUrl").value = profile.url;
    }
    renderAll();
    const form = $("profileForm");
    if (typeof form.scrollIntoView === "function") form.scrollIntoView({ block: "nearest" });
    setTimeout(() => {
      const target = profile ? $("profileUrl") : $("profileName");
      if (target && !target.disabled) target.focus();
    }, 20);
  }

  function closeForm() {
    if (busy) return;
    formOpen = false;
    editingId = null;
    confirmDeleteId = null;
    clearForm();
    renderAll();
  }

  function collect() {
    return {
      ...(editingId ? { id: editingId } : {}),
      name: $("profileName").value.trim(),
      url: $("profileUrl").value.trim(),
      token: $("profileToken").value.trim(),
    };
  }

  function validate(data) {
    clearInvalid();
    const fail = (id, message) => {
      if (id) {
        const input = $(id);
        input.setAttribute("aria-invalid", "true");
        input.focus();
      }
      setFormMsg(message, "err");
      return false;
    };
    if (!data.name) return fail("profileName", "请填写连接名称");
    if (!data.url) return fail("profileUrl", "请填写服务地址，例如 http://192.168.1.10:8848");
    if (!editingId && !data.token) return fail("profileToken", "请填写访问 token");
    return true;
  }

  async function activateAndHandle(id) {
    if (busy) return false;
    busy = `activate:${id}`;
    confirmDeleteId = null;
    setNotice("");
    renderAll();
    try {
      const res = await api.activate(id);
      busy = null;
      if (res && res.ok) {
        setNotice("连接成功，正在切换主窗口…");
        return true;
      }
      // 主进程已把“当前连接”指向目标（即使它暂时不可达），刷新列表让「当前使用」与连接按钮保持真实。
      try {
        await refreshState(false);
      } catch {
        /* 保留旧列表，至少展示错误 */
      }
      renderAll();
      setNotice((res && res.error) || "切换失败，请查看主窗口中的提示", "error");
      return false;
    } catch (err) {
      busy = null;
      try {
        await refreshState(false);
      } catch {
        /* 保留旧列表，至少展示错误 */
      }
      renderAll();
      setNotice(`切换失败：${errorMessage(err)}`, "error");
      return false;
    }
  }

  async function saveProfile(connectAfter) {
    if (busy) return;
    const data = collect();
    if (!validate(data)) return;
    const wasEditingActive = !!editingId && (state.profiles || []).some((p) => p.id === editingId && (p.active === true || p.id === state.activeProfileId));
    const edited = !!editingId;
    busy = connectAfter ? "save-connect" : "save-only";
    setFormMsg("");
    renderAll();
    try {
      const res = await api.save(data);
      if (!res || !res.ok) {
        busy = null;
        renderAll();
        setFormMsg((res && res.error) || "保存失败", "err");
        return;
      }
      busy = null;
      await refreshState(false);
      formOpen = false;
      editingId = null;
      clearForm();
      renderAll();
      const saved = res.profile;
      if (connectAfter || wasEditingActive) {
        setNotice(`已保存「${saved.name}」，正在${connectAfter ? "连接" : "应用新设置"}…`);
        await activateAndHandle(saved.id);
      } else {
        setNotice(edited || !res.created ? `已更新远程服务「${saved.name}」` : `已保存远程服务「${saved.name}」`);
      }
    } catch (err) {
      busy = null;
      renderAll();
      setFormMsg(`保存失败：${errorMessage(err)}`, "err");
    }
  }

  async function testConnection() {
    if (busy) return;
    const data = collect();
    clearInvalid();
    if (!data.url) {
      $("profileUrl").setAttribute("aria-invalid", "true");
      $("profileUrl").focus();
      setFormMsg("请先填写服务地址，再测试连接", "err");
      return;
    }
    if (!editingId && !data.token) {
      $("profileToken").setAttribute("aria-invalid", "true");
      $("profileToken").focus();
      setFormMsg("请填写访问 token，再测试连接", "err");
      return;
    }
    busy = "test";
    setFormMsg("");
    renderAll();
    try {
      const res = await api.test(data);
      busy = null;
      renderAll();
      if (res && res.ok) {
        const roles = { operator: "operator（可读写删）", agent: "agent（可读写）", viewer: "viewer（只读）" };
        setFormMsg(`连接成功 · ${res.url} · 身份 ${roles[res.role] || res.role || "有效"}`, "ok");
      } else {
        setFormMsg((res && res.error) || "测试失败", "err");
      }
    } catch (err) {
      busy = null;
      renderAll();
      setFormMsg(`测试失败：${errorMessage(err)}`, "err");
    }
  }

  async function removeProfile(id) {
    if (busy) return;
    busy = `delete:${id}`;
    setNotice("");
    renderAll();
    try {
      const res = await api.remove(id);
      busy = null;
      confirmDeleteId = null;
      if (!res || !res.ok) {
        renderAll();
        setNotice((res && res.error) || "删除失败", "error");
        return;
      }
      await refreshState(false);
      if (formOpen && editingId === id) {
        formOpen = false;
        editingId = null;
        clearForm();
      }
      renderAll();
      setNotice(res.activeChanged ? "已删除当前连接，正在切回本地引擎…" : "已删除远程连接");
    } catch (err) {
      busy = null;
      renderAll();
      setNotice(`删除失败：${errorMessage(err)}`, "error");
    }
  }

  async function onLanChange(enabled) {
    if (busy) return;
    busy = "lan";
    setNotice(enabled ? "正在切换为允许局域网访问，并重启内嵌引擎…" : "正在恢复仅本机访问，并重启内嵌引擎…");
    renderAll();
    try {
      const res = await api.setLan(enabled);
      await refreshState(false);
      busy = null;
      renderAll();
      setNotice((res && (res.note || res.error)) || (res && res.ok ? "已更新" : "更新失败"), res && res.ok ? undefined : "error");
    } catch (err) {
      busy = null;
      try {
        await refreshState(false);
      } catch {
        /* 保留旧状态 */
      }
      renderAll();
      setNotice(`更新失败：${errorMessage(err)}`, "error");
    }
  }

  $("localCard").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-activate]");
    if (!btn || btn.disabled || busy) return;
    void activateAndHandle(btn.dataset.activate);
  });

  $("profiles").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-action]");
    if (!btn || btn.disabled || busy) return;
    const card = btn.closest("[data-id]");
    const id = card && card.dataset.id;
    if (!id) return;
    const profile = (state.profiles || []).find((p) => p.id === id);
    const action = btn.dataset.action;
    if (action === "activate") void activateAndHandle(id);
    else if (action === "edit" && profile) openForm(profile);
    else if (action === "delete") {
      confirmDeleteId = id;
      renderProfiles();
    } else if (action === "cancel-delete") {
      confirmDeleteId = null;
      renderProfiles();
    } else if (action === "confirm-delete") void removeProfile(id);
  });

  $("addBtn").addEventListener("click", () => openForm(null));
  $("cancelFormBtn").addEventListener("click", closeForm);
  $("profileForm").addEventListener("submit", (event) => {
    event.preventDefault();
    void saveProfile(true);
  });
  $("saveOnlyBtn").addEventListener("click", () => void saveProfile(false));
  $("testBtn").addEventListener("click", () => void testConnection());
  $("tokenToggle").addEventListener("click", () => {
    showToken = !showToken;
    $("profileToken").type = showToken ? "text" : "password";
    $("tokenToggle").textContent = showToken ? "隐藏" : "显示";
    $("tokenToggle").setAttribute("aria-pressed", showToken ? "true" : "false");
  });
  for (const id of ["profileName", "profileUrl", "profileToken"]) {
    $(id).addEventListener("input", () => {
      $(id).removeAttribute("aria-invalid");
      if (!$("formMsg").hidden) setFormMsg("");
    });
  }
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || busy) return;
    if (formOpen) {
      event.preventDefault();
      closeForm();
    } else if (api) {
      void api.close();
    }
  });

  (async () => {
    if (!api) {
      setNotice("连接管理窗口需要在 CLI Server 桌面端中使用。", "error");
      return;
    }
    try {
      await refreshState(true);
    } catch (err) {
      setNotice(`读取连接列表失败：${errorMessage(err)}`, "error");
    }
  })();
})();
