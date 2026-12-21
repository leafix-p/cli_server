import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AuditLog, sanitizeAuditDetail, type AuditInput, type AuditRecord } from "../src/server/audit";
import { AppError } from "../src/core/errors";

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "ttyhub-audit-"));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function input(overrides: Partial<AuditInput> = {}): AuditInput {
  return {
    actor: "static:operator",
    role: "operator",
    via: "bearer",
    connectionId: null,
    connectionName: null,
    action: "agents.list",
    method: "GET",
    path: "/api/v1/agents",
    status: 200,
    ok: true,
    errorCode: null,
    detail: {},
    ...overrides,
  };
}

function seed(n: number, file: string, startTs = 1000): AuditLog {
  let tick = startTs;
  const audit = new AuditLog(file, { now: () => ++tick });
  for (let i = 0; i < n; i++) {
    audit.record(
      input({
        action: i % 2 === 0 ? "session.read" : "session.write",
        sessionId: i % 3 === 0 ? "s1" : "s2",
        actor: i % 4 === 0 ? "agent:ag_0123456789ab" : i % 4 === 1 ? "static:agent" : "static:operator",
        role: i % 4 === 0 ? "agent" : i % 4 === 1 ? "agent" : i % 4 === 2 ? "operator" : "viewer",
        ok: i % 5 !== 0,
        status: i % 5 !== 0 ? 200 : 403,
        errorCode: i % 5 !== 0 ? null : "FORBIDDEN",
        detail: { index: i },
      }),
    );
  }
  return audit;
}

describe("AuditLog memory mode", () => {
  it("records complete records with defaults and an injected id/clock", () => {
    const audit = new AuditLog(null, { now: () => 12345, newId: () => "rec-1" });
    const rec = audit.record({
      actor: null,
      role: null,
      via: "none",
      connectionId: null,
      connectionName: null,
      action: "agents.create",
      ok: false,
    });
    expect(rec).toEqual({
      id: "rec-1",
      ts: 12345,
      actor: null,
      role: null,
      via: "none",
      connectionId: null,
      connectionName: null,
      action: "agents.create",
      sessionId: null,
      method: null,
      path: null,
      status: null,
      ok: false,
      errorCode: null,
      detail: null,
    });
    const { records, next } = audit.query();
    expect(records).toEqual([rec]);
    expect(next).toBeNull();
  });

  it("returns records newest first and paginates with cursor/next without gaps or duplicates", () => {
    const audit = new AuditLog(null);
    const ids = Array.from({ length: 7 }, (_, i) => audit.record(input({ detail: { i } })).id);
    const first = audit.query({ limit: 3 });
    expect(first.records.map((r) => r.id)).toEqual([ids[6], ids[5], ids[4]]);
    expect(first.next).toBe(ids[4]);
    const second = audit.query({ limit: 3, cursor: first.next as string });
    expect(second.records.map((r) => r.id)).toEqual([ids[3], ids[2], ids[1]]);
    expect(second.next).toBe(ids[1]);
    const third = audit.query({ limit: 3, cursor: second.next as string });
    expect(third.records.map((r) => r.id)).toEqual([ids[0]]);
    expect(third.next).toBeNull();
    // default limit 100
    expect(audit.query().records).toHaveLength(7);
  });

  it("rejects unknown cursor, invalid limit and clamps limit above 500", () => {
    const audit = new AuditLog(null);
    audit.record(input());
    for (const cursor of ["missing", ""]) {
      try {
        audit.query({ cursor });
        throw new Error("expected throw");
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).code).toBe("BAD_REQUEST");
        expect((err as AppError).status).toBe(400);
      }
    }
    for (const limit of [0, -1, 1.5, NaN]) {
      expect(() => audit.query({ limit })).toThrowError(AppError);
    }
  });

  it("clamps limit to 500 and reports next when more records remain", () => {
    const audit = new AuditLog(null, { now: () => 1 });
    for (let i = 0; i < 505; i++) audit.record(input({ detail: { i } }));
    const page = audit.query({ limit: 10000 });
    expect(page.records).toHaveLength(500);
    expect(page.next).toBe(page.records[499]?.id);
    const tail = audit.query({ limit: 10000, cursor: page.next as string });
    expect(tail.records).toHaveLength(5);
    expect(tail.next).toBeNull();
    // Newest first: detail.i should be 504..5 on first page and 4..0 on tail.
    expect(page.records[0]?.detail?.i).toBe(504);
    expect(tail.records[0]?.detail?.i).toBe(4);
    expect(tail.records[4]?.detail?.i).toBe(0);
  });

  it("filters by actor/role/action/sessionId/ok/since/until with inclusive boundaries", () => {
    const audit = new AuditLog(null, { now: (() => { let t = 100; return () => t; })() });
    const r1 = audit.record(input({ actor: "a", role: "agent", action: "session.read", sessionId: "s1", ok: true, status: 200 }));
    audit.record(input({ actor: "b", role: "viewer", action: "session.write", sessionId: "s2", ok: false, status: 403, errorCode: "FORBIDDEN" }));
    const r3 = audit.record(input({ actor: "a", role: "operator", action: "session.write", sessionId: "s1", ok: true, status: 200 }));
    expect(r1.ts).toBe(100);
    expect(r3.ts).toBe(100);
    expect(audit.query({ actor: "a" }).records).toHaveLength(2);
    expect(audit.query({ role: "viewer" }).records).toHaveLength(1);
    expect(audit.query({ action: "session.write" }).records).toHaveLength(2);
    expect(audit.query({ sessionId: "s1" }).records).toHaveLength(2);
    expect(audit.query({ ok: false }).records).toHaveLength(1);
    expect(audit.query({ ok: true }).records).toHaveLength(2);
    expect(audit.query({ since: 100, until: 100 }).records).toHaveLength(3);
    expect(audit.query({ since: 101 }).records).toHaveLength(0);
    expect(audit.query({ until: 99 }).records).toHaveLength(0);
    expect(audit.query({ actor: "a", role: "agent" }).records).toHaveLength(1);
  });

  it("applies cursor before filters and only returns matching records older than the cursor", () => {
    const audit = new AuditLog(null);
    const a = audit.record(input({ actor: "x" }));
    audit.record(input({ actor: "y" }));
    const c = audit.record(input({ actor: "x" }));
    const page = audit.query({ actor: "x", cursor: c.id });
    expect(page.records.map((r) => r.id)).toEqual([a.id]);
    expect(page.next).toBeNull();
    // cursor can point at a record that does not match the filters
    const page2 = audit.query({ actor: "x", cursor: audit.query().records[1]!.id });
    expect(page2.records.map((r) => r.id)).toEqual([a.id]);
  });

  it("returns copies so callers cannot mutate stored records", () => {
    const audit = new AuditLog(null);
    const rec = audit.record(input({ detail: { nested: { value: 1 } } }));
    rec.detail!.nested = { value: 99 };
    rec.action = "hacked";
    const stored = audit.query().records[0]!;
    expect(stored.action).toBe("agents.list");
    expect(stored.detail).toEqual({ nested: { value: 1 } });
    expect(audit.record(input()).id).not.toBe(rec.id);
  });
});

