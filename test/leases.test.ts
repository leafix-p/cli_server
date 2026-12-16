import { describe, it, expect } from "vitest";
import {
  LeaseManager,
  LEASE_RENEW_INTERVAL_MS,
  LEASE_TTL_DEFAULT_MS,
  LEASE_TTL_MAX_MS,
  LEASE_TTL_MIN_MS,
} from "../src/core/leases";

function setup() {
  const clock = { now: 1_000_000 };
  const lm = new LeaseManager({ now: () => clock.now });
  return { lm, clock };
}

describe("LeaseManager 单元（注入时钟）", () => {
  it("常量符合契约：默认 30s，TTL 5s–300s，续租节拍 1000ms", () => {
    expect(LEASE_TTL_DEFAULT_MS).toBe(30000);
    expect(LEASE_TTL_MIN_MS).toBe(5000);
    expect(LEASE_TTL_MAX_MS).toBe(300000);
    expect(LEASE_RENEW_INTERVAL_MS).toBe(1000);
  });

  it("新 claim 默认 ttl=30000；记录字段正确且返回副本", () => {
    const { lm, clock } = setup();
    const rec = lm.claim("s1", "static:agent", "agent");
    expect(rec).toEqual({
      sessionId: "s1",
      owner: "static:agent",
      role: "agent",
      ttlMs: 30000,
      claimedAt: clock.now,
      expiresAt: clock.now + 30000,
    });
    rec.expiresAt = 0;
    rec.owner = "hacked";
    expect(lm.status("s1")?.expiresAt).toBe(clock.now + 30000);
    expect(lm.status("s1")?.owner).toBe("static:agent");
  });

  it("TTL 边界 5000 / 300000 合法，越界或非整数 BAD_REQUEST", () => {
    const { lm } = setup();
    expect(lm.claim("a", "x", "agent", 5000).ttlMs).toBe(5000);
    expect(lm.claim("b", "x", "agent", 300000).ttlMs).toBe(300000);
    for (const bad of [4999, 300001, 0, -1, 1.5, NaN, Infinity, "5000" as unknown as number, null as unknown as number]) {
      expect(() => lm.claim("c", "x", "agent", bad)).toThrowError(/BAD_REQUEST/);
    }
    expect(lm.status("c")).toBeNull();
    lm.claim("d", "x", "agent");
    expect(() => lm.renew("d", "x", 4999)).toThrowError(/BAD_REQUEST/);
    expect(() => lm.renew("d", "x", 300001)).toThrowError(/BAD_REQUEST/);
  });

  it("他人持有活跃租约时 claim/renew 抛 LEASE_HELD（detail: holder/expiresAt）", () => {
    const { lm, clock } = setup();
    const a = lm.claim("s1", "agent:a", "agent", 10000);
    expect(() => lm.claim("s1", "agent:b", "agent")).toThrowError(/LEASE_HELD/);
    try {
      lm.claim("s1", "agent:b", "agent");
    } catch (err: any) {
      expect(err.code).toBe("LEASE_HELD");
      expect(err.status).toBe(423);
      expect(err.detail).toEqual({ holder: "agent:a", expiresAt: a.expiresAt });
    }
    try {
      lm.renew("s1", "agent:b");
    } catch (err: any) {
      expect(err.code).toBe("LEASE_HELD");
      expect(err.detail).toEqual({ holder: "agent:a", expiresAt: a.expiresAt });
    }
    expect(lm.status("s1")?.owner).toBe("agent:a");
    // 失败操作不推进时间/租约
    expect(lm.status("s1")?.expiresAt).toBe(clock.now + 10000);
  });

  it("同 owner 对 active 租约再次 claim 只延长：省略 ttl 沿用，显式 ttl 更新，claimedAt 保持", () => {
    const { lm, clock } = setup();
    const first = lm.claim("s1", "agent:a", "agent", 10000);
    clock.now += 3000;
    const ext1 = lm.claim("s1", "agent:a", "agent");
    expect(ext1.ttlMs).toBe(10000);
    expect(ext1.expiresAt).toBe(clock.now + 10000);
    expect(ext1.claimedAt).toBe(first.claimedAt);
    expect(ext1.role).toBe("agent");
    clock.now += 2000;
    const ext2 = lm.claim("s1", "agent:a", "agent", 20000);
    expect(ext2.ttlMs).toBe(20000);
    expect(ext2.expiresAt).toBe(clock.now + 20000);
    expect(ext2.claimedAt).toBe(first.claimedAt);
  });

  it("过期判定 now>=expiresAt 惰性删除：边界前有效、到期即无效，可被他人抢占", () => {
    const { lm, clock } = setup();
    const a = lm.claim("s1", "agent:a", "agent", 5000);
    clock.now = a.expiresAt - 1;
    expect(lm.status("s1")?.owner).toBe("agent:a");
    clock.now = a.expiresAt;
    expect(lm.status("s1")).toBeNull();
    expect(lm.extendIfOwner("s1", "agent:a")).toBeNull();
    expect(() => lm.requireHolder("s1", "agent:a")).toThrowError(/LEASE_REQUIRED/);
    const b = lm.claim("s1", "agent:b", "agent", 5000);
    expect(b.owner).toBe("agent:b");
    expect(b.claimedAt).toBe(clock.now);
    expect(b.expiresAt).toBe(clock.now + 5000);
  });

  it("renew：无活跃/过期 LEASE_NOT_HELD；同 owner 延长沿用/更新 ttl，claimedAt 不变", () => {
    const { lm, clock } = setup();
    try {
      lm.renew("s1", "agent:a");
    } catch (err: any) {
      expect(err.code).toBe("LEASE_NOT_HELD");
      expect(err.status).toBe(409);
      expect(err.detail).toEqual({ sessionId: "s1" });
    }
    const first = lm.claim("s1", "agent:a", "agent", 8000);
    clock.now += 4000;
    const r1 = lm.renew("s1", "agent:a");
    expect(r1.ttlMs).toBe(8000);
    expect(r1.expiresAt).toBe(clock.now + 8000);
    expect(r1.claimedAt).toBe(first.claimedAt);
    clock.now += 1000;
    const r2 = lm.renew("s1", "agent:a", 12000);
    expect(r2.ttlMs).toBe(12000);
    expect(r2.expiresAt).toBe(clock.now + 12000);
    expect(r2.claimedAt).toBe(first.claimedAt);
    clock.now = r2.expiresAt;
    expect(() => lm.renew("s1", "agent:a")).toThrowError(/LEASE_NOT_HELD/);
  });

  it("release：空/过期幂等 released:false；持有者释放 released:true；他人非 force LEASE_HELD；force 释放并返回原 owner", () => {
    const { lm, clock } = setup();
    expect(lm.release("s1", "agent:a")).toEqual({ released: false, previousOwner: null });
    lm.claim("s1", "agent:a", "agent", 5000);
    expect(() => lm.release("s1", "agent:b")).toThrowError(/LEASE_HELD/);
    expect(lm.status("s1")?.owner).toBe("agent:a");
    const forced = lm.release("s1", "static:operator", { force: true });
    expect(forced).toEqual({ released: true, previousOwner: "agent:a" });
    expect(lm.status("s1")).toBeNull();
    expect(lm.release("s1", "static:operator", { force: true }).released).toBe(false);

    lm.claim("s1", "agent:a", "agent", 5000);
    const own = lm.release("s1", "agent:a");
    expect(own).toEqual({ released: true, previousOwner: "agent:a" });
    expect(lm.status("s1")).toBeNull();

    lm.claim("s1", "agent:a", "agent", 5000);
    clock.now += 5000;
    expect(lm.release("s1", "agent:a").released).toBe(false);
    expect(lm.release("s1", "agent:b", { force: false }).released).toBe(false);
  });

  it("force:true 也可释放自己的活跃租约，结果 owner 为自己", () => {
    const { lm } = setup();
    lm.claim("s1", "static:operator", "operator", 5000);
    expect(lm.release("s1", "static:operator", { force: true })).toEqual({
      released: true,
      previousOwner: "static:operator",
    });
    expect(lm.status("s1")).toBeNull();
  });

  it("requireHolder：无/过期 LEASE_REQUIRED{detail}；他人 LEASE_HELD；自己返回副本", () => {
    const { lm, clock } = setup();
    try {
      lm.requireHolder("s1", "agent:a");
    } catch (err: any) {
      expect(err.code).toBe("LEASE_REQUIRED");
      expect(err.status).toBe(423);
      expect(err.detail).toEqual({ sessionId: "s1", policy: "exclusive-lease" });
    }
    const rec = lm.claim("s1", "agent:a", "agent", 5000);
    expect(lm.requireHolder("s1", "agent:a")).toEqual(rec);
    try {
      lm.requireHolder("s1", "agent:b");
    } catch (err: any) {
      expect(err.code).toBe("LEASE_HELD");
      expect(err.detail).toEqual({ holder: "agent:a", expiresAt: rec.expiresAt });
    }
    clock.now += 5000;
    try {
      lm.requireHolder("s1", "agent:a");
    } catch (err: any) {
      expect(err.code).toBe("LEASE_REQUIRED");
      expect(err.detail).toEqual({ sessionId: "s1", policy: "exclusive-lease" });
    }
  });

  it("extendIfOwner 仅在 active 且 owner 匹配时延长 now+现有 ttlMs；绝不复活已释放/过期/被抢走租约", () => {
    const { lm, clock } = setup();
    expect(lm.extendIfOwner("s1", "agent:a")).toBeNull();
    const rec = lm.claim("s1", "agent:a", "agent", 7000);
    clock.now += 2000;
    const ext = lm.extendIfOwner("s1", "agent:a");
    expect(ext?.expiresAt).toBe(clock.now + 7000);
    expect(ext?.ttlMs).toBe(7000);
    expect(ext?.claimedAt).toBe(rec.claimedAt);
    expect(lm.extendIfOwner("s1", "agent:b")).toBeNull();
    expect(lm.status("s1")?.expiresAt).toBe(clock.now + 7000);

    lm.release("s1", "static:operator", { force: true });
    expect(lm.extendIfOwner("s1", "agent:a")).toBeNull();
    expect(lm.status("s1")).toBeNull();
  });

  it("remove 清理租约且无副作用", () => {
    const { lm } = setup();
    lm.claim("s1", "agent:a", "agent", 5000);
    lm.remove("s1");
    expect(lm.status("s1")).toBeNull();
    expect(() => lm.remove("s1")).not.toThrow();
  });
});
