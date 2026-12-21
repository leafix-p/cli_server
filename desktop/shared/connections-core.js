/*
 * 连接管理（本机引擎 / 远程服务）共享控制器与模板。
 * 同时供 Web 应用内窗口（web/connections.ts 经 Vite 引入）与桌面独立窗口
 * （desktop/static/connections.html 直接通过 <script> 加载）使用。
 * 以经典脚本形式挂载到 globalThis.CliServerConnectionsCore，便于 file:// 页面直接加载。
 */
(function (root) {
  "use strict";

  const REMOTE_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4.5" width="18" height="12" rx="2.2"/><path d="M8 20h8M12 16.5V20"/><path d="M8.2 10.5a4.6 4.6 0 0 1 7.6 0M10.2 12.4a2 2 0 0 1 3.6 0"/></svg>';
  const EMPTY_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.8 12h16.4M12 3.5c2.4 2.4 3.6 5.3 3.6 8.5s-1.2 6.1-3.6 8.5c-2.4-2.4-3.6-5.3-3.6-8.5S9.6 5.9 12 3.5Z"/></svg>';
  const ROLE_LABELS = {
    operator: "operator（可读写删）",
    agent: "agent（可读写）",
    viewer: "viewer（只读）",
  };

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch);
  }

  function errorMessage(err) {
    return err && typeof err === "object" && "message" in err
      ? String(err.message ?? "未知错误")
      : String(err ?? "未知错误");
  }

  // 两套外观只差类名、标签与少量图标/按钮动效，交互、文案与状态机完全共用。
  const SKINS = {
    inline: {
      cardTag: "article",
      cardBase: "conn-card",
      localMainClass: "conn-card-main",
      localIconHtml: '<div class="conn-icon conn-local-mark" aria-hidden="true">›_</div>',
      localBodyClass: "conn-body",
      titleRowClass: "conn-title-row",
      pillClass: "conn-pill",
      pillDotHtml: '<span class="conn-dot" aria-hidden="true"></span>',
      localDescClass: "conn-desc",
      localActionClass: "conn-local-action",
      lanRowClass: "conn-lan-row",
      lanTextClass: "conn-lan-text",
      lanTitleClass: "conn-lan-title",
      lanDescClass: "conn-lan-desc",
      switchClass: "conn-switch",
      lanSwitchId: "connectionsLanSwitch",
      emptyClass: "conn-empty",
      emptyIconClass: "conn-empty-icon",
      profileMainClass: "conn-card-main",
      profileIconClass: "conn-icon",
      profileBodyClass: "conn-body",
      profileUrlClass: "conn-url",
      profileActionsClass: "conn-profile-actions",
      confirmTextClass: "conn-confirm-text",
      noticeBase: "conn-notice",
      noticeClass(type) {
        return `conn-notice${type === "error" ? " error" : type === "ok" ? " ok" : ""}`;
      },
      formMsgBase: "conn-form-msg",
      formMsgClass(type) {
        return `conn-form-msg ${type === "ok" ? "ok" : "err"}`;
      },
      actionBtnClass(action, state) {
        if (action === "activate") return `primary conn-compact${state.busy ? " busy" : ""}`;
        if (action === "confirm-delete") return "primary conn-compact conn-danger-fill";
        if (action === "delete") return "ghost conn-compact conn-danger";
        return "ghost conn-compact";
      },
      actionBtnHtml(label) {
        return esc(label);
      },
      setFormButton(btn, disabled, _loading, label) {
        btn.disabled = disabled;
        btn.textContent = label;
      },
    },
    standalone: {
      cardTag: "div",
      cardBase: "card",
      localMainClass: "local-main",
      localIconHtml: '<div class="card-icon local"><img src="../assets/icon.png" alt="" draggable="false" /></div>',
      localBodyClass: "local-body",
      titleRowClass: "title-row",
      pillClass: "pill",
      pillDotHtml: '<span class="status-dot"></span>',
      localDescClass: "local-desc",
      localActionClass: "local-action",
      lanRowClass: "lan-row",
      lanTextClass: "lan-text",
      lanTitleClass: "lan-title",
      lanDescClass: "lan-desc",
      switchClass: "switch",
      lanSwitchId: "lanSwitch",
      emptyClass: "empty",
      emptyIconClass: "empty-icon",
      profileMainClass: "profile-main",
      profileIconClass: "card-icon",
      profileBodyClass: "profile-text",
      profileUrlClass: "profile-url",
      profileActionsClass: "profile-actions",
      confirmTextClass: "confirm-text",
      noticeBase: "notice",
      noticeClass(type) {
        return `notice${type === "error" ? " error" : ""}`;
      },
      formMsgBase: "form-msg",
      formMsgClass(type) {
        return `form-msg ${type === "ok" ? "ok" : "err"}`;
      },
      actionBtnClass(action, state) {
        if (action === "activate") return `btn primary small${state.busy ? " busy" : ""}`;
        if (action === "confirm-delete") return `btn danger small${state.busy ? " busy" : ""}`;
        if (action === "delete") return "btn ghost small danger-ghost";
        return "btn ghost small";
      },
      actionBtnHtml(label, spin) {
        return `${spin ? '<span class="spin" aria-hidden="true"></span>' : ""}${esc(label)}`;
      },
      setFormButton(btn, disabled, loading, label) {
        btn.disabled = disabled;
        btn.classList.toggle("busy", loading);
        btn.innerHTML = `<span class="spin" aria-hidden="true"></span>${esc(label)}`;
      },
    },
  };

  function createConnectionsController(options) {
    const { api, variant, els, hooks = {} } = options;
    const skin = SKINS[variant];
    if (!skin) throw new Error(`unknown connections UI variant: ${variant}`);

    let state = null;
    let formOpen = false;
    let editingId = null;
    let busy = null;
    let confirmDeleteId = null;
    let noticeTimer = null;
    let showToken = false;
    /** 每次关闭窗口自增，用于丢弃关闭后才返回的异步结果。 */
    let lifecycle = 0;

    const alive = (version) => lifecycle === version && (hooks.isOpen ? hooks.isOpen() : true);

    function pill(kind, label, withDot) {
      return `<span class="${skin.pillClass} ${kind}">${withDot ? skin.pillDotHtml : ""}${label}</span>`;
    }

    function actionButton(action, state, attrs, label, spin) {
      const disabled = state.disabled ? " disabled" : "";
      return `<button type="button" class="${skin.actionBtnClass(action, state)}" ${attrs}${disabled}>${skin.actionBtnHtml(label, spin)}</button>`;
    }

    function setNotice(text, type) {
      if (noticeTimer !== null) {
        clearTimeout(noticeTimer);
        noticeTimer = null;
      }
      if (!text) {
        els.notice.hidden = true;
        els.notice.textContent = "";
        els.notice.className = skin.noticeBase;
        return;
      }
      els.notice.className = skin.noticeClass(type);
      els.notice.textContent = text;
      els.notice.hidden = false;
      if (type !== "error") {
        noticeTimer = setTimeout(() => {
          if (els.notice.textContent === text) els.notice.hidden = true;
        }, 6500);
      }
    }

    function setFormMsg(text, type) {
      if (!text) {
        els.formMsg.hidden = true;
        els.formMsg.textContent = "";
        els.formMsg.className = skin.formMsgBase;
        return;
      }
      els.formMsg.className = skin.formMsgClass(type);
      els.formMsg.textContent = text;
      els.formMsg.hidden = false;
    }

    function clearInvalid() {
      for (const input of [els.nameInput, els.urlInput, els.tokenInput]) input.removeAttribute("aria-invalid");
    }

    function renderLocal() {
      if (!state) return;
      const l = state.local;
      const active = !!l.active;
      let modePill;
      if (l.running) {
        modePill = l.mode === "reused" ? pill("neutral", "复用已有服务", false) : pill("ok", "内嵌运行中", true);
      } else {
        modePill = pill("muted", "未启动", false);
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
        : `<div class="${skin.localActionClass}">${actionButton(
            "activate",
            { busy: activating, disabled: !!busy },
            'data-activate="local"',
            activating ? "启动中…" : "连接此引擎",
            true,
          )}</div>`;
      els.localCard.innerHTML = `
      <${skin.cardTag} class="${skin.cardBase} local-card${active ? " active" : ""}">
        <div class="${skin.localMainClass}">
          ${skin.localIconHtml}
          <div class="${skin.localBodyClass}">
            <div class="${skin.titleRowClass}">
              <h3>本地引擎</h3>
              ${active ? pill("accent", "当前使用", false) : ""}
              ${modePill}
            </div>
            <p class="${skin.localDescClass}">${desc}</p>
          </div>
          ${action}
        </div>
        <div class="${skin.lanRowClass}">
          <div class="${skin.lanTextClass}">
            <label class="${skin.lanTitleClass}" for="${skin.lanSwitchId}">允许局域网访问内嵌引擎</label>
            <p class="${skin.lanDescClass}">关闭时只监听 <strong>127.0.0.1</strong>。开启后监听 <strong>0.0.0.0</strong>，其他设备才能通过本机 IP 接入会话或 MCP；修改会重启由桌面端启动的引擎，页面会重新载入，已保存的会话会在重启后恢复。</p>
          </div>
          <input type="checkbox" role="switch" class="${skin.switchClass}" id="${skin.lanSwitchId}" aria-label="允许局域网访问内嵌引擎" ${l.allowLan ? "checked" : ""} ${busy ? "disabled" : ""} />
        </div>
      </${skin.cardTag}>`;
      const sw = els.localCard.querySelector(`#${skin.lanSwitchId}`);
      if (sw) sw.addEventListener("change", () => void onLanChange(sw.checked));
    }

    function renderProfiles() {
      if (!state) return;
      const list = state.profiles ?? [];
      if (!list.length) {
        els.profiles.innerHTML = `
        <div class="${skin.emptyClass}">
          <div class="${skin.emptyIconClass}">${EMPTY_ICON}</div>
          <strong>尚未添加远程服务</strong>
          <p>桌面端也可以显示另一台机器上运行的 CLI Server。添加后在这里一键切换；token 由系统安全存储加密，只保存在这台电脑上。</p>
        </div>`;
        return;
      }
      els.profiles.innerHTML = list
        .map((p) => {
          const active = p.active === true || p.id === state?.activeProfileId;
          const confirming = confirmDeleteId === p.id;
          const activating = busy === `activate:${p.id}`;
          const deleting = busy === `delete:${p.id}`;
          let actions;
          if (confirming) {
            actions = `
            <span class="${skin.confirmTextClass}">${active ? "删除当前连接并切回本地引擎？" : "确认删除这个连接？"}</span>
            ${actionButton("confirm-delete", { busy: deleting, disabled: !!busy }, 'data-action="confirm-delete"', deleting ? "删除中…" : "确认删除", true)}
            ${actionButton("cancel-delete", { busy: false, disabled: !!busy }, 'data-action="cancel-delete"', "取消", false)}`;
          } else {
            actions = `
            ${active ? "" : actionButton("activate", { busy: activating, disabled: !!busy }, 'data-action="activate"', activating ? "连接中…" : "连接", true)}
            ${actionButton("edit", { busy: false, disabled: !!busy }, 'data-action="edit"', "编辑", false)}
            ${actionButton("delete", { busy: false, disabled: !!busy }, 'data-action="delete"', "删除", false)}`;
          }
          return `
          <${skin.cardTag} class="${skin.cardBase} profile-card${active ? " active" : ""}" data-id="${esc(p.id)}">
            <div class="${skin.profileMainClass}">
              <div class="${skin.profileIconClass}">${REMOTE_ICON}</div>
              <div class="${skin.profileBodyClass}">
                <div class="${skin.titleRowClass}">
                  <h3>${esc(p.name)}</h3>
                  ${active ? pill("accent", "当前使用", false) : ""}
                </div>
                <div class="${skin.profileUrlClass}">${esc(p.url)}</div>
              </div>
            </div>
            <div class="${skin.profileActionsClass}">${actions}</div>
          </${skin.cardTag}>`;
        })
        .join("");
    }

    function renderFormChrome() {
      els.form.hidden = !formOpen;
      els.addBtn.disabled = busy !== null;
      if (!formOpen) return;
      const editing = !!editingId;
      els.formTitle.textContent = editing ? "编辑远程服务" : "添加远程服务";
      els.formSub.textContent = editing
        ? "修改地址或 token 后保存；token 留空表示沿用已保存的值"
        : "连接另一台机器上运行的 CLI Server";
      els.tokenInput.placeholder = editing ? "留空表示沿用已保存的 token" : "粘贴远程服务的 token";
      els.tokenInput.type = showToken ? "text" : "password";
      els.tokenToggle.textContent = showToken ? "隐藏" : "显示";
      els.tokenToggle.setAttribute("aria-pressed", showToken ? "true" : "false");
      const saving = busy === "save-connect" || busy === "save-only";
      const activating = busy !== null && busy.startsWith("activate:");
      const inputsDisabled = saving || activating;
      els.nameInput.disabled = inputsDisabled;
      els.urlInput.disabled = inputsDisabled;
      els.tokenInput.disabled = inputsDisabled;
      els.tokenToggle.disabled = inputsDisabled;
      skin.setFormButton(els.saveConnectBtn, busy !== null, busy === "save-connect", busy === "save-connect" ? "正在保存…" : "保存并连接");
      skin.setFormButton(els.saveOnlyBtn, busy !== null, busy === "save-only", busy === "save-only" ? "正在保存…" : "仅保存");
      skin.setFormButton(els.testBtn, busy !== null, busy === "test", busy === "test" ? "正在测试…" : "测试连接");
      els.cancelFormBtn.disabled = busy !== null;
    }

    function renderAll() {
      if (!state) return;
      renderLocal();
      renderProfiles();
      renderFormChrome();
    }

    async function refreshState(render = true) {
      const version = lifecycle;
      const next = await api.getState();
      if (!alive(version)) return;
      state = next;
      if (hooks.onState) hooks.onState(next);
      if (render) renderAll();
    }

    async function refreshOnOpen() {
      setNotice("");
      const version = lifecycle;
      try {
        await refreshState(true);
      } catch (err) {
        if (alive(version)) setNotice(`读取连接列表失败：${errorMessage(err)}`, "error");
      }
    }

    function clearForm() {
      els.nameInput.value = "";
      els.urlInput.value = "";
      els.tokenInput.value = "";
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
        els.nameInput.value = profile.name;
        els.urlInput.value = profile.url;
      }
      renderAll();
      if (typeof els.form.scrollIntoView === "function") els.form.scrollIntoView({ block: "nearest" });
      setTimeout(() => {
        const target = profile ? els.urlInput : els.nameInput;
        if (target && !target.disabled && (hooks.canFocus ? hooks.canFocus() : true)) target.focus();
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
        name: els.nameInput.value.trim(),
        url: els.urlInput.value.trim(),
        token: els.tokenInput.value.trim(),
      };
    }

    function validate(data) {
      clearInvalid();
      const fail = (input, message) => {
        if (input) {
          input.setAttribute("aria-invalid", "true");
          input.focus();
        }
        setFormMsg(message, "err");
        return false;
      };
      if (!data.name) return fail(els.nameInput, "请填写连接名称");
      if (!data.url) return fail(els.urlInput, "请填写服务地址，例如 http://192.168.1.10:8848");
      if (!editingId && !data.token) return fail(els.tokenInput, "请填写访问 token");
      return true;
    }

    async function activateAndHandle(id) {
      if (busy) return false;
      busy = `activate:${id}`;
      confirmDeleteId = null;
      setNotice("");
      renderAll();
      const version = lifecycle;
      try {
        const res = await api.activate(id);
        if (!alive(version)) return false;
        busy = null;
        if (res && res.ok) {
          setNotice("连接成功，正在切换主窗口…", "ok");
          renderAll();
          return true;
        }
        // 主进程已把「当前连接」指向目标（即使它暂时不可达），刷新列表保持状态真实。
        try {
          await refreshState(false);
        } catch {
          /* 保留旧列表，至少展示错误 */
        }
        if (!alive(version)) return false;
        renderAll();
        setNotice((res && res.error) || "切换失败，请查看主窗口中的提示", "error");
        return false;
      } catch (err) {
        if (!alive(version)) return false;
        busy = null;
        try {
          await refreshState(false);
        } catch {
          /* 保留旧列表，至少展示错误 */
        }
        if (!alive(version)) return false;
        renderAll();
        setNotice(`切换失败：${errorMessage(err)}`, "error");
        return false;
      }
    }

    async function saveProfile(connectAfter) {
      if (busy) return;
      const data = collect();
      if (!validate(data)) return;
      const wasEditingActive =
        !!editingId &&
        (state?.profiles ?? []).some(
          (p) => p.id === editingId && (p.active === true || p.id === state?.activeProfileId),
        );
      const edited = !!editingId;
      busy = connectAfter ? "save-connect" : "save-only";
      setFormMsg("");
      renderAll();
      const version = lifecycle;
      try {
        const res = await api.save(data);
        if (!alive(version)) return;
        if (!res || !res.ok) {
          busy = null;
          renderAll();
          setFormMsg((res && res.error) || "保存失败", "err");
          return;
        }
        busy = null;
        await refreshState(false);
        if (!alive(version)) return;
        formOpen = false;
        editingId = null;
        clearForm();
        renderAll();
        const saved = res.profile;
        if (!saved) {
          setNotice("已保存", "ok");
          return;
        }
        if (connectAfter || wasEditingActive) {
          setNotice(`已保存「${saved.name}」，正在${connectAfter ? "连接" : "应用新设置"}…`, "ok");
          await activateAndHandle(saved.id);
        } else {
          setNotice(edited || !res.created ? `已更新远程服务「${saved.name}」` : `已保存远程服务「${saved.name}」`, "ok");
        }
      } catch (err) {
        if (!alive(version)) return;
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
        els.urlInput.setAttribute("aria-invalid", "true");
        els.urlInput.focus();
        setFormMsg("请先填写服务地址，再测试连接", "err");
        return;
      }
      if (!editingId && !data.token) {
        els.tokenInput.setAttribute("aria-invalid", "true");
        els.tokenInput.focus();
        setFormMsg("请填写访问 token，再测试连接", "err");
        return;
      }
      busy = "test";
      setFormMsg("");
      renderAll();
      const version = lifecycle;
      try {
        const res = await api.test(data);
        if (!alive(version)) return;
        busy = null;
        renderAll();
        if (res && res.ok) {
          setFormMsg(
            `连接成功 · ${res.url} · 身份 ${ROLE_LABELS[res.role ?? ""] || res.role || "有效"}`,
            "ok",
          );
        } else {
          setFormMsg((res && res.error) || "测试失败", "err");
        }
      } catch (err) {
        if (!alive(version)) return;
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
      const version = lifecycle;
      try {
        const res = await api.remove(id);
        if (!alive(version)) return;
        busy = null;
        confirmDeleteId = null;
        if (!res || !res.ok) {
          renderAll();
          setNotice((res && res.error) || "删除失败", "error");
          return;
        }
        await refreshState(false);
        if (!alive(version)) return;
        if (formOpen && editingId === id) {
          formOpen = false;
          editingId = null;
          clearForm();
        }
        renderAll();
        setNotice(res.activeChanged ? "已删除当前连接，正在切回本地引擎…" : "已删除远程连接", "ok");
      } catch (err) {
        if (!alive(version)) return;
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
      const version = lifecycle;
      try {
        const res = await api.setLan(enabled);
        if (!alive(version)) return;
        await refreshState(false);
        if (!alive(version)) return;
        busy = null;
        renderAll();
        setNotice(
          (res && (res.note || res.error)) || (res && res.ok ? "已更新" : "更新失败"),
          res && res.ok ? "ok" : "error",
        );
      } catch (err) {
        if (!alive(version)) return;
        busy = null;
        try {
          await refreshState(false);
        } catch {
          /* 保留旧状态 */
        }
        if (!alive(version)) return;
        renderAll();
        setNotice(`更新失败：${errorMessage(err)}`, "error");
      }
    }

    function handleEscape() {
      if (busy) return "ignored";
      if (formOpen) {
        closeForm();
        return "closed-form";
      }
      if (confirmDeleteId) {
        confirmDeleteId = null;
        renderProfiles();
        return "closed-confirm";
      }
      return "close";
    }

    function reset() {
      lifecycle += 1;
      if (noticeTimer !== null) {
        clearTimeout(noticeTimer);
        noticeTimer = null;
      }
      busy = null;
      confirmDeleteId = null;
      formOpen = false;
      editingId = null;
      showToken = false;
      clearForm();
      setNotice("");
      setFormMsg("");
      state = null;
    }

    els.localCard.addEventListener("click", (event) => {
      const target = event.target;
      const btn = target instanceof Element ? target.closest("button[data-activate]") : null;
      if (!btn || btn.disabled || busy) return;
      void activateAndHandle(btn.dataset.activate ?? "local");
    });

    els.profiles.addEventListener("click", (event) => {
      const target = event.target;
      const btn = target instanceof Element ? target.closest("button[data-action]") : null;
      if (!btn || btn.disabled || busy) return;
      const card = btn.closest("[data-id]");
      const id = card?.dataset.id;
      if (!id) return;
      const profile = (state?.profiles ?? []).find((p) => p.id === id);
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

    els.addBtn.addEventListener("click", () => openForm());
    els.cancelFormBtn.addEventListener("click", closeForm);
    els.form.addEventListener("submit", (event) => {
      event.preventDefault();
      void saveProfile(true);
    });
    els.saveOnlyBtn.addEventListener("click", () => void saveProfile(false));
    els.testBtn.addEventListener("click", () => void testConnection());
    els.tokenToggle.addEventListener("click", () => {
      showToken = !showToken;
      els.tokenInput.type = showToken ? "text" : "password";
      els.tokenToggle.textContent = showToken ? "隐藏" : "显示";
      els.tokenToggle.setAttribute("aria-pressed", showToken ? "true" : "false");
    });
    for (const input of [els.nameInput, els.urlInput, els.tokenInput]) {
      input.addEventListener("input", () => {
        input.removeAttribute("aria-invalid");
        if (!els.formMsg.hidden) setFormMsg("");
      });
    }

    return {
      refreshOnOpen,
      handleEscape,
      reset,
      refreshState,
    };
  }

  root.CliServerConnectionsCore = {
    createConnectionsController,
    REMOTE_ICON,
    EMPTY_ICON,
    esc,
    errorMessage,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
