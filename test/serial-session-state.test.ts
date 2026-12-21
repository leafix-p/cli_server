import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const hoisted = vi.hoisted(() => {
  const ports: Array<{
    handlers: Map<string, Array<(...args: any[]) => void>>;
    emit(event: string, ...args: any[]): void;
  }> = [];
  class FakeSerialPort {
    handlers = new Map<string, Array<(...args: any[]) => void>>();
    constructor(public opts: Record<string, unknown>) {
      ports.push(this);
    }
    open(cb: (err?: Error | null) => void) {
      cb(null);
    }
    close(cb: (err?: Error | null) => void) {
      cb(null);
    }
    write(_data: Uint8Array, cb?: (err?: Error | null) => void) {
      cb?.(null);
      return true;
    }
    set(_opts: Record<string, unknown>, cb?: (err?: Error | null) => void) {
      cb?.(null);
      return undefined;
    }
    on(event: string, cb: (...args: any[]) => void) {
      const list = this.handlers.get(event) ?? [];
      list.push(cb);
      this.handlers.set(event, list);
    }
    emit(event: string, ...args: any[]) {
      for (const cb of this.handlers.get(event) ?? []) cb(...args);
    }
  }
  return { ports, FakeSerialPort };
});

vi.mock("serialport", () => ({ SerialPort: hoisted.FakeSerialPort }));

import { SessionRegistry } from "../src/core/registry";
import { DefaultSessionService } from "../src/server/service";
import { EventHub } from "../src/server/events";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function makeService(
  events?: EventHub,
  reconnect: { enabled?: boolean; maxDelayMs?: number } = { enabled: true, maxDelayMs: 50 },
) {
  const dir = mkdtempSync(path.join(tmpdir(), "ttyhub-serial-state-"));
  dirs.push(dir);
  const registry = new SessionRegistry({ ringBytes: 64 * 1024, maxSessions: 8, ringBytesTotal: 1024 * 1024 });
  const service = new DefaultSessionService(
    registry,
    {
      dataDir: dir,
      defaults: { encoding: "utf8" },
      shell: { default: "bash" },
      workspace: { defaultDir: "" },
      serial: { reconnect },
    } as never,
    events,
  );
  return { registry, service };
}

describe("串口自动重连与会话状态", () => {
  it("意外断开置 reconnecting，自动重连成功后回 running，并广播 session_state", async () => {
    const events = new EventHub();
    const { service } = makeService(events);
    const session = await service.create({
      kind: "serial",
      params: { path: "COM9", baudRate: 115200 },
      createdBy: "operator",
    });
    expect(session.state).toBe("running");
    const before = hoisted.ports.length;
    const port = hoisted.ports.at(-1)!;
    port.emit("error", new Error("unplugged"));
    expect(session.state).toBe("reconnecting");
    await new Promise((r) => setTimeout(r, 120));
    expect(hoisted.ports.length).toBe(before + 1);
    expect(session.state).toBe("running");
    const batch = await events.wait({
      since: 0,
      timeoutMs: 0,
      identity: {} as never,
      canSee: () => true,
    });
    const transitions = batch.events.filter((e) => e.type === "session_state").map((e) => e.data.to);
    expect(transitions).toContain("reconnecting");
    expect(transitions).toContain("running");
    await service.close(session, "op");
  });

  it("serial.reconnect.enabled=false 时断开不重连，会话置 failed", async () => {
    const { service } = makeService(undefined, { enabled: false });
    const session = await service.create({
      kind: "serial",
      params: { path: "COM10", baudRate: 115200 },
      createdBy: "operator",
    });
    const before = hoisted.ports.length;
    hoisted.ports.at(-1)!.emit("error", new Error("unplugged"));
    expect(session.state).toBe("failed");
    await new Promise((r) => setTimeout(r, 120));
    expect(hoisted.ports.length).toBe(before);
    await service.close(session, "op");
  });
});
