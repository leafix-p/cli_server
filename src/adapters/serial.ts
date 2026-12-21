import { AppError } from "../core/errors";
import type { Encoding } from "../core/types";

export interface SerialOptions {
  path?: string;
  match?: { vendorId?: string; productId?: string; serialNumber?: string };
  baudRate: number;
  dataBits?: 5 | 6 | 7 | 8;
  stopBits?: 1 | 2;
  parity?: "none" | "even" | "odd" | "mark" | "space";
  rtscts?: boolean;
  encoding?: Encoding;
  reconnect?: { enabled?: boolean; maxDelayMs?: number };
}

export interface SerialHooks {
  onData(bytes: Uint8Array): void;
  onSys(event: string, detail?: unknown): void;
  /** 连接状态变化：自动重连中 / 自动重连成功 / 重连被禁用而停止。 */
  onLinkState?: (state: "reconnecting" | "running" | "failed") => void;
}

export interface PortLike {
  open(cb: (err?: Error | null) => void): void;
  close(cb: (err?: Error | null) => void): void;
  write(data: Uint8Array, cb?: (err?: Error | null) => void): boolean;
  set(opts: Record<string, unknown>, cb?: (err?: Error | null) => void): unknown;
  on(event: string, cb: (...args: any[]) => void): unknown;
}

export type PortFactory = (opts: Record<string, unknown>) => PortLike;

export function mapSerialError(err: NodeJS.ErrnoException): AppError {
  const code = err.code ?? "";
  const msg = err.message ?? "";
  if (code === "EACCES" || code === "EBUSY" || code === "EPERM" || /access denied|cannot open/i.test(msg)) {
    return new AppError("PORT_BUSY", msg, { cause: code });
  }
  if (code === "ENOENT" || /file not found|no such file|not found/i.test(msg)) {
    return new AppError("PORT_NOT_FOUND", msg, { cause: code });
  }
  return new AppError("PORT_BUSY", msg, { cause: code });
}

const RECONNECT_BASE_MS = 200;
const RECONNECT_MAX_MS = 5000;

export class SerialAdapter {
  private port: PortLike | null = null;
  private closed = false;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly opts: SerialOptions,
    private readonly hooks: SerialHooks,
    private readonly createPort: PortFactory,
  ) {}

  async open(): Promise<void> {
    this.closed = false;
    if (!this.opts.path) {
      throw new AppError("BAD_REQUEST", "serial adapter needs a path or match");
    }
    const port = this.createPort({
      path: this.opts.path,
      baudRate: this.opts.baudRate,
      dataBits: this.opts.dataBits ?? 8,
      stopBits: this.opts.stopBits ?? 1,
      parity: this.opts.parity ?? "none",
      rtscts: this.opts.rtscts ?? false,
      autoOpen: false,
    });
    await new Promise<void>((resolve, reject) => {
      port.open((err) => {
        if (err) return reject(mapSerialError(err as NodeJS.ErrnoException));
        resolve();
      });
    });
    if (this.closed) {
      // 打开期间会话被删除/重配：立即关闭新端口，避免句柄泄漏到已丢弃的 adapter。
      try {
        await new Promise<void>((resolve) => port.close(() => resolve()));
      } catch {
        /* 端口可能已自行关闭 */
      }
      throw new AppError("BAD_REQUEST", "serial port closed while opening");
    }
    this.port = port;
    const wasAutoReconnect = this.reconnectAttempt > 0;
    this.reconnectAttempt = 0;
    port.on("data", (d: Uint8Array | Buffer) => {
      if (this.port !== port) return;
      this.hooks.onData(new Uint8Array(d));
    });
    port.on("error", (err: Error) => {
      if (this.port !== port) return;
      this.onPortError(err);
    });
    port.on("close", () => {
      if (this.port !== port) return;
      this.onPortError(new Error("port closed"));
    });
    this.hooks.onSys("connected", { path: this.opts.path });
    if (wasAutoReconnect) this.hooks.onLinkState?.("running");
  }

  private reconnectSettings(): { enabled: boolean; maxDelayMs: number } {
    const cfg = this.opts.reconnect;
    const enabled = cfg?.enabled !== false;
    const raw = cfg?.maxDelayMs;
    const maxDelayMs = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : RECONNECT_MAX_MS;
    return { enabled, maxDelayMs };
  }

  private onPortError(err: Error): void {
    if (this.closed) return;
    this.hooks.onSys("disconnected", { message: err.message });
    this.port = null;
    const { enabled } = this.reconnectSettings();
    if (!enabled) {
      this.hooks.onLinkState?.("failed");
      return;
    }
    this.hooks.onLinkState?.("reconnecting");
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const { enabled, maxDelayMs } = this.reconnectSettings();
    if (!enabled) return;
    const delay = Math.max(1, Math.min(RECONNECT_BASE_MS * 2 ** this.reconnectAttempt, maxDelayMs));
    this.reconnectAttempt += 1;
    this.hooks.onSys("reconnecting", { delayMs: delay, attempt: this.reconnectAttempt });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open().catch(() => this.scheduleReconnect());
    }, delay);
    this.reconnectTimer.unref?.();
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (!this.port) throw new AppError("BAD_REQUEST", "serial port is not open");
    await new Promise<void>((resolve, reject) => {
      this.port!.write(bytes, (err) => {
        if (err) return reject(mapSerialError(err as NodeJS.ErrnoException));
        resolve();
      });
    });
  }

  async setDtr(value: boolean): Promise<void> {
    if (!this.port) throw new AppError("BAD_REQUEST", "serial port is not open");
    await new Promise<void>((resolve, reject) => {
      this.port!.set({ dtr: value }, (err) => (err ? reject(err) : resolve()));
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.reconnectAttempt = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const port = this.port;
    this.port = null;
    if (!port) return;
    await new Promise<void>((resolve) => port.close(() => resolve()));
  }
}
