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

  it("串口高级参数与终端 args 透传并校验", async () => {
    const serialRes = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "serial", path: "COM1", baudRate: 115200 },
    });
    expect(serialRes.statusCode).toBe(201);
    const serialId = serialRes.json().id as string;
    const patchedSerial = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${serialId}`,
      headers: OP,
      payload: { dataBits: 7, stopBits: 2, parity: "even", rtscts: true },
    });
    expect(patchedSerial.statusCode).toBe(200);
    expect(patches[0]).toEqual({ dataBits: 7, stopBits: 2, parity: "even", rtscts: true });

    const shellId = await newSession();
    const patchedShell = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${shellId}`,
      headers: OP,
      payload: { args: ["-NoLogo", "-NoProfile"] },
    });
    expect(patchedShell.statusCode).toBe(200);
    expect(patches[1]).toEqual({ args: ["-NoLogo", "-NoProfile"] });

    const before = patches.length;
    for (const payload of [
      { dataBits: 9 },
      { dataBits: "8" },
      { stopBits: 3 },
      { stopBits: "1" },
      { parity: "bad" },
      { parity: 1 },
      { rtscts: "yes" },
      { rtscts: 1 },
      { args: "ls" },
      { args: ["ok", 1] },
    ]) {
      const res = await app.inject({
        method: "PATCH",
        url: `/api/v1/sessions/${serialId}`,
        headers: OP,
        payload,
      });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().code).toBe("BAD_REQUEST");
    }
    expect(patches).toHaveLength(before);
  });

  it("创建会话时校验串口细参数与 shell args", async () => {
    const ok = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "serial", path: "COM2", dataBits: 8, stopBits: 1, parity: "none", rtscts: false },
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().params).toMatchObject({ dataBits: 8, stopBits: 1, parity: "none", rtscts: false });
    for (const payload of [
      { kind: "serial", path: "COM3", dataBits: 9 },
      { kind: "serial", path: "COM3", stopBits: 3 },
      { kind: "serial", path: "COM3", parity: "bad" },
      { kind: "serial", path: "COM3", rtscts: "yes" },
      { kind: "shell", args: "ls" },
      { kind: "shell", args: ["ok", 1] },
    ]) {
      const res = await app.inject({ method: "POST", url: "/api/v1/sessions", headers: OP, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().code).toBe("BAD_REQUEST");
    }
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

  it("创建会话时 name 与改名使用同样校验，非法值返回 400 且不创建会话", async () => {
    for (const bad of [123, null, "", "x".repeat(65), "bad\nname"]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        headers: OP,
        payload: { kind: "shell", name: bad },
      });
      expect(res.statusCode, `name=${JSON.stringify(bad)}`).toBe(400);
      expect(res.json().code).toBe("BAD_REQUEST");
    }
    expect(registry.list()).toHaveLength(0);
  });

  it("创建会话时 encoding 只接受 utf8 / gbk / binary", async () => {
    const bad = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "shell", encoding: "utf16" },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe("BAD_REQUEST");
    const ok = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "shell", encoding: "gbk" },
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().params.encoding).toBe("gbk");
  });
});
