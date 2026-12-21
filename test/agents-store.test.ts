import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENT_TOKEN_PREFIX,
  AGENT_TOUCH_PERSIST_INTERVAL_MS,
  AgentConnectionStore,
  agentView,
  hashAgentToken,
  type AgentConnection,
} from "../src/server/agents";
import { AppError } from "../src/core/errors";

let tmpDir: string;
let agentsFile: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "ttyhub-agents-store-"));
  agentsFile = path.join(tmpDir, "nested", "agents.json");
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function expectAppError(fn: () => unknown, code: string, status?: number): AppError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe(code);
    if (status !== undefined) expect((err as AppError).status).toBe(status);
    return err as AppError;
  }
  throw new Error(`expected AppError ${code}`);
}

function readStored(file: string): { version: number; agents: AgentConnection[] } {
  return JSON.parse(readFileSync(file, "utf8")) as { version: number; agents: AgentConnection[] };
}

describe("AgentConnectionStore creation and defaults", () => {
  it("applies defaults, trims name, generates id/token/hash and persists without plaintext", () => {
    const clock = { now: 1000 };
    const store = new AgentConnectionStore(agentsFile, { now: () => clock.now });
    expect(existsSync(agentsFile)).toBe(false);

    const { agent, token } = store.create({ name: "  Builder  " });
    expect(agent.name).toBe("Builder");
    expect(agent.client).toBe("generic");
    expect(agent.role).toBe("agent");
    expect(agent.scope).toBe("owned");
    expect(agent.sessionIds).toEqual([]);
    expect(agent.limits).toEqual({ maxSessions: 8 });
    expect(agent.id).toMatch(/^ag_[0-9a-f]{12}$/);
    expect(token.startsWith(AGENT_TOKEN_PREFIX)).toBe(true);
    expect(token).toHaveLength("ttyhub_ag_".length + 43);
    expect(token).toMatch(/^ttyhub_ag_[A-Za-z0-9_-]{43}$/);
    expect(agent.tokenHash).toBe(hashAgentToken(token));
    expect(agent.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(agent.createdAt).toBe(1000);
    expect(agent.updatedAt).toBe(1000);
    expect(agent.lastUsedAt).toBeNull();
    expect(agent.revokedAt).toBeNull();

    const raw = readFileSync(agentsFile, "utf8");
    expect(raw).not.toContain(token);
    const parsed = readStored(agentsFile);
    expect(parsed.version).toBe(1);
    expect(parsed.agents).toHaveLength(1);
    expect(parsed.agents[0]?.tokenHash).toBe(hashAgentToken(token));
    expect(raw).not.toContain("token\"");
  });

  it("accepts explicit fields and boundary limits (1 and 64)", () => {
    const store = new AgentConnectionStore(null);
    const a = store.create({
      name: "a",
      client: "codex",
      role: "operator",
      scope: "selected",
      sessionIds: ["abc", "abc", "DEF123"],
      limits: { maxSessions: 1 },
    });
    expect(a.agent.client).toBe("codex");
    expect(a.agent.role).toBe("operator");
    expect(a.agent.scope).toBe("selected");
    expect(a.agent.sessionIds).toEqual(["abc", "DEF123"]);
    expect(a.agent.limits).toEqual({ maxSessions: 1 });
    const b = store.create({ name: "b", limits: { maxSessions: 64 }, sessionIds: [] });
    expect(b.agent.limits).toEqual({ maxSessions: 64 });
    const c = store.create({ name: "c", limits: {} });
    expect(c.agent.limits).toEqual({ maxSessions: 8 });
  });

  it("generates unique ids, tokens and hashes and never collides with reserved static tokens", () => {
    const store = new AgentConnectionStore(null, { staticTokens: ["static-one", "static-two"] });
    const tokens = new Set<string>();
    const ids = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const { agent, token } = store.create({ name: `agent-${i}` });
      expect(tokens.has(token)).toBe(false);
      expect(ids.has(agent.id)).toBe(false);
      expect(token).not.toBe("static-one");
      tokens.add(token);
      ids.add(agent.id);
    }
    expect(store.list()).toHaveLength(40);
  });

  it("throws AGENT_NAME_CONFLICT for case-insensitive and trimmed duplicates, including revoked records", () => {
    const store = new AgentConnectionStore(null);
    const { agent } = store.create({ name: "Builder" });
    expectAppError(() => store.create({ name: " builder " }), "AGENT_NAME_CONFLICT", 409);
    expectAppError(() => store.create({ name: "BUILDER" }), "AGENT_NAME_CONFLICT", 409);
    store.revoke(agent.id);
    expectAppError(() => store.create({ name: "builder" }), "AGENT_NAME_CONFLICT", 409);
  });

  it("validates name, client, role, scope, sessionIds and limits", () => {
    const store = new AgentConnectionStore(null);
    expectAppError(() => store.create({ name: "" }), "BAD_REQUEST", 400);
    expectAppError(() => store.create({ name: "   " }), "BAD_REQUEST", 400);
    expectAppError(() => store.create({ name: "x".repeat(65) }), "BAD_REQUEST", 400);
    expect(store.create({ name: "x".repeat(64) }).agent.name).toHaveLength(64);
    expectAppError(() => store.create({ name: "bad\u0007name" }), "BAD_REQUEST", 400);
    expectAppError(() => store.create({ name: "bad\u007f" }), "BAD_REQUEST", 400);
    expectAppError(() => store.create({ name: 123 as never }), "BAD_REQUEST", 400);
    expectAppError(() => store.create({ name: "a", client: "slack" as never }), "BAD_REQUEST", 400);
    expectAppError(() => store.create({ name: "a", role: "root" as never }), "BAD_REQUEST", 400);
    expectAppError(() => store.create({ name: "a", scope: "team" as never }), "BAD_REQUEST", 400);
    expectAppError(() => store.create({ name: "a", scope: "selected" }), "BAD_REQUEST", 400);
    expectAppError(() => store.create({ name: "a", scope: "selected", sessionIds: [] }), "BAD_REQUEST", 400);
    expectAppError(() => store.create({ name: "a", scope: "owned", sessionIds: ["abc"] }), "BAD_REQUEST", 400);
    expectAppError(() => store.create({ name: "a", scope: "all", sessionIds: ["abc"] }), "BAD_REQUEST", 400);
    expectAppError(() => store.create({ name: "a", sessionIds: ["bad id"] as never }), "BAD_REQUEST", 400);
    expectAppError(() => store.create({ name: "a", sessionIds: ["a".repeat(25)] }), "BAD_REQUEST", 400);
    expectAppError(() => store.create({ name: "a", sessionIds: "abc" as never }), "BAD_REQUEST", 400);
    expectAppError(
      () => store.create({ name: "a", sessionIds: Array.from({ length: 257 }, (_, i) => `s${i}`) }),
      "BAD_REQUEST",
      400,
    );
    const maxSelected = Array.from({ length: 256 }, (_, i) => `s${i}`);
    expect(store.create({ name: "max", scope: "selected", sessionIds: maxSelected }).agent.sessionIds).toHaveLength(256);
    for (const bad of [0, 65, -1, 1.5, NaN, "8" as never, null as never]) {
      expectAppError(() => store.create({ name: "a", limits: { maxSessions: bad } }), "BAD_REQUEST", 400);
    }
    expectAppError(() => store.create({ name: "a", limits: { maxSessions: 8, other: 1 } as never }), "BAD_REQUEST", 400);
    expectAppError(() => store.create({ name: "a", limits: null as never }), "BAD_REQUEST", 400);
    expectAppError(() => store.create({ name: "a", unknown: true } as never), "BAD_REQUEST", 400);
    expect(store.list()).toHaveLength(2);
  });

  it("supports pure memory mode without creating files", () => {
    const store = new AgentConnectionStore(null);
    const { agent, token } = store.create({ name: "mem" });
    expect(existsSync(agentsFile)).toBe(false);
    expect(store.resolveToken(token)?.status).toBe("active");
    expect(store.get(agent.id)?.name).toBe("mem");
  });

  it("keeps list() and get() results isolated from internal state", () => {
    const store = new AgentConnectionStore(null);
    const { agent } = store.create({ name: "iso", scope: "selected", sessionIds: ["one"] });
    const fetched = store.get(agent.id)!;
    fetched.name = "hacked";
    fetched.sessionIds.push("two");
    fetched.limits.maxSessions = 99;
    expect(store.get(agent.id)?.name).toBe("iso");
    expect(store.get(agent.id)?.sessionIds).toEqual(["one"]);
    expect(store.get(agent.id)?.limits.maxSessions).toBe(8);
    const listed = store.list();
    listed[0]!.role = "operator";
    expect(store.list()[0]!.role).toBe("agent");
  });

  it("getByName matches trimmed case-insensitively", () => {
    const store = new AgentConnectionStore(null);
    const { agent } = store.create({ name: "Codex Builder" });
    expect(store.getByName("  codex builder ")?.id).toBe(agent.id);
    expect(store.getByName("nope")).toBeUndefined();
    expect(store.get(agent.id)?.id).toBe(agent.id);
  });
});

