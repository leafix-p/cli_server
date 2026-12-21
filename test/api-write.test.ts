import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

const cfg = { tokens: { operator: "op", agent: "ag", viewer: "vw" } } as any;
const enc = new TextEncoder();
const H = { authorization: "Bearer ag" };

function recordingService(
  registry: SessionRegistry,
  writes: Uint8Array[],
  signalSources: Array<"human" | "agent"> = [],
): SessionService {
  let n = 0;
  return {
    async create(input) {
      return registry.create({
        id: `w${++n}`,
        kind: input.kind,
        params: input.params,
        createdBy: input.createdBy,
        deviceKey: input.deviceKey,
      });
    },
    async write(session: Session, bytes: Uint8Array) {
      writes.push(bytes);
      session.appendOut(enc.encode("ok\n"), "process");
    },
    async signal(_s: Session, kind: string, source?: "human" | "agent") {
      signalSources.push(source ?? "agent");
      writes.push(new Uint8Array([kind === "int" ? 0x03 : 0x00]));
    },
    async close(s: Session) {
      s.close();
      registry.remove(s.id);
    },
  };
}

describe("write semantics", () => {
  let app: FastifyInstance;
  let registry: SessionRegistry;
  let writes: Uint8Array[];
  let signalSources: Array<"human" | "agent">;

  beforeEach(async () => {
    writes = [];
    signalSources = [];
    registry = new SessionRegistry({ ringBytes: 16 * 1024, maxSessions: 16, ringBytesTotal: 64 * 1024 * 1024 });
    app = buildApp({ config: cfg, registry, sessions: recordingService(registry, writes, signalSources) });
    await app.ready();
  });

  async function newSession(): Promise<Session> {
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: H,
      payload: { kind: "shell" },
    });
    return registry.get(r.json().id)!;
  }

  it("line 模式自动追加 CR", async () => {
    const s = await newSession();
    await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/write`,
      headers: H,
      payload: { data: "ls", mode: "line", cursor: 0 },
    });
    expect(Buffer.from(writes[0]!).toString("hex")).toBe(Buffer.from("ls\r").toString("hex"));
  });

  it("人类半行未结束时写入前置 CR", async () => {
    const s = await newSession();
    s.lineGuard.noteHumanChar();
    await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/write`,
      headers: H,
      payload: { data: "ls", mode: "line", cursor: 0 },
    });
    expect(Buffer.from(writes[0]!).toString("hex")).toBe(
      Buffer.from("\rls\r").toString("hex"),
    );
  });

  it("waitFor pattern 命中并返回输出", async () => {
    const s = await newSession();
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/write`,
      headers: H,
      payload: { data: "echo ok", mode: "line", cursor: 0, waitFor: { pattern: "ok" }, timeoutMs: 3000 },
    });
    const j = r.json();
    expect(j.written).toBeGreaterThan(0);
    expect(j.matched.kind).toBe("pattern");
    expect(j.chunks.some((c: any) => c.text.includes("ok"))).toBe(true);
  });

  it("waitFor 非法 pattern 返回 400，服务继续可用且不产生写入或半行副作用", async () => {
    const s = await newSession();
    s.lineGuard.noteHumanChar();
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/write`,
      headers: H,
      payload: { data: "echo ok", mode: "line", cursor: 0, waitFor: { pattern: "(?m)bad" }, timeoutMs: 3000 },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().code).toBe("BAD_REQUEST");
    expect(r.json().message).toContain("invalid pattern");
    expect(writes.length).toBe(0);
    expect(s.read0(0, 1024).chunks.length).toBe(0);

    const list = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: H });
    expect(list.statusCode).toBe(200);
  });

  it("viewer 写请求返回 403", async () => {
    const s = await newSession();
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/write`,
      headers: { authorization: "Bearer vw" },
      payload: { data: "ls" },
    });
    expect(r.statusCode).toBe(403);
  });

  it("signal int 会向会话写入 Ctrl-C", async () => {
    const s = await newSession();
    const r = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/signal`,
      headers: H,
      payload: { kind: "int" },
    });
    expect(r.statusCode).toBe(200);
    expect(writes.at(-1)?.[0]).toBe(0x03);
  });

  it("signal 区分 operator 与 agent 来源", async () => {
    const s = await newSession();
    const opRes = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/signal`,
      headers: { authorization: "Bearer op" },
      payload: { kind: "int" },
    });
    expect(opRes.statusCode).toBe(200);
    const agRes = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/signal`,
      headers: H,
      payload: { kind: "break" },
    });
    expect(agRes.statusCode).toBe(200);
    expect(signalSources).toEqual(["human", "agent"]);
  });

  it("signal 非法 kind 返回 400，viewer 返回 403", async () => {
    const s = await newSession();
    const bad = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/signal`,
      headers: H,
      payload: { kind: "kill" },
    });
    expect(bad.statusCode).toBe(400);
    const forbidden = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/signal`,
      headers: { authorization: "Bearer vw" },
      payload: { kind: "int" },
    });
    expect(forbidden.statusCode).toBe(403);
  });
});
