import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

const cfg = { tokens: { operator: "op", agent: "ag", viewer: "vw" } } as any;
const OP = { authorization: "Bearer op" };
const AG = { authorization: "Bearer ag" };
const VW = { authorization: "Bearer vw" };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function slowService(registry: SessionRegistry): SessionService {
  let n = 0;
  return {
    async create(input) {
      const s = registry.create({
        id: `r${++n}`,
        kind: input.kind,
        name: input.name,
        params: input.params,
        createdBy: input.createdBy,
        createdByActor: input.createdByActor,
        createdByConnectionId: input.createdByConnectionId,
        deviceKey: input.deviceKey,
      });
      s.setState("running");
      return s;
    },
    async write() {},
    async signal() {},
    async close(s: Session, actor?: string | null) {
      s.close(actor ?? null);
      registry.remove(s.id);
    },
  };
}

describe("写等待期间自动续租（真实时钟，TTL 5s 跨长等待）", () => {
  let app: FastifyInstance;
  let registry: SessionRegistry;

  beforeEach(async () => {
    registry = new SessionRegistry({ ringBytes: 16 * 1024, maxSessions: 16, ringBytesTotal: 64 * 1024 * 1024 });
    app = buildApp({ config: cfg, registry, sessions: slowService(registry) });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  async function newSession() {
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "shell", writerPolicy: "exclusive-lease" },
    });
    expect(r.statusCode).toBe(201);
    return r.json().id as string;
  }

  const getLease = async (sid: string) => {
    const r = await app.inject({ method: "GET", url: `/api/v1/sessions/${sid}/lease`, headers: VW });
    expect(r.statusCode).toBe(200);
    return r.json();
  };

  it("agent 持有 TTL=5s 租约写入并 waitFor 6.2s：期间每秒续租，返回 200 timedOut=true，完成后租约仍 active 不自动释放", async () => {
    const sid = await newSession();
    const claim = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid}/lease/claim`,
      headers: AG,
      payload: { ttlMs: 5000 },
    });
    expect(claim.statusCode).toBe(200);
    const lease0 = claim.json().lease;
    expect(lease0.ttlMs).toBe(5000);
    expect(lease0.expiresAt - lease0.claimedAt).toBe(5000);

    const started = Date.now();
    const pending = app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid}/write`,
      headers: AG,
      payload: { data: "long", mode: "raw", waitFor: { pattern: "never-matches" }, timeoutMs: 6200 },
    });
    // 等待超过原始 TTL 的一半之前，续租已发生
    await sleep(1600);
    const mid = await getLease(sid);
    expect(mid.lease).not.toBeNull();
    expect(mid.lease.owner).toBe("static:agent");
    expect(mid.lease.ttlMs).toBe(5000);
    expect(mid.lease.claimedAt).toBe(lease0.claimedAt);
    expect(mid.lease.expiresAt).toBeGreaterThan(lease0.expiresAt);

    const res = await pending;
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.timedOut).toBe(true);
    expect(body.matched).toBeNull();
    expect(body.written).toBe(4);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(6000);

    // 等待总时长 6.2s > 原始 TTL 5s：没有自动续租的话租约早已过期
    const after = await getLease(sid);
    expect(after.lease).not.toBeNull();
    expect(after.lease.owner).toBe("static:agent");
    expect(after.lease.claimedAt).toBe(lease0.claimedAt);
    expect(after.lease.expiresAt).toBeGreaterThan(mid.lease.expiresAt);
    expect(after.lease.expiresAt).toBeGreaterThan(Date.now());

    // 完成后不自动释放，显式 release 才释放
    const rel = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid}/lease/release`,
      headers: AG,
      payload: {},
    });
    expect(rel.statusCode).toBe(200);
    expect(rel.json()).toMatchObject({ released: true, releasedOwner: "static:agent", lease: null });
    expect((await getLease(sid)).lease).toBeNull();
  }, 20000);

  it("operator 写入不续租 agent 的租约（租约 expiresAt 保持不变）", async () => {
    const sid = await newSession();
    const claim = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid}/lease/claim`,
      headers: AG,
      payload: { ttlMs: 5000 },
    });
    expect(claim.statusCode).toBe(200);
    const lease0 = claim.json().lease;
    const pending = app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid}/write`,
      headers: OP,
      payload: { data: "op", mode: "raw", waitFor: { pattern: "never-matches" }, timeoutMs: 1300 },
    });
    await sleep(1200);
    const during = await getLease(sid);
    expect(during.lease).toEqual(lease0);
    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(res.json().timedOut).toBe(true);
    expect((await getLease(sid)).lease).toEqual(lease0);
  }, 10000);

  it("真实 HTTP 写等待客户端断开：等待立即结束并清理续租定时器（之后不再延长租约）", async () => {
    const sid = await newSession();
    const claim = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sid}/lease/claim`,
      headers: AG,
      payload: { ttlMs: 5000 },
    });
    expect(claim.statusCode).toBe(200);
    const lease0 = claim.json().lease;
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as AddressInfo).port;
    const body = JSON.stringify({ data: "x", mode: "raw", waitFor: { pattern: "never-matches" }, timeoutMs: 4000 });
    const req = http.request({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: `/api/v1/sessions/${sid}/write`,
      headers: {
        authorization: "Bearer ag",
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
      },
    });
    req.on("error", () => {});
    req.end(body);
    // 等请求进入写等待并启动续租定时器
    await sleep(250);
    req.destroy();
    // 跨过第一个 1000ms 续租节拍：若断开时未清理定时器，expiresAt 会被延长
    await sleep(1300);
    const after = await getLease(sid);
    expect(after.lease).not.toBeNull();
    expect(after.lease.owner).toBe("static:agent");
    expect(after.lease.expiresAt).toBe(lease0.expiresAt);
    expect(after.lease.expiresAt).toBeLessThan(lease0.claimedAt + 5000 + 500);
  }, 10000);
});
