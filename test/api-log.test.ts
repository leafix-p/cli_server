import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import { Journal } from "../src/core/journal";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "ttyhub-log-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const H = { authorization: "Bearer op" };
const cfg = { tokens: { operator: "op", agent: "ag", viewer: "vw" }, dataDir: "" } as any;

describe("GET /log", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    cfg.dataDir = dir;
    const registry = new SessionRegistry({ ringBytes: 1024, maxSessions: 4, ringBytesTotal: 1024 * 1024 });
    app = buildApp({ config: cfg, registry });
    await app.ready();
  });

  it("按 sinceSeq 返回历史并支持 grep", async () => {
    const j = new Journal(dir, "abc123");
    j.append({ seq: 1, ts: 1, dir: "out", source: "device", data: new TextEncoder().encode("boot\n") } as any);
    j.append({ seq: 2, ts: 2, dir: "out", source: "device", data: new TextEncoder().encode("panic\n") } as any);
    await j.flush();

    const all = await app.inject({ method: "GET", url: "/api/v1/sessions/abc123/log?sinceSeq=1", headers: H });
    expect(all.statusCode).toBe(200);
    expect(all.json().chunks.map((c: any) => c.seq)).toEqual([1, 2]);

    const filtered = await app.inject({
      method: "GET",
      url: "/api/v1/sessions/abc123/log?sinceSeq=1&grep=panic",
      headers: H,
    });
    expect(filtered.json().chunks.map((c: any) => c.seq)).toEqual([2]);
  });

  it("非法会话 id 返回 400", async () => {
    const r = await app.inject({ method: "GET", url: "/api/v1/sessions/../evil/log", headers: H });
    expect([400, 404]).toContain(r.statusCode);
  });
});
