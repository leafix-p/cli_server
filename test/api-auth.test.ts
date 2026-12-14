import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

const cfg = {
  tokens: { operator: "op", agent: "ag", viewer: "vw" },
  limits: { maxSessions: 16, ringBytesTotal: 64 * 1024 * 1024, idleTimeoutMs: 0 },
} as any;

function fakeService(registry: SessionRegistry): SessionService {
  let n = 0;
  return {
    async create(input) {
      return registry.create({
        id: `s${++n}`,
        kind: input.kind,
        name: input.name,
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

function cookieHeader(setCookie: string | string[] | undefined): string {
  const arr = ([] as string[]).concat(setCookie ?? []);
  return arr.map((c) => c.split(";")[0]).join("; ");
}

describe("auth matrix", () => {
  let app: FastifyInstance;
  let registry: SessionRegistry;

  beforeEach(async () => {
    registry = new SessionRegistry({ ringBytes: 1024, maxSessions: 16, ringBytesTotal: 64 * 1024 * 1024 });
    app = buildApp({ config: cfg, registry, sessions: fakeService(registry) });
    await app.ready();
  });

  it("无 token 访问会话列表返回 401", async () => {
    const r = await app.inject({ method: "GET", url: "/api/v1/sessions" });
    expect(r.statusCode).toBe(401);
  });

  it("viewer token 可以读", async () => {
    const r = await app.inject({
      method: "GET",
      url: "/api/v1/sessions",
      headers: { authorization: "Bearer vw" },
    });
    expect(r.statusCode).toBe(200);
  });

  it("viewer 创建会话返回 403", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: { authorization: "Bearer vw" },
      payload: { kind: "shell" },
    });
    expect(r.statusCode).toBe(403);
  });

  it("cookie 写请求缺少 CSRF 头返回 403", async () => {
    const login = await app.inject({ method: "POST", url: "/api/v1/login", payload: { token: "op" } });
    expect(login.statusCode).toBe(200);
    const cookie = cookieHeader(login.headers["set-cookie"]);
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: { cookie },
      payload: { kind: "shell" },
    });
    expect(r.statusCode).toBe(403);
  });

  it("cookie 写请求带正确 CSRF 头通过", async () => {
    const login = await app.inject({ method: "POST", url: "/api/v1/login", payload: { token: "op" } });
    const csrf = login.json().csrfToken as string;
    const cookie = cookieHeader(login.headers["set-cookie"]);
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: { cookie, "x-csrf-token": csrf },
      payload: { kind: "shell" },
    });
    expect(r.statusCode).toBe(201);
  });

  it("同设备重复创建返回 409 且带 existingId", async () => {
    const h = { authorization: "Bearer op" };
    const a = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: h,
      payload: { kind: "serial", path: "COM11", baudRate: 115200 },
    });
    expect(a.statusCode).toBe(201);
    const b = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: h,
      payload: { kind: "serial", path: "COM11", baudRate: 115200 },
    });
    expect(b.statusCode).toBe(409);
    expect(b.json().code).toBe("SESSION_EXISTS");
    expect(b.json().detail.existingId).toBe(a.json().id);
  });

  it("?reuse=true 复用同一设备会话", async () => {
    const h = { authorization: "Bearer op" };
    const payload = { kind: "serial", path: "COM11", baudRate: 115200 };
    const a = await app.inject({ method: "POST", url: "/api/v1/sessions", headers: h, payload });
    const b = await app.inject({
      method: "POST",
      url: "/api/v1/sessions?reuse=true",
      headers: h,
      payload,
    });
    expect(b.statusCode).toBe(200);
    expect(b.json().id).toBe(a.json().id);
  });

  it("agent 不能删除 operator 创建的会话", async () => {
    const op = { authorization: "Bearer op" };
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: op,
      payload: { kind: "shell" },
    });
    const id = created.json().id as string;
    const r = await app.inject({
      method: "DELETE",
      url: `/api/v1/sessions/${id}`,
      headers: { authorization: "Bearer ag" },
    });
    expect(r.statusCode).toBe(403);
  });
});
