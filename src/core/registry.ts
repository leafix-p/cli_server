import { randomBytes } from "node:crypto";
import { AppError } from "./errors";
import { Session } from "./session";

export interface RegistryOptions {
  ringBytes: number;
  maxSessions: number;
  ringBytesTotal: number;
}

export interface CreateSessionInput {
  id?: string;
  name?: string;
  kind: "serial" | "shell";
  params: Record<string, unknown>;
  createdBy: "operator" | "agent";
  deviceKey?: string;
}

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

export class SessionRegistry {
  private readonly sessions = new Map<string, Session>();
  private readonly byDevice = new Map<string, string>();

  constructor(private readonly opts: RegistryOptions) {}

  create(input: CreateSessionInput): Session {
    if (this.sessions.size >= this.opts.maxSessions) {
      throw new AppError("QUOTA_EXCEEDED", `max sessions ${this.opts.maxSessions}`);
    }
    const projected = this.sessions.size * this.opts.ringBytes + this.opts.ringBytes;
    if (projected > this.opts.ringBytesTotal) {
      throw new AppError("QUOTA_EXCEEDED", "ring memory budget exhausted");
    }
    if (input.deviceKey) {
      const holder = this.byDevice.get(input.deviceKey);
      if (holder && this.sessions.has(holder)) {
        throw new AppError("SESSION_EXISTS", `device ${input.deviceKey} held by ${holder}`, {
          existingId: holder,
        });
      }
    }
    const id = input.id ?? this.newId();
    if (this.sessions.has(id)) {
      throw new AppError("BAD_REQUEST", `session id ${id} already exists`);
    }
    const session = new Session({
      id,
      kind: input.kind,
      name: input.name,
      params: input.params,
      createdBy: input.createdBy,
      ringBytes: this.opts.ringBytes,
    });
    this.sessions.set(id, session);
    if (input.deviceKey) this.byDevice.set(input.deviceKey, id);
    return session;
  }

  private newId(): string {
    const bytes = randomBytes(6);
    let s = "";
    for (const b of bytes) s += ALPHABET[b % 32];
    return s;
  }

  get(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  list(): Session[] {
    return [...this.sessions.values()];
  }

  findByDevice(key: string): Session | undefined {
    const id = this.byDevice.get(key);
    return id ? this.sessions.get(id) : undefined;
  }

  /** 会话换了端口后同步占用映射：旧的解绑，新的绑上。 */
  rebindDevice(id: string, deviceKey: string | undefined): void {
    for (const [key, owner] of this.byDevice) {
      if (owner === id) this.byDevice.delete(key);
    }
    if (deviceKey) this.byDevice.set(deviceKey, id);
  }

  remove(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    this.sessions.delete(id);
    for (const [k, v] of this.byDevice) {
      if (v === id) this.byDevice.delete(k);
    }
    return true;
  }
}