describe("AgentConnectionStore update", () => {
  it("updates fields immediately, bumps updatedAt even when values are unchanged, and keeps token hash", () => {
    const clock = { now: 100 };
    const store = new AgentConnectionStore(null, { now: () => clock.now });
    const { agent, token } = store.create({ name: "alpha" });
    clock.now = 200;
    const same = store.update(agent.id, { role: "agent" });
    expect(same.updatedAt).toBe(200);
    expect(same.createdAt).toBe(100);
    expect(same.tokenHash).toBe(agent.tokenHash);
    clock.now = 300;
    const updated = store.update(agent.id, {
      name: " beta ",
      client: "claude-code",
      role: "viewer",
      limits: { maxSessions: 3 },
    });
    expect(updated.name).toBe("beta");
    expect(updated.client).toBe("claude-code");
    expect(updated.role).toBe("viewer");
    expect(updated.limits).toEqual({ maxSessions: 3 });
    expect(updated.updatedAt).toBe(300);
    expect(updated.createdAt).toBe(100);
    expect(updated.tokenHash).toBe(agent.tokenHash);
    expect(store.resolveToken(token)?.status).toBe("active");
    expect(store.get(agent.id)?.role).toBe("viewer");
  });

  it("handles scope/sessionIds transitions per contract", () => {
    const store = new AgentConnectionStore(null);
    const { agent } = store.create({ name: "scoper" });
    expectAppError(() => store.update(agent.id, {}), "BAD_REQUEST", 400);
    expectAppError(() => store.update(agent.id, { bogus: 1 } as never), "BAD_REQUEST", 400);
    // owned -> selected without sessionIds: empty is invalid
    expectAppError(() => store.update(agent.id, { scope: "selected" }), "BAD_REQUEST", 400);
    expectAppError(() => store.update(agent.id, { scope: "selected", sessionIds: [] }), "BAD_REQUEST", 400);
    expectAppError(() => store.update(agent.id, { sessionIds: ["abc"] }), "BAD_REQUEST", 400);
    expectAppError(() => store.update(agent.id, { scope: "all", sessionIds: ["abc"] }), "BAD_REQUEST", 400);
    // owned -> selected with explicit list (deduped)
    let cur = store.update(agent.id, { scope: "selected", sessionIds: ["abc", "abc", "X1"] });
    expect(cur.scope).toBe("selected");
    expect(cur.sessionIds).toEqual(["abc", "X1"]);
    // changing role keeps selected sessionIds
    cur = store.update(agent.id, { role: "operator" });
    expect(cur.scope).toBe("selected");
    expect(cur.sessionIds).toEqual(["abc", "X1"]);
    // sessionIds-only patch under selected replaces list
    cur = store.update(agent.id, { sessionIds: ["def"] });
    expect(cur.sessionIds).toEqual(["def"]);
    // selected -> all without sessionIds clears list
    cur = store.update(agent.id, { scope: "all" });
    expect(cur.sessionIds).toEqual([]);
    // all -> selected with explicit sessionIds works
    cur = store.update(agent.id, { scope: "selected", sessionIds: ["k2m9qa"] });
    expect(cur.sessionIds).toEqual(["k2m9qa"]);
    // selected -> owned clears list
    cur = store.update(agent.id, { scope: "owned" });
    expect(cur.sessionIds).toEqual([]);
    // invalid first entry leaves state unchanged
    expectAppError(() => store.update(agent.id, { scope: "selected", sessionIds: ["ok", "bad!"] }), "BAD_REQUEST", 400);
    expect(store.get(agent.id)?.scope).toBe("owned");
    expect(store.get(agent.id)?.sessionIds).toEqual([]);
  });

  it("validates partial limits merges and limits value rules", () => {
    const store = new AgentConnectionStore(null);
    const { agent } = store.create({ name: "limiter", limits: { maxSessions: 5 } });
    expect(store.update(agent.id, { limits: {} }).limits).toEqual({ maxSessions: 5 });
    expect(store.update(agent.id, { limits: { maxSessions: 12 } }).limits).toEqual({ maxSessions: 12 });
    expectAppError(() => store.update(agent.id, { limits: { maxSessions: 0 } }), "BAD_REQUEST", 400);
    expectAppError(() => store.update(agent.id, { limits: { maxSessions: 65 } }), "BAD_REQUEST", 400);
    expectAppError(() => store.update(agent.id, { limits: { extra: 1 } as never }), "BAD_REQUEST", 400);
    expectAppError(() => store.update(agent.id, { limits: [] as never }), "BAD_REQUEST", 400);
    expect(store.get(agent.id)?.limits).toEqual({ maxSessions: 12 });
  });

  it("checks name conflicts excluding self, and returns typed errors", () => {
    const store = new AgentConnectionStore(null);
    const a = store.create({ name: "one" });
    store.create({ name: "two" });
    expectAppError(() => store.update(a.agent.id, { name: "TWO" }), "AGENT_NAME_CONFLICT", 409);
    const renamed = store.update(a.agent.id, { name: " ONE " });
    expect(renamed.name).toBe("ONE");
    expectAppError(() => store.update("ag_000000000000", { role: "viewer" }), "AGENT_NOT_FOUND", 404);
  });
});

