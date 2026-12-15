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
const OP = { authorization: "Bearer op" };
const VIEWER = { authorization: "Bearer vw" };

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

describe("GET /sessions/:id/mcp", () => {
  let app: FastifyInstance;
  let registry: SessionRegistry;

  beforeEach(async () => {
    registry = new SessionRegistry({ ringBytes: 16 * 1024, maxSessions: 16, ringBytesTotal: 64 * 1024 * 1024 });
    app = buildApp({ config: cfg, registry, sessions: fakeService(registry) });
    await app.ready();
  });

  async function serial(): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "serial", path: "COM3", baudRate: 115200, name: "板子 1" },
    });
    return res.json().id as string;
  }

  it("生成的配置带着会话 id 和调用者角色的 token", async () => {
    const id = await serial();
    const res = await app.inject({ method: "GET", url: `/api/v1/sessions/${id}/mcp`, headers: OP });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.session.id).toBe(id);
    expect(body.label).toContain("COM3");
    expect(body.label).toContain("板子 1");
    expect(body.args.slice(0, 2)).toEqual([expect.any(String), "mcp"]);
    expect(body.args).toContain("--session");
    expect(body.args[body.args.indexOf("--session") + 1]).toBe(id);
    expect(body.args[body.args.indexOf("--token") + 1]).toBe("op");
    expect(body.url).toMatch(/^http:\/\//);
    const entry = body.config.mcpServers[`ttyhub-${id}`];
    expect(entry.command).toBe(body.command);
    expect(entry.args).toEqual(body.args);
  });

  it("viewer 拿到的是 viewer token", async () => {
    const id = await serial();
    const res = await app.inject({ method: "GET", url: `/api/v1/sessions/${id}/mcp`, headers: VIEWER });
    expect(res.statusCode).toBe(200);
    expect(res.json().role).toBe("viewer");
    expect(res.json().args[res.json().args.indexOf("--token") + 1]).toBe("vw");
  });

  it("会话不存在时 404", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/sessions/nope/mcp", headers: OP });
    expect(res.statusCode).toBe(404);
  });

  it("未登录时 401", async () => {
    const id = await serial();
    const res = await app.inject({ method: "GET", url: `/api/v1/sessions/${id}/mcp` });
    expect(res.statusCode).toBe(401);
  });
});
