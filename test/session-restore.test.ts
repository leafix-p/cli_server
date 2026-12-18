import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";

const H = { authorization: "Bearer op" };
const dirs: string[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    try {
      await app.close();
    } catch {
      /* 测试收尾忽略 */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function makeApp(dir: string, restore: boolean): Promise<FastifyInstance> {
  const app = buildApp({
    config: {
      tokens: { operator: "op", agent: "ag", viewer: "vw" },
      dataDir: dir,
      shell: { default: process.platform === "win32" ? "cmd" : "bash" },
    } as never,
    restore,
  });
  apps.push(app);
  await app.ready();
  return app;
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("waitFor timeout");
}

describe("会话保存与 --restore", () => {
  it("--restore 恢复活跃会话、历史输出与 seq，已删除/已关闭会话不恢复", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ttyhub-restore-"));
    dirs.push(dir);
    const shell = process.platform === "win32" ? "cmd" : "bash";

    const app1 = await makeApp(dir, false);
    const created = await app1.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: H,
      payload: { kind: "shell", shell, name: "keep-me" },
    });
    expect(created.statusCode).toBe(201);
    const kept = created.json() as { id: string; params: Record<string, unknown> };
    const keepId = kept.id;

    const wrote1 = await app1.inject({
      method: "POST",
      url: `/api/v1/sessions/${keepId}/write`,
      headers: H,
      payload: { data: "echo RESTORE-MARKER-1", mode: "line", waitFor: { silence: 800 }, timeoutMs: 8000 },
    });
    expect(wrote1.statusCode).toBe(200);
    const before = await app1.inject({ method: "GET", url: `/api/v1/sessions/${keepId}`, headers: H });
    const beforeNext = before.json().next as number;
    expect(beforeNext).toBeGreaterThan(1);

    // 主动删除的会话：元数据一并移除，重启后不恢复
    const gone = await app1.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: H,
      payload: { kind: "shell", shell, name: "delete-me" },
    });
    expect(gone.statusCode).toBe(201);
    const del = await app1.inject({ method: "DELETE", url: `/api/v1/sessions/${gone.json().id}`, headers: H });
    expect(del.statusCode).toBe(200);

    // 自然退出（state=closed）的会话：重启后不恢复
    const closed = await app1.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: H,
      payload: { kind: "shell", shell: process.execPath, args: ["-e", "setTimeout(() => {}, 80)"], name: "closed-me" },
    });
    expect(closed.statusCode).toBe(201);
    const closedId = closed.json().id as string;
    await waitFor(async () => {
      const r = await app1.inject({ method: "GET", url: `/api/v1/sessions/${closedId}`, headers: H });
      return r.json().state === "closed";
    });

    await app1.close();

    // 未启用 --restore 的实例：不恢复任何会话，退出时也不应清空磁盘上已保存的会话元数据
    const plain = await makeApp(dir, false);
    const plainList = await plain.inject({ method: "GET", url: "/api/v1/sessions", headers: H });
    expect(plainList.json().sessions).toEqual([]);
    await plain.close();

    const app2 = await makeApp(dir, true);
    const list2 = await app2.inject({ method: "GET", url: "/api/v1/sessions", headers: H });
    const restored = list2.json().sessions as Array<Record<string, any>>;
    expect(restored.map((s) => s.id)).toEqual([keepId]);
    const first = restored[0]!;
    expect(first.name).toBe("keep-me");
    expect(first.state).toBe("running");
    expect(first.params.shell).toBe(kept.params.shell);
    expect(first.params.cwd).toBe(kept.params.cwd);
    expect(first.next).toBeGreaterThanOrEqual(beforeNext);

    // ring 已回放 journal 历史：不依赖 /log，直接从会话读取就能看到上次输出
    const replayed = await app2.inject({
      method: "GET",
      url: `/api/v1/sessions/${keepId}/read?cursor=0&maxBytes=262144`,
      headers: H,
    });
    expect(replayed.statusCode).toBe(200);
    const replayedText = (replayed.json().chunks as Array<{ text?: string }>).map((c) => c.text ?? "").join("");
    expect(replayedText).toContain("RESTORE-MARKER-1");

    // 恢复后继续写入：seq 续接不重号，日志与输出都包含新内容
    const wrote2 = await app2.inject({
      method: "POST",
      url: `/api/v1/sessions/${keepId}/write`,
      headers: H,
      payload: { data: "echo RESTORE-MARKER-2", mode: "line", waitFor: { silence: 800 }, timeoutMs: 8000 },
    });
    expect(wrote2.statusCode).toBe(200);
    const after = await app2.inject({ method: "GET", url: `/api/v1/sessions/${keepId}`, headers: H });
    expect(after.json().next).toBeGreaterThan(beforeNext);
    const log = await app2.inject({ method: "GET", url: `/api/v1/sessions/${keepId}/log?sinceSeq=1&limit=1000`, headers: H });
    const chunks = log.json().chunks as Array<{ seq: number; text: string }>;
    const seqs = chunks.map((c) => c.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    const logText = chunks.map((c) => c.text).join("");
    expect(logText).toContain("RESTORE-MARKER-1");
    expect(logText).toContain("RESTORE-MARKER-2");

    // 删除恢复的会话后再重启，不应再次恢复
    await app2.inject({ method: "DELETE", url: `/api/v1/sessions/${keepId}`, headers: H });
    await app2.close();

    const app3 = await makeApp(dir, true);
    const list3 = await app3.inject({ method: "GET", url: "/api/v1/sessions", headers: H });
    expect(list3.json().sessions).toEqual([]);
    await app3.close();
  });
});
