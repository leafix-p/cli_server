import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

const cfg = { tokens: { operator: "op", agent: "ag", viewer: "vw" } } as any;
const OP = { authorization: "Bearer op" };
const VIEWER = { authorization: "Bearer vw" };

function spyService(registry: SessionRegistry, reconnected: string[]): SessionService {
  let n = 0;
  return {
    async create(input) {
      return registry.create({
        id: `r${++n}`,
        kind: input.kind,
        params: input.params,
        createdBy: input.createdBy,
        deviceKey: input.deviceKey,
      });
    },
    async write() {},
    async signal() {},
    async reconnect(session: Session) {
      reconnected.push(session.id);
      session.appendSys("reconnect", { by: "user" });
    },
    async close(s: Session) {
      s.close();
      registry.remove(s.id);
    },
  };
}

describe("session reconnect", () => {
  let app: FastifyInstance;
  let registry: SessionRegistry;
  let reconnected: string[];

  beforeEach(async () => {
    reconnected = [];
    registry = new SessionRegistry({
      ringBytes: 16 * 1024,
      maxSessions: 16,
      ringBytesTotal: 64 * 1024 * 1024,
    });
    app = buildApp({ config: cfg, registry, sessions: spyService(registry, reconnected) });
    await app.ready();
  });

  async function newSession(): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "shell" },
    });
    return res.json().id as string;
  }

  it("重连接会调用服务层并返回会话视图", async () => {
    const id = await newSession();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/reconnect`,
      headers: OP,
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(id);
    expect(res.json().state).toBeDefined();
    expect(reconnected).toEqual([id]);
  });

  it("viewer 不能重连", async () => {
    const id = await newSession();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/reconnect`,
      headers: VIEWER,
      payload: {},
    });
    expect(res.statusCode).toBe(403);
    expect(reconnected).toEqual([]);
  });

  it("未知会话返回 404", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/sessions/nope/reconnect",
      headers: OP,
      payload: {},
    });
    expect(res.statusCode).toBe(404);
  });
});