describe("AuditLog redaction", () => {
  it("redacts sensitive keys case-insensitively at every depth and replaces agent token fragments", () => {
    const token = "ttyhub_ag_SECRETTOKEN1234567890";
    const audit = new AuditLog(null);
    const rec = audit.record(
      input({
        detail: {
          token,
          Token: "abc",
          tokenHash: "deadbeef",
          TOKENHASH: "deadbeef",
          Authorization: `Bearer ${token}`,
          cookie: "ttyhub_session=op",
          password: "hunter2",
          Secret: { nested: true },
          dataPreview: `echo ${token} done`,
          nested: { list: [{ token: "inner" }, `plain ${"ttyhub_ag_XYZ"} tail`, 5, null, true] },
          normal: "hello",
        },
      }),
    );
    const d = rec.detail as Record<string, any>;
    expect(d.token).toBe("[REDACTED]");
    expect(d.Token).toBe("[REDACTED]");
    expect(d.tokenHash).toBe("[REDACTED]");
    expect(d.TOKENHASH).toBe("[REDACTED]");
    expect(d.Authorization).toBe("[REDACTED]");
    expect(d.cookie).toBe("[REDACTED]");
    expect(d.password).toBe("[REDACTED]");
    expect(d.Secret).toBe("[REDACTED]");
    expect(d.dataPreview).toBe("echo [REDACTED_TOKEN] done");
    expect(d.nested.list).toEqual([{ token: "[REDACTED]" }, "plain [REDACTED_TOKEN] tail", 5, null, true]);
    expect(d.normal).toBe("hello");
    const serialized = JSON.stringify(rec);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain("SECRETTOKEN");
    expect(serialized).not.toContain("deadbeef");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("ttyhub_ag_");
    expect(serialized).not.toContain("[REDACTED_TOKEN]_ag");
  });

  it("keeps non-sensitive preview fields intact and handles arrays/undefined", () => {
    expect(sanitizeAuditDetail({ dataPreview: "hello world", dataBytes: 11, ok: true, nothing: null })).toEqual({
      dataPreview: "hello world",
      dataBytes: 11,
      ok: true,
      nothing: null,
    });
    expect(sanitizeAuditDetail([1, "a", undefined, { token: "x" }])).toEqual([1, "a", null, { token: "[REDACTED]" }]);
  });
});

