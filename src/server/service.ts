import { SerialPort } from "serialport";
import { Readable } from "node:stream";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { Journal, SessionMetaStore, type SessionMeta } from "../core/journal";
import { SerialAdapter } from "../adapters/serial";
import { ShellAdapter } from "../adapters/shell";
import { powershellFamily, resolveShell } from "../core/shells";
import { AppError } from "../core/errors";
import { deviceKeyOfPort } from "../core/ports";
import { ensureDefaultWorkdirFor, ensureDefaultWorkdirForAsync } from "../core/workspace";
import type { AppConfig } from "../config";
import type { Session } from "../core/session";
import type { SessionRegistry } from "../core/registry";
import type { Chunk, Source } from "../core/types";
import type { EventHub } from "./events";

export interface CreateRequest {
  kind: "serial" | "shell";
  name?: string;
  params: Record<string, unknown>;
  createdBy: "operator" | "agent";
  deviceKey?: string;
  createdByActor?: string;
  createdByConnectionId?: string | null;
}

/** 会话设置：改名只改元数据；改连接参数会重开串口 / 重启终端进程。 */
export interface ReconfigureRequest {
  name?: string;
  path?: string;
  baudRate?: number;
  shell?: string;
  cwd?: string;
}

export interface SessionService {
  create(input: CreateRequest): Promise<Session>;
  write(session: Session, bytes: Uint8Array, source: "human" | "agent"): Promise<void>;
  signal(session: Session, kind: string): Promise<void>;
  resize?(session: Session, cols: number, rows: number): void;
  /** 重建连接：串口关闭后重新打开；shell 只记事件，不重启进程。 */
  reconnect?(session: Session, actor?: string | null): Promise<void>;
  reconfigure?(session: Session, patch: ReconfigureRequest, actor?: string | null): Promise<void>;
  /** 导出完整日志（服务端 journal 的 out 数据流），没有 journal 时返回 null */
  exportStream?(session: Session): Readable | null;
  /** 仅改元数据（如 writerPolicy）后刷新持久化会话元数据。 */
  touch?(session: Session): void;
  /** 从 dataDir 的会话元数据与 journal 恢复上次退出时的活跃会话（仅 --restore 启动时调用）。 */
  restore?(): Promise<void>;
  /** 优雅退出：等待元数据落盘并 flush 所有 journal。 */
  shutdown?(): Promise<void>;
  close(session: Session, actor?: string | null): Promise<void>;
  /**
   * 为 true 表示该实现已把会话生命周期事件（created/state/closed自然退出）写入 events；
   * 路由据此避免对 created/deleted 重复发事件。自定义/测试服务可省略，由路由兜底。
   */
  readonly emitsSessionEvents?: boolean;
}

interface Attached {
  adapter: SerialAdapter | null;
  shell: ShellAdapter | null;
}

export class DefaultSessionService implements SessionService {
  private readonly attached = new Map<string, Attached>();
  private readonly journals = new Map<string, Journal>();
  private readonly closedEmitted = new WeakSet<Session>();
  /** DELETE 进行中的会话 → 删除者 actor（用于 close 期间任何状态回调都归属于删除者）。 */
  private readonly deletingActors = new Map<Session, string | null>();
  /** 正在被主动关闭/替换的 shell：其 onExit 是预期内的，不得把会话提前标成 closed/process_exit。 */
  private readonly intentionalShellClose = new WeakSet<Session>();
  private readonly metaStore: SessionMetaStore;
  /** 元数据写盘串行队列：会话状态变化可能密集触发，保证最后一次写入包含最新会话列表。 */
  private metaChain: Promise<void> = Promise.resolve();
  /** 自上次写盘以来会话列表是否发生变化；为空且无变化时退出不覆盖磁盘上已保存的会话。 */
  private metaDirty = false;
  readonly emitsSessionEvents = true;

  constructor(
    private readonly registry: SessionRegistry,
    private readonly config: AppConfig,
    private readonly events?: EventHub,
  ) {
    this.metaStore = new SessionMetaStore(config.dataDir);
  }

