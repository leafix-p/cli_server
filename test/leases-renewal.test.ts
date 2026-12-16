import { describe, it, expect, vi, afterEach } from "vitest";
import { LeaseManager } from "../src/core/leases";

describe("LeaseManager.withRenewal（写等待自动续租，假时钟）", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("owner 在长 fn 期间每秒续租，fn 完成后不自动释放、finally 后不再续租", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const lm = new LeaseManager();
    const claimed = lm.claim("s1", "agent:a", "agent", 5000);
    const spy = vi.spyOn(lm, "extendIfOwner");
    let finished = false;
    let result: string | undefined;
    const p = lm.withRenewal("s1", "agent:a", async () => {
      await new Promise<void>((r) => setTimeout(r, 6500));
      return "ok";
    });
    void p.then((v) => {
      result = v;
      finished = true;
    });

    // 若没有续租，原租约在 t=5000 过期；t=2500 时已被第一次/第二次 tick 延长。
    await vi.advanceTimersByTimeAsync(2500);
    expect(finished).toBe(false);
    const mid = lm.status("s1");
    expect(mid?.owner).toBe("agent:a");
    expect(mid!.expiresAt).toBeGreaterThan(claimed.expiresAt);
    expect(spy.mock.calls.length).toBe(2);

    await vi.advanceTimersByTimeAsync(4000); // t=6500 > 原始 TTL
    expect(result).toBe("ok");
    expect(finished).toBe(true);
    const after = lm.status("s1");
    expect(after).not.toBeNull();
    expect(after?.owner).toBe("agent:a");
    expect(after?.ttlMs).toBe(5000);
    expect(after?.claimedAt).toBe(claimed.claimedAt);
    expect(after!.expiresAt).toBeGreaterThan(Date.now());

    // 显式租约不自动释放，但续租定时器已清理：之后不再延长，最终按 TTL 自然过期。
    const callsAtFinish = spy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(after!.expiresAt - Date.now());
    expect(spy.mock.calls.length).toBe(callsAtFinish);
    expect(lm.status("s1")).toBeNull();
  });

  it("进入时不是 owner 不创建定时器、不触碰他人租约", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
    const lm = new LeaseManager();
    const a = lm.claim("s1", "agent:a", "agent", 5000);
    const spy = vi.spyOn(lm, "extendIfOwner");
    let ran = false;
    const p = lm.withRenewal("s1", "agent:b", async () => {
      await new Promise<void>((r) => setTimeout(r, 2500));
      ran = true;
      return 7;
    });
    await vi.advanceTimersByTimeAsync(2500);
    await expect(p).resolves.toBe(7);
    expect(ran).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    const still = lm.status("s1");
    expect(still?.owner).toBe("agent:a");
    expect(still?.expiresAt).toBe(a.expiresAt);
  });

  it("fn 期间租约被 operator force 释放：后续 tick 不复活租约", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(3_000_000);
    const lm = new LeaseManager();
    const claimed = lm.claim("s1", "agent:a", "agent", 5000);
    const p = lm.withRenewal("s1", "agent:a", async () => {
      await new Promise<void>((r) => setTimeout(r, 3500));
      return "done";
    });
    await vi.advanceTimersByTimeAsync(1500);
    expect(lm.status("s1")!.expiresAt).toBeGreaterThan(claimed.expiresAt);
    lm.release("s1", "static:operator", { force: true });
    expect(lm.status("s1")).toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    await expect(p).resolves.toBe("done");
    expect(lm.status("s1")).toBeNull();
    await vi.advanceTimersByTimeAsync(5000);
    expect(lm.status("s1")).toBeNull();
  });

  it("fn 抛错时传播异常并清理定时器", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(4_000_000);
    const lm = new LeaseManager();
    lm.claim("s1", "agent:a", "agent", 5000);
    const spy = vi.spyOn(lm, "extendIfOwner");
    const p = lm.withRenewal("s1", "agent:a", async () => {
      await new Promise<void>((r) => setTimeout(r, 1500));
      throw new Error("boom");
    });
    const assertion = expect(p).rejects.toThrowError("boom");
    await vi.advanceTimersByTimeAsync(1500);
    await assertion;
    const calls = spy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3000);
    expect(spy.mock.calls.length).toBe(calls);
  });
});
