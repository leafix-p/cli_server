import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import iconv from "iconv-lite";
import { SessionRegistry } from "../src/core/registry";
import { DefaultSessionService } from "../src/server/service";
import { EventHub } from "../src/server/events";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function makeService(
  registry: SessionRegistry,
  extra: Record<string, unknown> = {},
  events?: EventHub,
): { service: DefaultSessionService; dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "ttyhub-lifecycle-"));
  dirs.push(dir);
  const service = new DefaultSessionService(
    registry,
    {
      dataDir: dir,
      defaults: { encoding: "utf8" },
      shell: { default: "bash" },
      workspace: { defaultDir: "" },
      ...extra,
    } as never,
    events,
  );
  return { service, dir };
}

describe("会话生命周期并发", () => {
  it("创建过程中被关闭时：create 完成后 close 才执行，不会留下孤儿资源或复活会话", async () => {
    const registry = new SessionRegistry({ ringBytes: 64 * 1024, maxSessions: 8, ringBytesTotal: 1024 * 1024 });
    const { service } = makeService(registry);
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const closed: string[] = [];
    (service as any).buildShell = () => ({
      async start() {
        await startGate;
      },
      async write() {},
      resize() {},
      async close() {
        closed.push("closed");
      },
    });

    const creating = service.create({ kind: "shell", params: { cwd: tmpdir() }, createdBy: "operator" });
    // 等 registry 中出现 starting 状态的会话
    let session = registry.list()[0];
    for (let i = 0; i < 100 && !session; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      session = registry.list()[0];
    }
    expect(session).toBeDefined();
    const closing = service.close(session!, "op");
    releaseStart();
    const created = await creating;
    expect(created).toBe(session);
    await closing;
    expect(registry.get(session!.id)).toBeUndefined();
    expect(session!.state).toBe("closed");
    expect(closed).toEqual(["closed"]);
  });

  it("创建失败时清理 journal 映射并关闭会话", async () => {
    const registry = new SessionRegistry({ ringBytes: 64 * 1024, maxSessions: 8, ringBytesTotal: 1024 * 1024 });
    const { service } = makeService(registry);
    (service as any).buildShell = () => ({
      async start() {
        throw new Error("spawn failed");
      },
      async write() {},
      resize() {},
      async close() {},
    });
    await expect(service.create({ kind: "shell", params: { cwd: tmpdir() }, createdBy: "operator" })).rejects.toThrow(
      "spawn failed",
    );
    expect(registry.list()).toHaveLength(0);
    expect((service as any).journals.size).toBe(0);
  });

  it("limits.idleTimeoutMs 自动关闭并回收空闲会话，广播 session_closed reason=idle", async () => {
    const registry = new SessionRegistry({ ringBytes: 64 * 1024, maxSessions: 8, ringBytesTotal: 1024 * 1024 });
    const events = new EventHub();
    const { service } = makeService(registry, { limits: { idleTimeoutMs: 50 } }, events);
    let closed = 0;
    (service as any).buildShell = () => ({
      async start() {},
      async write() {},
      resize() {},
      async close() {
        closed += 1;
      },
    });
    const session = await service.create({ kind: "shell", params: { cwd: tmpdir() }, createdBy: "operator" });
    expect(registry.get(session.id)).toBe(session);
    await new Promise((r) => setTimeout(r, 220));
    expect(registry.get(session.id)).toBeUndefined();
    expect(session.state).toBe("closed");
    expect(closed).toBe(1);
    const batch = await events.wait({
      since: 0,
      timeoutMs: 0,
      identity: {} as never,
      canSee: () => true,
    });
    const closedEvent = batch.events.find((e) => e.type === "session_closed");
    expect(closedEvent?.data.reason).toBe("idle");
    await service.shutdown();
  });

  it("编码：默认 defaults.encoding 与单会话 encoding 覆盖均生效", async () => {
    const registry = new SessionRegistry({ ringBytes: 64 * 1024, maxSessions: 8, ringBytesTotal: 1024 * 1024 });
    const { service } = makeService(registry, { defaults: { encoding: "gbk" } });
    (service as any).buildShell = () => ({
      async start() {},
      async write() {},
      resize() {},
      async close() {},
    });
    const gbkSession = await service.create({ kind: "shell", params: { cwd: tmpdir() }, createdBy: "operator" });
    gbkSession.appendOut(new Uint8Array(iconv.encode("中文测试", "gbk")), "process");
    const gbkChunk = gbkSession.read0(0, 1024, { split: false }).chunks[0]!;
    expect(gbkChunk.text).toBe("中文测试");
    expect(gbkChunk.binary).toBe(false);

    const utf8Session = await service.create({
      kind: "shell",
      params: { cwd: tmpdir(), encoding: "utf8" },
      createdBy: "operator",
    });
    utf8Session.appendOut(new TextEncoder().encode("UTF8中文"), "process");
    expect(utf8Session.read0(0, 1024, { split: false }).chunks[0]?.text).toBe("UTF8中文");
    await service.close(gbkSession, "op");
    await service.close(utf8Session, "op");
  });
});
