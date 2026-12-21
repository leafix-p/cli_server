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

  it("打开过程中被 close 时，open 完成后立即关闭新端口并报错", async () => {
    let openCb: ((e?: Error | null) => void) | undefined;
    let portClosed = false;
    const port: PortLike = {
      open(cb) {
        openCb = cb;
      },
      close(cb) {
        portClosed = true;
        cb(null);
      },
      write() {
        return true;
      },
      set() {
        return undefined;
      },
      on() {
        return undefined;
      },
    };
    const a = new SerialAdapter({ ...base }, { onData: () => {}, onSys: () => {} }, () => port);
    const opening = a.open();
    await a.close();
    openCb!(null);
    await expect(opening).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(portClosed).toBe(true);
  });

  it("重连配置：enabled=false 不重连并通知 failed；maxDelayMs 限制退避上限", async () => {
    const disabledStates: string[] = [];
    const p1 = new FakePort();
    let count1 = 0;
    const a1 = new SerialAdapter(
      { ...base, reconnect: { enabled: false } },
      { onData: () => {}, onSys: () => {}, onLinkState: (s) => disabledStates.push(s) },
      () => {
        count1 += 1;
        return p1;
      },
    );
    await a1.open();
    p1.emit("error", new Error("unplugged"));
    await new Promise((r) => setTimeout(r, 260));
    expect(count1).toBe(1);
    expect(disabledStates).toEqual(["failed"]);
    await a1.close();

    const states: string[] = [];
    const ports: FakePort[] = [new FakePort(), new FakePort()];
    let idx = 0;
    const a2 = new SerialAdapter(
      { ...base, reconnect: { enabled: true, maxDelayMs: 50 } },
      { onData: () => {}, onSys: () => {}, onLinkState: (s) => states.push(s) },
      () => ports[idx++]!,
    );
    await a2.open();
    ports[0]!.emit("error", new Error("unplugged"));
    await new Promise((r) => setTimeout(r, 120));
    expect(idx).toBe(2);
    expect(states).toEqual(["reconnecting", "running"]);
    await a2.close();
  });

  it("旧端口的迟到事件不会把重连后的新端口引用清空", async () => {
    const events: string[] = [];
    const ports: FakePort[] = [new FakePort(), new FakePort()];
    let idx = 0;
    const a = new SerialAdapter(
      { ...base },
      { onData: () => {}, onSys: (e) => events.push(e) },
      () => ports[idx++]!,
    );
    await a.open();
    ports[0]!.emit("error", new Error("device unplugged"));
    // 等待重连定时器打开第二个端口
    await new Promise((r) => setTimeout(r, 260));
    expect(idx).toBe(2);
    // 旧端口再次触发 close/error 不应影响新端口
    ports[0]!.emit("close");
    ports[0]!.emit("error", new Error("late error"));
    await a.write(new Uint8Array([65]));
    expect(ports[1]!.written).toHaveLength(1);
    await a.close();
  });
});
