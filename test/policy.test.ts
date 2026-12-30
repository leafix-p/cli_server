import { describe, it, expect } from "vitest";
import { mergeConfig } from "../src/config";
import { LeaseManager } from "../src/core/leases";
import { SessionRegistry } from "../src/core/registry";
import { Session } from "../src/core/session";
import type { Identity } from "../src/server/auth";
import {
  assertCanDeleteSession,
  assertSessionVisible,
  assertWriteAllowed,
  canSeeSession,
  createdByFieldsFor,
  effectiveWriterPolicy,
  isLiveSession,
  isWriterPolicy,
  liveSessionCountForConnection,
} from "../src/server/policy";

const staticOp: Identity = {
  role: "operator",
  via: "bearer",
  actor: "static:operator",
  credentialKind: "static",
  connectionId: null,
  connectionName: null,
  client: "generic",
  scope: "all",
  sessionIds: [],
  limits: null,
};
const staticAgent: Identity = { ...staticOp, role: "agent", actor: "static:agent" };
const staticViewer: Identity = { ...staticOp, role: "viewer", actor: "static:viewer" };
const sessionMcpAgent: Identity = {
  ...staticAgent,
  actor: "session-mcp:s1",
  credentialKind: "session",
};
const cookieOp: Identity = { ...staticOp, via: "cookie" };

function agentConn(over: Partial<Identity> = {}): Identity {
  return {
    role: "agent",
    via: "bearer",
    actor: "agent:ag_a",
    credentialKind: "agent",
    connectionId: "ag_a",
    connectionName: "builder",
    client: "generic",
    scope: "all",
    sessionIds: [],
    limits: { maxSessions: 8 },
    ...over,
  };
}

const config = () => {
  const c = mergeConfig({});
  c.defaults.writerPolicy = "shared";
  return c;
};

function registry(): SessionRegistry {
  return new SessionRegistry({ ringBytes: 1024, maxSessions: 64, ringBytesTotal: 1024 * 1024 });
}

function catchErr(fn: () => unknown): any {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return null;
}

describe("policy 基础函数", () => {
  it("isWriterPolicy 仅接受三个合法枚举", () => {
    expect(isWriterPolicy("shared")).toBe(true);
    expect(isWriterPolicy("exclusive-lease")).toBe(true);
    expect(isWriterPolicy("human-only")).toBe(true);
    for (const bad of ["", "readonly", null, undefined, 1, "SHARED"]) {
      expect(isWriterPolicy(bad)).toBe(false);
    }
  });

  it("effectiveWriterPolicy：params 合法优先，否则回退 config.defaults.writerPolicy", () => {
    const cfg = config();
    cfg.defaults.writerPolicy = "human-only";
    const s = new Session({ id: "s", kind: "shell", params: {}, createdBy: "operator", ringBytes: 64 });
    expect(effectiveWriterPolicy(s, cfg)).toBe("human-only");
    s.params.writerPolicy = "exclusive-lease";
    expect(effectiveWriterPolicy(s, cfg)).toBe("exclusive-lease");
    s.params.writerPolicy = "bogus";
    expect(effectiveWriterPolicy(s, cfg)).toBe("human-only");
  });

  it("管理员终端强制 human-only，并对非 operator 完全隐藏", () => {
    const cfg = config();
    const reg = registry();
    const s = reg.create({ id: "admin1", kind: "shell", params: { elevated: true, writerPolicy: "shared" }, createdBy: "operator" });
    expect(effectiveWriterPolicy(s, cfg)).toBe("human-only");
    expect(canSeeSession(staticOp, s.id, reg)).toBe(true);
    expect(canSeeSession(staticAgent, s.id, reg)).toBe(false);
    expect(canSeeSession(staticViewer, s.id, reg)).toBe(false);
    expect(canSeeSession(agentConn({ role: "operator", scope: "all" }), s.id, reg)).toBe(false);
    expect(catchErr(() => assertSessionVisible(staticAgent, s))?.code).toBe("SESSION_NOT_FOUND");
  });

  it("isLiveSession / liveSessionCountForConnection 仅统计 starting|running|reconnecting 且归属匹配", () => {
    const reg = registry();
    const a = reg.create({
      id: "a",
      kind: "shell",
      params: {},
      createdBy: "agent",
      createdByConnectionId: "ag_a",
    });
    const b = reg.create({
      id: "b",
      kind: "shell",
      params: {},
      createdBy: "agent",
      createdByConnectionId: "ag_a",
    });
    const c = reg.create({
      id: "c",
      kind: "shell",
      params: {},
      createdBy: "agent",
      createdByConnectionId: "ag_a",
    });
    const other = reg.create({
      id: "d",
      kind: "shell",
      params: {},
      createdBy: "operator",
      createdByConnectionId: "ag_b",
    });
    reg.create({ id: "e", kind: "shell", params: {}, createdBy: "operator" });
    for (const st of ["starting", "running", "reconnecting"] as const) {
      expect(isLiveSession(a)).toBe(true);
      a.state = st;
    }
    a.state = "closed";
    expect(isLiveSession(a)).toBe(false);
    b.state = "failed";
    c.state = "restored-history";
    expect(isLiveSession(b)).toBe(false);
    expect(isLiveSession(c)).toBe(false);
    // starting 也占名额
    expect(other.state).toBe("starting");
    expect(liveSessionCountForConnection(reg, "ag_a")).toBe(0);
    expect(liveSessionCountForConnection(reg, "ag_b")).toBe(1);
    a.state = "running";
    c.state = "reconnecting";
    expect(liveSessionCountForConnection(reg, "ag_a")).toBe(2);
    expect(liveSessionCountForConnection(reg, "unknown")).toBe(0);
  });

  it("createdByFieldsFor 按实时角色生成所有权元数据", () => {
    expect(createdByFieldsFor(staticOp)).toEqual({
      createdBy: "operator",
      createdByActor: "static:operator",
      createdByConnectionId: null,
    });
    expect(createdByFieldsFor(staticAgent)).toEqual({
      createdBy: "agent",
      createdByActor: "static:agent",
      createdByConnectionId: null,
    });
    expect(createdByFieldsFor(agentConn({ role: "agent" }))).toEqual({
      createdBy: "agent",
      createdByActor: "agent:ag_a",
      createdByConnectionId: "ag_a",
    });
    expect(createdByFieldsFor(agentConn({ role: "operator" }))).toEqual({
      createdBy: "operator",
      createdByActor: "agent:ag_a",
      createdByConnectionId: "ag_a",
    });
  });
});

