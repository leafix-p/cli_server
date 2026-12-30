import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { safeStorage } from "electron";
import shortcutsCore, { type SessionMenuShortcutOverrides } from "../shared/session-shortcuts-core.cjs";
import { LOCAL_PROFILE_ID, normalizeCloseAction, normalizeFontInput, normalizeOpacity, normalizeProfileInput, migrateLegacyOpacity, PREFS_SCHEMA_VERSION, type CloseAction, type RectLike } from "./shared";

export interface StoredProfile {
  id: string;
  name: string;
  url: string;
  /** safeStorage 加密后的 token（base64），磁盘上不出现明文 */
  tokenSealed: string;
  createdAt: string;
  updatedAt: string;
}

/** 可以安全交给渲染层/连接管理窗口的资料视图：绝不含 token。 */
export interface ProfileView {
  id: string;
  name: string;
  url: string;
  updatedAt: string;
}

export interface WindowState extends Partial<RectLike> {
  maximized?: boolean;
}

export interface DesktopPrefs {
  version: 2;
  /** 上次内嵌引擎使用的端口；下次优先复用，保证 Web 控制台的 localStorage（主题等）跟着同一 origin */
  embeddedPort?: number;
  /** 是否让内嵌引擎监听 0.0.0.0；默认 false，只监听回环 */
  allowLan: boolean;
  activeProfileId: string;
  profiles: StoredProfile[];
  window?: WindowState;
  theme?: "dark" | "light";
  /** 界面字体（字体名称或字体栈；空表示使用默认界面字体）。 */
  uiFont?: string;
  /** 终端字体（字体名称或字体栈；空表示使用默认终端字体）。 */
  termFont?: string;
  /** 会话右键菜单快捷键覆盖项；缺失字段跟随当前平台默认值，null 表示禁用。 */
  sessionMenuShortcuts?: SessionMenuShortcutOverrides;
  closeAction: CloseAction;
  /** 主窗口不透明度百分比（20–100），默认 99。 */
  opacity: number;
}

function defaults(): DesktopPrefs {
  return { version: PREFS_SCHEMA_VERSION, allowLan: false, activeProfileId: LOCAL_PROFILE_ID, profiles: [], closeAction: "ask", opacity: normalizeOpacity(undefined) };
}

export function encryptToken(token: string): string {
  if (!token) throw new Error("token 不能为空");
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("系统安全存储不可用，无法加密保存 token；本次可先直接连接，暂不保存到磁盘");
  }
  return safeStorage.encryptString(token).toString("base64");
}

export function decryptToken(sealed: string): string {
  if (!sealed) return "";
  if (!safeStorage.isEncryptionAvailable()) throw new Error("系统安全存储当前不可用，无法读取已保存的 token");
  try {
    return safeStorage.decryptString(Buffer.from(sealed, "base64"));
  } catch {
    throw new Error("已保存的 token 无法解密（可能换了系统账户或系统密钥已变更），请重新编辑该连接并填写 token");
  }
}

export class DesktopStore {
  readonly dir: string;
  readonly file: string;
  prefs: DesktopPrefs;
  /** 加载时是否把旧版偏好结构（含旧默认不透明度）迁移到了 v2，需在构造后写回一次。 */
  private migrated = false;

  constructor(userDataDir: string) {
    this.dir = userDataDir;
    this.file = path.join(userDataDir, "desktop-prefs.json");
    this.prefs = this.load();
    if (this.migrated) {
      try {
        this.save();
      } catch (err) {
        // 迁移写回失败不阻断启动：内存里已是迁移后的值，下次保存会再写。
        console.error(`写回迁移后的桌面偏好失败：${(err as Error).message}`);
      }
    }
  }

