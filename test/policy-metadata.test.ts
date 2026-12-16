import { describe, it, expect, vi, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { RingBuffer } from "../src/core/ring";
import { SessionRegistry } from "../src/core/registry";
import { Session } from "../src/core/session";
import type { SessionService } from "../src/server/service";
import type { Chunk } from "../src/core/types";

const enc = new TextEncoder();
const cfg = { tokens: { operator: "op", agent: "ag", viewer: "vw" } } as any;
const OP = { authorization: "Bearer op" };
const VW = { authorization: "Bearer vw" };

const chunk = (seq: number, dir: Chunk["dir"], text: string, source: Chunk["source"] = "process"): Chunk => ({
  seq,
  ts: seq,
  dir,
  source,
  data: enc.encode(text),
  text,
  binary: false,
});

describe("会话元数据与活动时间", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("Session 时间字段：createdAt 初始 lastActivityAt；out/in/sys 追加均更新 lastActivityAt；仅 out 更新 lastOutputAt；读取不更新", () => {
    let now = 5000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const s = new Session({ id: "m1", kind: "shell", params: {}, createdBy: "operator", ringBytes: 4096 });
    expect(s.createdAt).toBe(5000);
    expect(s.lastActivityAt).toBe(5000);
    expect(s.lastOutputAt).toBeNull();

    now = 6000;
    const out = s.appendOut(enc.encode("out\n"), "process");
    expect(out.ts).toBe(6000);
    expect(s.lastActivityAt).toBe(6000);
    expect(s.lastOutputAt).toBe(6000);

    now = 7000;
    s.appendIn(enc.encode("in\n"), "human");
    expect(s.lastActivityAt).toBe(7000);
    expect(s.lastOutputAt).toBe(6000);

    now = 8000;
    s.appendSys("started", { pid: 1 });
    expect(s.lastActivityAt).toBe(8000);
    expect(s.lastOutputAt).toBe(6000);

    // 读取（普通读 / tail 所需快照 / retainedChunks）不更新时间
    now = 9000;
    s.read0(0, 1024);
    s.retainedChunks();
    expect(s.lastActivityAt).toBe(8000);
    expect(s.lastOutputAt).toBe(6000);

    now = 10000;
    s.appendOut(enc.encode("more\n"), "device");
    expect(s.lastActivityAt).toBe(10000);
    expect(s.lastOutputAt).toBe(10000);
  });

  it("SessionOptions 兼容与默认值：createdAt/createdByActor/createdByConnectionId 可注入；旧构造不传仍兼容", () => {
    vi.spyOn(Date, "now").mockReturnValue(123456);
    const a = new Session({
      id: "a",
      kind: "shell",
      params: {},
      createdBy: "operator",
      ringBytes: 64,
      createdAt: 111,
      createdByActor: "agent:ag_x",
      createdByConnectionId: "ag_x",
    });
    expect(a.createdAt).toBe(111);
    expect(a.lastActivityAt).toBe(111);
    expect(a.lastOutputAt).toBeNull();
    expect(a.createdByActor).toBe("agent:ag_x");
    expect(a.createdByConnectionId).toBe("ag_x");

    const op = new Session({ id: "op", kind: "shell", params: {}, createdBy: "operator", ringBytes: 64 });
    expect(op.createdAt).toBe(123456);
    expect(op.createdByActor).toBe("static:operator");
    expect(op.createdByConnectionId).toBeNull();
    const ag = new Session({ id: "ag", kind: "shell", params: {}, createdBy: "agent", ringBytes: 64 });
    expect(ag.createdByActor).toBe("static:agent");
    expect(ag.createdByConnectionId).toBeNull();
  });

  it("Registry.create 透传 createdAt/createdByActor/createdByConnectionId；ownerOf 删除后保留、重启（新 registry）清空", () => {
    const reg = new SessionRegistry({ ringBytes: 1024, maxSessions: 8, ringBytesTotal: 1024 * 1024 });
    const s = reg.create({
      id: "owned1",
      kind: "shell",
      params: {},
      createdBy: "agent",
      createdAt: 222,
      createdByActor: "agent:ag_1",
      createdByConnectionId: "ag_1",
      name: "n",
    });
    expect(s.createdAt).toBe(222);
    expect(s.lastActivityAt).toBe(222);
    expect(s.createdByActor).toBe("agent:ag_1");
    expect(s.createdByConnectionId).toBe("ag_1");
    expect(reg.ownerOf("owned1")).toBe("ag_1");

    const staticSession = reg.create({ id: "legacy", kind: "shell", params: {}, createdBy: "operator" });
    expect(staticSession.createdByActor).toBe("static:operator");
    expect(reg.ownerOf("legacy")).toBeNull();
    expect(reg.ownerOf("unknown")).toBeNull();

    reg.remove("owned1");
    expect(reg.get("owned1")).toBeUndefined();
    expect(reg.ownerOf("owned1")).toBe("ag_1"); // DELETE 后不擦除
    // 新 Registry 模拟进程重启：历史清空
    expect(new SessionRegistry({ ringBytes: 1024, maxSessions: 8, ringBytesTotal: 1024 * 1024 }).ownerOf("owned1")).toBeNull();
  });

  it("RingBuffer 淘汰统计只增：evictedCount、firstEvictedSeq、firstEvictedOutSeq 保留第一次淘汰的值；snapshot 返回副本", () => {
    const r = new RingBuffer(4);
    expect(r.evictedCount).toBe(0);
    expect(r.firstEvictedSeq).toBeNull();
    expect(r.firstEvictedOutSeq).toBeNull();
    r.push(chunk(1, "in", "aa", "human"));
    r.push(chunk(2, "out", "bb"));
    expect(r.evictedCount).toBe(0);
    r.push(chunk(3, "out", "cc")); // 6 bytes > 4 → 淘汰 seq1(in)
    expect(r.evictedCount).toBe(1);
    expect(r.firstEvictedSeq).toBe(1);
    expect(r.firstEvictedOutSeq).toBeNull();
    r.push(chunk(4, "out", "dd")); // 淘汰 seq2(out)
    expect(r.evictedCount).toBe(2);
    expect(r.firstEvictedSeq).toBe(1);
    expect(r.firstEvictedOutSeq).toBe(2);
    r.push(chunk(5, "sys", "ee", "system")); // 淘汰 seq3(out)
    expect(r.evictedCount).toBe(3);
    expect(r.firstEvictedSeq).toBe(1);
    expect(r.firstEvictedOutSeq).toBe(2);
    expect(r.snapshot().map((c) => c.seq)).toEqual([4, 5]);
    const snap = r.snapshot();
    snap.pop();
    expect(r.snapshot().map((c) => c.seq)).toEqual([4, 5]);
  });

  it("API 视图包含兼容字段；读取、写策略修改、租约操作不伪增 lastActivityAt(lastOutputAt 仅 out 变更)", async () => {
    const registry = new SessionRegistry({ ringBytes: 4096, maxSessions: 8, ringBytesTotal: 1024 * 1024 });
    let n = 0;
    const calls: string[] = [];
    const svc: SessionService = {
      async create(input) {
        const s = registry.create({
          id: `v${++n}`,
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
      async write(session: Session, bytes: Uint8Array) {
        calls.push("write");
        session.appendIn(bytes, "human");
      },
      async signal(session: Session) {
        calls.push("signal");
        session.appendIn(new Uint8Array([3]), "agent");
      },
      async close(s: Session, actor?: string | null) {
        s.close(actor ?? null);
        registry.remove(s.id);
      },
    };
    vi.spyOn(Date, "now").mockReturnValue(10_000);
    const app: FastifyInstance = buildApp({ config: cfg, registry, sessions: svc });
    await app.ready();
    try {
      const created = await app.inject({ method: "POST", url: "/api/v1/sessions", headers: OP, payload: { kind: "shell" } });
      expect(created.statusCode).toBe(201);
      const sid = created.json().id as string;
      expect(created.json()).toMatchObject({
        createdAt: 10_000,
        lastActivityAt: 10_000,
        lastOutputAt: null,
        createdByActor: "static:operator",
        createdByConnectionId: null,
        writerPolicy: "shared",
        lease: null,
      });

      vi.spyOn(Date, "now").mockReturnValue(20_000);
      const s = registry.get(sid)!;
      s.appendOut(enc.encode("hello\n"), "process"); // out → 两者更新
      let view = (await app.inject({ method: "GET", url: `/api/v1/sessions/${sid}`, headers: VW })).json();
      expect(view.createdAt).toBe(10_000);
      expect(view.lastActivityAt).toBe(20_000);
      expect(view.lastOutputAt).toBe(20_000);

      vi.spyOn(Date, "now").mockReturnValue(30_000);
      // 普通读取（tail/立即 idle）不更新时间
      await app.inject({ method: "POST", url: `/api/v1/sessions/${sid}/read`, headers: OP, payload: { tailLines: 2 } });
      await app.inject({ method: "GET", url: `/api/v1/sessions/${sid}/read?tailLines=1`, headers: OP });
      view = (await app.inject({ method: "GET", url: `/api/v1/sessions/${sid}`, headers: OP })).json();
      expect(view.lastActivityAt).toBe(20_000);
      expect(view.lastOutputAt).toBe(20_000);

      // 租约操作不更新时间
      await app.inject({ method: "POST", url: `/api/v1/sessions/${sid}/lease/claim`, headers: OP, payload: {} });
      await app.inject({ method: "POST", url: `/api/v1/sessions/${sid}/lease/renew`, headers: OP, payload: {} });
      view = (await app.inject({ method: "GET", url: `/api/v1/sessions/${sid}`, headers: VW })).json();
      expect(view.lastActivityAt).toBe(20_000);
      expect(view.lastOutputAt).toBe(20_000);
      expect(view.lease).not.toBeNull();
      expect(view.lease.owner).toBe("static:operator");

      // PATCH writerPolicy 不追加 chunk，不更新时间；视图反映策略与租约
      vi.spyOn(Date, "now").mockReturnValue(40_000);
      const patched = await app.inject({
        method: "PATCH",
        url: `/api/v1/sessions/${sid}`,
        headers: OP,
        payload: { writerPolicy: "exclusive-lease" },
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json()).toMatchObject({
        writerPolicy: "exclusive-lease",
        lastActivityAt: 20_000,
        lastOutputAt: 20_000,
        lease: { owner: "static:operator" },
      });

      // write 追加 in chunk：lastActivityAt 更新，lastOutputAt 不变（仅 out）
      vi.spyOn(Date, "now").mockReturnValue(50_000);
      await app.inject({ method: "POST", url: `/api/v1/sessions/${sid}/write`, headers: VW, payload: { data: "x" } });
      // viewer 被拒，无写入
      view = (await app.inject({ method: "GET", url: `/api/v1/sessions/${sid}`, headers: OP })).json();
      expect(view.lastActivityAt).toBe(20_000);
      await app.inject({ method: "POST", url: `/api/v1/sessions/${sid}/write`, headers: OP, payload: { data: "ls", mode: "raw" } });
      view = (await app.inject({ method: "GET", url: `/api/v1/sessions/${sid}`, headers: OP })).json();
      expect(view.lastActivityAt).toBe(50_000);
      expect(view.lastOutputAt).toBe(20_000);

      // 列表同样含增强字段，顺序稳定
      const list = await app.inject({ method: "GET", url: "/api/v1/sessions", headers: OP });
      expect(list.json().sessions).toHaveLength(1);
      expect(list.json().sessions[0]).toMatchObject({
        id: sid,
        createdAt: 10_000,
        lastActivityAt: 50_000,
        lastOutputAt: 20_000,
        writerPolicy: "exclusive-lease",
        lease: { owner: "static:operator" },
      });
      expect(calls).toEqual(["write"]);
    } finally {
      await app.close();
    }
  });
});
