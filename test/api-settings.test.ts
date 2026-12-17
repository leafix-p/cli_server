import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { mergeConfig } from "../src/config";
import { listShells } from "../src/core/shells";
import { SettingsService } from "../src/server/settings";
import { defaultWorkdir, ensureDefaultWorkdir, projectRoot, setRuntimeDefaultWorkdir } from "../src/core/workspace";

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
        "workspace.defaultDir",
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

  it("operator 可修改默认临时工作目录：立即对之后的新终端生效、落盘并在重启后保留；留空恢复默认", async () => {
    app = await makeApp();
    const fallback = path.join(projectRoot(), "tmp_cli");
    const custom = path.join(dir, "my workspace", "默认目录");
    const saved = await app.inject({ method: "PATCH", url: "/api/v1/settings", headers: OP, payload: { key: "workspace.defaultDir", value: `  "${custom}"  ` } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().values["workspace.defaultDir"]).toBe(custom);
    expect(saved.json().runtime.defaultWorkdir).toBe(custom);
    expect(statSync(custom).isDirectory()).toBe(true);
    expect(ensureDefaultWorkdir()).toBe(custom);
    expect(defaultWorkdir()).toBe(custom);
    expect(JSON.parse(readFileSync(configFile, "utf8")).workspace.defaultDir).toBe(custom);

    // 新终端未指定 cwd 时使用新目录
    const created = await app.inject({ method: "POST", url: "/api/v1/sessions", headers: OP, payload: { kind: "shell", shell: process.platform === "win32" ? "cmd" : "bash", name: "settings-workdir" } });
    const sid = (created.json() as { id?: string }).id;
    try {
      expect(created.statusCode).toBe(201);
      expect(created.json().params.cwd).toBe(custom);
    } finally {
      if (sid) await app.inject({ method: "DELETE", url: `/api/v1/sessions/${sid}`, headers: OP });
    }

    // 模拟进程重启：仅凭持久化配置恢复运行期默认目录
    await app.close();
    app = null;
    setRuntimeDefaultWorkdir(undefined);
    expect(defaultWorkdir()).toBe(fallback);
    app = buildApp({ config: { ...JSON.parse(readFileSync(configFile, "utf8")) }, configFile });
    await app.ready();
    expect(defaultWorkdir()).toBe(custom);
    expect((await app.inject({ method: "GET", url: "/api/v1/settings", headers: OP })).json().runtime.defaultWorkdir).toBe(custom);

    // 留空：清除自定义覆盖并回退默认
    const cleared = await app.inject({ method: "PATCH", url: "/api/v1/settings", headers: OP, payload: { key: "workspace.defaultDir", value: "   " } });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().values["workspace.defaultDir"]).toBe(fallback);
    expect(cleared.json().runtime.defaultWorkdir).toBe(fallback);
    expect(ensureDefaultWorkdir()).toBe(fallback);
    expect(JSON.parse(readFileSync(configFile, "utf8")).workspace.defaultDir).toBe("");
  });

  it("默认工作目录拒绝相对路径/普通文件/损坏路径，批量失败不改配置也不改运行期目录", async () => {
    app = await makeApp();
    const custom = path.join(dir, "custom-before-error");
    expect((await app.inject({ method: "PATCH", url: "/api/v1/settings", headers: OP, payload: { key: "workspace.defaultDir", value: custom } })).statusCode).toBe(200);
    const filePath = path.join(dir, "not-a-dir.txt");
    writeFileSync(filePath, "x", "utf8");
    for (const value of ["relative\\dir", filePath, "bad\0path", 42, null]) {
      const res = await app.inject({ method: "PATCH", url: "/api/v1/settings", headers: OP, payload: { key: "workspace.defaultDir", value } });
      expect(res.statusCode).toBe(400);
      expect(ensureDefaultWorkdir()).toBe(custom);
      expect(JSON.parse(readFileSync(configFile, "utf8")).workspace.defaultDir).toBe(custom);
    }
    const atomic = await app.inject({ method: "PATCH", url: "/api/v1/settings", headers: OP, payload: { values: { "workspace.defaultDir": path.join(dir, "should-not-apply"), "defaults.lineEnding": "invalid" } } });
    expect(atomic.statusCode).toBe(400);
    expect(existsSync(path.join(dir, "should-not-apply"))).toBe(false);
    const view = (await app.inject({ method: "GET", url: "/api/v1/settings", headers: OP })).json();
    expect(view.values["workspace.defaultDir"]).toBe(custom);
    expect(view.runtime.defaultWorkdir).toBe(custom);
    expect(view.values["defaults.lineEnding"]).toBe("cr");
    expect(ensureDefaultWorkdir()).toBe(custom);
    expect(statSync(custom).isDirectory()).toBe(true);
  });

  it("持久化的默认工作目录失效时仍可启动并打开设置，新终端回退到可用目录", async () => {
    app = await makeApp();
    const filePath = path.join(dir, "blocked-as-default");
    writeFileSync(filePath, "x", "utf8");
    await app.close();
    app = null;
    setRuntimeDefaultWorkdir(undefined);
    app = buildApp({
      config: {
        tokens: { operator: "op", agent: "ag", viewer: "vw" },
        dataDir: path.join(dir, "data"),
        bind: "0.0.0.0",
        port: 8848,
        workspace: { defaultDir: filePath },
      } as any,
      configFile,
    });
    await app.ready();
    const res = await app.inject({ method: "GET", url: "/api/v1/settings", headers: OP });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.values["workspace.defaultDir"]).toBe(filePath);
    expect(body.runtime.defaultWorkdir).not.toBe(filePath);
    expect(statSync(body.runtime.defaultWorkdir).isDirectory()).toBe(true);

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "shell", shell: process.platform === "win32" ? "cmd" : "bash", name: "fallback-workdir" },
    });
    const sid = (created.json() as { id?: string }).id;
    try {
      expect(created.statusCode).toBe(201);
      expect(created.json().params.cwd).toBe(body.runtime.defaultWorkdir);
    } finally {
      if (sid) await app.inject({ method: "DELETE", url: `/api/v1/sessions/${sid}`, headers: OP });
    }
  });

  it("多个 app 实例各自使用自己的 workspace.defaultDir，不互相覆盖", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "ttyhub-settings-"));
    const dirA = path.join(dir, "app-a");
    const dirB = path.join(dir, "app-b");
    const baseCfg = (defaultDir: string) => ({
      tokens: { operator: "op", agent: "ag", viewer: "vw" },
      dataDir: path.join(dir, "data"),
      bind: "127.0.0.1",
      port: 8848,
      workspace: { defaultDir },
    });
    const appA = buildApp({ config: baseCfg(dirA) as any, configFile: path.join(dir, "a.json") });
    const appB = buildApp({ config: baseCfg(dirB) as any, configFile: path.join(dir, "b.json") });
    try {
      await Promise.all([appA.ready(), appB.ready()]);
      const [viewA, viewB] = await Promise.all([
        appA.inject({ method: "GET", url: "/api/v1/settings", headers: OP }),
        appB.inject({ method: "GET", url: "/api/v1/settings", headers: OP }),
      ]);
      expect(viewA.json().runtime.defaultWorkdir).toBe(dirA);
      expect(viewB.json().runtime.defaultWorkdir).toBe(dirB);
      const [fsA, fsB] = await Promise.all([
        appA.inject({ method: "GET", url: "/api/v1/fs/dirs", headers: OP }),
        appB.inject({ method: "GET", url: "/api/v1/fs/dirs", headers: OP }),
      ]);
      expect(fsA.statusCode).toBe(200);
      expect(fsB.statusCode).toBe(200);
      expect(fsA.json().path).toBe(dirA);
      expect(fsB.json().path).toBe(dirB);
    } finally {
      await appA.close();
      await appB.close();
      setRuntimeDefaultWorkdir(undefined);
    }
  });

  it("保存配置失败时回滚原始空 defaultDir 并清理本次新建目录", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "ttyhub-settings-"));
    const blockedConfig = path.join(dir, "config-is-directory");
    mkdirSync(blockedConfig, { recursive: true });
    const cfg = mergeConfig({
      tokens: { operator: "op", agent: "ag", viewer: "vw" },
      dataDir: path.join(dir, "data"),
    });
    setRuntimeDefaultWorkdir(undefined);
    const service = new SettingsService(cfg, blockedConfig);
    const target = path.join(dir, "created-then-failed");
    await expect(service.update({ key: "workspace.defaultDir", value: target })).rejects.toThrow("保存配置失败");
    expect(cfg.workspace.defaultDir).toBe("");
    expect(existsSync(target)).toBe(false);
    expect(defaultWorkdir()).toBe(path.join(projectRoot(), "tmp_cli"));
  });
});
