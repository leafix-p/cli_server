import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

const cfg = { tokens: { operator: "op", agent: "ag", viewer: "vw" } } as any;
const OP = { authorization: "Bearer op" };
const AG = { authorization: "Bearer ag" };

interface WriteRecord {
  sessionId: string;
  bytes: string;
  source: string;
}

function fakeService(registry: SessionRegistry, writes: WriteRecord[]): SessionService {
  let n = 0;
  return {
    async create(input) {
      const s = registry.create({
        id: `w${++n}`,
        kind: input.kind,
        name: input.name,
        params: input.params,
        createdBy: input.createdBy,
        createdByActor: input.createdByActor,
        createdByConnectionId: input.createdByConnectionId,
        deviceKey: input.deviceKey,
      });
      s.setState("running");
      return s;
    },
    async write(session: Session, bytes: Uint8Array, source: "human" | "agent") {
      writes.push({ sessionId: session.id, bytes: Buffer.from(bytes).toString("base64"), source });
    },
    async signal() {},
    async close(s: Session, actor?: string | null) {
      s.close(actor ?? null);
      registry.remove(s.id);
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
  sendInput(text: string): void {
    this.send({ type: "input", data: Buffer.from(text, "utf8").toString("base64") });
  }
  close(): void {
    this.ws.close();
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("WebSocket input writerPolicy/租约门禁（与 REST 共用 assertWriteAllowed）", () => {
  let app: FastifyInstance;
  let port: number;
  let registry: SessionRegistry;
  let writes: WriteRecord[];
  let clients: Client[];

  beforeEach(async () => {
    writes = [];
    clients = [];
    registry = new SessionRegistry({ ringBytes: 16 * 1024, maxSessions: 16, ringBytesTotal: 64 * 1024 * 1024 });
    app = buildApp({ config: cfg, registry, sessions: fakeService(registry, writes) });
    await app.listen({ port: 0, host: "127.0.0.1" });
    port = (app.server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const c of clients) c.close();
    await sleep(20);
    await app.close();
  });

  async function newSession(writerPolicy: string): Promise<Session> {
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "shell", writerPolicy },
    });
    expect(r.statusCode).toBe(201);
    return registry.get(r.json().id)!;
  }

  async function connect(sessionId: string, token: string): Promise<Client> {
    const client = await new Promise<Client>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/sessions/${sessionId}?token=${encodeURIComponent(token)}`);
      const c = new Client(ws);
      clients.push(c);
      ws.on("open", () => resolve(c));
      ws.on("error", reject);
    });
    const init = await client.next("init");
    expect(init.type).toBe("init");
    return client;
  }

  it("human-only：agent 角色 WS input 收到 WRITER_POLICY_DENIED 且无字节/in chunk/lineGuard 副作用；operator 角色（cookie/query 静态）豁免", async () => {
    const s = await newSession("human-only");
    s.lineGuard.noteHumanChar();
    const agentWs = await connect(s.id, "ag");
    agentWs.sendInput("rm -rf\r");
    const err = await agentWs.next("error");
    expect(err.message).toMatch(/WRITER_POLICY_DENIED/);
    await sleep(30);
    expect(writes).toEqual([]);
    expect(s.read0(0, 1024).chunks.filter((c) => c.dir === "in")).toEqual([]);
    // 人类半行保护状态未被被拒的 agent 输入改写
    expect(s.lineGuard.beforeWrite("agent", "line")).toEqual(new Uint8Array([0x0d]));

    const opWs = await connect(s.id, "op");
    opWs.sendInput("ls\r");
    const ack = await opWs.next("ack");
    expect(ack.seq).toBe(s.lastSeq);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual({
      sessionId: s.id,
      bytes: Buffer.from("ls\r", "utf8").toString("base64"),
      source: "human",
    });
  });

  it("exclusive-lease：agent WS input 无租约 LEASE_REQUIRED、他人持有 LEASE_HELD、自己持有成功；force 后回到 LEASE_REQUIRED；operator 豁免", async () => {
    const s = await newSession("exclusive-lease");
    const agentWs = await connect(s.id, "ag");
    agentWs.sendInput("ls\r");
    expect((await agentWs.next("error")).message).toMatch(/LEASE_REQUIRED/);
    await sleep(20);
    expect(writes).toEqual([]);

    // 静态 agent 通过 REST 领取租约（同一 actor static:agent）
    const claim = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/lease/claim`,
      headers: AG,
      payload: { ttlMs: 10000 },
    });
    expect(claim.statusCode).toBe(200);
    agentWs.sendInput("whoami\r");
    const ack = await agentWs.next("ack");
    expect(ack.seq).toBe(s.lastSeq);
    expect(writes[writes.length - 1]).toEqual({
      sessionId: s.id,
      bytes: Buffer.from("whoami\r", "utf8").toString("base64"),
      source: "agent",
    });

    // 会话专属 MCP token（role=agent，actor session-mcp:<sid>）通过 WS query 连接：租约属于 static:agent → LEASE_HELD
    const mcp = await app.inject({ method: "PATCH", url: `/api/v1/sessions/${s.id}/mcp`, headers: OP, payload: { role: "agent" } });
    expect(mcp.statusCode).toBe(200);
    const mcpToken = mcp.json().args[mcp.json().args.indexOf("--token") + 1] as string;
    const sessionWs = await connect(s.id, mcpToken);
    sessionWs.sendInput("nope\r");
    expect((await sessionWs.next("error")).message).toMatch(/LEASE_HELD/);
    await sleep(20);
    expect(writes).toHaveLength(1);

    // operator 查询/cookie/连接角色豁免：静态 operator query token 直接写入（不续租/不释放 agent 租约）
    const leaseBefore = (await app.inject({ method: "GET", url: `/api/v1/sessions/${s.id}/lease`, headers: OP })).json().lease;
    const opWs = await connect(s.id, "op");
    opWs.sendInput("human\r");
    await opWs.next("ack");
    expect(writes[writes.length - 1]).toMatchObject({ source: "human" });
    const leaseAfter = (await app.inject({ method: "GET", url: `/api/v1/sessions/${s.id}/lease`, headers: OP })).json().lease;
    expect(leaseAfter).toEqual(leaseBefore);

    // operator force 释放后，agent WS 再次 LEASE_REQUIRED
    const force = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${s.id}/lease/release`,
      headers: OP,
      payload: { force: true },
    });
    expect(force.statusCode).toBe(200);
    const before = writes.length;
    agentWs.sendInput("after-force\r");
    expect((await agentWs.next("error")).message).toMatch(/LEASE_REQUIRED/);
    await sleep(20);
    expect(writes.length).toBe(before);
  });

  it("shared：agent WS input 无需租约成功且 source=agent；viewer 仍 read-only 且不写入", async () => {
    const s = await newSession("shared");
    const agentWs = await connect(s.id, "ag");
    agentWs.sendInput("echo hi\r");
    await agentWs.next("ack");
    expect(writes[writes.length - 1]).toEqual({
      sessionId: s.id,
      bytes: Buffer.from("echo hi\r", "utf8").toString("base64"),
      source: "agent",
    });
    const viewerWs = await connect(s.id, "vw");
    viewerWs.sendInput("no\r");
    expect((await viewerWs.next("error")).message).toMatch(/read-only/);
    await sleep(20);
    expect(writes).toHaveLength(1);
  });

  it("AgentConnection token 不接受 WS ?token=（Auth.resolveLegacy 仅 legacy），以 4401 关闭", async () => {
    const s = await newSession("shared");
    const ag = await app.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: OP,
      payload: { name: "ws-agent", role: "operator", scope: "all" },
    });
    expect(ag.statusCode).toBe(201);
    const token = ag.json().token as string;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/sessions/${s.id}?token=${encodeURIComponent(token)}`);
    const code = await new Promise<number>((resolve) => ws.on("close", (c) => resolve(c)));
    expect(code).toBe(4401);
    expect(writes).toEqual([]);
  });
});
