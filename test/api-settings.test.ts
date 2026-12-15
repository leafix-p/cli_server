import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { listShells } from "../src/core/shells";
import { ensureDefaultWorkdir, projectRoot } from "../src/core/workspace";

const OP = { authorization: "Bearer op" };
const AGENT = { authorization: "Bearer ag" };
const VIEWER = { authorization: "Bearer vw" };

let dir = "";
let configFile = "";
let app: FastifyInstance | null = null;

async function makeApp(): Promise<FastifyInstance> {
  dir = mkdtempSync(path.join(tmpdir(), "ttyhub-settings-"));
  configFile = path.join(dir, "config.json");
  const created = buildApp({
    config: {
      tokens: { operator: "op", agent: "ag", viewer: "vw" },
      dataDir: path.join(dir, "data"),
      bind: "0.0.0.0",
      port: 8848,
    } as any,
    configFile,
  });
  await created.ready();
  return created;
}

afterEach(async () => {
  if (app) await app.close();
  app = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("系统设置 /api/v1/settings", () => {
  it("读取需要登录；operator / agent / viewer 都可读取分组、值与运行信息", async () => {
    app = await makeApp();
    expect((await app.inject({ method: "GET", url: "/api/v1/settings" })).statusCode).toBe(401);
    for (const headers of [OP, AGENT, VIEWER]) {
      const res = await app.inject({ method: "GET", url: "/api/v1/settings", headers });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.groups[0].title).toBe("终端与读写");
      expect(body.groups[0].items.map((i: any) => i.key)).toEqual([
        "shell.default",
        "defaults.lineEnding",
        "defaults.readTimeoutMs",
        "defaults.maxBytes",
      ]);
      expect(body.values["defaults.lineEnding"]).toBe("cr");
      expect(body.values["defaults.readTimeoutMs"]).toBe(25000);
      expect(body.runtime.projectRoot).toBe(projectRoot());
      expect(body.runtime.defaultWorkdir).toBe(path.join(projectRoot(), "tmp_cli"));
      expect(body.runtime.defaultWorkdir).toBe(ensureDefaultWorkdir());
      expect(statSync(body.runtime.defaultWorkdir).isDirectory()).toBe(true);
    }
  });

  it("operator 可批量修改并持久化到配置文件，GET 立即反映新值", async () => {
    app = await makeApp();
    const available = listShells().filter((s) => s.available).map((s) => s.name);
    const before = (await app.inject({ method: "GET", url: "/api/v1/settings", headers: OP })).json();
    const currentShell = before.values["shell.default"] as string;
    const nextShell = available.find((name) => name !== currentShell) ?? currentShell;
    const res = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      headers: OP,
      payload: {
        values: {
          "shell.default": nextShell,
          "defaults.lineEnding": "lf",
          "defaults.readTimeoutMs": 45000,
          "defaults.maxBytes": 131072,
        },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().values).toMatchObject({
      "shell.default": nextShell,
      "defaults.lineEnding": "lf",
      "defaults.readTimeoutMs": 45000,
      "defaults.maxBytes": 131072,
    });
    const onDisk = JSON.parse(readFileSync(configFile, "utf8"));
    expect(onDisk.shell.default).toBe(nextShell);
    expect(onDisk.defaults.lineEnding).toBe("lf");
    expect(onDisk.defaults.readTimeoutMs).toBe(45000);
    expect(onDisk.defaults.maxBytes).toBe(131072);

    // 也支持单键提交
    const single = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      headers: OP,
      payload: { key: "defaults.lineEnding", value: "crlf" },
    });
    expect(single.statusCode).toBe(200);
    expect(single.json().values["defaults.lineEnding"]).toBe("crlf");
  });

  it("只有 operator 可修改；校验失败返回 400 且批量更新保持原子性", async () => {
    app = await makeApp();
    for (const headers of [AGENT, VIEWER]) {
      const res = await app.inject({
        method: "PATCH",
        url: "/api/v1/settings",
        headers,
        payload: { values: { "defaults.lineEnding": "lf" } },
      });
      expect(res.statusCode).toBe(403);
    }
    const invalidCases: unknown[] = [
      { values: { "defaults.readline": 1 } },
      { values: { "defaults.lineEnding": "crlf\r\n" } },
      { values: { "defaults.readTimeoutMs": 999 } },
      { values: { "defaults.readTimeoutMs": "abc" } },
      { values: { "defaults.maxBytes": 4194305 } },
      { values: { "shell.default": "no-such-shell-xyz" } },
      {},
      [],
    ];
    for (const payload of invalidCases) {
      const res = await app.inject({ method: "PATCH", url: "/api/v1/settings", headers: OP, payload: payload as any });
      expect(res.statusCode).toBe(400);
    }
    const atomic = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      headers: OP,
      payload: { values: { "defaults.lineEnding": "lf", "defaults.readTimeoutMs": -5 } },
    });
    expect(atomic.statusCode).toBe(400);
    const view = (await app.inject({ method: "GET", url: "/api/v1/settings", headers: OP })).json();
    expect(view.values["defaults.lineEnding"]).toBe("cr");
    expect(view.values["defaults.readTimeoutMs"]).toBe(25000);
  });
});