describe("policy scope 可见性", () => {
  function setup() {
    const reg = registry();
    reg.create({ id: "own", kind: "shell", params: {}, createdBy: "agent", createdByConnectionId: "ag_a" });
    reg.create({ id: "other", kind: "shell", params: {}, createdBy: "agent", createdByConnectionId: "ag_b" });
    reg.create({ id: "legacy", kind: "shell", params: {}, createdBy: "operator" });
    return reg;
  }

  it("static/session 与 scope=all 可见任何会话与任意历史 id", () => {
    const reg = setup();
    for (const idn of [staticOp, staticAgent, staticViewer, sessionMcpAgent, agentConn({ scope: "all" })]) {
      expect(canSeeSession(idn, "own", reg)).toBe(true);
      expect(canSeeSession(idn, "other", reg)).toBe(true);
      expect(canSeeSession(idn, "legacy", reg)).toBe(true);
      expect(canSeeSession(idn, "never-existed", reg)).toBe(true);
    }
  });

  it("scope=owned 仅自己创建的活跃会话；删除后靠 registry.ownerOf 历史仍可见自己的，他人/未知不可见", () => {
    const reg = setup();
    const owned = agentConn({ scope: "owned" });
    expect(canSeeSession(owned, "own", reg)).toBe(true);
    expect(canSeeSession(owned, "other", reg)).toBe(false);
    expect(canSeeSession(owned, "legacy", reg)).toBe(false);
    expect(canSeeSession(owned, "never", reg)).toBe(false);

    const ownSession = reg.get("own")!;
    expect(() => assertSessionVisible(owned, ownSession)).not.toThrow();
    const err = catchErr(() => assertSessionVisible(owned, reg.get("other")!));
    expect(err?.code).toBe("SESSION_OUT_OF_SCOPE");
    expect(err?.status).toBe(403);

    reg.remove("own");
    expect(canSeeSession(owned, "own", reg)).toBe(true);
    expect(canSeeSession(agentConn({ connectionId: "ag_b", scope: "owned" }), "own", reg)).toBe(false);
    expect(canSeeSession(owned, "other", reg)).toBe(false);
  });

  it("scope=selected：自己创建自动可见 + 显式 sessionIds 可见（含历史日志 id），其余不可见", () => {
    const reg = setup();
    const selected = agentConn({ scope: "selected", sessionIds: ["other", "ghost"] });
    expect(canSeeSession(selected, "own", reg)).toBe(true); // 自建未列入也可见
    expect(canSeeSession(selected, "other", reg)).toBe(true);
    expect(canSeeSession(selected, "ghost", reg)).toBe(true); // 列表不要求会话存在
    expect(canSeeSession(selected, "legacy", reg)).toBe(false);
    expect(canSeeSession(selected, "never", reg)).toBe(false);

    const err = catchErr(() => assertSessionVisible(selected, reg.get("legacy")!));
    expect(err?.code).toBe("SESSION_OUT_OF_SCOPE");

    reg.remove("other");
    expect(canSeeSession(selected, "other", reg)).toBe(true); // selected 列表里的已删除 id 仍可查历史日志
    reg.remove("own");
    expect(canSeeSession(selected, "own", reg)).toBe(true); // 自建已删除靠 ownerOf
  });

  it("assertCanDeleteSession：operator 任意；static/session agent 仅 createdBy=agent；AgentConnection agent 仅自建；viewer 拒绝", () => {
    const reg = registry();
    const byOp = reg.create({ id: "op", kind: "shell", params: {}, createdBy: "operator" });
    const byStaticAgent = reg.create({ id: "sa", kind: "shell", params: {}, createdBy: "agent" });
    const byConnA = reg.create({
      id: "a",
      kind: "shell",
      params: {},
      createdBy: "agent",
      createdByConnectionId: "ag_a",
    });
    const byConnAAsOp = reg.create({
      id: "ao",
      kind: "shell",
      params: {},
      createdBy: "operator",
      createdByConnectionId: "ag_a",
    });
    const byConnB = reg.create({
      id: "b",
      kind: "shell",
      params: {},
      createdBy: "agent",
      createdByConnectionId: "ag_b",
    });

    for (const s of [byOp, byStaticAgent, byConnA, byConnAAsOp, byConnB]) {
      expect(() => assertCanDeleteSession(staticOp, s)).not.toThrow();
      expect(() => assertCanDeleteSession(agentConn({ role: "operator", connectionId: "ag_op" }), s)).not.toThrow();
    }
    // 静态/会话 agent 沿用旧规则 createdBy === "agent"（可删 AgentConnection 创建的 agent 会话）
    for (const idn of [staticAgent, sessionMcpAgent]) {
      expect(() => assertCanDeleteSession(idn, byStaticAgent)).not.toThrow();
      expect(() => assertCanDeleteSession(idn, byConnA)).not.toThrow();
      expect(catchErr(() => assertCanDeleteSession(idn, byOp))?.code).toBe("FORBIDDEN");
      expect(catchErr(() => assertCanDeleteSession(idn, byConnAAsOp))?.code).toBe("FORBIDDEN");
    }
    // AgentConnection 角色 agent：只允许 createdByConnectionId === 自己
    const connA = agentConn({ connectionId: "ag_a" });
    expect(() => assertCanDeleteSession(connA, byConnA)).not.toThrow();
    expect(() => assertCanDeleteSession(connA, byConnAAsOp)).not.toThrow(); // role 降级后仍可删自建
    expect(catchErr(() => assertCanDeleteSession(connA, byStaticAgent))?.code).toBe("FORBIDDEN");
    expect(catchErr(() => assertCanDeleteSession(connA, byConnB))?.code).toBe("FORBIDDEN");
    expect(catchErr(() => assertCanDeleteSession(connA, byOp))?.code).toBe("FORBIDDEN");
    // viewer 即使凭据凭据为 static 也拒绝
    expect(catchErr(() => assertCanDeleteSession(staticViewer, byStaticAgent))?.code).toBe("FORBIDDEN");
    expect(catchErr(() => assertCanDeleteSession(agentConn({ role: "viewer" }), byConnA))?.code).toBe("FORBIDDEN");
  });
});

