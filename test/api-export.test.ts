import { describe, it, expect, beforeEach } from "vitest";
import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

const cfg = { tokens: { operator: "op", agent: "ag", viewer: "vw" }, port: 8848 } as any;
const OP = { authorization: "Bearer op" };

function fakeService(registry: SessionRegistry, body: string): SessionService {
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
    exportStream(session: Session) {
      return Readable.from([body.slice(0, 5), body.slice(5)], { encoding: "utf8" });
    },
    async close(s: Session) {
      s.close();
      registry.remove(s.id);
    },
  };
}

describe("GET /sessions/:id/export", () => {
  let app: FastifyInstance;
  let registry: SessionRegistry;

  beforeEach(async () => {
    registry = new SessionRegistry({ ringBytes: 16 * 1024, maxSessions: 16, ringBytesTotal: 64 * 1024 * 1024 });
    app = buildApp({ config: cfg, registry, sessions: fakeService(registry, "hello world\n") });
    await app.ready();
  });

  async function serial(): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "serial", path: "COM3", baudRate: 115200 },
    });
    return res.json().id as string;
  }

  it("以附件形式返回完整文本", async () => {
    const id = await serial();
    const res = await app.inject({ method: "GET", url: `/api/v1/sessions/${id}/export`, headers: OP });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(String(res.headers["content-disposition"])).toContain("attachment");
    expect(String(res.headers["content-disposition"])).toContain(`ttyhub-${id}`);
    expect(res.body).toBe("hello world\n");
  });

  it("会话不存在时 404", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/sessions/nope/export", headers: OP });
    expect(res.statusCode).toBe(404);
  });

  it("可以指定下载文件名，非法名字回落到默认名", async () => {
    const id = await serial();
    const ok = await app.inject({
      method: "GET",
      url: `/api/v1/sessions/${id}/export?name=${encodeURIComponent("board-console.log")}`,
      headers: OP,
    });
    expect(String(ok.headers["content-disposition"])).toContain('filename="board-console.log"');

    const bad = await app.inject({
      method: "GET",
      url: `/api/v1/sessions/${id}/export?name=${encodeURIComponent('x"; rm -rf /')}`,
      headers: OP,
    });
    expect(String(bad.headers["content-disposition"])).toContain(`ttyhub-${id}`);
  });

  it("未登录时 401", async () => {
    const id = await serial();
    const res = await app.inject({ method: "GET", url: `/api/v1/sessions/${id}/export` });
    expect(res.statusCode).toBe(401);
  });
});
