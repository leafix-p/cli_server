/**
 * 连接管理（桌面端）：本机引擎与远程服务。
 *
 * 原 desktop/static/connections.html/js 的独立窗口内容迁入主界面的会话式窗口（window-tabs）；
 * 数据仍由桌面端主进程通过 preload 暴露的 connections IPC 提供，列表与界面不回显 token。
 * 仅桌面端本机引擎页面启用；远程服务页面与错误页由主进程回退到独立连接窗口。
 */

import { openWindowTab } from "./window-tabs";

export interface ConnectionsDialogDeps {
  dialog: HTMLDialogElement;
  api: DesktopConnectionsBridge;
}

export interface ConnectionsDialogController {
  open(): Promise<void>;
}

const REMOTE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4.5" width="18" height="12" rx="2.2"/><path d="M8 20h8M12 16.5V20"/><path d="M8.2 10.5a4.6 4.6 0 0 1 7.6 0M10.2 12.4a2 2 0 0 1 3.6 0"/></svg>';
const EMPTY_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.8 12h16.4M12 3.5c2.4 2.4 3.6 5.3 3.6 8.5s-1.2 6.1-3.6 8.5c-2.4-2.4-3.6-5.3-3.6-8.5S9.6 5.9 12 3.5Z"/></svg>';

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch);
}

function errorMessage(err: unknown): string {
  return err && typeof err === "object" && "message" in err ? String((err as { message?: unknown }).message ?? "未知错误") : String(err ?? "未知错误");
}

