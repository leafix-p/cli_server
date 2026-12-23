import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

const cfg = { tokens: { operator: "op", agent: "ag", viewer: "vw" } } as any;
const enc = new TextEncoder();
const H = { authorization: "Bearer op" };

function fakeService(
  registry: SessionRegistry,
  writes: Uint8Array[],
  resizes: Array<{ cols: number; rows: number }> = [],
  resizeErrorRef: { error: Error | null } = { error: null },
): SessionService {
  let n = 0;
  return {
    async create(input) {
      return registry.create({
        id: `x${++n}`,
        kind: input.kind,
        params: input.params,
        createdBy: input.createdBy,
        deviceKey: input.deviceKey,
      });
    },
    async write(_s: Session, bytes: Uint8Array) {
      writes.push(bytes);
    },
    async signal() {},
    async close(s: Session) {
      s.close();
      registry.remove(s.id);
    },
    resize(_s: Session, cols: number, rows: number) {
      if (resizeErrorRef.error) throw resizeErrorRef.error;
      resizes.push({ cols, rows });
    },
  };
}

class Client {
  private queue: any[] = [];
  private waiters: { type: string; resolve: (v: any) => void; timer: NodeJS.Timeout }[] = [];
  constructor(readonly ws: WebSocket) {
    ws.on("message", (raw: Buffer) => {
      const msg = JSON.parse(raw.toString());
      const idx = this.waiters.findIndex((w) => w.type === msg.type);
      if (idx >= 0) {
        const w = this.waiters.splice(idx, 1)[0]!;
        clearTimeout(w.timer);
        w.resolve(msg);
      } else {
        this.queue.push(msg);
      }
    });
  }
  next(type: string, timeout = 3000): Promise<any> {
    const idx = this.queue.findIndex((m) => m.type === type);
    if (idx >= 0) return Promise.resolve(this.queue.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting ${type}`)), timeout);
      this.waiters.push({ type, resolve, timer });
    });
  }
  send(obj: unknown): void {
    this.ws.send(JSON.stringify(obj));
  }
  close(): void {
    this.ws.close();
  }
}

describe("websocket", () => {
  let app: FastifyInstance;
  let port: number;
  let registry: SessionRegistry;
  let writes: Uint8Array[];
  let resizes: Array<{ cols: number; rows: number }>;
  let resizeErrorRef: { error: Error | null };

  beforeEach(async () => {
    writes = [];
    resizes = [];
    resizeErrorRef = { error: null };
    registry = new SessionRegistry({ ringBytes: 64 * 1024, maxSessions: 16, ringBytesTotal: 64 * 1024 * 1024 });
    app = buildApp({ config: cfg, registry, sessions: fakeService(registry, writes, resizes, resizeErrorRef) });
    await app.listen({ port: 0, host: "127.0.0.1" });
    port = (app.server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await app.close();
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

  async function connect(path: string): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      const client = new Client(ws);
      ws.on("open", () => resolve(client));
      ws.on("error", reject);
    });
  }

  it("无凭据连接被 4401 关闭", async () => {
    const s = await newSession();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/sessions/${s.id}`);
    const code = await new Promise<number>((resolve) => ws.on("close", (c) => resolve(c)));
    expect(code).toBe(4401);
  });

  it("CLI 查询参数 token 可以连上并收到 init", async () => {
    const s = await newSession();
    const c = await connect(`/ws/sessions/${s.id}?token=op`);
    const init = await c.next("init");
    expect(init.next).toBe(s.next);
    expect(init.role).toBe("operator");
    c.close();
  });

  it("会话状态变化会实时推送 state 消息", async () => {
    const s = await newSession();
    const c = await connect(`/ws/sessions/${s.id}?token=op`);
    const init = await c.next("init");
    expect(init.state).toBe("starting");
    s.setState("reconnecting");
    expect((await c.next("state")).state).toBe("reconnecting");
    s.setState("running");
    expect((await c.next("state")).state).toBe("running");
    s.setState("failed");
    expect((await c.next("state")).state).toBe("failed");
    c.close();
  });

  it("viewer 发 input 收到 error 且不产生 in chunk", async () => {
    const s = await newSession();
    const c = await connect(`/ws/sessions/${s.id}?token=vw`);
    await c.next("init");
    c.send({ type: "input", data: Buffer.from("ls\r").toString("base64") });
    const err = await c.next("error");
    expect(err.message).toMatch(/read-only/);
    await new Promise((r) => setTimeout(r, 50));
    const page = s.read0(0, 1024, { split: false });
    expect(page.chunks.filter((x) => x.dir === "in").length).toBe(0);
    expect(writes.length).toBe(0);
    c.close();
  });

  it("重连后同一 seq 不重复投递", async () => {
    const s = await newSession();
    s.appendOut(enc.encode("a"), "device");

    const c1 = await connect(`/ws/sessions/${s.id}?token=op`);
    const init1 = await c1.next("init");
    expect(init1.next).toBe(2);
    c1.close();
    await new Promise((r) => setTimeout(r, 50));

    const c2 = await connect(`/ws/sessions/${s.id}?token=op`);
    const init2 = await c2.next("init");
    expect(init2.next).toBe(2);

    s.appendOut(enc.encode("b"), "device");
    const chunk = await c2.next("chunk");
    expect(chunk.seq).toBe(2);
    expect(Buffer.from(chunk.data, "base64").toString()).toBe("b");
    c2.close();
  });

  it("初始快照返回最近 8KB 输出，而不是最旧输出", async () => {
    const s = await newSession();
    for (let i = 0; i < 20; i += 1) {
      s.appendOut(enc.encode(String.fromCharCode(65 + i).repeat(1024)), "process");
    }
    const c = await connect(`/ws/sessions/${s.id}?token=op`);
    const init = await c.next("init");
    const snap = Buffer.from(init.snapshot, "base64").toString();
    expect(snap.length).toBe(8192);
    expect(snap.startsWith("M".repeat(1024))).toBe(true);
    expect(snap.endsWith("T".repeat(1024))).toBe(true);
    c.close();
  });

  it("viewer resize 被拒绝；非法尺寸与底层 resize 抛错只返回 error 且连接继续可用", async () => {
    const s = await newSession();
    const viewer = await connect(`/ws/sessions/${s.id}?token=vw`);
    await viewer.next("init");
    viewer.send({ type: "resize", cols: 100, rows: 30 });
    expect((await viewer.next("error")).message).toMatch(/read-only/);

    const op = await connect(`/ws/sessions/${s.id}?token=op`);
    await op.next("init");
    op.send({ type: "resize", cols: 0, rows: 0 });
    expect((await op.next("error")).message).toMatch(/invalid resize dimensions/);
    op.send({ type: "resize", cols: 100, rows: 40 });
    await new Promise((r) => setTimeout(r, 30));
    expect(resizes).toEqual([{ cols: 100, rows: 40 }]);

    // 即使底层 resize 抛错，也必须被消息处理捕获，不能变成未处理的 Promise rejection
    resizeErrorRef.error = new Error("resize boom");
    op.send({ type: "resize", cols: 80, rows: 24 });
    expect((await op.next("error")).message).toContain("resize boom");
    op.send({ type: "ping" });
    expect((await op.next("pong")).type).toBe("pong");
    viewer.close();
    op.close();
  });
});
