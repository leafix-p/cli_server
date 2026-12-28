/**
 * 桌面端标题栏应用菜单：按 opencode 菜单规范自绘（6px 圆角、2px 内边距、28px 行高、4px 行圆角）。
 * 主进程只提供菜单项数据与动作执行；系统菜单栏（Menu.setApplicationMenu）与托盘菜单仍由 Electron 原生绘制。
 */

export interface DesktopAppMenuBridge {
  getAppMenu(): Promise<DesktopAppMenuPayload>;
  runAppMenuAction(id: string): Promise<void>;
}

let currentMenu: { close(focusButton?: boolean): void } | null = null;

export function initDesktopAppMenu(button: HTMLButtonElement, bridge: DesktopAppMenuBridge): void {
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");

  const close = (focusButton = false): void => {
    const current = currentMenu;
    currentMenu = null;
    current?.close(focusButton);
  };

  button.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (currentMenu) {
      close(true);
      return;
    }
    void (async () => {
      let payload: DesktopAppMenuPayload;
      try {
        payload = await bridge.getAppMenu();
      } catch {
        return;
      }
      // 拉取菜单期间按钮被再次点击或菜单已打开时，不再叠加第二个菜单
      if (currentMenu) return;

      const menu = document.createElement("div");
      menu.className = "app-menu";
      menu.setAttribute("role", "menu");
      menu.setAttribute("aria-label", "应用菜单");

      const items: HTMLButtonElement[] = [];
      for (const entry of payload.items) {
        if (entry.kind === "separator") {
          const divider = document.createElement("div");
          divider.className = "app-menu-divider";
          divider.setAttribute("role", "separator");
          menu.append(divider);
          continue;
        }
        if (entry.kind === "group") {
          const group = document.createElement("div");
          group.className = "app-menu-group";
          group.textContent = entry.label;
          menu.append(group);
          continue;
        }
        const item = document.createElement("button");
        item.type = "button";
        item.className = "app-menu-item";
        if (entry.danger) item.classList.add("danger");
        if (entry.kind === "radio") {
          item.setAttribute("role", "menuitemradio");
          item.setAttribute("aria-checked", String(Boolean(entry.checked)));
        } else {
          item.setAttribute("role", "menuitem");
        }
        const label = document.createElement("span");
        label.className = "app-menu-label";
        label.textContent = entry.label;
        item.append(label);
        if (entry.shortcut) {
          const shortcut = document.createElement("span");
          shortcut.className = "app-menu-shortcut";
          shortcut.textContent = entry.shortcut;
          item.append(shortcut);
        }
        item.addEventListener("click", (clickEv) => {
          clickEv.preventDefault();
          clickEv.stopPropagation();
          if (!currentMenu) return;
          close(false);
          void bridge.runAppMenuAction(entry.id).catch(() => {
            /* 窗口已切换或动作失败时不留下悬挂菜单 */
          });
        });
        items.push(item);
        menu.append(item);
      }
      if (items.length === 0) return;

      menu.style.visibility = "hidden";
      document.body.append(menu);

      // 定位在标题栏菜单按钮正下方；右侧/底部放不下时向左或向上翻转并夹进视口
      const margin = 8;
      const gap = 4;
      const rect = button.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = menu.offsetWidth;
      const height = menu.offsetHeight;
      const left = Math.min(Math.max(margin, rect.left), Math.max(margin, vw - width - margin));
      let top = rect.bottom + gap;
      if (top + height > vh - margin) top = Math.max(margin, rect.top - height - gap);
      menu.style.left = `${Math.round(left)}px`;
      menu.style.top = `${Math.round(top)}px`;
      menu.style.visibility = "";

      button.setAttribute("aria-expanded", "true");

      let closed = false;
      const doClose = (focusButton: boolean): void => {
        if (closed) return;
        closed = true;
        document.removeEventListener("pointerdown", onOutside, true);
        document.removeEventListener("mousedown", onOutside, true);
        document.removeEventListener("keydown", onKey, true);
        window.removeEventListener("resize", onResize);
        window.removeEventListener("blur", onWindowBlur);
        menu.remove();
        button.setAttribute("aria-expanded", "false");
        if (focusButton) button.focus({ preventScroll: true });
      };

      const onOutside = (outsideEv: Event): void => {
        const target = outsideEv.target;
        if (target instanceof Node && (menu.contains(target) || button.contains(target))) return;
        close(false);
      };
      const onKey = (keyEv: KeyboardEvent): void => {
        if (keyEv.key === "Escape") {
          keyEv.preventDefault();
          keyEv.stopPropagation();
          close(true);
          return;
        }
        if (keyEv.key === "Tab") {
          keyEv.preventDefault();
          keyEv.stopPropagation();
          close(true);
          return;
        }
        if (keyEv.key !== "ArrowDown" && keyEv.key !== "ArrowUp" && keyEv.key !== "Home" && keyEv.key !== "End") return;
        keyEv.preventDefault();
        keyEv.stopPropagation();
        const active = document.activeElement;
        let index = active instanceof HTMLButtonElement ? items.indexOf(active) : -1;
        if (keyEv.key === "Home") index = 0;
        else if (keyEv.key === "End") index = items.length - 1;
        else if (keyEv.key === "ArrowDown") index = index < 0 ? 0 : (index + 1) % items.length;
        else index = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length;
        items[index]?.focus({ preventScroll: true });
      };
      const onResize = (): void => close(false);
      const onWindowBlur = (): void => close(false);

      document.addEventListener("pointerdown", onOutside, true);
      document.addEventListener("mousedown", onOutside, true);
      document.addEventListener("keydown", onKey, true);
      window.addEventListener("resize", onResize);
      window.addEventListener("blur", onWindowBlur);

      currentMenu = { close: doClose };
      items[0]?.focus({ preventScroll: true });
    })();
  });

  window.addEventListener("blur", () => close(false));
}
