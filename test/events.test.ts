import { describe, it, expect, vi, afterEach } from "vitest";
import {
  EventHub,
  EVENT_BUFFER_CAPACITY,
  EVENT_TYPES,
  type EventBatch,
  type EventType,
} from "../src/server/events";
import type { Identity } from "../src/server/auth";

const fakeIdentity = {} as Identity;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function emit(hub: EventHub, type: EventType, sessionId = "s1", data: Record<string, unknown> = {}) {
  return hub.emit({ type, sessionId, actor: "static:operator", data });
}

describe("EventHub 单元", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("EVENT_TYPES 覆盖契约全部 7 类事件，缓冲默认容量 1000", () => {
    expect([...EVENT_TYPES].sort()).toEqual(
      [
        "session_created",
        "session_closed",
        "session_state",
        "session_renamed",
        "session_reconfigured",
        "lease_claimed",
        "lease_released",
      ].sort(),
    );
    expect(EVENT_BUFFER_CAPACITY).toBe(1000);
  });

  it("emit 返回单调递增 id、注入时钟 ts、data 浅拷贝冻结且默认 actor=null", () => {
    const hub = new EventHub({ now: () => 123456 });
    expect(hub.lastId).toBe(0);
    const data = { a: 1 };
    const e1 = hub.emit({ type: "session_created", sessionId: "s1", data });
    data.a = 99;
    expect(e1).toEqual({
      id: 1,
      type: "session_created",
      ts: 123456,
      sessionId: "s1",
      actor: null,
      data: { a: 1 },
    });
    expect(Object.isFrozen(e1)).toBe(true);
    expect(Object.isFrozen(e1.data)).toBe(true);
    const e2 = emit(hub, "session_state");
    expect(e2.id).toBe(2);
    expect(hub.lastId).toBe(2);
    expect(() => hub.emit({ type: "session_state", sessionId: "" })).toThrowError(/BAD_REQUEST/);
  });

  it("since 省略以当前 lastId 为基线，只看之后的新事件", async () => {
    const hub = new EventHub();
    emit(hub, "session_created");
    const baseline = await hub.wait({ identity: fakeIdentity, canSee: () => true });
    expect(baseline).toEqual({ events: [], next: 1, timedOut: false });
    emit(hub, "session_state");
    const next = await hub.wait({ since: baseline.next, identity: fakeIdentity, canSee: () => true });
    expect(next.events.map((e) => e.id)).toEqual([2]);
    expect(next.next).toBe(2);
    expect(next.timedOut).toBe(false);
  });

  it("since=0 回放缓冲，kinds/sessionId/canSee 过滤，next 推进越过被过滤事件", async () => {
    const hub = new EventHub({ now: () => 1000 });
    emit(hub, "session_created", "s1");
    emit(hub, "session_state", "s2");
    emit(hub, "session_renamed", "s1");
    emit(hub, "lease_claimed", "s2");

    const all = await hub.wait({ since: 0, identity: fakeIdentity, canSee: () => true });
    expect(all.events.map((e) => e.id)).toEqual([1, 2, 3, 4]);
    expect(all.next).toBe(4);
    expect(all.timedOut).toBe(false);
    expect(all.dropped).toBeUndefined();

    const kinds = await hub.wait({
      since: 0,
      kinds: ["session_state", "lease_claimed", "session_state"],
      identity: fakeIdentity,
      canSee: () => true,
    });
    expect(kinds.events.map((e) => e.id)).toEqual([2, 4]);
    // scannedThrough=lastId 快照
    expect(kinds.next).toBe(4);

    const bySession = await hub.wait({
      since: 0,
      sessionId: "s1",
      identity: fakeIdentity,
      canSee: () => true,
    });
    expect(bySession.events.map((e) => e.id)).toEqual([1, 3]);
    expect(bySession.next).toBe(4);

    const invisible = await hub.wait({
      since: 0,
      identity: fakeIdentity,
      canSee: (sid) => sid !== "s2",
    });
    expect(invisible.events.map((e) => e.id)).toEqual([1, 3]);
    expect(invisible.next).toBe(4);

    // 只有被过滤/不可见事件时：timeout=0 立即返回空，next 推进到 lastId
    const none = await hub.wait({
      since: 4,
      identity: fakeIdentity,
      canSee: () => true,
    });
    expect(none).toEqual({ events: [], next: 4, timedOut: false });
    const unseen = await hub.wait({
      since: 0,
      sessionId: "nope",
      identity: fakeIdentity,
      canSee: () => true,
    });
    expect(unseen).toEqual({ events: [], next: 4, timedOut: false });
  });

  it("limit 截断时 next=最后返回条目的 id，按 next 续读不重不漏", async () => {
    const hub = new EventHub();
    for (let i = 0; i < 5; i++) emit(hub, "session_state");
    const p1 = await hub.wait({ since: 0, limit: 2, identity: fakeIdentity, canSee: () => true });
    expect(p1.events.map((e) => e.id)).toEqual([1, 2]);
    expect(p1.next).toBe(2);
    const p2 = await hub.wait({ since: p1.next, limit: 2, identity: fakeIdentity, canSee: () => true });
    expect(p2.events.map((e) => e.id)).toEqual([3, 4]);
    expect(p2.next).toBe(4);
    const p3 = await hub.wait({ since: p2.next, limit: 2, identity: fakeIdentity, canSee: () => true });
    expect(p3.events.map((e) => e.id)).toEqual([5]);
    // 未超限：next=scannedThrough=lastId
    expect(p3.next).toBe(5);
    const p4 = await hub.wait({ since: p3.next, limit: 2, identity: fakeIdentity, canSee: () => true });
    expect(p4).toEqual({ events: [], next: 5, timedOut: false });
  });

  it("显式 since 大于 lastId 被夹为 lastId，不预读未来 id", async () => {
    const hub = new EventHub();
    emit(hub, "session_created");
    emit(hub, "session_state");
    const r = await hub.wait({ since: 100, identity: fakeIdentity, canSee: () => true });
    expect(r).toEqual({ events: [], next: 2, timedOut: false });
    // 挂起中收到新事件（id>夹取后的基线 2）仍能唤醒返回；新请求再传 100 仍夹到当前 lastId。
    const waiting = hub.wait({ since: 100, timeoutMs: 1000, identity: fakeIdentity, canSee: () => true });
    emit(hub, "session_renamed");
    const r2 = await waiting;
    expect(r2.events.map((e) => e.id)).toEqual([3]);
    expect(r2.next).toBe(3);
    expect(r2.timedOut).toBe(false);
    const r3 = await hub.wait({ since: 100, identity: fakeIdentity, canSee: () => true });
    expect(r3).toEqual({ events: [], next: 3, timedOut: false });
  });

  it("小容量缓冲触发 dropped 半开区间，仅按本次游标报告，next 之后不再重复", async () => {
    const hub = new EventHub({ capacity: 3, now: () => 5 });
    for (let i = 0; i < 5; i++) emit(hub, "session_state", `s${i}`);
    expect(hub.oldestBufferedId).toBe(3);
    const r = await hub.wait({ since: 0, identity: fakeIdentity, canSee: () => true });
    expect(r.dropped).toEqual({ from: 1, to: 3 });
    expect(r.events.map((e) => e.id)).toEqual([3, 4, 5]);
    expect(r.next).toBe(5);
    // 客户端把 next 作为下次 since：不再报告旧缺口
    const after = await hub.wait({ since: r.next, identity: fakeIdentity, canSee: () => true });
    expect(after.dropped).toBeUndefined();
    expect(after.events).toEqual([]);
    expect(after.next).toBe(5);
    // since=2 时缓冲首为 3，没有缺口
    const adjacent = await hub.wait({ since: 2, identity: fakeIdentity, canSee: () => true });
    expect(adjacent.dropped).toBeUndefined();
    expect(adjacent.events.map((e) => e.id)).toEqual([3, 4, 5]);
    // since=1 → 丢 2
    const oneLost = await hub.wait({ since: 1, identity: fakeIdentity, canSee: () => true });
    expect(oneLost.dropped).toEqual({ from: 2, to: 3 });
    expect(oneLost.events.map((e) => e.id)).toEqual([3, 4, 5]);
  });

  it("空候选 timeout=0 时 dropped 仍返回，next 已越过缓冲首", async () => {
    const hub = new EventHub({ capacity: 2 });
    for (let i = 0; i < 3; i++) emit(hub, "session_state");
    // 缓冲 [2,3]，since=0 → 丢 1；过滤后无匹配
    const r = await hub.wait({
      since: 0,
      kinds: ["lease_claimed"],
      identity: fakeIdentity,
      canSee: () => true,
    });
    expect(r).toEqual({ events: [], next: 3, timedOut: false, dropped: { from: 1, to: 2 } });
  });

  it("长轮询：非匹配/不可见事件不唤醒，匹配且可见事件立即唤醒并收集同一快照候选", async () => {
    const hub = new EventHub();
    emit(hub, "session_created", "s1"); // id1
    const waiter = hub.wait({
      since: 1,
      kinds: ["session_renamed"],
      sessionId: "s1",
      timeoutMs: 2000,
      identity: fakeIdentity,
      canSee: () => true,
    });
    expect(hub.waiterCount).toBe(1);
    let settled = false;
    void waiter.then(() => {
      settled = true;
    });
    emit(hub, "session_state", "s1"); // 不匹配
    emit(hub, "session_renamed", "s2"); // sessionId 不匹配
    await sleep(10);
    expect(settled).toBe(false);
    expect(hub.waiterCount).toBe(1);
    const renamed = emit(hub, "session_renamed", "s1");
    const batch = await waiter;
    expect(batch.events.map((e) => e.id)).toEqual([renamed.id]);
    expect(batch.timedOut).toBe(false);
    expect(batch.next).toBe(renamed.id);
    expect(hub.waiterCount).toBe(0);
  });

  it("长轮询：可见性过滤不唤醒，超时 timedOut=true 且 next=lastId 推进越过被过滤事件", async () => {
    const hub = new EventHub();
    const waiter = hub.wait({
      since: 0,
      timeoutMs: 60,
      identity: fakeIdentity,
      canSee: (sid) => sid !== "hidden",
    });
    // 可见但 kinds 过滤
    const w2 = hub.wait({
      since: 0,
      timeoutMs: 60,
      kinds: ["lease_claimed"],
      identity: fakeIdentity,
      canSee: () => true,
    });
    emit(hub, "session_state", "hidden"); // id1：不可见
    await sleep(5);
    emit(hub, "session_renamed", "hidden"); // id2，仍不可见
    emit(hub, "session_state", "hidden"); // id3，仍不可见
    const started = Date.now();
    const b1 = await waiter;
    const b2 = await w2;
    expect(Date.now() - started).toBeGreaterThanOrEqual(30);
    expect(b1.events).toEqual([]);
    expect(b1.timedOut).toBe(true);
    expect(b1.next).toBe(3);
    expect(b2.events).toEqual([]);
    expect(b2.timedOut).toBe(true);
    expect(b2.next).toBe(3);
    expect(hub.waiterCount).toBe(0);
  });

  it("多个并发长轮询相互独立、各自游标不互相消费；limit 在唤醒时也生效", async () => {
    const hub = new EventHub();
    const base = emit(hub, "session_created", "s1").id; // 1
    const wAll = hub.wait({ since: base, timeoutMs: 1000, identity: fakeIdentity, canSee: () => true });
    const wLimit = hub.wait({
      since: base,
      timeoutMs: 1000,
      limit: 1,
      kinds: ["session_renamed"],
      identity: fakeIdentity,
      canSee: () => true,
    });
    const wOther = hub.wait({
      since: base,
      timeoutMs: 1000,
      sessionId: "s2",
      identity: fakeIdentity,
      canSee: () => true,
    });
    expect(hub.waiterCount).toBe(3);
    const r1 = emit(hub, "session_renamed", "s1");
    const r2 = emit(hub, "session_renamed", "s1");
    const r3 = emit(hub, "session_renamed", "s2");
    const [all, limited, other] = await Promise.all([wAll, wLimit, wOther]);
    // wAll 在 r1 emit 同步检查时就被唤醒，快照含当时全部事件（仅 r1）；后续 r2/r3 由后续游标读取
    expect(all.events.map((e) => e.id)).toEqual([r1.id]);
    expect(all.next).toBe(r1.id);
    // wLimit 被 r1 唤醒，limit=1 只取首条（收集时 r2 已在缓冲 → next=首条 id）
    expect(limited.events.map((e) => e.id)).toEqual([r1.id]);
    expect(limited.next).toBe(r1.id);
    expect(other.events.map((e) => e.id)).toEqual([r3.id]);
    expect(other.next).toBe(r3.id);
    // 用 next 续读：不重不漏
    const more = await hub.wait({
      since: limited.next,
      kinds: ["session_renamed"],
      identity: fakeIdentity,
      canSee: () => true,
    });
    expect(more.events.map((e) => e.id)).toEqual([r2.id, r3.id]);
    expect(more.next).toBe(r3.id);
    expect(hub.waiterCount).toBe(0);
  });

  it("挂起期间新淘汰不追溯修改本次 dropped；下一次调用按新 next 自然报告", async () => {
    const hub = new EventHub({ capacity: 2 });
    emit(hub, "session_created", "s1"); // 1
    const waiter = hub.wait({
      since: 1,
      timeoutMs: 30,
      identity: fakeIdentity,
      canSee: () => true,
    });
    emit(hub, "session_state", "s1"); // 2
    emit(hub, "session_state", "s1"); // 3 → 淘汰 1，缓冲 [2,3]
    const b = await waiter;
    expect(b.events.map((e) => e.id)).toEqual([2]);
    expect(b.timedOut).toBe(false);
    expect(b.dropped).toBeUndefined();
    expect(b.next).toBe(2);
    const late = await hub.wait({ since: 0, identity: fakeIdentity, canSee: () => true });
    expect(late.dropped).toEqual({ from: 1, to: 2 });
    expect(late.events.map((e) => e.id)).toEqual([2, 3]);
    expect(late.next).toBe(3);
  });

  it("timeoutMs 上限夹到 30000（假时钟验证）", async () => {
    vi.useFakeTimers();
    const hub = new EventHub();
    let settled = false;
    const p = hub.wait({
      since: 0,
      timeoutMs: 999999,
      identity: fakeIdentity,
      canSee: () => true,
    });
    void p.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(29999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    const b = await p;
    expect(b.timedOut).toBe(true);
  });

  it("AbortSignal 取消时移除等待者并 reject AbortError，不保留占位", async () => {
    const hub = new EventHub();
    const ac = new AbortController();
    const p = hub.wait({
      since: 0,
      timeoutMs: 30000,
      signal: ac.signal,
      identity: fakeIdentity,
      canSee: () => true,
    });
    expect(hub.waiterCount).toBe(1);
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    expect(hub.waiterCount).toBe(0);
    emit(hub, "session_state");
    expect(hub.waiterCount).toBe(0);
    // 已中止的信号立即取消
    await expect(
      hub.wait({ since: hub.lastId, timeoutMs: 1000, signal: ac.signal, identity: fakeIdentity, canSee: () => true }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(hub.waiterCount).toBe(0);
  });

  it("close 唤醒全部等待者（timedOut=true）并清零 waiter；之后 wait 不再挂起", async () => {
    const hub = new EventHub();
    const a = hub.wait({ since: 0, timeoutMs: 30000, identity: fakeIdentity, canSee: () => true });
    const b = hub.wait({ since: 0, timeoutMs: 30000, identity: fakeIdentity, canSee: () => true });
    expect(hub.waiterCount).toBe(2);
    hub.close();
    const [ba, bb] = await Promise.all([a, b]);
    expect(ba.timedOut).toBe(true);
    expect(bb.timedOut).toBe(true);
    expect(hub.waiterCount).toBe(0);
    const c = await hub.wait({ since: 0, timeoutMs: 30000, identity: fakeIdentity, canSee: () => true });
    expect(c.timedOut).toBe(false);
    expect(c.events).toEqual([]);
  });

  it("非法 since/timeoutMs/limit 抛 BAD_REQUEST", () => {
    const hub = new EventHub();
    const base = { identity: fakeIdentity, canSee: () => true } as const;
    expect(() => hub.wait({ ...base, since: -1 })).toThrowError(/BAD_REQUEST/);
    expect(() => hub.wait({ ...base, since: 1.5 })).toThrowError(/BAD_REQUEST/);
    expect(() => hub.wait({ ...base, timeoutMs: -1 })).toThrowError(/BAD_REQUEST/);
    expect(() => hub.wait({ ...base, timeoutMs: 1.2 })).toThrowError(/BAD_REQUEST/);
    expect(() => hub.wait({ ...base, limit: 0 })).toThrowError(/BAD_REQUEST/);
    expect(() => hub.wait({ ...base, limit: 2.5 })).toThrowError(/BAD_REQUEST/);
  });
});
