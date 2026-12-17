import path from "node:path";
import { randomUUID } from "node:crypto";
import { access, mkdir, open, rmdir, stat, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { saveConfig, type AppConfig } from "../config";
import { AppError } from "../core/errors";
import { listShells, resolveShell } from "../core/shells";
import {
  defaultWorkdirFor,
  effectiveDefaultWorkdirFor,
  projectRoot,
  rememberUsableDefaultWorkdir,
  setRuntimeDefaultWorkdir,
} from "../core/workspace";

export type SettingValue = string | number | boolean;

export interface SettingOption {
  value: string;
  label: string;
  description?: string;
}

export interface SettingGroupMeta {
  id: string;
  title: string;
  description?: string;
}

interface SettingDefinition {
  key: string;
  group: SettingGroupMeta;
  label: string;
  description: string;
  kind: "select" | "number" | "text" | "toggle";
  get(cfg: AppConfig): SettingValue;
  set(cfg: AppConfig, value: SettingValue): void;
  validate(raw: unknown): SettingValue;
  /** 可选：校验通过后执行持久副作用（如创建目录并探测可写）；返回清理函数供保存失败时调用。 */
  prepare?(value: SettingValue): Promise<(() => Promise<void>) | void>;
  options?(cfg: AppConfig): SettingOption[];
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  unit?: string;
}

export interface SettingItemView {
  key: string;
  label: string;
  description: string;
  type: SettingDefinition["kind"];
  value: SettingValue;
  options?: SettingOption[];
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  unit?: string;
}

export interface SettingGroupView extends SettingGroupMeta {
  items: SettingItemView[];
}

export interface SettingsView {
  groups: SettingGroupView[];
  values: Record<string, SettingValue>;
  runtime: {
    projectRoot: string;
    defaultWorkdir: string;
  };
}

const TERMINAL_GROUP: SettingGroupMeta = {
  id: "terminal",
  title: "终端与读写",
  description: "这些技术设置由 broker 持久化，修改后对之后的操作立即生效。",
};

const WORKDIR_PROBE_TIMEOUT_MS = 5000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`探测超时（${ms} ms）`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function prepareWritableDirectory(dir: string): Promise<() => Promise<void>> {
  let createdDir = false;
  let probePath: string | null = null;
  let cancelled = false;
  const cleanup = async (): Promise<void> => {
    if (probePath) {
      const target = probePath;
      probePath = null;
      try {
        await withTimeout(unlink(target), 1000);
      } catch {
        /* 清理失败不覆盖原始错误 */
      }
    }
    if (createdDir) {
      try {
        // 只删除本次新建的空目录，绝不递归删除共享路径；若已有其它文件则保留。
        await withTimeout(rmdir(dir), 1000);
        createdDir = false;
      } catch {
        /* 目录非空或已不存在：保留现状 */
      }
    }
  };

  const work = (async () => {
    let existing: Awaited<ReturnType<typeof stat>> | null = null;
    try {
      existing = await stat(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (cancelled) throw new Error("操作已取消");
    if (existing) {
      if (!existing.isDirectory()) throw new Error("目标不是文件夹");
    } else {
      await mkdir(dir, { recursive: true });
      createdDir = true;
      if (cancelled) throw new Error("操作已取消");
    }
    const probe = path.join(dir, `.ttyhub-write-probe-${process.pid}-${randomUUID()}`);
    probePath = probe;
    const handle = await open(probe, "wx");
    probePath = probe;
    try {
      if (cancelled) throw new Error("操作已取消");
      await handle.writeFile("ok", "utf8");
    } finally {
      await handle.close();
    }
    if (cancelled) throw new Error("操作已取消");
    await unlink(probe);
    probePath = null;
    await access(dir, constants.R_OK | constants.W_OK);
  })().catch(async (err) => {
    await cleanup();
    throw err;
  });

  try {
    await withTimeout(work, WORKDIR_PROBE_TIMEOUT_MS);
  } catch (err) {
    cancelled = true;
    await cleanup();
    throw new AppError("BAD_REQUEST", `默认临时工作目录不可用：${dir}（${(err as Error).message}）`);
  }
  return cleanup;
}

function parseIntSetting(raw: unknown, min: number, max: number, message: string): number {
  const value = typeof raw === "string" ? Number(raw.trim()) : raw;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new AppError("BAD_REQUEST", message);
  }
  return value;
}

const DEFINITIONS: SettingDefinition[] = [
  {
    key: "shell.default",
    group: TERMINAL_GROUP,
    label: "默认终端",
    description: "新建本地终端且未指定终端预设时使用；只影响之后新建的会话，不会重启已有终端。",
    kind: "select",
    get: (cfg) => cfg.shell.default,
    set: (cfg, value) => {
      cfg.shell.default = String(value);
    },
    options: (cfg) => {
      const available = listShells()
        .filter((shell) => shell.available)
        .map((shell) => ({ value: shell.name, label: shell.name, description: shell.command }));
      if (cfg.shell.default && !available.some((item) => item.value === cfg.shell.default)) {
        available.unshift({
          value: cfg.shell.default,
          label: `当前配置（${path.basename(cfg.shell.default)}）`,
          description: cfg.shell.default,
        });
      }
      return available;
    },
    validate: (raw) => {
      if (typeof raw !== "string" || raw.trim() === "") {
        throw new AppError("BAD_REQUEST", "默认终端不能为空");
      }
      const value = raw.trim();
      try {
        resolveShell(value);
      } catch (err) {
        throw new AppError("BAD_REQUEST", `默认终端不可用：${(err as Error).message}`);
      }
      return value;
    },
  },
  {
    key: "defaults.lineEnding",
    group: TERMINAL_GROUP,
    label: "默认行结束符",
    description: "HTTP / MCP 以 mode=line 写入时自动追加的结束符；mode=raw 原样写入。",
    kind: "select",
    get: (cfg) => cfg.defaults.lineEnding,
    set: (cfg, value) => {
      cfg.defaults.lineEnding = value as AppConfig["defaults"]["lineEnding"];
    },
    options: () => [
      { value: "cr", label: "CR · \\r（回车）", description: "0x0D，默认值" },
      { value: "crlf", label: "CRLF · \\r\\n", description: "0x0D 0x0A，Windows 风格换行" },
      { value: "lf", label: "LF · \\n", description: "0x0A，Unix 风格换行" },
    ],
    validate: (raw) => {
      if (raw !== "cr" && raw !== "crlf" && raw !== "lf") {
        throw new AppError("BAD_REQUEST", "默认行结束符只能是 cr、crlf 或 lf");
      }
      return raw;
    },
  },
  {
    key: "defaults.readTimeoutMs",
    group: TERMINAL_GROUP,
    label: "默认读取等待上限",
    description: "read / write 未显式指定 timeout 时的等待上限；服务端最高 120000 ms。",
    kind: "number",
    min: 1000,
    max: 120000,
    step: 1000,
    unit: "ms",
    get: (cfg) => cfg.defaults.readTimeoutMs,
    set: (cfg, value) => {
      cfg.defaults.readTimeoutMs = Number(value);
    },
    validate: (raw) => parseIntSetting(raw, 1000, 120000, "默认读取等待上限必须是 1000–120000 之间的整数（毫秒）"),
  },
  {
    key: "defaults.maxBytes",
    group: TERMINAL_GROUP,
    label: "默认单次读取上限",
    description: "read / write 未显式指定 maxBytes 时的单次返回字节上限；服务端最高 4194304 字节。",
    kind: "number",
    min: 1024,
    max: 4194304,
    step: 1024,
    unit: "字节",
    get: (cfg) => cfg.defaults.maxBytes,
    set: (cfg, value) => {
      cfg.defaults.maxBytes = Number(value);
    },
    validate: (raw) =>
      parseIntSetting(raw, 1024, 4194304, "默认单次读取上限必须是 1024–4194304 之间的整数（字节）"),
  },
  {
    key: "workspace.defaultDir",
    group: TERMINAL_GROUP,
    label: "默认临时工作目录",
    description: "新建终端、打开目录选择器且未显式指定工作目录时使用；修改后立即对之后新建的会话生效，不会移动已有终端的当前目录。必须是本机可写的绝对路径，留空恢复默认临时工作目录。",
    kind: "text",
    placeholder: "留空恢复默认临时工作目录",
    get: (cfg) => cfg.workspace.defaultDir || defaultWorkdirFor(cfg.workspace.defaultDir),
    set: (cfg, value) => {
      cfg.workspace.defaultDir = String(value);
    },
    validate: (raw) => {
      if (typeof raw !== "string") throw new AppError("BAD_REQUEST", "默认临时工作目录必须是文本路径");
      const trimmed = raw.trim().replace(/^"(.*)"$/, "$1").trim();
      if (!trimmed) return "";
      if (trimmed.includes("\0")) throw new AppError("BAD_REQUEST", "默认临时工作目录包含无效字符");
      if (!path.isAbsolute(trimmed)) throw new AppError("BAD_REQUEST", "默认临时工作目录必须是绝对路径，例如 D:\\workspace 或 /home/user/work");
      return path.resolve(trimmed);
    },
    prepare: async (value) => {
      const dir = String(value);
      if (!dir) return;
      return prepareWritableDirectory(dir);
    },
  },
];

const DEFINITIONS_BY_KEY = new Map(DEFINITIONS.map((definition) => [definition.key, definition]));

export class SettingsService {
  private updateQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly config: AppConfig,
    /** 配置文件路径；测试或内存模式下省略时不落盘。 */
    private readonly file?: string,
  ) {}

  view(): SettingsView {
    const values: Record<string, SettingValue> = {};
    const groups = new Map<string, SettingGroupView>();
    for (const definition of DEFINITIONS) {
      const value = definition.get(this.config);
      values[definition.key] = value;
      let group = groups.get(definition.group.id);
      if (!group) {
        group = { ...definition.group, items: [] };
        groups.set(definition.group.id, group);
      }
      const item: SettingItemView = {
        key: definition.key,
        label: definition.label,
        description: definition.description,
        type: definition.kind,
        value,
      };
      if (definition.options) item.options = definition.options(this.config);
      if (definition.min !== undefined) item.min = definition.min;
      if (definition.max !== undefined) item.max = definition.max;
      if (definition.step !== undefined) item.step = definition.step;
      if (definition.placeholder !== undefined) item.placeholder = definition.placeholder;
      if (definition.unit !== undefined) item.unit = definition.unit;
      group.items.push(item);
    }
    const root = projectRoot();
    return {
      groups: [...groups.values()],
      values,
      runtime: { projectRoot: root, defaultWorkdir: effectiveDefaultWorkdirFor(this.config.workspace.defaultDir) },
    };
  }

  /** 串行执行更新，避免并发 PATCH 互相覆盖回滚快照或误删对方刚创建/使用的目录。 */
  update(body: unknown): Promise<SettingsView> {
    const run = this.updateQueue.then(
      () => this.performUpdate(body),
      () => this.performUpdate(body),
    );
    this.updateQueue = run.catch(() => undefined);
    return run;
  }

  private async performUpdate(body: unknown): Promise<SettingsView> {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new AppError("BAD_REQUEST", "请求体必须是 JSON 对象");
    }
    const record = body as Record<string, unknown>;
    let updates: Record<string, unknown>;
    if (record.values !== undefined) {
      if (!record.values || typeof record.values !== "object" || Array.isArray(record.values)) {
        throw new AppError("BAD_REQUEST", "values 必须是键值对象");
      }
      updates = record.values as Record<string, unknown>;
    } else if (typeof record.key === "string") {
      updates = { [record.key]: record.value };
    } else {
      throw new AppError("BAD_REQUEST", "请提供 values 对象或 key/value");
    }
    const entries = Object.entries(updates);
    if (entries.length === 0) throw new AppError("BAD_REQUEST", "没有需要修改的设置项");

    // 第一阶段：纯值校验。任何一项失败都不产生文件系统副作用。
    const normalized: { definition: SettingDefinition; value: SettingValue }[] = [];
    for (const [key, raw] of entries) {
      const definition = DEFINITIONS_BY_KEY.get(key);
      if (!definition) throw new AppError("BAD_REQUEST", `未知设置项：${key}`);
      normalized.push({ definition, value: definition.validate(raw) });
    }

    // 第二阶段：校验全部通过后再执行持久准备（创建目录/写探针）；失败时清理本次新建内容。
    const cleanups: Array<() => Promise<void>> = [];
    try {
      for (const { definition, value } of normalized) {
        if (!definition.prepare) continue;
        const cleanup = await definition.prepare(value);
        if (typeof cleanup === "function") cleanups.push(cleanup);
      }
      // 回滚必须恢复修改前的原始配置值，不能用展示用 getter（workspace.defaultDir 会返回 effective 路径）。
      const snapshot = JSON.parse(JSON.stringify(this.config)) as AppConfig;
      normalized.forEach(({ definition, value }) => definition.set(this.config, value));
      try {
        if (this.file) saveConfig(this.config, this.file);
      } catch (err) {
        Object.assign(this.config, snapshot);
        throw new Error(`保存配置失败：${(err as Error).message}`);
      }
    } catch (err) {
      for (const cleanup of cleanups.reverse()) {
        try {
          await cleanup();
        } catch {
          /* 清理尽力而为，不覆盖原始错误 */
        }
      }
      throw err;
    }
    // 配置保存成功后才切换运行期覆盖；保存失败时旧目录继续生效。
    setRuntimeDefaultWorkdir(this.config.workspace.defaultDir);
    if (this.config.workspace.defaultDir) {
      rememberUsableDefaultWorkdir(this.config.workspace.defaultDir, this.config.workspace.defaultDir);
    }
    return this.view();
  }
}

export const SETTING_DEFINITIONS = DEFINITIONS;
