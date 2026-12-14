import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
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
});