  /** 把当前内存会话列表写入 <dataDir>/sessions.json，供下次 --restore 恢复。 */
  private persistMeta(): Promise<void> {
    this.metaDirty = true;
    this.metaChain = this.metaChain
      .then(async () => {
        this.metaDirty = false;
        const meta: Record<string, SessionMeta> = {};
        for (const session of this.registry.list()) {
          meta[session.id] = {
            id: session.id,
            kind: session.kind,
            name: session.name,
            params: session.params,
            createdBy: session.createdBy,
            lastSeq: session.lastSeq,
            state: session.state,
            createdAt: session.createdAt,
            createdByActor: session.createdByActor,
            createdByConnectionId: session.createdByConnectionId,
          };
        }
        await this.metaStore.save(meta);
      })
      .catch((err) => {
        // 元数据写盘失败不能影响正在进行的会话操作；仅记录日志。
        console.error(`[sessions] 保存会话元数据失败：${(err as Error)?.message ?? err}`);
      });
    return this.metaChain;
  }

  touch(_session: Session): void {
    void this.persistMeta();
  }

  /** 把一次状态变化广播到事件中心（created 阶段由 create 单独抑制）。 */
  private emitStateChange(session: Session, next: Session["state"], prev: Session["state"], actor: string | null): void {
    if (!this.events) return;
    const deleted = this.deletingActors.has(session);
    const effectiveActor = deleted ? (actor ?? this.deletingActors.get(session) ?? null) : (actor ?? null);
    this.events.emit({
      type: "session_state",
      sessionId: session.id,
      actor: effectiveActor,
      data: { from: prev, to: next },
    });
    if (next === "closed" && !this.closedEmitted.has(session)) {
      this.closedEmitted.add(session);
      this.events.emit({
        type: "session_closed",
        sessionId: session.id,
        actor: deleted ? effectiveActor : null,
        data: { reason: deleted ? "deleted" : "process_exit" },
      });
    }
  }

  async create(input: CreateRequest): Promise<Session> {
    const params = input.kind === "shell" ? await this.withDefaultCwd(input.params) : input.params;
    const session = this.registry.create({
      id: undefined,
      name: input.name,
      kind: input.kind,
      params,
      createdBy: input.createdBy,
      deviceKey: input.deviceKey,
      createdByActor: input.createdByActor,
      createdByConnectionId: input.createdByConnectionId,
    });
    let creating = true;
    session.onStateChange((next, prev, actor) => {
      void this.persistMeta();
      if (creating) return;
      this.emitStateChange(session, next, prev, actor);
    });
    const journal = new Journal(this.config.dataDir, session.id);
    this.journals.set(session.id, journal);
    session.subscribe((chunk) => journal.append(chunk));

    try {
      if (input.kind === "serial") {
        const adapter = this.buildSerial(session, params);
        await adapter.open();
        this.attached.set(session.id, { adapter, shell: null });
      } else {
        const shell = this.buildShell(session, params);
        await shell.start();
        this.attached.set(session.id, { adapter: null, shell });
      }
      session.setState("running");
    } catch (err) {
      this.registry.remove(session.id);
      throw err;
    }
    creating = false;
    this.events?.emit({
      type: "session_created",
      sessionId: session.id,
      actor:
        input.createdByActor ??
        (input.createdBy === "operator" ? "static:operator" : "static:agent"),
      data: {
        kind: input.kind,
        name: session.name ?? null,
        state: "running",
        createdBy: session.createdBy,
        createdByConnectionId: session.createdByConnectionId,
      },
    });
    await this.persistMeta();
    return session;
  }

  /** 本地终端未选择工作目录（缺省或空串）时落到默认工作目录，并写回会话参数便于查看。 */
  private async withDefaultCwd(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cwd = params.cwd;
    if (typeof cwd === "string" && cwd !== "") return params;
    return { ...params, cwd: await ensureDefaultWorkdirForAsync(this.config.workspace?.defaultDir) };
  }

  private buildSerial(session: Session, params: Record<string, unknown>): SerialAdapter {
    return new SerialAdapter(
      {
        path: params.path as string | undefined,
        match: params.match as { vendorId?: string; productId?: string } | undefined,
        baudRate: (params.baudRate as number) ?? 115200,
        dataBits: params.dataBits as 8 | undefined,
        stopBits: params.stopBits as 1 | 2 | undefined,
        parity: params.parity as "none" | undefined,
        rtscts: params.rtscts as boolean | undefined,
        encoding: this.config.defaults.encoding,
      },
      {
        onData: (b: Uint8Array) => session.appendOut(b, "device"),
        onSys: (event: string, detail?: unknown) => session.appendSys(event, detail),
      },
      (opts) => new SerialPort(opts as ConstructorParameters<typeof SerialPort>[0]) as never,
    );
  }

