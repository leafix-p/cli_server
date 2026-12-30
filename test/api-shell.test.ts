import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { ensureDefaultWorkdir } from "../src/core/workspace";

const H = { authorization: "Bearer op" };
let dir = "";

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

async function makeApp(): Promise<FastifyInstance> {
  dir = mkdtempSync(path.join(tmpdir(), "ttyhub-shell-"));
  const app = buildApp({
    config: {
      tokens: { operator: "op", agent: "ag", viewer: "vw" },
      dataDir: dir,
      shell: { default: "cmd" },
    } as any,
  });
  await app.ready();
  return app;
}

describe("终端会话", () => {
  it("GET /shells 列出可用终端", async () => {
    const app = await makeApp();
    const r = await app.inject({ method: "GET", url: "/api/v1/shells", headers: H });
    expect(r.statusCode).toBe(200);
    const names = (r.json().shells as any[]).map((s) => s.name);
    expect(names).toContain("powershell");
    expect(names).toContain("cmd");
    await app.close();
  });

  it("按指定 shell 创建会话并能读到输出", async () => {
    const app = await makeApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: H,
      payload: { kind: "shell", shell: "cmd", name: "term" },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().state).toBe("running");
    expect(created.json().shell).toMatchObject({ kind: "cmd" });
    const id = created.json().id;

    await new Promise((r) => setTimeout(r, 800));
    const wrote = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/write`,
      headers: H,
      payload: { data: "ver", mode: "line", waitFor: { silence: 800 }, timeoutMs: 6000 },
    });
    const text = (wrote.json().chunks ?? []).map((c: any) => c.text).join("");
    expect(text.toLowerCase()).toContain("windows");

    const del = await app.inject({ method: "DELETE", url: `/api/v1/sessions/${id}`, headers: H });
    expect(del.statusCode).toBe(200);
    await app.close();
  });

  it("未知 shell 返回 500 且会话未残留", async () => {
    const app = await makeApp();
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: H,
      payload: { kind: "shell", shell: "no-such-terminal" },
    });
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
    const list = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: H });
    expect(list.json().sessions.length).toBe(0);
    await app.close();
  });

  it("工作目录：未选择回退 tmp_cli，显式路径原样保留，清空后回退默认", async () => {
    const app = await makeApp();
    const defaultCwd = ensureDefaultWorkdir();

    const implicit = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: H,
      payload: { kind: "shell", shell: "cmd" },
    });
    expect(implicit.statusCode).toBe(201);
    expect(implicit.json().params.cwd).toBe(defaultCwd);
    expect(implicit.json().shell).toMatchObject({ kind: "cmd" });
    expect(path.basename(implicit.json().params.cwd)).toBe("tmp_cli");

    const empty = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: H,
      payload: { kind: "shell", shell: "cmd", cwd: "" },
    });
    expect(empty.statusCode).toBe(201);
    expect(empty.json().params.cwd).toBe(defaultCwd);

    const explicitCwd = path.join(dir, "chosen");
    mkdirSync(explicitCwd, { recursive: true });
    const explicit = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: H,
      payload: { kind: "shell", shell: "cmd", cwd: explicitCwd },
    });
    expect(explicit.statusCode).toBe(201);
    expect(explicit.json().params.cwd).toBe(explicitCwd);
    const explicitId = explicit.json().id as string;

    // 清空工作目录并保存：重启终端后回到默认 tmp_cli
    const cleared = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${explicitId}`,
      headers: H,
      payload: { cwd: "" },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().params.cwd).toBe(defaultCwd);

    for (const id of [implicit.json().id, empty.json().id, explicitId]) {
      await app.inject({ method: "DELETE", url: `/api/v1/sessions/${id}`, headers: H });
    }
    await app.close();
  });
});
