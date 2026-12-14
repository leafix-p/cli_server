import { describe, it, expect, vi } from "vitest";
import { SerialAdapter, mapSerialError, type PortLike } from "../src/adapters/serial";

class FakePort implements PortLike {
  handlers = new Map<string, (...a: any[]) => void>();
  opened = false;
  written: Uint8Array[] = [];
  constructor(private openErr?: Error) {}
  open(cb: (e?: Error | null) => void) {
    if (this.openErr) return cb(this.openErr);
    this.opened = true;
    cb(null);
  }
  close(cb: (e?: Error | null) => void) {
    cb(null);
  }
  write(d: Uint8Array, cb?: (e?: Error | null) => void) {
    this.written.push(d);
    cb?.(null);
    return true;
  }
  set() {
    return undefined;
  }
  on(ev: string, cb: (...a: any[]) => void) {
    this.handlers.set(ev, cb);
  }
  emit(ev: string, ...args: any[]) {
    this.handlers.get(ev)?.(...args);
  }
}

describe("mapSerialError", () => {
  it("EACCES 映射为 PORT_BUSY", () => {
    expect(mapSerialError({ code: "EACCES" } as any).code).toBe("PORT_BUSY");
  });
  it("Access denied 文本映射为 PORT_BUSY", () => {
    expect(mapSerialError({ message: "Error: Access denied" } as any).code).toBe("PORT_BUSY");
  });
  it("ENOENT 映射为 PORT_NOT_FOUND", () => {
    expect(mapSerialError({ code: "ENOENT" } as any).code).toBe("PORT_NOT_FOUND");
  });
});

describe("SerialAdapter", () => {
  const base = { path: "COM11", baudRate: 115200 };

  it("打开成功后转发数据", async () => {
    const port = new FakePort();
    const got: Uint8Array[] = [];
    const a = new SerialAdapter({ ...base }, { onData: (b) => got.push(b), onSys: () => {} }, () => port);
    await a.open();
    port.emit("data", Buffer.from("hi"));
    expect(Buffer.from(got[0]!).toString()).toBe("hi");
  });

  it("打开失败抛 PORT_BUSY", async () => {
    const port = new FakePort(Object.assign(new Error("Access denied"), { code: "EACCES" }));
    const a = new SerialAdapter({ ...base }, { onData: () => {}, onSys: () => {} }, () => port);
    await expect(a.open()).rejects.toMatchObject({ code: "PORT_BUSY" });
  });

  it("写入转发到端口", async () => {
    const port = new FakePort();
    const a = new SerialAdapter({ ...base }, { onData: () => {}, onSys: () => {} }, () => port);
    await a.open();
    await a.write(new Uint8Array([65]));
    expect(port.written[0]).toEqual(new Uint8Array([65]));
  });

  it("断线时发出 disconnected 事件", async () => {
    const port = new FakePort();
    const events: string[] = [];
    const a = new SerialAdapter(
      { ...base },
      { onData: () => {}, onSys: (e) => events.push(e) },
      () => port,
    );
    await a.open();
    port.emit("error", new Error("device unplugged"));
    expect(events).toContain("disconnected");
  });
});
