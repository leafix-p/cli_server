import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

const cfg = {
  tokens: { operator: "op", agent: "ag", viewer: "vw" },
  port: 8848,
} as any;

function fakeService(registry: SessionRegistry): SessionService {
  return {
    async create(input) {
      return registry.create({ kind: input.kind, params: input.params, createdBy: input.createdBy });
    },
    async write() {},
    async signal() {},
    async close(s: Session) {
      s.close();
      registry.remove(s.id);
    },
  };
}

function cookies(setCookie: string | string[] | undefined): string[] {
  return ([] as string[]).concat(setCookie ?? []);
}

describe("登录：记住 token", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    const registry = new SessionRegistry({ ringBytes: 1024, maxSessions: 4, ringBytesTotal: 64 * 1024 });
    app = buildApp({ config: cfg, registry, sessions: fakeService(registry) });
    await app.ready();
  });

  it("不勾记住：仍然是会话 cookie（不带 Max-Age）", async () => {
    const res = await app.inject({ method: "POST", url: "/api/v1/login", payload: { token: "op" } });
    expect(res.statusCode).toBe(200);
    const list = cookies(res.headers["set-cookie"]);
    expect(list.length).toBeGreaterThanOrEqual(2);
    for (const c of list) expect(c).not.toMatch(/Max-Age=/i);
  });

  it("勾了记住：两个 cookie 都带 30 天 Max-Age", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/login",
      payload: { token: "op", remember: true },
    });
    expect(res.statusCode).toBe(200);
    const list = cookies(res.headers["set-cookie"]);
    const session = list.find((c) => c.startsWith("ttyhub_session="));
    const csrf = list.find((c) => c.startsWith("ttyhub_csrf="));
    expect(session).toBeDefined();
    expect(csrf).toBeDefined();
    expect(session).toMatch(/Max-Age=2592000/i);
    expect(csrf).toMatch(/Max-Age=2592000/i);
    expect(session).toMatch(/HttpOnly/i);
    expect(csrf).not.toMatch(/HttpOnly/i);
  });

  it("remember 只认布尔 true", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/login",
      payload: { token: "op", remember: "yes" },
    });
    expect(res.statusCode).toBe(200);
    for (const c of cookies(res.headers["set-cookie"])) expect(c).not.toMatch(/Max-Age=/i);
  });

  it("记住模式下 token 仍然要校验", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/login",
      payload: { token: "wrong", remember: true },
    });
    expect(res.statusCode).toBe(401);
  });
});
