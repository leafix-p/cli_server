import { describe, it, expect, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { waitFor, withRequestAbort } from "../src/server/routes/read";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

const cfg = { tokens: { operator: "op", agent: "ag", viewer: "vw" } } as any;
const enc = new TextEncoder();
const H = { authorization: "Bearer op" };

function fakeService(registry: SessionRegistry): SessionService {
  let n = 0;
  return {
    async create(input) {
      return registry.create({
        id: `s${++n}`,
        kind: input.kind,
        params: input.params,
        createdBy: input.createdBy,
        deviceKey: input.deviceKey,
      });
    },
    async write() {},
    async signal() {},
    async close(s: Session) {
      s.close();
      registry.remove(s.id);
    },
  };
}

describe("read semantics", () => {
  let app: FastifyInstance;
  let registry: SessionRegistry;

  beforeEach(async () => {
    registry = new SessionRegistry({ ringBytes: 16 * 1024, maxSessions: 16, ringBytesTotal: 64 * 1024 * 1024 });
    app = buildApp({ config: cfg, registry, sessions: fakeService(registry) });
    await app.ready();
  });

  async function newSession(): Promise<Session> {
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: H,
      payload: { kind: "shell" },
    });
    return registry.get(r.json().id)!;
  }

  it("已有未读数据时立即返回，不进入等待", async () => {
    const s = await newSession();
    s.appendOut(enc.encode("hello"), "process");
    const t0 = Date.now();
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/read`,
      headers: H,
      payload: { cursor: 0, until: { silence: 5000 }, timeout: 25000 },
    });
    expect(Date.now() - t0).toBeLessThan(500);
    const j = r.json();
    expect(j.chunks.length).toBe(1);
    expect(j.chunks[0].text).toBe("hello");
    expect(j.timedOut).toBe(false);
  });

  it("未传 until 条件时使用 defaults.silenceMs 作为默认静默等待", async () => {
    const localRegistry = new SessionRegistry({ ringBytes: 16 * 1024, maxSessions: 16, ringBytesTotal: 64 * 1024 * 1024 });
    const localApp = buildApp({
      config: { tokens: { operator: "op", agent: "ag", viewer: "vw" }, defaults: { silenceMs: 40, readTimeoutMs: 5000 } } as any,
      registry: localRegistry,
      sessions: fakeService(localRegistry),
    });
    await localApp.ready();
    try {
      const created = await localApp.inject({ method: "POST", url: "/api/v1/sessions", headers: H, payload: { kind: "shell" } });
      const session = localRegistry.get(created.json().id)!;
      const started = Date.now();
      const r = await localApp.inject({
        method: "POST",
        url: `/api/v1/sessions/${session.id}/read`,
        headers: H,
        payload: { cursor: session.next - 1 },
      });
      expect(r.statusCode).toBe(200);
      expect(Date.now() - started).toBeLessThan(1500);
      expect(r.json().matched).toEqual({ kind: "silence" });
      expect(r.json().timedOut).toBe(false);
    } finally {
      await localApp.close();
    }
  });

  it("idle 且无数据时立即返回空", async () => {
    const s = await newSession();
    const t0 = Date.now();
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/read`,
      headers: H,
      payload: { cursor: 0, until: { idle: true } },
    });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(r.json().chunks.length).toBe(0);
    expect(r.json().matched.kind).toBe("idle");
  });

  it("持续输出时 silence 条件按 timeout 返回已收数据", async () => {
    const s = await newSession();
    const cursor = s.next - 1;
    const timer = setInterval(() => s.appendOut(enc.encode("tick\n"), "device"), 40);
    try {
      const r = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${s.id}/read`,
        headers: H,
        payload: { cursor, until: { silence: 800 }, timeout: 300 },
      });
      const j = r.json();
      expect(j.timedOut).toBe(true);
      expect(j.chunks.length).toBeGreaterThan(0);
    } finally {
      clearInterval(timer);
    }
  });

  it("maxBytes 小于一个多字节字符时返回完整字符，不出现替换符", async () => {
    const s = await newSession();
    s.appendOut(enc.encode("你好"), "device");
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/read`,
      headers: H,
      payload: { cursor: 0, maxBytes: 2 },
    });
    const j = r.json();
    expect(j.chunks[0].text).toBe("你好");
    expect(j.chunks[0].text).not.toContain("\uFFFD");
  });

  it("cursor 落后于 head 时报告 dropped", async () => {
    const s = await newSession();
    for (let i = 0; i < 100; i++) s.appendOut(enc.encode("x".repeat(200)), "device");
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/read`,
      headers: H,
      payload: { cursor: 0, maxBytes: 4096 },
    });
    const j = r.json();
    expect(j.dropped).not.toBeNull();
    expect(j.dropped.from).toBe(1);
    expect(j.chunks.length).toBeGreaterThan(0);
  });

  it("pattern 条件命中即返回", async () => {
    const s = await newSession();
    const cursor = s.next - 1;
    setTimeout(() => s.appendOut(enc.encode("boot: done\n"), "device"), 30);
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/read`,
      headers: H,
      payload: { cursor, until: { pattern: "done" }, timeout: 3000 },
    });
    const j = r.json();
    expect(j.matched.kind).toBe("pattern");
    expect(j.chunks.some((c: any) => c.text.includes("done"))).toBe(true);
  });

  it("非法 pattern 返回 400，服务继续可用", async () => {
    const s = await newSession();
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/read`,
      headers: H,
      // PCRE 写法在 JS RegExp 中非法，曾导致等待订阅回调抛错崩溃进程
      payload: { cursor: 0, until: { pattern: "(?m)^__DONE__ rc=" }, timeout: 3000 },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().code).toBe("BAD_REQUEST");
    expect(r.json().message).toContain("invalid pattern");

    s.appendOut(enc.encode("still alive\n"), "device");
    const next = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/read`,
      headers: H,
      payload: { cursor: 0, until: { silence: 50 }, timeout: 1000 },
    });
    expect(next.statusCode).toBe(200);
    expect(next.json().chunks.some((c: any) => c.text.includes("still alive"))).toBe(true);
  });

  it("等待期间到达输出也不会因非法 pattern 抛出未捕获异常", async () => {
    const s = await newSession();
    const cursor = s.next - 1;
    setTimeout(() => s.appendOut(enc.encode("late output\n"), "device"), 30);
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/read`,
      headers: H,
      payload: { cursor, until: { pattern: "(?m)bad" }, timeout: 3000 },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().code).toBe("BAD_REQUEST");
    // 等异步输出真正触发，确认没有未捕获异常把测试/进程带崩
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(s.read0(cursor, 1024).chunks.length).toBeGreaterThan(0);
  });

  it("过长 pattern 返回 400；常见安全 JS 正则（可选/交替/有界重复/lookbehind）保持兼容", async () => {
    const s = await newSession();
    const tooLong = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/read`,
      headers: H,
      payload: { cursor: 0, until: { pattern: "a".repeat(513) }, timeout: 3000 },
    });
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json().message).toContain("pattern too long");

    s.appendOut(enc.encode("foo 192.168.1.1 2026-12-16\n"), "device");
    for (const pattern of ["foo(bar|baz)?", "(?:foo|bar)+", "(?:\\d+\\.){3}\\d+", "(?<=\\d{4})-"]) {
      const r = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${s.id}/read`,
        headers: H,
        payload: { cursor: 0, until: { pattern }, timeout: 300 },
      });
      expect(r.statusCode).toBe(200);
      expect(r.json().matched?.kind).toBe("pattern");
    }
  });

  it("嵌套/相邻量词等易回溯正则在 V8 回退下快速完成，不阻塞请求", async () => {
    const s = await newSession();
    s.appendOut(enc.encode("a".repeat(200) + "!\n"), "device");
    const started = Date.now();
    for (const pattern of ["^(a+)+$", "((a|aa))+$", ".*.*.*.*b"]) {
      const r = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${s.id}/read`,
        headers: H,
        payload: { cursor: 0, until: { pattern }, timeout: 80 },
      });
      expect(r.statusCode).toBe(200);
      expect(r.json().matched).toBeNull();
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("线性引擎不支持的灾难性模式由 VM 超时拦截为 400", async () => {
    const s = await newSession();
    s.appendOut(enc.encode("a".repeat(28) + "!\n"), "device");
    for (const pattern of ["^(a+)+\\1$", "^(?=(a+)+$)"]) {
      const r = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${s.id}/read`,
        headers: H,
        payload: { cursor: 0, until: { pattern }, timeout: 300 },
      });
      expect(r.statusCode).toBe(400);
      expect(r.json().code).toBe("BAD_REQUEST");
      expect(r.json().message).toContain("timed out");
    }
  });

  it("waitFor 收到 AbortSignal 后清理订阅并返回超时视图", async () => {
    const s = await newSession();
    const controller = new AbortController();
    const pending = waitFor(
      s,
      s.next - 1,
      { timeout: 5000, signal: controller.signal },
      { defaults: { maxBytes: 4096, readTimeoutMs: 5000 } } as any,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((s as any).listeners.size).toBe(1);
    controller.abort();
    const view = await pending;
    expect(view.timedOut).toBe(true);
    expect((s as any).listeners.size).toBe(0);
  });

  it("请求 aborted/close 会中止信号并移除原始事件监听", async () => {
    for (const eventName of ["aborted", "close"] as const) {
      const reqRaw = new EventEmitter() as any;
      const replyRaw = Object.assign(new EventEmitter(), { writableEnded: false }) as any;
      const promise = withRequestAbort(
        { raw: reqRaw } as any,
        { raw: replyRaw } as any,
        (signal) =>
          new Promise<string>((resolve) => {
            signal.addEventListener("abort", () => resolve("aborted"), { once: true });
          }),
      );
      if (eventName === "aborted") reqRaw.emit("aborted");
      else replyRaw.emit("close");
      await expect(promise).resolves.toBe("aborted");
      expect(reqRaw.listenerCount("aborted")).toBe(0);
      expect(replyRaw.listenerCount("close")).toBe(0);
    }
  });
});
