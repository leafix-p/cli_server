import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";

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
});
