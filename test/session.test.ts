import { describe, it, expect, vi } from "vitest";
import { Session } from "../src/core/session";
import { SessionRegistry } from "../src/core/registry";

const mk = (id = "s1") =>
  new Session({ id, kind: "serial", params: {}, createdBy: "operator", ringBytes: 1024 });

describe("Session", () => {
  it("多个订阅者游标互不影响", () => {
    const s = mk();
    s.appendOut(new Uint8Array([1]), "device");
    s.appendOut(new Uint8Array([2]), "device");
    s.appendOut(new Uint8Array([3]), "device");
    const a = s.read0(0, 1024);
    const b = s.read0(0, 1024);
    expect(a.chunks.length).toBe(3);
    expect(b.chunks.length).toBe(3);
    expect(s.read0(a.cursor, 1024).chunks.length).toBe(0);
    expect(s.read0(1, 1024).chunks.length).toBe(2);
  });

  it("sys 事件与数据事件分属不同 dir 且 seq 连续", () => {
    const s = mk();
    s.appendOut(new Uint8Array([1]), "device");
    s.appendSys("connected", { port: "COM11" });
    const page = s.read0(0, 1024);
    expect(page.chunks.map((c) => c.dir)).toEqual(["out", "sys"]);
    expect(page.chunks.map((c) => c.seq)).toEqual([1, 2]);
  });

  it("已有数据时 read0 立即返回", () => {
    const s = mk();
    s.appendOut(new Uint8Array([1]), "device");
    const t0 = Date.now();
    s.read0(0, 1024);
    expect(Date.now() - t0).toBeLessThan(50);
  });

  it("subscribe 能收到新 chunk，取消后不再收到", () => {
    const s = mk();
    const seen: number[] = [];
    const off = s.subscribe((c) => seen.push(c.seq));
    s.appendOut(new Uint8Array([1]), "device");
    off();
    s.appendOut(new Uint8Array([2]), "device");
    expect(seen).toEqual([1]);
  });

  it("订阅者抛错不会打断数据写入和其他订阅者", () => {
    const s = mk();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const seen: number[] = [];
      s.subscribe(() => {
        throw new Error("boom");
      });
      const off = s.subscribe((c) => seen.push(c.seq));
      expect(() => s.appendOut(new Uint8Array([1]), "device")).not.toThrow();
      expect(seen).toEqual([1]);
      expect(s.read0(0, 1024).chunks.length).toBe(1);
      off();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("SessionRegistry", () => {
  const cfg = { ringBytes: 1024, maxSessions: 4, ringBytesTotal: 1024 * 1024 };

  it("同一设备重复创建抛 SESSION_EXISTS", () => {
    const r = new SessionRegistry(cfg);
    r.create({ id: "a", kind: "serial", params: {}, createdBy: "operator", deviceKey: "COM11" });
    expect(() =>
      r.create({ id: "b", kind: "serial", params: {}, createdBy: "operator", deviceKey: "COM11" }),
    ).toThrowError(/SESSION_EXISTS/);
  });

  it("不同设备可以并存", () => {
    const r = new SessionRegistry(cfg);
    r.create({ id: "a", kind: "serial", params: {}, createdBy: "operator", deviceKey: "COM11" });
    r.create({ id: "b", kind: "serial", params: {}, createdBy: "operator", deviceKey: "COM3" });
    expect(r.list().length).toBe(2);
  });

  it("超出 maxSessions 抛 QUOTA_EXCEEDED", () => {
    const r = new SessionRegistry({ ...cfg, maxSessions: 2 });
    r.create({ id: "a", kind: "shell", params: {}, createdBy: "operator" });
    r.create({ id: "b", kind: "shell", params: {}, createdBy: "operator" });
    expect(() => r.create({ id: "c", kind: "shell", params: {}, createdBy: "operator" })).toThrowError(
      /QUOTA_EXCEEDED/,
    );
  });

  it("移除后设备可被重新占用", () => {
    const r = new SessionRegistry(cfg);
    const s = r.create({ id: "a", kind: "serial", params: {}, createdBy: "operator", deviceKey: "COM11" });
    r.remove(s.id);
    expect(() =>
      r.create({ id: "b", kind: "serial", params: {}, createdBy: "operator", deviceKey: "COM11" }),
    ).not.toThrow();
  });
});
