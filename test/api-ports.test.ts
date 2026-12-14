import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SerialPortInfo } from "../src/core/ports";

const H = { authorization: "Bearer op" };
let dir = "";

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

async function makeApp(ports: SerialPortInfo[]): Promise<FastifyInstance> {
  dir = mkdtempSync(path.join(tmpdir(), "ttyhub-ports-"));
  const app = buildApp({
    portLister: async () => ports,
    config: { tokens: { operator: "op", agent: "ag", viewer: "vw" }, dataDir: dir } as any,
  });
  await app.ready();
  return app;
}

describe("串口枚举", () => {
  it("GET /ports 返回端口并补上展示名", async () => {
    const app = await makeApp([
      { path: "COM11", friendlyName: "Silicon Labs CP210x (COM11)", manufacturer: "Silicon Labs" },
      { path: "COM3", manufacturer: "wch.cn", vendorId: "1A86", productId: "7523" },
    ]);
    const r = await app.inject({ method: "GET", url: "/api/v1/ports", headers: H });
    expect(r.statusCode).toBe(200);
    const ports = r.json().ports as any[];
    // 自然序：COM3 在 COM11 前面
    expect(ports.map((p) => p.path)).toEqual(["COM3", "COM11"]);
    expect(ports[0].label).toBe("wch.cn (COM3)");
    expect(ports[1].label).toBe("Silicon Labs CP210x (COM11)");
    expect(ports[0]).toMatchObject({ busy: false, sessionId: null, vendorId: "1A86" });
    await app.close();
  });

  it("已被会话持有的端口带 busy 与 sessionId", async () => {
    const registry = new SessionRegistry({ ringBytes: 1024, maxSessions: 16, ringBytesTotal: 1024 * 1024 });
    const session = registry.create({
      id: "s1",
      kind: "serial",
      params: { path: "COM3", baudRate: 115200 },
      createdBy: "operator",
      deviceKey: "serial:COM3",
    });
    dir = mkdtempSync(path.join(tmpdir(), "ttyhub-ports-"));
    const app = buildApp({
      registry,
      portLister: async () => [{ path: "COM3", manufacturer: "wch.cn" }, { path: "COM4" }],
      config: { tokens: { operator: "op" }, dataDir: dir } as any,
    });
    await app.ready();
    const r = await app.inject({ method: "GET", url: "/api/v1/ports", headers: H });
    const ports = r.json().ports as any[];
    const com3 = ports.find((p) => p.path === "COM3");
    expect(com3).toMatchObject({ busy: true, sessionId: session.id });
    const com4 = ports.find((p) => p.path === "COM4");
    expect(com4).toMatchObject({ busy: false, sessionId: null });
    await app.close();
  });

  it("没有 token 时 401，viewer 可读", async () => {
    const app = await makeApp([{ path: "COM3" }]);
    const anon = await app.inject({ method: "GET", url: "/api/v1/ports" });
    expect(anon.statusCode).toBe(401);
    const viewer = await app.inject({
      method: "GET",
      url: "/api/v1/ports",
      headers: { authorization: "Bearer vw" },
    });
    expect(viewer.statusCode).toBe(200);
    await app.close();
  });
});
