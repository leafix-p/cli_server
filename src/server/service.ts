import { SerialPort } from "serialport";
import { Journal } from "../core/journal";
import { SerialAdapter } from "../adapters/serial";
import { ShellAdapter } from "../adapters/shell";
import { resolveShell } from "../core/shells";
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

export interface SessionService {
  create(input: CreateRequest): Promise<Session>;
  write(session: Session, bytes: Uint8Array, source: "human" | "agent"): Promise<void>;
  signal(session: Session, kind: string): Promise<void>;
  resize?(session: Session, cols: number, rows: number): void;
  close(session: Session): Promise<void>;
}

interface Attached {
  adapter: { write(b: Uint8Array): Promise<void>; close(): Promise<void> } | null;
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
    const session = this.registry.create({
      id: undefined,
      name: input.name,
      kind: input.kind,
      params: input.params,
      createdBy: input.createdBy,
      deviceKey: input.deviceKey,
    });
    const journal = new Journal(this.config.dataDir, session.id);
    this.journals.set(session.id, journal);
    session.subscribe((chunk) => journal.append(chunk));

    const hooks = {
      onData: (b: Uint8Array) => session.appendOut(b, input.kind === "serial" ? "device" : "process"),
      onSys: (event: string, detail?: unknown) => session.appendSys(event, detail),
      onExit: () => session.setState("closed"),
    };
    try {
      if (input.kind === "serial") {
        const adapter = new SerialAdapter(
          {
            path: input.params.path as string | undefined,
            match: input.params.match as { vendorId?: string; productId?: string } | undefined,
            baudRate: (input.params.baudRate as number) ?? 115200,
            dataBits: input.params.dataBits as 8 | undefined,
            stopBits: input.params.stopBits as 1 | 2 | undefined,
            parity: input.params.parity as "none" | undefined,
            rtscts: input.params.rtscts as boolean | undefined,
            encoding: this.config.defaults.encoding,
          },
          { onData: hooks.onData, onSys: hooks.onSys },
          (opts) => new SerialPort(opts as ConstructorParameters<typeof SerialPort>[0]) as never,
        );
        await adapter.open();
        this.attached.set(session.id, { adapter, shell: null });
        session.setState("running");
      } else {
        const spec = resolveShell(
          input.params.shell as string | undefined,
          this.config.shell.default,
        );
        const shell = new ShellAdapter(
          {
            shell: spec.command,
            args: [...spec.args, ...((input.params.args as string[] | undefined) ?? [])],
            cwd: input.params.cwd as string | undefined,
            cols: (input.params.cols as number) ?? 120,
            rows: (input.params.rows as number) ?? 30,
          },
          hooks,
        );
        await shell.start();
        this.attached.set(session.id, { adapter: null, shell });
        session.setState("running");
      }
    } catch (err) {
      this.registry.remove(session.id);
      throw err;
    }
    return session;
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
