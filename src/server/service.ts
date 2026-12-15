import { SerialPort } from "serialport";
import { Readable } from "node:stream";
import { Journal } from "../core/journal";
import { SerialAdapter } from "../adapters/serial";
import { ShellAdapter } from "../adapters/shell";
import { resolveShell } from "../core/shells";
import { AppError } from "../core/errors";
import { deviceKeyOfPort } from "../core/ports";
import { ensureDefaultWorkdir } from "../core/workspace";
import type { AppConfig } from "../config";
import type { Session } from "../core/session";
import type { SessionRegistry } from "../core/registry";
import type { Source } from "../core/types";

export interface CreateRequest {
  kind: "serial" | "shell";
  name?: string;
  params: Record<string, unknown>;
  createdBy: "operator" | "agent";
  deviceKey?: string;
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
  reconnect?(session: Session): Promise<void>;
  reconfigure?(session: Session, patch: ReconfigureRequest): Promise<void>;
  /** 导出完整日志（服务端 journal 的 out 数据流），没有 journal 时返回 null */
  exportStream?(session: Session): Readable | null;
  close(session: Session): Promise<void>;
}

interface Attached {
  adapter: SerialAdapter | null;
  shell: ShellAdapter | null;
}

export class DefaultSessionService implements SessionService {
  private readonly attached = new Map<string, Attached>();
  private readonly journals = new Map<string, Journal>();

  constructor(
    private readonly registry: SessionRegistry,
    private readonly config: AppConfig,
  ) {}

  async create(input: CreateRequest): Promise<Session> {
    const params = input.kind === "shell" ? this.withDefaultCwd(input.params) : input.params;
    const session = this.registry.create({
      id: undefined,
      name: input.name,
      kind: input.kind,
      params,
      createdBy: input.createdBy,
      deviceKey: input.deviceKey,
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
    return session;
  }

  /** 本地终端未选择工作目录（缺省或空串）时落到 <项目根>/tmp_cli，并写回会话参数便于查看。 */
  private withDefaultCwd(params: Record<string, unknown>): Record<string, unknown> {
    const cwd = params.cwd;
    if (typeof cwd === "string" && cwd !== "") return params;
    return { ...params, cwd: ensureDefaultWorkdir() };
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
    return new ShellAdapter(
      {
        shell: spec.command,
        args: [...spec.args, ...((params.args as string[] | undefined) ?? [])],
        cwd: (params.cwd as string | undefined) || ensureDefaultWorkdir(),
        cols: (params.cols as number) ?? 120,
        rows: (params.rows as number) ?? 30,
      },
      {
        onData: (b: Uint8Array) => session.appendOut(b, "process"),
        onSys: (event: string, detail?: unknown) => session.appendSys(event, detail),
        onExit: () => session.setState("closed"),
      },
    );
  }

  async reconfigure(session: Session, patch: ReconfigureRequest): Promise<void> {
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
        session.setState("reconnecting");
        await rec.adapter?.close();
        try {
          rec.adapter = this.buildSerial(session, next);
          await rec.adapter.open();
          session.params = next;
          this.registry.rebindDevice(session.id, nextKey);
          session.setState("running");
        } catch (err) {
          // 新参数没连上：配置保持原样，并尝试按旧参数把原端口接回来
          rec.adapter = this.buildSerial(session, session.params);
          try {
            await rec.adapter.open();
            session.setState("running");
          } catch {
            session.setState("failed");
          }
          throw err;
        }
        return;
      }
    } else {
      if (patch.shell !== undefined) next.shell = patch.shell;
      if (patch.cwd !== undefined) next.cwd = patch.cwd === "" ? ensureDefaultWorkdir() : patch.cwd;
      else if (next.cwd === undefined || next.cwd === "") next.cwd = ensureDefaultWorkdir();
      const changed = patch.shell !== undefined || patch.cwd !== undefined;
      if (changed) {
        session.appendSys("reconfigure", { ...detail, shell: next.shell, cwd: next.cwd });
        await rec.shell?.close();
        try {
          rec.shell = this.buildShell(session, next);
          await rec.shell.start();
          session.params = next;
          session.setState("running");
        } catch (err) {
          session.setState("failed");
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

  async reconnect(session: Session): Promise<void> {
    const rec = this.attached.get(session.id);
    if (!rec) throw new AppError("SESSION_NOT_FOUND", "session is not attached");
    session.appendSys("reconnect", { by: "user" });
    if (!rec.adapter) {
      // 本地终端没有「连接」可重开：进程还在原地，客户端自己重订阅就够了
      return;
    }
    session.setState("reconnecting");
    try {
      await rec.adapter.close();
      await rec.adapter.open();
      session.setState("running");
    } catch (err) {
      session.setState("failed");
      throw err;
    }
  }

  async close(session: Session): Promise<void> {
    const journal = this.journals.get(session.id);
    this.journals.delete(session.id);
    await journal?.close();
    const rec = this.attached.get(session.id);
    this.attached.delete(session.id);
    if (rec?.adapter) await rec.adapter.close();
    if (rec?.shell) await rec.shell.close();
    session.close();
    this.registry.remove(session.id);
  }
}