  private buildShell(session: Session, params: Record<string, unknown>): ShellAdapter {
    const spec = resolveShell(params.shell as string | undefined, this.config.shell.default);
    const args = [...spec.args, ...((params.args as string[] | undefined) ?? [])];
    // Windows PowerShell / pwsh 的 PSReadLine 默认读写 %APPDATA% 下的全局历史文件；
    // 受限账户或便携版不可写时启动会报“访问被拒绝”并在提示符前混入转义残留。默认交互启动时
    // 把历史重定向到 broker 自己的可写数据目录；若连该目录也准备失败则仅在本次进程内关闭历史落盘。
    let psReadLineHistory: string | null | undefined;
    if (process.platform === "win32" && args.length === 0 && powershellFamily(spec.command)) {
      try {
        const dir = path.resolve(this.config.dataDir, "psreadline");
        mkdirSync(dir, { recursive: true });
        psReadLineHistory = path.join(dir, "ConsoleHost_history.txt");
      } catch {
        psReadLineHistory = null;
      }
    }
    return new ShellAdapter(
      {
        shell: spec.command,
        args,
        cwd: (params.cwd as string | undefined) || ensureDefaultWorkdirFor(this.config.workspace?.defaultDir),
        cols: (params.cols as number) ?? 120,
        rows: (params.rows as number) ?? 30,
        psReadLineHistory,
      },
      {
        onData: (b: Uint8Array) => session.appendOut(b, "process"),
        onSys: (event: string, detail?: unknown) => session.appendSys(event, detail),
        onExit: () => this.handleShellExit(session),
      },
    );
  }

  /** 终端进程退出回调；主动关闭/重配旧终端期间的预期退出不算会话自然退出。 */
  private handleShellExit(session: Session): void {
    if (this.intentionalShellClose.has(session)) return;
    session.setState("closed");
  }

  async reconfigure(
    session: Session,
    patch: ReconfigureRequest,
    actor: string | null = null,
  ): Promise<void> {
    const rec = this.attached.get(session.id);
    if (!rec) throw new AppError("SESSION_NOT_FOUND", "session is not attached");

    const next: Record<string, unknown> = { ...session.params };
    const detail: Record<string, unknown> = {};
    if (patch.name !== undefined) {
      session.name = patch.name;
      detail.name = patch.name;
    }

    if (session.kind === "serial") {
      if (patch.path !== undefined) next.path = patch.path;
      if (patch.baudRate !== undefined) next.baudRate = patch.baudRate;
      const changed = patch.path !== undefined || patch.baudRate !== undefined;
      if (changed) {
        const path = next.path as string | undefined;
        const baudRate = (next.baudRate as number | undefined) ?? 115200;
        if (!path) throw new AppError("BAD_REQUEST", "serial session needs a path");
        if (!Number.isSafeInteger(baudRate) || baudRate <= 0) {
          throw new AppError("BAD_REQUEST", "baudRate must be a positive integer");
        }
        session.appendSys("reconfigure", { ...detail, path, baudRate });
        // 换端口等于换设备：先确认新端口没被别的会话占着（旧映射稍后一起迁移）
        const nextKey = deviceKeyOfPort(path);
        const holder = this.registry.findByDevice(nextKey);
        if (holder && holder.id !== session.id) {
          throw new AppError("SESSION_EXISTS", `device ${nextKey} held by ${holder.id}`, { existingId: holder.id });
        }
        session.setState("reconnecting", actor);
        await rec.adapter?.close();
        try {
          rec.adapter = this.buildSerial(session, next);
          await rec.adapter.open();
          session.params = next;
          this.registry.rebindDevice(session.id, nextKey);
          session.setState("running", actor);
        } catch (err) {
          // 新参数没连上：配置保持原样，并尝试按旧参数把原端口接回来
          rec.adapter = this.buildSerial(session, session.params);
          try {
            await rec.adapter.open();
            session.setState("running", actor);
          } catch {
            session.setState("failed", actor);
          }
          void this.persistMeta();
          throw err;
        }
        await this.persistMeta();
        return;
      }
    } else {
      if (patch.shell !== undefined) next.shell = patch.shell;
      if (patch.cwd !== undefined) next.cwd = patch.cwd === "" ? await ensureDefaultWorkdirForAsync(this.config.workspace?.defaultDir) : patch.cwd;
      else if (next.cwd === undefined || next.cwd === "") next.cwd = await ensureDefaultWorkdirForAsync(this.config.workspace?.defaultDir);
      const changed = patch.shell !== undefined || patch.cwd !== undefined;
      if (changed) {
        session.appendSys("reconfigure", { ...detail, shell: next.shell, cwd: next.cwd });
        this.intentionalShellClose.add(session);
        try {
          await rec.shell?.close();
        } finally {
          this.intentionalShellClose.delete(session);
        }
        try {
          rec.shell = this.buildShell(session, next);
          await rec.shell.start();
          session.params = next;
          session.setState("running", actor);
        } catch (err) {
          session.setState("failed", actor);
          void this.persistMeta();
          throw err;
        }
        await this.persistMeta();
        return;
      }
    }

    if (Object.keys(detail).length > 0) session.appendSys("reconfigure", detail);
    await this.persistMeta();
  }

