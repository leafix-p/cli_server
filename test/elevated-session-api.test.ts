import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

const config = { tokens: { operator: "op", agent: "ag", viewer: "vw" } } as any;
const OP = { authorization: "Bearer op" };
const AGENT = { authorization: "Bearer ag" };
const VIEWER = { authorization: "Bearer vw" };

let app: FastifyInstance | null = null;

afterEach(async () => {
  if (app) await app.close();
  app = null;
});

function service(registry: SessionRegistry): SessionService {
  let sequence = 0;
  return {
    async create(input) {
      const session = registry.create({
        id: `e${++sequence}`,
        kind: input.kind,
        name: input.name,
        params: input.params,
        createdBy: input.createdBy,
        createdByActor: input.createdByActor,
        createdByConnectionId: input.createdByConnectionId,
      });
      session.setState("running");
      return session;
    },
    async write() {},
    async signal() {},
    async reconfigure(session: Session, patch: Record<string, unknown>) {
      Object.assign(session.params, patch);
      if (patch.elevated === true) session.params.writerPolicy = "human-only";
      session.setState("running");
    },
    async close(session: Session, actor?: string | null) {
      session.close(actor ?? null);
      registry.remove(session.id);
    },
  };
}

describe("管理员会话 API 权限边界", () => {
  it("只有 operator 可以创建管理员终端，且串口与非法类型会被拒绝", async () => {
    const registry = new SessionRegistry({ ringBytes: 1024, maxSessions: 8, ringBytesTotal: 8192 });
    app = buildApp({ config, registry, sessions: service(registry) });
    await app.ready();
    const denied = await app.inject({ method: "POST", url: "/api/v1/sessions", headers: AGENT, payload: { kind: "shell", elevated: true } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe("FORBIDDEN");
    expect((await app.inject({ method: "POST", url: "/api/v1/sessions", headers: OP, payload: { kind: "serial", elevated: true } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/v1/sessions", headers: OP, payload: { kind: "shell", elevated: "yes" } })).statusCode).toBe(400);
    const normal = registry.create({ kind: "shell", params: {}, createdBy: "operator", createdByActor: "static:operator" });
    normal.setState("running");
    const deniedPatch = await app.inject({ method: "PATCH", url: `/api/v1/sessions/${normal.id}`, headers: AGENT, payload: { elevated: true } });
    expect(deniedPatch.statusCode).toBe(403);
    expect(registry.list().map((item) => item.id)).toEqual([normal.id]);
  });

  it("管理员终端对 agent/viewer 隐藏并强制 human-only", async () => {
    const registry = new SessionRegistry({ ringBytes: 1024, maxSessions: 8, ringBytesTotal: 8192 });
    const elevated = registry.create({ kind: "shell", params: { elevated: true, writerPolicy: "shared" }, createdBy: "operator", createdByActor: "static:operator" });
    elevated.setState("running");
    app = buildApp({ config, registry, sessions: service(registry) });
    await app.ready();
    const opList = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: OP });
    expect(opList.json().sessions).toHaveLength(1);
    expect(opList.json().sessions[0].writerPolicy).toBe("human-only");
    const mcp = await app.inject({ method: "GET", url: `/api/v1/sessions/${elevated.id}/mcp`, headers: OP });
    expect(mcp.statusCode).toBe(403);
    for (const headers of [AGENT, VIEWER]) {
      const list = await app.inject({ method: "GET", url: "/api/v1/sessions", headers });
      expect(list.json().sessions).toEqual([]);
      const detail = await app.inject({ method: "GET", url: `/api/v1/sessions/${elevated.id}`, headers });
      expect(detail.statusCode).toBe(404);
    }
  });

  it.skipIf(process.platform !== "win32")("普通会话切换为管理员模式时撤销旧 MCP token", async () => {
    const registry = new SessionRegistry({ ringBytes: 1024, maxSessions: 8, ringBytesTotal: 8192 });
    app = buildApp({ config, registry, sessions: service(registry) });
    await app.ready();
    const created = await app.inject({ method: "POST", url: "/api/v1/sessions", headers: OP, payload: { kind: "shell", shell: "cmd" } });
    const id = created.json().id as string;
    const mcp = await app.inject({ method: "PATCH", url: `/api/v1/sessions/${id}/mcp`, headers: OP, payload: { role: "operator" } });
    expect(mcp.statusCode).toBe(200);
    const args = mcp.json().args as string[];
    const oldToken = args[args.indexOf("--token") + 1]!;
    const elevated = await app.inject({ method: "PATCH", url: `/api/v1/sessions/${id}`, headers: OP, payload: { elevated: true } });
    expect(elevated.statusCode).toBe(200);
    expect(elevated.json().params.elevated).toBe(true);
    expect(elevated.json().writerPolicy).toBe("human-only");
    expect((await app.inject({ method: "GET", url: "/api/v1/whoami", headers: { authorization: `Bearer ${oldToken}` } })).statusCode).toBe(401);
  });
});
