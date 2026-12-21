import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";

const H = { authorization: "Bearer op" };
const enc = new TextEncoder();

function makeService(registry: SessionRegistry): SessionService {
  let n = 0;
  return {
    async create(input) {
      const s = registry.create({
        id: `we${++n}`,
        kind: input.kind,
        params: input.params,
        createdBy: input.createdBy,
        deviceKey: input.deviceKey,
      });
      return s;
    },
    async write(session, bytes) {
      // 模拟 PTY/设备把写入内容回显后接命令输出（输入行结束符回显为 CRLF 换行）
      const text = new TextDecoder().decode(bytes).replace(/\r$/, "");
      session.appendOut(enc.encode(`${text}\r\nresult\r\n`), "process");
    },
    async signal() {},
    async close(s) {
      s.close();
      registry.remove(s.id);
    },
  };
}

describe("write stripEcho", () => {
  it("仅从返回文本剔除本次写入回显，不改 ring 存储；默认保持回显", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ttyhub-strip-echo-"));
    const registry = new SessionRegistry({ ringBytes: 64 * 1024, maxSessions: 8, ringBytesTotal: 1024 * 1024 });
    const app = buildApp({
      config: { tokens: { operator: "op", agent: "ag", viewer: "vw" }, dataDir: dir } as never,
      registry,
      sessions: makeService(registry),
    });
    await app.ready();
    try {
      const created = await app.inject({ method: "POST", url: "/api/v1/sessions", headers: H, payload: { kind: "shell" } });
      const id = created.json().id as string;
      const plain = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${id}/write`,
        headers: H,
        payload: { data: "echo hi", mode: "line" },
      });
      expect(plain.json().chunks.map((c: any) => c.text).join("")).toBe("echo hi\r\nresult\r\n");

      const stripped = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${id}/write`,
        headers: H,
        payload: { data: "echo hi", mode: "line", stripEcho: true },
      });
      expect(stripped.statusCode).toBe(200);
      expect(stripped.json().chunks.map((c: any) => c.text).join("")).toBe("result\r\n");
      // 存储（ring）不被修改
      const session = registry.get(id)!;
      const page = session.read0(0, 64 * 1024, { split: false });
      expect(page.chunks.map((c) => c.text).join("")).toContain("echo hi\r\nresult\r\n");

      const bad = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${id}/write`,
        headers: H,
        payload: { data: "x", stripEcho: "yes" },
      });
      expect(bad.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it("超过 200ms 的输出不当作回显剔除", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ttyhub-strip-echo-"));
    const registry = new SessionRegistry({ ringBytes: 64 * 1024, maxSessions: 8, ringBytesTotal: 1024 * 1024 });
    const delayedService: SessionService = {
      async create(input) {
        return registry.create({
          id: "slow1",
          kind: input.kind,
          params: input.params,
          createdBy: input.createdBy,
          deviceKey: input.deviceKey,
        });
      },
      async write(session, bytes) {
        const text = new TextDecoder().decode(bytes).replace(/\r$/, "");
        await new Promise((r) => setTimeout(r, 230));
        session.appendOut(enc.encode(`${text}\r\nlate\r\n`), "process");
      },
      async signal() {},
      async close(s) {
        s.close();
        registry.remove(s.id);
      },
    };
    const app = buildApp({
      config: { tokens: { operator: "op", agent: "ag", viewer: "vw" }, dataDir: dir } as never,
      registry,
      sessions: delayedService,
    });
    await app.ready();
    try {
      const created = await app.inject({ method: "POST", url: "/api/v1/sessions", headers: H, payload: { kind: "shell" } });
      const id = created.json().id as string;
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${id}/write`,
        headers: H,
        payload: { data: "slow", mode: "line", stripEcho: true },
      });
      expect(res.json().chunks.map((c: any) => c.text).join("")).toBe("slow\r\nlate\r\n");
    } finally {
      await app.close();
    }
  });
});