describe("AgentConnectionStore token lifecycle", () => {
  it("resolves active tokens, treats unknown tokens as null, and never exposes raw tokens in persisted records", () => {
    const store = new AgentConnectionStore(agentsFile);
    const { token, agent } = store.create({ name: "token-test" });
    const resolved = store.resolveToken(token);
    expect(resolved?.status).toBe("active");
    expect(resolved?.agent.id).toBe(agent.id);
    expect(store.resolveToken("ttyhub_ag_unknown")).toBeNull();
    expect(store.resolveToken("")).toBeNull();
    expect(store.resolveToken(undefined as never)).toBeNull();
  });

  it("rotateToken issues a new token, invalidates the old one immediately and preserves lastUsedAt", () => {
    const clock = { now: 1000 };
    const store = new AgentConnectionStore(null, { now: () => clock.now });
    const events: Array<[string, string]> = [];
    const off = store.onInvalidate((id, reason) => events.push([id, reason]));
    const { agent, token: first } = store.create({ name: "rotator" });
    clock.now = 1100;
    store.touch(agent.id);
    clock.now = 1200;
    const rotated = store.rotateToken(agent.id);
    expect(rotated.token).not.toBe(first);
    expect(rotated.agent.updatedAt).toBe(1200);
    expect(rotated.agent.lastUsedAt).toBe(1100);
    expect(rotated.agent.tokenHash).not.toBe(agent.tokenHash);
    expect(store.resolveToken(first)).toBeNull();
    expect(store.resolveToken(rotated.token)?.status).toBe("active");
    expect(store.resolveToken(rotated.token)?.agent.tokenHash).toBe(rotated.agent.tokenHash);
    expect(events).toEqual([[agent.id, "rotated"]]);
    off();
    store.rotateToken(agent.id);
    expect(events).toHaveLength(1);
  });

  it("persists rotation and revocation across store instances", () => {
    const store = new AgentConnectionStore(agentsFile);
    const created = store.create({ name: "persisted" });
    const rotated = store.rotateToken(created.agent.id);
    store.touch(created.agent.id);

    const reloaded = new AgentConnectionStore(agentsFile);
    expect(reloaded.resolveToken(created.token)).toBeNull();
    expect(reloaded.resolveToken(rotated.token)?.status).toBe("active");
    expect(reloaded.get(created.agent.id)?.lastUsedAt).not.toBeNull();
    const raw = readFileSync(agentsFile, "utf8");
    expect(raw).not.toContain(rotated.token);
    expect(raw).not.toContain(created.token);

    const revoked = reloaded.revoke(created.agent.id);
    expect(revoked.revokedAt).not.toBeNull();
    const third = new AgentConnectionStore(agentsFile);
    expect(third.resolveToken(rotated.token)?.status).toBe("revoked");
    expect(third.list()).toHaveLength(0);
    expect(third.list({ includeRevoked: true })).toHaveLength(1);
  });

  it("revoke is idempotent, keeps fields stable, emits invalidation once and blocks update/rotate", () => {
    const clock = { now: 500 };
    const store = new AgentConnectionStore(null, { now: () => clock.now });
    const events: Array<[string, string]> = [];
    store.onInvalidate((id, reason) => events.push([id, reason]));
    const { agent, token } = store.create({ name: "revokee" });
    clock.now = 600;
    const first = store.revoke(agent.id);
    expect(first.revokedAt).toBe(600);
    expect(first.updatedAt).toBe(600);
    clock.now = 900;
    const second = store.revoke(agent.id);
    expect(second.revokedAt).toBe(600);
    expect(second.updatedAt).toBe(600);
    expect(second.name).toBe("revokee");
    expect(events).toEqual([[agent.id, "revoked"]]);
    expect(store.resolveToken(token)).toEqual({ status: "revoked", agent: second });
    expectAppError(() => store.update(agent.id, { role: "viewer" }), "AGENT_INACTIVE", 409);
    expectAppError(() => store.rotateToken(agent.id), "AGENT_INACTIVE", 409);
    expectAppError(() => store.revoke("ag_ffffffffffff"), "AGENT_NOT_FOUND", 404);
    expectAppError(() => store.rotateToken("ag_ffffffffffff"), "AGENT_NOT_FOUND", 404);
    expect(store.resolveToken(token)).not.toBeNull();
  });

  it("touch updates lastUsedAt without touching updatedAt and ignores persistence failures", () => {
    const clock = { now: 10 };
    const store = new AgentConnectionStore(agentsFile, { now: () => clock.now });
    const { agent } = store.create({ name: "toucher" });
    clock.now = 50;
    store.touch(agent.id);
    const after = store.get(agent.id)!;
    expect(after.lastUsedAt).toBe(50);
    expect(after.updatedAt).toBe(10);
    const reloaded = new AgentConnectionStore(agentsFile);
    expect(reloaded.get(agent.id)?.lastUsedAt).toBe(50);

    // Sabotage the target path so persistence fails; touch must still succeed in memory.
    unlinkSync(agentsFile);
    mkdirSync(agentsFile);
    clock.now = 80;
    expect(() => store.touch(agent.id)).not.toThrow();
    expect(store.get(agent.id)?.lastUsedAt).toBe(80);
    // touch on unknown/revoked ids is a no-op
    expect(() => store.touch("ag_000000000000")).not.toThrow();
    // Other mutations still surface a plain Error (HTTP handler maps it to 500 INTERNAL).
    expect(() => store.create({ name: "third" })).toThrow();
    expect(store.list()).toHaveLength(1);
  });

  it("touch 首次立即落盘，间隔内只更新内存，超过间隔后再次持久化", () => {
    const clock = { now: 1000 };
    const store = new AgentConnectionStore(agentsFile, { now: () => clock.now });
    const { agent } = store.create({ name: "throttled" });
    clock.now = 2000;
    store.touch(agent.id);
    expect(store.get(agent.id)?.lastUsedAt).toBe(2000);
    expect(readStored(agentsFile).agents.find((a) => a.id === agent.id)?.lastUsedAt).toBe(2000);

    clock.now = 5000;
    store.touch(agent.id);
    expect(store.get(agent.id)?.lastUsedAt).toBe(5000);
    expect(readStored(agentsFile).agents.find((a) => a.id === agent.id)?.lastUsedAt).toBe(2000);

    clock.now = 2000 + AGENT_TOUCH_PERSIST_INTERVAL_MS;
    store.touch(agent.id);
    expect(store.get(agent.id)?.lastUsedAt).toBe(2000 + AGENT_TOUCH_PERSIST_INTERVAL_MS);
    expect(readStored(agentsFile).agents.find((a) => a.id === agent.id)?.lastUsedAt).toBe(
      2000 + AGENT_TOUCH_PERSIST_INTERVAL_MS,
    );
  });
});

