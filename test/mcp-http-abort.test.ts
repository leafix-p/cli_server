import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";

const OP = "abort-test-operator-token";
const apps: FastifyInstance[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    try {
      await app.close();
    } catch {
      /* 测试清理忽略 */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeService(registry: SessionRegistry): SessionService {
  let n = 0;
  return {
    async create(input) {
      const s = registry.create({
        id: `ab${++n}`,
        kind: input.kind,
        name: input.name,
        params: input.params,
        createdBy: input.createdBy,
        deviceKey: input.deviceKey,
        createdByActor: input.createdByActor,
        createdByConnectionId: input.createdByConnectionId,
      });
      s.setState("running");
      return s;
    },
    async write(session) {
      session.appendIn(new Uint8Array([120]), "human");
    },
    async signal() {},
    async close(session) {
      session.close();
      registry.remove(session.id);
    },
  };
}

function mcpHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    authorization: `Bearer ${OP}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...extra,
  };
}

describe("HTTP MCP 外层断开取消内嵌等待", () => {
  it("断开 tools/call 后停止续租，租约到期时间不再被周期延长", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ttyhub-mcp-abort-"));
    dirs.push(dir);
    const registry = new SessionRegistry({ ringBytes: 1024 * 1024, maxSessions: 32, ringBytesTotal: 64 * 1024 * 1024 });
    const app = buildApp({
      config: {
        port: 0,
        dataDir: path.join(dir, "data"),
        tokens: { operator: OP, agent: "abort-test-agent-token", viewer: "abort-test-viewer-token" },
      } as never,
      registry,
      sessions: fakeService(registry),
    });
    apps.push(app);
    const baseUrl = (await app.listen({ port: 0, host: "127.0.0.1" })).replace("0.0.0.0", "127.0.0.1");

    const api = async (method: string, apiPath: string, body?: unknown) => {
      const res = await fetch(`${baseUrl}/api/v1${apiPath}`, {
        method,
        headers: {
          authorization: `Bearer ${OP}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json() };
    };

    const created = await api("POST", "/sessions", { kind: "shell", writerPolicy: "exclusive-lease" });
    expect(created.status).toBe(201);
    const id = created.json.id as string;
    const claimed = await api("POST", `/sessions/${id}/lease/claim`, { ttlMs: 5000 });
    expect(claimed.status).toBe(200);
    const leaseExpiresAt = claimed.json.lease.expiresAt as number;

    const init = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "abort-test", version: "1" } },
      }),
    });
    expect(init.status).toBe(200);
    await init.json();
    const sid = init.headers.get("mcp-session-id")!;
    expect(sid).toBeTruthy();
    const notified = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders({ "mcp-session-id": sid }),
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notified.status).toBe(202);
    await notified.text();

    const controller = new AbortController();
    const pending = fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders({ "mcp-session-id": sid }),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "write_session",
          arguments: { id, data: "x", mode: "line", pattern: "NEVER_MATCH_PATTERN", timeoutMs: 8000 },
        },
      }),
      signal: controller.signal,
    }).catch(() => null);

    try {
      // 等内嵌 write 真正开始等待（in chunk 已写入，next 增长）
      const deadline = Date.now() + 2000;
      let started = false;
      while (Date.now() < deadline) {
        const res = await api("GET", `/sessions/${id}`);
        if (res.status === 200 && (res.json.next as number) > 1) {
          started = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(started).toBe(true);
    } finally {
      controller.abort();
      await pending;
    }
    // 等待超过一个续租周期（1000ms），确认租约没有被继续延长
    await new Promise((r) => setTimeout(r, 1300));
    const leaseAfter = await api("GET", `/sessions/${id}/lease`);
    expect(leaseAfter.status).toBe(200);
    expect(leaseAfter.json.lease).not.toBeNull();
    expect(leaseAfter.json.lease.expiresAt).toBe(leaseExpiresAt);
  });
});
