import { SerialPort } from "serialport";
import { Readable } from "node:stream";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { Journal } from "../core/journal";
import { SerialAdapter } from "../adapters/serial";
import { ShellAdapter } from "../adapters/shell";
import { powershellFamily, resolveShell } from "../core/shells";
import { AppError } from "../core/errors";
import { deviceKeyOfPort } from "../core/ports";
import { ensureDefaultWorkdirFor, ensureDefaultWorkdirForAsync } from "../core/workspace";
import type { AppConfig } from "../config";
import type { Session } from "../core/session";
import type { SessionRegistry } from "../core/registry";
import type { Source } from "../core/types";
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
  readonly emitsSessionEvents = true;

  constructor(
    private readonly registry: SessionRegistry,
    private readonly config: AppConfig,
    private readonly events?: EventHub,
  ) {}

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
      if (!this.events || creating) return;
      const deleted = this.deletingActors.has(session);
      const effectiveActor = deleted
        ? (actor ?? this.deletingActors.get(session) ?? null)
        : (actor ?? null);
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
          throw err;
        }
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
          throw err;
        }
        return;
      }
    }

    if (Object.keys(detail).length > 0) session.appendSys("reconfigure", detail);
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
    } finally {
      this.intentionalShellClose.delete(session);
      this.deletingActors.delete(session);
    }
  }
}