describe("AuditLog file mode", () => {
  it("appends JSONL, creates directories on first write, survives restart and never rewrites the file", async () => {
    const file = path.join(tmpDir, "nested", "dir", "audit.jsonl");
    const audit = new AuditLog(file, { now: () => 100, newId: (() => { let i = 0; return () => `id-${++i}`; })() });
    expect(existsSync(file)).toBe(false);
    const r1 = audit.record(input({ detail: { token: "ttyhub_ag_LEAK", normal: "ok" } }));
    audit.record(input({ action: "agents.revoke" }));
    expect(existsSync(file)).toBe(false);
    await audit.flush();
    expect(existsSync(file)).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text.endsWith("\n")).toBe(true);
    expect(text.split("\n").filter(Boolean)).toHaveLength(2);
    expect(text).not.toContain("ttyhub_ag_LEAK");
    expect(r1.detail).toEqual({ token: "[REDACTED]", normal: "ok" });
    const lines = text.trim().split("\n").map((l) => JSON.parse(l) as AuditRecord);
    expect(lines[0]).toEqual(r1);
    expect(lines[1]?.action).toBe("agents.revoke");

    const another = new AuditLog(file);
    expect(another.query().records.map((r) => r.action)).toEqual(["agents.revoke", "agents.list"]);
    expect(another.query().records).toHaveLength(2);
  });

  it("prepends a newline before appending when the existing tail is corrupt without newline", async () => {
    const file = path.join(tmpDir, "audit.jsonl");
    const audit = new AuditLog(file);
    audit.record(input({ action: "first" }));
    await audit.flush();
    // Simulate a partially written/corrupt tail line without a trailing newline.
    const before = readFileSync(file, "utf8");
    writeFileSync(file, `${before}{"broken": `, "utf8");
    const rec = audit.record(input({ action: "second" }));
    await audit.flush();
    const text = readFileSync(file, "utf8");
    expect(text).toContain('{"broken": \n{');
    const parsed = audit.query();
    expect(parsed.records.map((r) => r.action)).toEqual(["second", "first"]);
    expect(parsed.records[0]?.id).toBe(rec.id);
    // Query is read-only: the corrupt fragment remains in the file.
    expect(readFileSync(file, "utf8")).toContain('{"broken": ');
  });

  it("tolerates corrupt/blank/invalid-shape lines in the middle and at the end", async () => {
    const file = path.join(tmpDir, "audit.jsonl");
    const audit = new AuditLog(file, { now: () => 42 });
    const good1 = audit.record(input({ action: "good-1" }));
    await audit.flush();
    const raw = [
      JSON.stringify(good1),
      "",
      "   ",
      "{not json",
      JSON.stringify({ id: "x", ts: "bad", action: "a", ok: true }),
      JSON.stringify({ ...good1, id: "missing-fields", detail: undefined }),
      JSON.stringify({ ...good1, id: "bad-role", role: "root" }),
      JSON.stringify({ ...good1, id: "bad-via", via: "query" }),
      JSON.stringify({ ...good1, id: "bad-detail", detail: [] }),
      JSON.stringify({ ...good1, id: "bad-ok", ok: "yes" }),
      "\u0000\u0001",
    ].join("\n");
    writeFileSync(file, `${raw}\n`, "utf8");
    const good2 = audit.record(input({ action: "good-2" }));
    await audit.flush();
    expect(good2.id).not.toBe(good1.id);
    const page = audit.query();
    // good2 appended after invalid tail - since file already ended with newline no extra needed.
    expect(page.records.map((r) => r.action)).toEqual(["good-2", "good-1"]);
    expect(page.records.map((r) => r.id)).toEqual([good2.id, good1.id]);
    // File untouched by query: all garbage lines still present.
    expect(readFileSync(file, "utf8")).toContain("{not json");
    expect(readFileSync(file, "utf8")).toContain("\u0000\u0001");
  });

  it("returns empty results for missing or empty files and ignores append failures without throwing", async () => {
    const missing = new AuditLog(path.join(tmpDir, "missing.jsonl"));
    expect(missing.query()).toEqual({ records: [], next: null });
    const empty = path.join(tmpDir, "empty.jsonl");
    writeFileSync(empty, "", "utf8");
    expect(new AuditLog(empty).query()).toEqual({ records: [], next: null });

    // Parent path is a regular file, so mkdir/append fail; record() must not throw and query stays empty.
    const blocker = path.join(tmpDir, "blocker");
    writeFileSync(blocker, "x", "utf8");
    const failing = new AuditLog(path.join(blocker, "audit.jsonl"));
    expect(() => failing.record(input({ action: "lost" }))).not.toThrow();
    await expect(failing.flush()).resolves.toBeUndefined();
    expect(failing.query()).toEqual({ records: [], next: null });
  });

  it("runs cursor/filter pagination on disk records newest-first", () => {
    const file = path.join(tmpDir, "audit.jsonl");
    const audit = seed(10, file, 5000);
    expect(audit.query({ limit: 4 }).records.map((r) => r.detail?.index)).toEqual([9, 8, 7, 6]);
    expect(audit.query({ limit: 4 }).next).toBe(audit.query({ limit: 4 }).records[3]?.id);
    const filtered = audit.query({ actor: "static:agent", limit: 2 });
    expect(filtered.records.every((r) => r.actor === "static:agent")).toBe(true);
    const allFiltered = audit.query({ actor: "static:agent", limit: 100 });
    expect(allFiltered.next).toBeNull();
    expect(filtered.next).toBe(allFiltered.records[1]?.id ?? null);
    expect(audit.query({ since: 5003, until: 5006 }).records.map((r) => r.detail?.index)).toEqual([5, 4, 3, 2]);
    expect(() => audit.query({ cursor: "nope" })).toThrowError(AppError);
  });

  it("streams records larger than the 64KB read chunk without dropping them", async () => {
    const file = path.join(tmpDir, "large.jsonl");
    const audit = new AuditLog(file);
    const long = audit.record(input({ action: "big", detail: { blob: "x".repeat(70 * 1024) } }));
    audit.record(input({ action: "tail" }));
    await audit.flush();
    const page = audit.query({ action: "big", limit: 10 });
    expect(page.records).toHaveLength(1);
    expect(page.records[0]?.id).toBe(long.id);
    expect((page.records[0]?.detail?.blob as string).length).toBe(70 * 1024);
    expect(audit.query({ limit: 10 }).records[0]?.action).toBe("tail");
  });

  it("memory mode and file mode do not leak sensitive detail through JSONL", async () => {
    const file = path.join(tmpDir, "audit.jsonl");
    const audit = new AuditLog(file);
    audit.record(
      input({
        detail: {
          dataPreview: "echo ttyhub_ag_SUPERSECRET",
          nested: { Authorization: "Bearer op", cookie: "ttyhub_session=op", password: "p", secret: "s" },
        },
      }),
    );
    await audit.flush();
    const raw = readFileSync(file, "utf8");
    expect(raw).not.toContain("SUPERSECRET");
    expect(raw).not.toContain("Bearer op");
    expect(raw).not.toContain("ttyhub_session=op");
    expect(raw).toContain("[REDACTED_TOKEN]");
    expect(raw).toContain("[REDACTED]");
  });

  it("rotates to .1 at maxBytes and still queries/paginates across both files", async () => {
    const opts = () => {
      let i = 0;
      return { now: () => 100, newId: () => `rec-${String(++i).padStart(2, "0")}` };
    };
    const probe = path.join(tmpDir, "line-size.jsonl");
    const probeAudit = new AuditLog(probe, opts());
    probeAudit.record(input({ action: "r0", detail: { i: 0 } }));
    await probeAudit.flush();
    const lineBytes = Buffer.byteLength(readFileSync(probe, "utf8"), "utf8");
    const file = path.join(tmpDir, "rotate.jsonl");
    const audit = new AuditLog(file, { ...opts(), maxBytes: lineBytes * 3 + Math.ceil(lineBytes / 2) });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      ids.push(audit.record(input({ action: `r${i}`, detail: { i } })).id);
      await audit.flush();
    }
    expect(existsSync(`${file}.1`)).toBe(true);
    const all = audit.query({ limit: 10 });
    expect(all.records.map((r) => r.detail?.i)).toEqual([3, 2, 1, 0]);
    const first = audit.query({ limit: 2 });
    expect(first.records.map((r) => r.id)).toEqual([ids[3], ids[2]]);
    expect(first.next).toBe(ids[2]);
    const second = audit.query({ limit: 2, cursor: first.next as string });
    expect(second.records.map((r) => r.id)).toEqual([ids[1], ids[0]]);
    expect(second.next).toBeNull();
  });
});
