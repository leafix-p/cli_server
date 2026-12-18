/**
 * 可复用的系统设置组件。
 *
 * 设置项由服务端 `/api/v1/settings` 的描述驱动（分组 / 类型 / 选项 / 校验范围），
 * 前端不再为每个设置写一份 DOM：后续新增配置项只需要在后端设置表登记，常见控件类型
 * （select / number / text / toggle）会自动出现在系统设置窗口里；若要新增控件类型，
 * 在 SETTING_FIELD_RENDERERS 里追加一个渲染器即可。
 */

import { openWindowTab } from "./window-tabs";

export type SettingValue = string | number | boolean;

export interface SettingOption {
  value: string;
  label: string;
  description?: string;
}

export interface SettingItem {
  key: string;
  label: string;
  description: string;
  type: "select" | "number" | "text" | "toggle";
  value: SettingValue;
  options?: SettingOption[];
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  unit?: string;
}

export interface SettingsGroup {
  id: string;
  title: string;
  description?: string;
  items: SettingItem[];
}

export interface SettingsRuntime {
  projectRoot: string;
  defaultWorkdir: string;
}

export interface SettingsView {
  groups: SettingsGroup[];
  values: Record<string, SettingValue>;
  runtime: SettingsRuntime;
}

export interface SettingsDialogDeps {
  dialog: HTMLDialogElement;
  body: HTMLElement;
  err: HTMLElement;
  saved: HTMLElement;
  load(): Promise<SettingsView>;
  patch(key: string, value: SettingValue): Promise<SettingsView>;
  canEdit(): boolean;
  roleLabel(): string;
}

export interface SettingsDialogController {
  open(): Promise<void>;
  close(): void;
}

interface RenderedField {
  /** 实际插入设置行的节点（数字项含输入框 + 单位包装） */
  element: HTMLElement;
  control: HTMLInputElement | HTMLSelectElement;
  setDisabled(disabled: boolean): void;
}

interface FieldRenderContext {
  disabled: boolean;
  onCommit(value: SettingValue, revert: () => void): void;
  onError(message: string): void;
}

type SettingFieldRenderer = (item: SettingItem, value: SettingValue, ctx: FieldRenderContext) => RenderedField;