export function mountConnectionsDialog(deps: ConnectionsDialogDeps): ConnectionsDialogController {
  const { dialog, api } = deps;
  const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

  const notice = byId("connectionsNotice");
  const localCard = byId("connectionsLocalCard");
  const profiles = byId("connectionsProfiles");
  const addBtn = byId<HTMLButtonElement>("connectionsAddBtn");
  const form = byId<HTMLFormElement>("connectionsProfileForm");
  const formTitle = byId("connectionsFormTitle");
  const formSub = byId("connectionsFormSub");
  const nameInput = byId<HTMLInputElement>("connectionsProfileName");
  const urlInput = byId<HTMLInputElement>("connectionsProfileUrl");
  const tokenInput = byId<HTMLInputElement>("connectionsProfileToken");
  const tokenHint = byId("connectionsTokenHint");
  const tokenToggle = byId<HTMLButtonElement>("connectionsTokenToggle");
  const formMsg = byId("connectionsFormMsg");
  const saveConnectBtn = byId<HTMLButtonElement>("connectionsSaveConnectBtn");
  const saveOnlyBtn = byId<HTMLButtonElement>("connectionsSaveOnlyBtn");
  const testBtn = byId<HTMLButtonElement>("connectionsTestBtn");
  const cancelFormBtn = byId<HTMLButtonElement>("connectionsCancelFormBtn");

  if (
    !notice ||
    !localCard ||
    !profiles ||
    !addBtn ||
    !form ||
    !formTitle ||
    !formSub ||
    !nameInput ||
    !urlInput ||
    !tokenInput ||
    !tokenHint ||
    !tokenToggle ||
    !formMsg ||
    !saveConnectBtn ||
    !saveOnlyBtn ||
    !testBtn ||
    !cancelFormBtn
  ) {
    return { open: async () => openWindowTab(dialog) };
  }

  let state: DesktopConnectionsState | null = null;
  let formOpen = false;
  let editingId: string | null = null;
  let busy: string | null = null;
  let confirmDeleteId: string | null = null;
  let noticeTimer: number | null = null;
  let showToken = false;
  /** 每次关闭窗口自增，用于丢弃关闭后才返回的异步结果。 */
  let lifecycle = 0;

  const alive = (version: number) => lifecycle === version && dialog.open;

  function setNotice(text: string, type?: "error" | "ok"): void {
    if (noticeTimer !== null) {
      window.clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    if (!text) {
      notice.hidden = true;
      notice.textContent = "";
      notice.className = "conn-notice";
      return;
    }
    notice.className = `conn-notice${type === "error" ? " error" : type === "ok" ? " ok" : ""}`;
    notice.textContent = text;
    notice.hidden = false;
    if (type !== "error") {
      noticeTimer = window.setTimeout(() => {
        if (notice.textContent === text) notice.hidden = true;
      }, 6500);
    }
  }

  function setFormMsg(text: string, type?: "ok" | "err"): void {
    if (!text) {
      formMsg.hidden = true;
      formMsg.textContent = "";
      formMsg.className = "conn-form-msg";
      return;
    }
    formMsg.className = `conn-form-msg ${type === "ok" ? "ok" : "err"}`;
    formMsg.textContent = text;
    formMsg.hidden = false;
  }

  function clearInvalid(): void {
    for (const input of [nameInput, urlInput, tokenInput]) input.removeAttribute("aria-invalid");
  }

  function renderLocal(): void {
    if (!state) return;
    const l = state.local;
    const active = !!l.active;
    let modePill: string;
    if (l.running) {
      modePill =
        l.mode === "reused"
          ? '<span class="conn-pill neutral">复用已有服务</span>'
          : '<span class="conn-pill ok"><span class="conn-dot" aria-hidden="true"></span>内嵌运行中</span>';
    } else {
      modePill = '<span class="conn-pill muted">未启动</span>';
    }
    let desc: string;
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
      : `<div class="conn-local-action"><button type="button" class="primary conn-compact${activating ? " busy" : ""}" data-activate="local" ${busy ? "disabled" : ""}>${activating ? "启动中…" : "连接此引擎"}</button></div>`;
    localCard.innerHTML = `
      <article class="conn-card local-card${active ? " active" : ""}">
        <div class="conn-card-main">
          <div class="conn-icon conn-local-mark" aria-hidden="true">›_</div>
          <div class="conn-body">
            <div class="conn-title-row">
              <h3>本地引擎</h3>
              ${active ? '<span class="conn-pill accent">当前使用</span>' : ""}
              ${modePill}
            </div>
            <p class="conn-desc">${desc}</p>
          </div>
          ${action}
        </div>
        <div class="conn-lan-row">
          <div class="conn-lan-text">
            <label class="conn-lan-title" for="connectionsLanSwitch">允许局域网访问内嵌引擎</label>
            <p class="conn-lan-desc">关闭时只监听 <strong>127.0.0.1</strong>。开启后监听 <strong>0.0.0.0</strong>，其他设备才能通过本机 IP 接入会话或 MCP；修改会重启由桌面端启动的引擎，页面会重新载入，已保存的会话会在重启后恢复。</p>
          </div>
          <input type="checkbox" role="switch" class="conn-switch" id="connectionsLanSwitch" aria-label="允许局域网访问内嵌引擎" ${l.allowLan ? "checked" : ""} ${busy ? "disabled" : ""} />
        </div>
      </article>`;
    const sw = localCard.querySelector<HTMLInputElement>("#connectionsLanSwitch");
    sw?.addEventListener("change", () => void onLanChange(sw.checked));
  }

  function renderProfiles(): void {
    if (!state) return;
    const list = state.profiles ?? [];
    if (!list.length) {
      profiles.innerHTML = `
        <div class="conn-empty">
          <div class="conn-empty-icon">${EMPTY_ICON}</div>
          <strong>尚未添加远程服务</strong>
          <p>桌面端也可以显示另一台机器上运行的 CLI Server。添加后在这里一键切换；token 由系统安全存储加密，只保存在这台电脑上。</p>
        </div>`;
      return;
    }
    profiles.innerHTML = list
      .map((p) => {
        const active = p.active === true || p.id === state?.activeProfileId;
        const confirming = confirmDeleteId === p.id;
        const activating = busy === `activate:${p.id}`;
        const deleting = busy === `delete:${p.id}`;
        let actions: string;
        if (confirming) {
          actions = `
            <span class="conn-confirm-text">${active ? "删除当前连接并切回本地引擎？" : "确认删除这个连接？"}</span>
            <button type="button" class="primary conn-compact conn-danger-fill" data-action="confirm-delete" ${busy ? "disabled" : ""}>${deleting ? "删除中…" : "确认删除"}</button>
            <button type="button" class="ghost conn-compact" data-action="cancel-delete" ${busy ? "disabled" : ""}>取消</button>`;
        } else {
          actions = `
            ${active ? "" : `<button type="button" class="primary conn-compact${activating ? " busy" : ""}" data-action="activate" ${busy ? "disabled" : ""}>${activating ? "连接中…" : "连接"}</button>`}
            <button type="button" class="ghost conn-compact" data-action="edit" ${busy ? "disabled" : ""}>编辑</button>
            <button type="button" class="ghost conn-compact conn-danger" data-action="delete" ${busy ? "disabled" : ""}>删除</button>`;
        }
        return `
          <article class="conn-card profile-card${active ? " active" : ""}" data-id="${esc(p.id)}">
            <div class="conn-card-main">
              <div class="conn-icon">${REMOTE_ICON}</div>
              <div class="conn-body">
                <div class="conn-title-row">
                  <h3>${esc(p.name)}</h3>
                  ${active ? '<span class="conn-pill accent">当前使用</span>' : ""}
                </div>
                <div class="conn-url">${esc(p.url)}</div>
              </div>
            </div>
            <div class="conn-profile-actions">${actions}</div>
          </article>`;
      })
      .join("");
  }

  function renderFormChrome(): void {
    form.hidden = !formOpen;
    addBtn.disabled = busy !== null;
    if (!formOpen) return;
    const editing = !!editingId;
    formTitle.textContent = editing ? "编辑远程服务" : "添加远程服务";
    formSub.textContent = editing ? "修改地址或 token 后保存；token 留空表示沿用已保存的值" : "连接另一台机器上运行的 CLI Server";
    tokenInput.placeholder = editing ? "留空表示沿用已保存的 token" : "粘贴远程服务的 token";
    tokenInput.type = showToken ? "text" : "password";
    tokenToggle.textContent = showToken ? "隐藏" : "显示";
    tokenToggle.setAttribute("aria-pressed", showToken ? "true" : "false");
    const saving = busy === "save-connect" || busy === "save-only";
    const activating = busy !== null && busy.startsWith("activate:");
    const inputsDisabled = saving || activating;
    nameInput.disabled = inputsDisabled;
    urlInput.disabled = inputsDisabled;
    tokenInput.disabled = inputsDisabled;
    tokenToggle.disabled = inputsDisabled;
    saveConnectBtn.disabled = busy !== null;
    saveConnectBtn.textContent = busy === "save-connect" ? "正在保存…" : "保存并连接";
    saveOnlyBtn.disabled = busy !== null;
    saveOnlyBtn.textContent = busy === "save-only" ? "正在保存…" : "仅保存";
    testBtn.disabled = busy !== null;
    testBtn.textContent = busy === "test" ? "正在测试…" : "测试连接";
    cancelFormBtn.disabled = busy !== null;
  }

  function renderAll(): void {
    if (!state) return;
    renderLocal();
    renderProfiles();
    renderFormChrome();
  }

  async function refreshState(render = true): Promise<void> {
    const version = lifecycle;
    const next = await api.getState();
    if (!alive(version)) return;
    state = next;
    if (render) renderAll();
  }

  function clearForm(): void {
    nameInput.value = "";
    urlInput.value = "";
    tokenInput.value = "";
    showToken = false;
    clearInvalid();
    setFormMsg("");
  }

  function openForm(profile?: DesktopConnectionProfileView): void {
    if (busy) return;
    formOpen = true;
    editingId = profile ? profile.id : null;
    confirmDeleteId = null;
    clearForm();
    if (profile) {
      nameInput.value = profile.name;
      urlInput.value = profile.url;
    }
    renderAll();
    if (typeof form.scrollIntoView === "function") form.scrollIntoView({ block: "nearest" });
    window.setTimeout(() => {
      const target = profile ? urlInput : nameInput;
      if (target && !target.disabled && dialog.open) target.focus();
    }, 20);
  }

  function closeForm(): void {
    if (busy) return;
    formOpen = false;
    editingId = null;
    confirmDeleteId = null;
    clearForm();
    renderAll();
  }

  function collect(): { id?: string; name: string; url: string; token: string } {
    return {
      ...(editingId ? { id: editingId } : {}),
      name: nameInput.value.trim(),
      url: urlInput.value.trim(),
      token: tokenInput.value.trim(),
    };
  }

  function validate(data: { id?: string; name: string; url: string; token: string }): boolean {
    clearInvalid();
    const fail = (input: HTMLInputElement | null, message: string): false => {
      if (input) {
        input.setAttribute("aria-invalid", "true");
        input.focus();
      }
      setFormMsg(message, "err");
      return false;
    };
    if (!data.name) return fail(nameInput, "请填写连接名称");
    if (!data.url) return fail(urlInput, "请填写服务地址，例如 http://192.168.1.10:8848");
    if (!editingId && !data.token) return fail(tokenInput, "请填写访问 token");
    return true;
  }

  async function activateAndHandle(id: string): Promise<boolean> {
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

  async function saveProfile(connectAfter: boolean): Promise<void> {
    if (busy) return;
    const data = collect();
    if (!validate(data)) return;
    const wasEditingActive =
      !!editingId && (state?.profiles ?? []).some((p) => p.id === editingId && (p.active === true || p.id === state?.activeProfileId));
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

  async function testConnection(): Promise<void> {
    if (busy) return;
    const data = collect();
    clearInvalid();
    if (!data.url) {
      urlInput.setAttribute("aria-invalid", "true");
      urlInput.focus();
      setFormMsg("请先填写服务地址，再测试连接", "err");
      return;
    }
    if (!editingId && !data.token) {
      tokenInput.setAttribute("aria-invalid", "true");
      tokenInput.focus();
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
        const roles: Record<string, string> = { operator: "operator（可读写删）", agent: "agent（可读写）", viewer: "viewer（只读）" };
        setFormMsg(`连接成功 · ${res.url} · 身份 ${roles[res.role ?? ""] || res.role || "有效"}`, "ok");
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

  async function removeProfile(id: string): Promise<void> {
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

  async function onLanChange(enabled: boolean): Promise<void> {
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
      setNotice((res && (res.note || res.error)) || (res && res.ok ? "已更新" : "更新失败"), res && res.ok ? "ok" : "error");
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

  localCard.addEventListener("click", (event) => {
    const target = event.target;
    const btn = target instanceof Element ? target.closest<HTMLButtonElement>("button[data-activate]") : null;
    if (!btn || btn.disabled || busy) return;
    void activateAndHandle(btn.dataset.activate ?? "local");
  });

  profiles.addEventListener("click", (event) => {
    const target = event.target;
    const btn = target instanceof Element ? target.closest<HTMLButtonElement>("button[data-action]") : null;
    if (!btn || btn.disabled || busy) return;
    const card = btn.closest<HTMLElement>("[data-id]");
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

  addBtn.addEventListener("click", () => openForm());
  cancelFormBtn.addEventListener("click", closeForm);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveProfile(true);
  });
  saveOnlyBtn.addEventListener("click", () => void saveProfile(false));
  testBtn.addEventListener("click", () => void testConnection());
  tokenToggle.addEventListener("click", () => {
    showToken = !showToken;
    tokenInput.type = showToken ? "text" : "password";
    tokenToggle.textContent = showToken ? "隐藏" : "显示";
    tokenToggle.setAttribute("aria-pressed", showToken ? "true" : "false");
  });
  for (const input of [nameInput, urlInput, tokenInput]) {
    input.addEventListener("input", () => {
      input.removeAttribute("aria-invalid");
      if (!formMsg.hidden) setFormMsg("");
    });
  }

  dialog.addEventListener("cancel", (event) => {
    if (busy) {
      event.preventDefault();
      return;
    }
    if (formOpen) {
      event.preventDefault();
      closeForm();
      return;
    }
    if (confirmDeleteId) {
      event.preventDefault();
      confirmDeleteId = null;
      renderProfiles();
    }
  });

  dialog.addEventListener("close", () => {
    lifecycle += 1;
    if (noticeTimer !== null) {
      window.clearTimeout(noticeTimer);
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
  });

  return {
    async open(): Promise<void> {
      openWindowTab(dialog);
      setNotice("");
      try {
        await refreshState(true);
      } catch (err) {
        if (dialog.open) setNotice(`读取连接列表失败：${errorMessage(err)}`, "error");
      }
    },
  };
}
