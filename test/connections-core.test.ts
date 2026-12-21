import { describe, expect, it } from "vitest";

// 共享连接管理核心是经典脚本，通过 side-effect 导入挂载到 globalThis。
import "../desktop/shared/connections-core.js";

type Listener = (event: any) => void;

class FakeEl {
  hidden = false;
  textContent = "";
  className = "";
  innerHTML = "";
  disabled = false;
  type = "";
  placeholder = "";
  value = "";
  dataset: Record<string, string> = {};
  readonly classList = {
    toggle: (_name: string, _force?: boolean) => {},
  };
  readonly listeners = new Map<string, Listener[]>();

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  fire(type: string, event: any = {}): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }

  removeAttribute(): void {}
  setAttribute(): void {}
  focus(): void {}
  querySelector(): null {
    return null;
  }
  scrollIntoView(): void {}
}

function makeElements() {
  return {
    notice: new FakeEl(),
    localCard: new FakeEl(),
    profiles: new FakeEl(),
    addBtn: new FakeEl(),
    form: new FakeEl(),
    formTitle: new FakeEl(),
    formSub: new FakeEl(),
    nameInput: new FakeEl(),
    urlInput: new FakeEl(),
    tokenInput: new FakeEl(),
    tokenHint: new FakeEl(),
    tokenToggle: new FakeEl(),
    formMsg: new FakeEl(),
    saveConnectBtn: new FakeEl(),
    saveOnlyBtn: new FakeEl(),
    testBtn: new FakeEl(),
    cancelFormBtn: new FakeEl(),
  };
}

function state() {
  return {
    theme: "dark" as const,
    version: "0.1.2",
    activeProfileId: "local",
    local: {
      active: true,
      allowLan: false,
      running: true,
      mode: "spawned" as const,
      port: 8848,
      url: "http://127.0.0.1:8848",
      error: null,
    },
    profiles: [
      { id: "p1", name: "实验室 <主机>", url: "http://192.168.1.10:8848", updatedAt: "2026-01-01", active: false },
    ],
  };
}

function fakeApi(calls: Array<{ method: string; args: unknown[] }> = []) {
  const record = (method: string, args: unknown[]) => {
    calls.push({ method, args });
  };
  return {
    getState: async () => state(),
    save: async (input: unknown) => {
      record("save", [input]);
      return {
        ok: true,
        created: true,
        profile: { id: "p1", name: "实验室主机", url: "http://192.168.1.10:8848", updatedAt: "", active: false },
      };
    },
    remove: async (id: unknown) => {
      record("remove", [id]);
      return { ok: true };
    },
    test: async (input: unknown) => {
      record("test", [input]);
      return { ok: true, url: "http://192.168.1.10:8848", role: "agent" };
    },
    activate: async (id: unknown) => {
      record("activate", [id]);
      return { ok: true };
    },
    setLan: async (enabled: unknown) => {
      record("setLan", [enabled]);
      return { ok: true };
    },
  };
}

describe("共享连接管理控制器", () => {
  it("inline / standalone 共用同一套渲染与转义，只切换各自类名皮肤", async () => {
    const core = (globalThis as any).CliServerConnectionsCore;
    for (const variant of ["inline", "standalone"] as const) {
      const els = makeElements();
      let states = 0;
      const controller = core.createConnectionsController({
        api: fakeApi(),
        variant,
        els: els as any,
        hooks: {
          onState() {
            states += 1;
          },
        },
      });
      await controller.refreshOnOpen();
      expect(states).toBe(1);
      expect(els.localCard.innerHTML).toContain("本地引擎");
      expect(els.profiles.innerHTML).toContain("实验室 &lt;主机&gt;");
      expect(els.profiles.innerHTML).not.toContain("实验室 <主机>");
      if (variant === "inline") {
        expect(els.localCard.innerHTML).toContain("conn-card local-card active");
        expect(els.profiles.innerHTML).toContain("conn-card profile-card");
        expect(els.localCard.innerHTML).not.toContain("status-dot");
      } else {
        expect(els.localCard.innerHTML).toContain("card local-card active");
        expect(els.profiles.innerHTML).toContain("card profile-card");
        expect(els.localCard.innerHTML).toContain('src="../assets/icon.png"');
      }
      expect(controller.handleEscape()).toBe("close");
      controller.reset();
      expect(els.notice.hidden).toBe(true);
      expect(els.formMsg.hidden).toBe(true);
    }
  });

  it("表单打开/校验/ESC 关闭顺序在两套皮肤下一致", async () => {
    const core = (globalThis as any).CliServerConnectionsCore;
    for (const variant of ["inline", "standalone"] as const) {
      const els = makeElements();
      const calls: Array<{ method: string; args: unknown[] }> = [];
      const controller = core.createConnectionsController({
        api: fakeApi(calls),
        variant,
        els: els as any,
        hooks: { isOpen: () => true, canFocus: () => true },
      });
      await controller.refreshOnOpen();
      els.addBtn.fire("click");
      expect(els.form.hidden).toBe(false);
      expect(els.formTitle.textContent).toBe("添加远程服务");

      // 空表单提交：校验失败且不调用 API
      let prevented = false;
      els.form.fire("submit", {
        preventDefault() {
          prevented = true;
        },
      });
      expect(prevented).toBe(true);
      await Promise.resolve();
      expect(calls).toEqual([]);
      expect(els.formMsg.hidden).toBe(false);
      expect(els.formMsg.textContent).toBe("请填写连接名称");

      // ESC 先关闭表单，再按一次才返回关闭窗口
      expect(controller.handleEscape()).toBe("closed-form");
      expect(els.form.hidden).toBe(true);
      expect(controller.handleEscape()).toBe("close");

      // 填完整表单提交：调用 save 并刷新状态
      els.addBtn.fire("click");
      els.nameInput.value = "实验室主机";
      els.urlInput.value = "http://192.168.1.10:8848";
      els.tokenInput.value = "secret-token";
      els.form.fire("submit", { preventDefault() {} });
      for (let i = 0; i < 10 && calls.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 0));
      }
      expect(calls[0]).toEqual({
        method: "save",
        args: [{ name: "实验室主机", url: "http://192.168.1.10:8848", token: "secret-token" }],
      });
    }
  });
});