function fieldId(key: string): string {
  return `setting-${key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

function renderSelectField(item: SettingItem, value: SettingValue, ctx: FieldRenderContext): RenderedField {
  const select = document.createElement("select");
  select.id = fieldId(item.key);
  select.className = "setting-control setting-select";
  for (const option of item.options ?? []) {
    const el = document.createElement("option");
    el.value = option.value;
    el.textContent = option.label;
    select.appendChild(el);
  }
  const old = String(value);
  select.value = old;
  select.disabled = ctx.disabled;
  select.addEventListener("change", () => {
    const next = select.value;
    if (next === old) return;
    ctx.onCommit(next, () => {
      select.value = old;
    });
  });
  return {
    element: select,
    control: select,
    setDisabled: (disabled) => {
      select.disabled = disabled;
    },
  };
}

function renderNumberField(item: SettingItem, value: SettingValue, ctx: FieldRenderContext): RenderedField {
  const wrap = document.createElement("div");
  wrap.className = "setting-number";
  const input = document.createElement("input");
  input.type = "number";
  input.inputMode = "numeric";
  input.id = fieldId(item.key);
  input.className = "setting-control setting-number-input";
  if (item.min !== undefined) input.min = String(item.min);
  if (item.max !== undefined) input.max = String(item.max);
  if (item.step !== undefined) input.step = String(item.step);
  const old = String(value);
  input.value = old;
  input.disabled = ctx.disabled;
  if (item.unit) {
    const unit = document.createElement("span");
    unit.className = "setting-unit";
    unit.textContent = item.unit;
    wrap.append(input, unit);
  } else {
    wrap.append(input);
  }
  input.addEventListener("change", () => {
    const raw = input.value.trim();
    const next = Number(raw);
    const range = `${item.min ?? ""}–${item.max ?? ""}`;
    if (raw === "" || !Number.isFinite(next) || !input.checkValidity()) {
      input.value = old;
      ctx.onError(`${item.label}必须是 ${range} 之间的数字`);
      return;
    }
    if (next === Number(old)) return;
    ctx.onCommit(next, () => {
      input.value = old;
    });
  });
  return {
    element: wrap,
    control: input,
    setDisabled: (disabled) => {
      input.disabled = disabled;
    },
  };
}

function renderTextField(item: SettingItem, value: SettingValue, ctx: FieldRenderContext): RenderedField {
  const input = document.createElement("input");
  input.type = "text";
  input.id = fieldId(item.key);
  input.className = "setting-control setting-text-input";
  input.autocomplete = "off";
  input.spellcheck = false;
  if (item.placeholder) input.placeholder = item.placeholder;
  const old = String(value);
  input.value = old;
  input.disabled = ctx.disabled;
  input.addEventListener("change", () => {
    const next = input.value;
    if (next === old) return;
    ctx.onCommit(next, () => {
      input.value = old;
    });
  });
  return {
    element: input,
    control: input,
    setDisabled: (disabled) => {
      input.disabled = disabled;
    },
  };
}

function renderToggleField(item: SettingItem, value: SettingValue, ctx: FieldRenderContext): RenderedField {
  const label = document.createElement("label");
  label.className = "setting-toggle";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.id = fieldId(item.key);
  input.className = "setting-toggle-input";
  const old = Boolean(value);
  input.checked = old;
  input.disabled = ctx.disabled;
  const track = document.createElement("span");
  track.className = "setting-toggle-track";
  track.setAttribute("aria-hidden", "true");
  const text = document.createElement("span");
  text.className = "setting-toggle-text";
  text.textContent = old ? "已开启" : "已关闭";
  input.addEventListener("change", () => {
    const next = input.checked;
    text.textContent = next ? "已开启" : "已关闭";
    ctx.onCommit(next, () => {
      input.checked = old;
      text.textContent = old ? "已开启" : "已关闭";
    });
  });
  label.append(input, track, text);
  // 行标题已经是一个 label；开关用 aria-labelledby 关联，避免嵌套 label。
  label.htmlFor = "";
  return {
    element: label,
    control: input,
    setDisabled: (disabled) => {
      input.disabled = disabled;
    },
  };
}

/** 可复用的字段渲染表：新增控件类型只需在这里注册。 */
export const SETTING_FIELD_RENDERERS: Record<SettingItem["type"], SettingFieldRenderer> = {
  select: renderSelectField,
  number: renderNumberField,
  text: renderTextField,
  toggle: renderToggleField,
};

function renderInfoRow(label: string, value: string): HTMLElement {
  const row = document.createElement("div");
  row.className = "setting-row setting-row-info";
  const info = document.createElement("div");
  info.className = "setting-info";
  const name = document.createElement("div");
  name.className = "setting-label";
  name.textContent = label;
  info.appendChild(name);
  const code = document.createElement("code");
  code.className = "setting-code";
  code.textContent = value;
  row.append(info, code);
  return row;
}

export function mountSettingsDialog(deps: SettingsDialogDeps): SettingsDialogController {
  let view: SettingsView | null = null;
  let busy = false;
  let seq = 0;
  let fields = new Map<string, RenderedField>();

  const setSaved = (text: string, state = "") => {
    deps.saved.textContent = text;
    if (state) deps.saved.dataset.state = state;
    else delete deps.saved.dataset.state;
  };
  const setError = (text: string) => {
    deps.err.textContent = text;
  };
  const syncDisabled = () => {
    const disabled = busy || !deps.canEdit();
    for (const field of fields.values()) field.setDisabled(disabled);
  };

  const render = (focusKey?: string): void => {
    fields = new Map();
    deps.body.replaceChildren();
    if (!view) return;
    const editable = deps.canEdit();
    if (!editable) {
      const note = document.createElement("p");
      note.className = "settings-note";
      note.textContent = `当前登录角色为 ${deps.roleLabel()}，只能查看技术设置；修改需要 operator 权限。`;
      deps.body.appendChild(note);
    }

    for (const group of view.groups) {
      const section = document.createElement("section");
      section.className = "settings-group";
      section.dataset.settingsGroup = group.id;
      const heading = document.createElement("h3");
      heading.className = "settings-group-title";
      heading.textContent = group.title;
      section.appendChild(heading);
      if (group.description) {
        const desc = document.createElement("p");
        desc.className = "settings-group-desc";
        desc.textContent = group.description;
        section.appendChild(desc);
      }
      const list = document.createElement("div");
      list.className = "setting-list";
      for (const item of group.items) {
        const value = item.key in view.values ? view.values[item.key]! : item.value;
        const renderer = SETTING_FIELD_RENDERERS[item.type];
        if (!renderer) continue;
        const field = renderer(item, value, {
          disabled: busy || !editable,
          onCommit: (next, revert) => void commit(item.key, next, revert),
          onError: (message) => {
            setSaved("");
            setError(message);
          },
        });
        const row = document.createElement("div");
        row.className = "setting-row";
        row.dataset.settingKey = item.key;
        const info = document.createElement("div");
        info.className = "setting-info";
        const label = document.createElement("label");
        label.className = "setting-label";
        label.htmlFor = field.control.id;
        label.textContent = item.label;
        const desc = document.createElement("div");
        desc.className = "setting-desc";
        desc.textContent = item.description;
        info.append(label, desc);
        row.append(info, field.element);
        list.appendChild(row);
        fields.set(item.key, field);
      }
      section.appendChild(list);
      deps.body.appendChild(section);
    }

    const runtime = document.createElement("section");
    runtime.className = "settings-group settings-runtime";
    const heading = document.createElement("h3");
    heading.className = "settings-group-title";
    heading.textContent = "运行信息";
    const desc = document.createElement("p");
    desc.className = "settings-group-desc";
    desc.textContent = "只读信息，来自当前 broker 进程所在机器。";
    runtime.append(heading, desc);
    const list = document.createElement("div");
    list.className = "setting-list";
    list.append(
      renderInfoRow("项目根目录", view.runtime.projectRoot),
      renderInfoRow("默认临时工作目录", view.runtime.defaultWorkdir),
    );
    runtime.appendChild(list);
    deps.body.appendChild(runtime);

    if (focusKey) fields.get(focusKey)?.control.focus({ preventScroll: true });
  };

  const commit = async (key: string, value: SettingValue, revert: () => void): Promise<void> => {
    if (busy || !view || !deps.canEdit()) return;
    busy = true;
    setError("");
    setSaved("正在保存…", "saving");
    syncDisabled();
    const mySeq = seq;
    try {
      const next = await deps.patch(key, value);
      if (mySeq !== seq || !deps.dialog.open) return;
      busy = false;
      view = next;
      render(key);
      setSaved("已保存并立即生效", "ok");
    } catch (err) {
      if (mySeq !== seq) return;
      busy = false;
      revert();
      syncDisabled();
      setSaved("");
      setError(`保存失败：${(err as Error).message}`);
    }
  };

  const open = async (): Promise<void> => {
    if (deps.dialog.open) {
      openWindowTab(deps.dialog);
      return;
    }
    seq += 1;
    const mySeq = seq;
    busy = false;
    view = null;
    fields = new Map();
    setError("");
    setSaved("");
    const loading = document.createElement("div");
    loading.className = "settings-loading";
    loading.textContent = "正在读取设置…";
    deps.body.replaceChildren(loading);
    openWindowTab(deps.dialog);
    try {
      const next = await deps.load();
      if (mySeq !== seq || !deps.dialog.open) return;
      view = next;
      render();
    } catch (err) {
      if (mySeq !== seq || !deps.dialog.open) return;
      deps.body.replaceChildren();
      setError(`读取设置失败：${(err as Error).message}`);
    }
  };

  deps.dialog.addEventListener("close", () => {
    seq += 1;
    busy = false;
    fields.clear();
  });

  return {
    open,
    close: () => {
      if (deps.dialog.open) deps.dialog.close();
    },
  };
}