  private load(): DesktopPrefs {
    const base = defaults();
    try {
      if (!existsSync(this.file)) return base;
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<Omit<DesktopPrefs, "version">> & { version?: unknown };
      const profiles = Array.isArray(raw.profiles)
        ? raw.profiles.filter(
            (p): p is StoredProfile =>
              !!p &&
              typeof p.id === "string" &&
              typeof p.name === "string" &&
              typeof p.url === "string" &&
              typeof p.tokenSealed === "string" &&
              p.id !== LOCAL_PROFILE_ID,
          )
        : [];
      const active = typeof raw.activeProfileId === "string" && (raw.activeProfileId === LOCAL_PROFILE_ID || profiles.some((p) => p.id === raw.activeProfileId)) ? raw.activeProfileId : LOCAL_PROFILE_ID;
      const savedVersion = raw.version;
      this.migrated = savedVersion !== PREFS_SCHEMA_VERSION;
      const sessionMenuShortcuts = shortcutsCore.normalizeOverrides(raw.sessionMenuShortcuts);
      return {
        version: PREFS_SCHEMA_VERSION,
        embeddedPort: typeof raw.embeddedPort === "number" && Number.isInteger(raw.embeddedPort) && raw.embeddedPort > 0 && raw.embeddedPort < 65536 ? raw.embeddedPort : undefined,
        allowLan: raw.allowLan === true,
        activeProfileId: active,
        profiles,
        window: raw.window && typeof raw.window === "object" ? raw.window : undefined,
        theme: raw.theme === "light" || raw.theme === "dark" ? raw.theme : undefined,
        uiFont: normalizeFontInput(raw.uiFont) || undefined,
        termFont: normalizeFontInput(raw.termFont) || undefined,
        sessionMenuShortcuts: Object.keys(sessionMenuShortcuts).length > 0 ? sessionMenuShortcuts : undefined,
        closeAction: normalizeCloseAction(raw.closeAction),
        opacity: migrateLegacyOpacity(raw.opacity, savedVersion),
      };
    } catch {
      // 配置文件损坏：备份后回到默认值，不阻塞启动
      try {
        if (existsSync(this.file)) renameSync(this.file, `${this.file}.broken-${Date.now()}`);
      } catch {
        /* ignore */
      }
      return base;
    }
  }

  save(): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(this.prefs, null, 2), "utf8");
    renameSync(tmp, this.file);
  }

  views(): ProfileView[] {
    return this.prefs.profiles.map((p) => ({ id: p.id, name: p.name, url: p.url, updatedAt: p.updatedAt }));
  }

  getRemote(id: string): StoredProfile | undefined {
    return this.prefs.profiles.find((p) => p.id === id);
  }

  /**
   * 新建或更新远程连接。输入来自渲染层，必须当作不可信数据重新校验。
   * 更新时 token 留空表示沿用旧值；加密失败不落盘。
   */
  saveRemote(input: { id?: unknown; name?: unknown; url?: unknown; token?: unknown }): { profile: ProfileView; created: boolean } {
    const id = typeof input.id === "string" && input.id ? input.id : undefined;
    const existing = id ? this.getRemote(id) : undefined;
    if (id && !existing) throw new Error("要编辑的连接不存在或已被删除");
    const normalized = normalizeProfileInput(input, { requireToken: !existing });
    if (!normalized.ok) throw new Error(normalized.error);
    const { name, url, token } = normalized.value;
    const now = new Date().toISOString();
    let sealed: string;
    if (token) sealed = encryptToken(token);
    else if (existing) sealed = existing.tokenSealed;
    else throw new Error("请填写访问 token");

    if (existing) {
      existing.name = name;
      existing.url = url;
      existing.tokenSealed = sealed;
      existing.updatedAt = now;
      this.save();
      return { profile: { id: existing.id, name, url, updatedAt: now }, created: false };
    }
    const profile: StoredProfile = { id: randomUUID(), name, url, tokenSealed: sealed, createdAt: now, updatedAt: now };
    this.prefs.profiles.push(profile);
    this.save();
    return { profile: { id: profile.id, name, url, updatedAt: now }, created: true };
  }

  removeRemote(id: string): void {
    const before = this.prefs.profiles.length;
    this.prefs.profiles = this.prefs.profiles.filter((p) => p.id !== id);
    if (this.prefs.profiles.length === before) return;
    if (this.prefs.activeProfileId === id) this.prefs.activeProfileId = LOCAL_PROFILE_ID;
    this.save();
  }

  remoteToken(id: string): string {
    const p = this.getRemote(id);
    if (!p) throw new Error("连接不存在");
    return decryptToken(p.tokenSealed);
  }

  setActive(id: string): void {
    if (id !== LOCAL_PROFILE_ID && !this.getRemote(id)) throw new Error("连接不存在");
    this.prefs.activeProfileId = id;
    this.save();
  }
}
