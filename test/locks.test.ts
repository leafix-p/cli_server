import { describe, it, expect } from "vitest";
import { LockManager, LineGuard } from "../src/core/locks";

describe("LockManager", () => {
  it("withWriteLock 串行执行同一会话的写入动作", async () => {
    const lm = new LockManager();
    const order: number[] = [];
    await Promise.all([
      lm.withWriteLock("s1", async () => {
        order.push(1);
        await new Promise((r) => setTimeout(r, 20));
        order.push(2);
      }),
      lm.withWriteLock("s1", async () => {
        order.push(3);
      }),
    ]);
    expect(order).toEqual([1, 2, 3]);
  });
});

describe("LineGuard", () => {
  it("人类半行未结束时，agent 行写入前置 CR", () => {
    const g = new LineGuard();
    g.noteHumanChar();
    expect(g.beforeWrite("agent", "line")).toEqual(new Uint8Array([0x0d]));
  });

  it("raw 模式不注入", () => {
    const g = new LineGuard();
    g.noteHumanChar();
    expect(g.beforeWrite("agent", "raw")).toBeNull();
  });

  it("agent 自己写完下半行不算人类半行", () => {
    const g = new LineGuard();
    g.noteAgentWrite();
    expect(g.beforeWrite("agent", "line")).toBeNull();
  });
});
