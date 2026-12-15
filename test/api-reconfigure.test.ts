import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { ReconfigureRequest, SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

const cfg = { tokens: { operator: "op", agent: "ag", viewer: "vw" } } as any;
const OP = { authorization: "Bearer op" };
const VIEWER = { authorization: "Bearer vw" };

function fakeService(registry: SessionRegistry, patches: ReconfigureRequest[]): SessionService {
  let n = 0;
  return {
    async create(input) {
      return registry.create({
        id: `c${++n}`,
        kind: input.kind,
        name: input.name,
        params: input.params,
        createdBy: input.createdBy,
        deviceKey: input.deviceKey,
      });
    },
    async write() {},
    async signal() {},
    async reconfigure(session: Session, patch: ReconfigureRequest) {
      patches.push(patch);
      if (patch.name !== undefined) session.name = patch.name;
    },
    async close(s: Session) {
      s.close();
      registry.remove(s.id);
    },
  };
}

describe("会话设置（PATCH /sessions/:id）", () => {
  let app: FastifyInstance;
  let registry: SessionRegistry;
  let patches: ReconfigureRequest[];

  beforeEach(async () => {
    patches = [];
    registry = new SessionRegistry({
      ringBytes: 16 * 1024,
      maxSessions: 16,
      ringBytesTotal: 64 * 1024 * 1024,
    });
    app = buildApp({ config: cfg, registry, sessions: fakeService(registry, patches) });
    await app.ready();
  });

  async function newSession(): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "shell", shell: "cmd" },
    });
    return res.json().id as string;
  }

  it("改名和换配置都会透传给服务层", async () => {
    const id = await newSession();
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${id}`,
      headers: OP,
      payload: { name: "调试版", shell: "pwsh", cwd: "E:\\tmp" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().name).toBe("调试版");
    expect(patches).toEqual([{ name: "调试版", shell: "pwsh", cwd: "E:\\tmp" }]);
  });

  it("串口参数按数字透传", async () => {
    const id = await newSession();
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${id}`,
      headers: OP,
      payload: { path: "COM9", baudRate: 921600 },
    });
    expect(res.statusCode).toBe(200);
    expect(patches[0]).toEqual({ path: "COM9", baudRate: 921600 });
  });

  it("空端口和非法波特率被拒", async () => {
    const id = await newSession();
    const empty = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${id}`,
      headers: OP,
      payload: { path: "  " },
    });
    expect(empty.statusCode).toBe(400);
    const badBaud = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${id}`,
      headers: OP,
      payload: { baudRate: -1 },
    });
    expect(badBaud.statusCode).toBe(400);
    expect(patches).toEqual([]);
  });

  it("viewer 不能改设置", async () => {
    const id = await newSession();
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${id}`,
      headers: VIEWER,
      payload: { name: "nope" },
    });
    expect(res.statusCode).toBe(403);
    expect(patches).toEqual([]);
  });
});
