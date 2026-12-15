import { describe, it, expect } from "vitest";
import { SessionRegistry } from "../src/core/registry";

function newRegistry(): SessionRegistry {
  return new SessionRegistry({ ringBytes: 1024, maxSessions: 8, ringBytesTotal: 1024 * 1024 });
}

describe("会话换端口后重绑设备", () => {
  it("旧端口解绑、新端口绑上", () => {
    const registry = newRegistry();
    const s = registry.create({
      kind: "serial",
      params: { path: "COM1" },
      createdBy: "operator",
      deviceKey: "serial:COM1",
    });
    expect(registry.findByDevice("serial:COM1")?.id).toBe(s.id);

    registry.rebindDevice(s.id, "serial:COM2");

    expect(registry.findByDevice("serial:COM1")).toBeUndefined();
    expect(registry.findByDevice("serial:COM2")?.id).toBe(s.id);
  });

  it("关掉会话后占用全部释放", () => {
    const registry = newRegistry();
    const s = registry.create({
      kind: "serial",
      params: { path: "COM1" },
      createdBy: "operator",
      deviceKey: "serial:COM1",
    });
    registry.rebindDevice(s.id, "serial:COM2");
    registry.remove(s.id);

    expect(registry.findByDevice("serial:COM1")).toBeUndefined();
    expect(registry.findByDevice("serial:COM2")).toBeUndefined();
  });
});