  async write(session: Session, bytes: Uint8Array, source: Source): Promise<void> {
    const rec = this.attached.get(session.id);
    session.appendIn(bytes, source);
    if (!rec) return;
    if (rec.adapter) await rec.adapter.write(bytes);
    else if (rec.shell) await rec.shell.write(bytes);
  }

  async signal(session: Session, kind: string): Promise<void> {
    const rec = this.attached.get(session.id);
    if (!rec) return;
    if (kind === "int") await this.write(session, new Uint8Array([0x03]), "agent");
    else if (kind === "break") await this.write(session, new Uint8Array([0x00]), "agent");
  }

  resize(session: Session, cols: number, rows: number): void {
    this.attached.get(session.id)?.shell?.resize(cols, rows);
  }

  exportStream(session: Session): Readable | null {
    const journal = this.journals.get(session.id);
    if (!journal) return null;
    return Readable.from(journal.outText(), { encoding: "utf8" });
  }

  async reconnect(session: Session, actor: string | null = null): Promise<void> {
    const rec = this.attached.get(session.id);
    if (!rec) throw new AppError("SESSION_NOT_FOUND", "session is not attached");
    session.appendSys("reconnect", { by: "user" });
    if (!rec.adapter) {
      // 本地终端没有「连接」可重开：进程还在原地，客户端自己重订阅就够了
      return;
    }
    session.setState("reconnecting", actor);
    try {
      await rec.adapter.close();
      await rec.adapter.open();
      session.setState("running", actor);
    } catch (err) {
      session.setState("failed", actor);
      throw err;
    }
  }

  /**
   * 启动时恢复上次退出前仍活跃的会话：
   * - 同 id 重建会话对象，从 journal 尾部回放历史并续接 seq；
   * - 串口按保存的参数重新打开，本地终端按原 shell/cwd 启动新的 PTY；
   * - 原终端进程/串口连接无法跨进程保留，恢复的是会话定义与最近输出历史；
   * - 已主动删除（元数据已移除）或已自然关闭（state=closed）的会话不会恢复。
   */
  async restore(): Promise<void> {
    let meta: Record<string, SessionMeta>;
    try {
      meta = await this.metaStore.load();
    } catch (err) {
      console.error(`[sessions] 读取会话元数据失败：${(err as Error)?.message ?? err}`);
      return;
    }
    const entries = Object.values(meta)
      .filter(
        (item): item is SessionMeta =>
          !!item &&
          typeof item.id === "string" &&
          item.id !== "" &&
          (item.kind === "serial" || item.kind === "shell") &&
          !!item.params &&
          typeof item.params === "object",
      )
      .filter((item) => item.state !== "closed")
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    for (const item of entries) {
      if (this.registry.get(item.id)) continue;
      try {
        await this.restoreOne(item);
      } catch (err) {
        console.error(`[sessions] 恢复会话 ${item.id} 失败：${(err as Error)?.message ?? err}`);
      }
    }
    await this.persistMeta();
  }

