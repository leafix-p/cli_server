import { describe, expect, it } from "vitest";
import shortcutsCore from "../desktop/shared/session-shortcuts-core.cjs";

function keyEvent(init: Partial<KeyboardEvent>): KeyboardEvent {
  return {
    code: "",
    key: "",
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    isComposing: false,
    ...init,
  } as KeyboardEvent;
}

describe("会话右键菜单快捷键核心", () => {
  it("提供不占用终端控制字符的平台默认值", () => {
    const windows = shortcutsCore.defaultBindings(false);
    expect(shortcutsCore.formatShortcut(windows.copy, false)).toBe("Ctrl+Shift+C");
    expect(shortcutsCore.formatShortcut(windows.paste, false)).toBe("Ctrl+Shift+V");
    expect(shortcutsCore.formatShortcut(windows.cut, false)).toBe("Ctrl+Shift+X");
    expect(shortcutsCore.formatShortcut(windows["select-all"], false)).toBe("Ctrl+Shift+A");
    expect(shortcutsCore.formatShortcut(windows.search, false)).toBe("Ctrl+F");

    const mac = shortcutsCore.defaultBindings(true);
    expect(shortcutsCore.formatShortcut(mac.copy, true)).toBe("⇧⌘C");
    expect(shortcutsCore.formatShortcut(mac.search, true)).toBe("⌘F");
    expect(shortcutsCore.findConflict(windows)).toBeNull();
    expect(shortcutsCore.findConflict(mac)).toBeNull();
  });

  it("按精确修饰键匹配，并保留没有主修饰键的普通终端输入", () => {
    const bindings = shortcutsCore.defaultBindings(false);
    expect(shortcutsCore.matchAction(bindings, keyEvent({ code: "KeyC", ctrlKey: true, shiftKey: true }))).toBe("copy");
    expect(shortcutsCore.matchAction(bindings, keyEvent({ code: "KeyC", ctrlKey: true }))).toBeNull();
    expect(shortcutsCore.matchAction(bindings, keyEvent({ code: "KeyF", ctrlKey: true }))).toBe("search");
    expect(shortcutsCore.matchAction(bindings, keyEvent({ code: "KeyF", ctrlKey: true, shiftKey: true }))).toBeNull();
  });

  it("录制拒绝仅修饰键与缺少主修饰键的组合，支持禁用覆盖项", () => {
    expect(shortcutsCore.bindingFromKeyboardEvent(keyEvent({ code: "KeyC", shiftKey: true }))).toBeNull();
    expect(shortcutsCore.bindingFromKeyboardEvent(keyEvent({ code: "ControlLeft", key: "Control", ctrlKey: true }))).toBeNull();
    expect(shortcutsCore.bindingFromKeyboardEvent(keyEvent({ code: "KeyK", ctrlKey: true, altKey: true }))).toEqual({
      code: "KeyK",
      ctrl: true,
      alt: true,
      shift: false,
      meta: false,
    });

    const disabled = shortcutsCore.resolveBindings({ cut: null }, false);
    expect(disabled.cut).toBeNull();
    expect(shortcutsCore.formatShortcut(disabled.cut, false)).toBe("未设置");
    expect(shortcutsCore.matchAction(disabled, keyEvent({ code: "KeyX", ctrlKey: true, shiftKey: true }))).toBeNull();
  });

  it("损坏的本地数据回退默认值，恢复默认后不保留无效覆盖项", () => {
    expect(shortcutsCore.resolveBindingsFromRaw("{broken", false)).toEqual(shortcutsCore.defaultBindings(false));
    const resolved = shortcutsCore.resolveBindings(
      {
        copy: { code: "Digit1", ctrl: true, alt: false, shift: false, meta: false },
        paste: { code: "KeyV", ctrl: false, alt: false, shift: false, meta: false },
        search: null,
      },
      false,
    );
    expect(shortcutsCore.formatShortcut(resolved.copy, false)).toBe("Ctrl+1");
    expect(shortcutsCore.formatShortcut(resolved.paste, false)).toBe("Ctrl+Shift+V");
    expect(resolved.search).toBeNull();
    expect(shortcutsCore.overridesFromBindings(shortcutsCore.defaultBindings(false), false)).toEqual({});
  });

  it("拒绝动作之间的重复快捷键", () => {
    const bindings = shortcutsCore.defaultBindings(false);
    const duplicate = {
      ...bindings,
      cut: { ...bindings.copy! },
    };
    expect(shortcutsCore.findConflict(duplicate)).toEqual({ action: "cut", conflictsWith: "copy" });
    expect(shortcutsCore.validateBindings(duplicate)).toEqual({
      ok: false,
      error: "「剪切」与「复制」不能使用同一个快捷键",
    });
  });
});