describe("AgentConnectionStore persistence and corruption handling", () => {
  it("reloads all fields from disk and sorts list by createdAt then id", () => {
    const clock = { now: 100 };
    const store = new AgentConnectionStore(agentsFile, { now: () => clock.now });
    const a = store.create({ name: "z-first" });
    clock.now = 200;
    const b = store.create({
      name: "a-second",
      client: "cursor",
      role: "viewer",
      scope: "selected",
      sessionIds: ["k2m9qa"],
      limits: { maxSessions: 2 },
    });
    store.revoke(b.agent.id);
    const reloaded = new AgentConnectionStore(agentsFile);
    expect(reloaded.list({ includeRevoked: true }).map((x) => x.id)).toEqual([a.agent.id, b.agent.id]);
    expect(reloaded.get(b.agent.id)).toMatchObject({
      name: "a-second",
      client: "cursor",
      role: "viewer",
      scope: "selected",
      sessionIds: ["k2m9qa"],
      limits: { maxSessions: 2 },
      createdAt: 200,
      updatedAt: 200,
      revokedAt: 200,
    });
    expect(reloaded.resolveToken(b.token)?.status).toBe("revoked");
    expect(reloaded.resolveToken(a.token)?.status).toBe("active");
  });

  it("does not create a file when reading a missing one, and creates parent dirs on first write", () => {
    const store = new AgentConnectionStore(agentsFile);
    expect(existsSync(agentsFile)).toBe(false);
    expect(existsSync(path.dirname(agentsFile))).toBe(false);
    store.create({ name: "maker" });
    expect(existsSync(agentsFile)).toBe(true);
  });

  it("throws on corrupted JSON, wrong structure/version, missing fields or invalid tokenHash without overwriting", () => {
    mkdirSync(path.dirname(agentsFile), { recursive: true });
    const cases: string[] = [
      "{not-json",
      "[]",
      JSON.stringify({ version: 2, agents: [] }),
      JSON.stringify({ version: 1, agents: {} }),
      JSON.stringify({ version: 1, agents: [{ id: "ag_0123456789ab", name: "x" }] }),
      JSON.stringify({
        version: 1,
        agents: [
          {
            id: "ag_0123456789ab",
            name: "x",
            client: "generic",
            role: "agent",
            scope: "owned",
            sessionIds: [],
            limits: { maxSessions: 8 },
            tokenHash: "not-a-hash",
            createdAt: 1,
            updatedAt: 1,
            lastUsedAt: null,
            revokedAt: null,
          },
        ],
      }),
      JSON.stringify({
        version: 1,
        agents: [
          {
            id: "ag_0123456789ab",
            name: "x",
            client: "generic",
            role: "superuser",
            scope: "owned",
            sessionIds: [],
            limits: { maxSessions: 8 },
            tokenHash: "a".repeat(64),
            createdAt: 1,
            updatedAt: 1,
            lastUsedAt: null,
            revokedAt: null,
          },
        ],
      }),
    ];
    for (const content of cases) {
      writeFileSync(agentsFile, content, "utf8");
      expect(() => new AgentConnectionStore(agentsFile)).toThrow();
      expect(readFileSync(agentsFile, "utf8")).toBe(content);
    }
  });

  it("leaves memory unchanged when persistence fails for create/update/rotate/revoke", () => {
    const store = new AgentConnectionStore(agentsFile);
    const created = store.create({ name: "stable" });
    // Replace the target file with a directory so rename() must fail on every platform.
    unlinkSync(agentsFile);
    mkdirSync(agentsFile);
    expect(() => store.create({ name: "new-one" })).toThrow();
    expect(() => store.update(created.agent.id, { role: "operator" })).toThrow();
    expect(() => store.rotateToken(created.agent.id)).toThrow();
    expect(() => store.revoke(created.agent.id)).toThrow();
    expect(store.list()).toHaveLength(1);
    expect(store.get(created.agent.id)?.role).toBe("agent");
    expect(store.get(created.agent.id)?.revokedAt).toBeNull();
    expect(store.resolveToken(created.token)?.status).toBe("active");
  });

  it("persisted revoked record loads normally and stays revoked after restart", () => {
    const store = new AgentConnectionStore(agentsFile);
    const { agent, token } = store.create({ name: "limbo" });
    store.revoke(agent.id);
    const reloaded = new AgentConnectionStore(agentsFile);
    expect(reloaded.resolveToken(token)?.status).toBe("revoked");
    expect(reloaded.get(agent.id)?.revokedAt).not.toBeNull();
    expect(reloaded.create({ name: "fresh" }).agent.name).toBe("fresh");
  });
});

describe("agentView", () => {
  it("projects the public view with status and activeSessions and no tokenHash", () => {
    const store = new AgentConnectionStore(null);
    const { agent, token } = store.create({ name: "viewer-test", scope: "selected", sessionIds: ["s1"] });
    const view = agentView(agent, 3);
    expect(view).toEqual({
      id: agent.id,
      name: "viewer-test",
      client: "generic",
      role: "agent",
      scope: "selected",
      sessionIds: ["s1"],
      limits: { maxSessions: 8 },
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
      lastUsedAt: null,
      revokedAt: null,
      status: "active",
      activeSessions: 3,
    });
    expect(Object.keys(view)).not.toContain("tokenHash");
    expect(JSON.stringify(view)).not.toContain(token);
    expect(JSON.stringify(view)).not.toContain(agent.tokenHash);
    const revoked = store.revoke(agent.id);
    expect(agentView(revoked, 0).status).toBe("revoked");
  });
});