describe("assertWriteAllowed 写策略矩阵（单元）", () => {
  const policies = ["shared", "exclusive-lease", "human-only"] as const;
  const kinds = ["write", "signal"] as const;

  function makeSession(policy: string, cfg = config()) {
    const s = new Session({
      id: "s1",
      kind: "shell",
      params: { writerPolicy: policy },
      createdBy: "agent",
      ringBytes: 1024,
    });
    return { s, cfg };
  }

  it("shared：所有非 viewer 角色允许，无需租约；显式租约不阻止他人写入", () => {
    for (const kind of kinds) {
      const { s, cfg } = makeSession("shared");
      const leases = new LeaseManager();
      for (const idn of [staticOp, cookieOp, staticAgent, sessionMcpAgent, agentConn(), agentConn({ role: "operator" })]) {
        expect(assertWriteAllowed({ session: s, config: cfg, identity: idn, kind, leases })).toBe("shared");
      }
      leases.claim("s1", "agent:someone", "agent", 30000);
      expect(assertWriteAllowed({ session: s, config: cfg, identity: agentConn(), kind, leases })).toBe("shared");
      expect(assertWriteAllowed({ session: s, config: cfg, identity: staticAgent, kind, leases })).toBe("shared");
      expect(catchErr(() => assertWriteAllowed({ session: s, config: cfg, identity: staticViewer, kind, leases }))?.code).toBe("FORBIDDEN");
      expect(catchErr(() => assertWriteAllowed({ session: s, config: cfg, identity: agentConn({ role: "viewer" }), kind, leases }))?.code).toBe("FORBIDDEN");
    }
  });

  it("human-only：agent 类（静态 agent / AgentConnection agent / 会话专属 agent）一律 403 WRITER_POLICY_DENIED；operator 角色全豁免", () => {
    for (const kind of kinds) {
      const { s, cfg } = makeSession("human-only");
      const leases = new LeaseManager();
      // 即使 agent 自己持有租约也仍然被 human-only 拒绝
      leases.claim("s1", "agent:ag_a", "agent", 30000);
      for (const idn of [staticAgent, sessionMcpAgent, agentConn({ role: "agent" })]) {
        const err = catchErr(() => assertWriteAllowed({ session: s, config: cfg, identity: idn, kind, leases }));
        expect(err?.code).toBe("WRITER_POLICY_DENIED");
        expect(err?.status).toBe(403);
        expect(err?.detail).toEqual({ policy: "human-only", sessionId: "s1" });
      }
      for (const idn of [staticOp, cookieOp, agentConn({ role: "operator" })]) {
        expect(assertWriteAllowed({ session: s, config: cfg, identity: idn, kind, leases })).toBe("human-only");
      }
      expect(catchErr(() => assertWriteAllowed({ session: s, config: cfg, identity: staticViewer, kind, leases }))?.code).toBe("FORBIDDEN");
    }
  });

  it("exclusive-lease：agent 类无/过期租约 423 LEASE_REQUIRED，他人持有 423 LEASE_HELD，自己持有允许；operator 角色全豁免且不触碰租约", () => {
    for (const kind of kinds) {
      const { s, cfg } = makeSession("exclusive-lease");
      const leases = new LeaseManager();
      for (const idn of [staticAgent, sessionMcpAgent, agentConn({ role: "agent" })]) {
        const err = catchErr(() => assertWriteAllowed({ session: s, config: cfg, identity: idn, kind, leases }));
        expect(err?.code).toBe("LEASE_REQUIRED");
        expect(err?.status).toBe(423);
        expect(err?.detail).toEqual({ sessionId: "s1", policy: "exclusive-lease" });
      }
      // static:agent 持有租约
      const held = leases.claim("s1", "static:agent", "agent", 30000);
      expect(assertWriteAllowed({ session: s, config: cfg, identity: staticAgent, kind, leases })).toBe("exclusive-lease");
      for (const idn of [agentConn({ role: "agent" }), sessionMcpAgent]) {
        const err = catchErr(() => assertWriteAllowed({ session: s, config: cfg, identity: idn, kind, leases }));
        expect(err?.code).toBe("LEASE_HELD");
        expect(err?.status).toBe(423);
        expect(err?.detail).toEqual({ holder: "static:agent", expiresAt: held.expiresAt });
      }
      // operator 角色（静态/cookie/operator 连接）全豁免，不检查也不续租/释放他人租约
      for (const idn of [staticOp, cookieOp, agentConn({ role: "operator", connectionId: "ag_op", actor: "agent:ag_op" })]) {
        expect(assertWriteAllowed({ session: s, config: cfg, identity: idn, kind, leases })).toBe("exclusive-lease");
        expect(leases.status("s1")).toEqual(held);
      }
      // 过期后原持有者也需要重新 claim
      leases.remove("s1");
      expect(catchErr(() => assertWriteAllowed({ session: s, config: cfg, identity: staticAgent, kind, leases }))?.code).toBe("LEASE_REQUIRED");
      expect(catchErr(() => assertWriteAllowed({ session: s, config: cfg, identity: staticViewer, kind, leases }))?.code).toBe("FORBIDDEN");
    }
  });

  it("策略回退 config.defaults.writerPolicy（params 未设置或非法）", () => {
    const cfg = config();
    cfg.defaults.writerPolicy = "human-only";
    const s = new Session({ id: "s1", kind: "shell", params: {}, createdBy: "agent", ringBytes: 64 });
    const leases = new LeaseManager();
    expect(catchErr(() => assertWriteAllowed({ session: s, config: cfg, identity: staticAgent, kind: "write", leases }))?.code).toBe("WRITER_POLICY_DENIED");
    s.params.writerPolicy = "exclusive-lease";
    expect(catchErr(() => assertWriteAllowed({ session: s, config: cfg, identity: staticAgent, kind: "write", leases }))?.code).toBe("LEASE_REQUIRED");
  });
});