  private async restoreOne(meta: SessionMeta): Promise<void> {
    const journal = new Journal(this.config.dataDir, meta.id);
    // 读最近 ringBytes 的历史用于终端回放；同时取 journal 中最大 seq，避免 meta 落后导致 seq 重号。
    let tail: { chunks: Chunk[]; lastSeq: number };
    try {
      tail = await journal.readTail(this.config.defaults.ringBytes);
    } catch {
      tail = { chunks: [], lastSeq: 0 };
    }
    const startSeq = Math.max(
      typeof meta.lastSeq === "number" && Number.isFinite(meta.lastSeq) ? meta.lastSeq : 0,
      tail.lastSeq,
    );
    const params = { ...meta.params };
    const path = typeof params.path === "string" ? params.path : "";
    const deviceKey = meta.kind === "serial" && path ? deviceKeyOfPort(path) : undefined;
    const session = this.registry.create({
      id: meta.id,
      kind: meta.kind,
      name: typeof meta.name === "string" ? meta.name : undefined,
      params,
      createdBy: meta.createdBy === "agent" ? "agent" : "operator",
      deviceKey,
      createdAt: typeof meta.createdAt === "number" ? meta.createdAt : undefined,
      createdByActor: typeof meta.createdByActor === "string" ? meta.createdByActor : undefined,
      createdByConnectionId: typeof meta.createdByConnectionId === "string" ? meta.createdByConnectionId : null,
      startSeq,
    });
    let restoring = true;
    session.onStateChange((next, prev, actor) => {
      void this.persistMeta();
      if (restoring) return;
      this.emitStateChange(session, next, prev, actor);
    });
    session.restoreHistory(tail.chunks);
    this.journals.set(session.id, journal);
    session.subscribe((chunk) => journal.append(chunk));
    this.attached.set(session.id, { adapter: null, shell: null });
    try {
      if (session.kind === "serial") {
        if (!path) throw new AppError("BAD_REQUEST", "serial session needs a path");
        const adapter = this.buildSerial(session, params);
        this.attached.set(session.id, { adapter, shell: null });
        await adapter.open();
      } else {
        const shell = this.buildShell(session, params);
        this.attached.set(session.id, { adapter: null, shell });
        await shell.start();
      }
      session.setState("running");
      session.appendSys("restored", { from: meta.state ?? null, lastSeq: startSeq, historyChunks: tail.chunks.length });
    } catch (err) {
      // 串口重开失败时释放设备占用，让用户能改参数重试或新建同端口会话。
      if (session.kind === "serial") this.registry.rebindDevice(session.id, undefined);
      session.appendSys("restore_failed", { message: (err as Error)?.message ?? String(err) });
      session.setState("failed");
    } finally {
      restoring = false;
    }
  }

  /** 优雅退出：等待元数据落盘、把每个 journal 缓冲写盘（不删除 journal，供下次恢复）。 */
  async shutdown(): Promise<void> {
    await this.metaChain.catch(() => {});
    // 没有任何会话变化时不写 sessions.json：避免未启用 --restore 的空实例退出时清空上次保存的会话。
    if (this.metaDirty) await this.persistMeta();
    const journals = [...this.journals.values()];
    this.journals.clear();
    await Promise.allSettled(journals.map((journal) => journal.close()));
  }

  async close(session: Session, actor: string | null = null): Promise<void> {
    this.deletingActors.set(session, actor);
    this.intentionalShellClose.add(session);
    try {
      const journal = this.journals.get(session.id);
      this.journals.delete(session.id);
      try {
        await journal?.close();
      } catch (err) {
        // 日志收尾失败不应阻止会话关闭与设备释放。
        console.error(`[session ${session.id}] journal close failed: ${(err as Error)?.message ?? err}`);
      }
      const rec = this.attached.get(session.id);
      this.attached.delete(session.id);
      if (rec?.adapter) await rec.adapter.close();
      if (rec?.shell) await rec.shell.close();
      session.close(actor);
      this.registry.remove(session.id);
      await this.persistMeta();
    } finally {
      this.intentionalShellClose.delete(session);
      this.deletingActors.delete(session);
    }
  }
}
