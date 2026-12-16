import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { mergeConfig } from "../src/config";
import { SessionRegistry } from "../src/core/registry";
import { DefaultSessionService } from "../src/server/service";
import { EventHub } from "../src/server/events";
import type { Session } from "../src/core/session";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "ttyhub-events-svc-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const config = mergeConfig({ dataDir: dir });
  const registry = new SessionRegistry({ ringBytes: 4096, maxSessions: 8, ringBytesTotal: 1024 * 1024 });
  const hub = new EventHub();
  const service = new DefaultSessionService(registry, config, hub);
  return { config, registry, hub, service };
}

interface FakeShell {
  start(): Promise<void>;
  write(): Promise<void>;
  resize(): void;
  close(): Promise<void>;
}

function patchShell(service: DefaultSessionService): FakeShell {
  const shell: FakeShell = {
    start: async () => {},
    write: async () => {},
    resize: () => {},
    close: async () => {},
  };
  (service as unknown as { buildShell: () => FakeShell }).buildShell = () => shell;
  return shell;
}

interface FakeSerial {
  open(): Promise<void>;
  close(): Promise<void>;
  write(): Promise<void>;
}

function patchSerial(service: DefaultSessionService): FakeSerial {
  const adapter: FakeSerial = {
    open: async () => {},
    close: async () => {},
    write: async () => {},
  };
  (service as unknown as { buildSerial: () => FakeSerial }).buildSerial = () => adapter;
  return adapter;
}

describe("DefaultSessionService 事件集成", () => {
  it("create 成功置 running 后恰发一次 session_created，不含初始 starting→running 的 session_state", async () => {
    const { registry, hub, service } = setup();
    patchShell(service);
    const s = await service.create({
      kind: "shell",
      name: "build",
      params: { shell: "cmd" },
      createdBy: "agent",
      createdByActor: "agent:ag_x",
      createdByConnectionId: "ag_x",
    });
    expect(s.state).toBe("running");
    expect(s.createdByActor).toBe("agent:ag_x");
    expect(s.createdByConnectionId).toBe("ag_x");
    expect(hub.lastId).toBe(1);
    const events = (await hub.wait({ since: 0, identity: {} as never, canSee: () => true })).events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      id: 1,
      type: "session_created",
      sessionId: s.id,
      actor: "agent:ag_x",
      data: {
        kind: "shell",
        name: "build",
        state: "running",
        createdBy: "agent",
        createdByConnectionId: "ag_x",
      },
    });
    await service.close(s, "static:operator");
    expect(registry.get(s.id)).toBeUndefined();
  });

  it("shell 自然退出：先 session_state(running→closed, actor=null) 后 session_closed(process_exit, actor=null)，恰一次；之后 DELETE 不再发第二次", async () => {
    const { registry, hub, service } = setup();
    patchShell(service);
    const s = await service.create({
      kind: "shell",
      params: {},
      createdBy: "operator",
      createdByActor: "static:operator",
      createdByConnectionId: null,
    });
    expect(hub.lastId).toBe(1);
    // 模拟 ShellAdapter onExit → session.setState("closed")（进程/适配器系统触发，无 actor）
    s.setState("closed");
    s.setState("closed");
    s.close();
    const evs = (await hub.wait({ since: 1, identity: {} as never, canSee: () => true })).events;
    expect(evs.map((e) => e.type)).toEqual(["session_state", "session_closed"]);
    expect(evs[0]).toMatchObject({ actor: null, data: { from: "running", to: "closed" }, sessionId: s.id });
    expect(evs[1]).toMatchObject({ actor: null, data: { reason: "process_exit" }, sessionId: s.id });
    expect(evs[0]!.id + 1).toBe(evs[1]!.id);
    // 自然退出后 DELETE/close：状态已是 closed，不重复发 state/closed
    await service.close(s, "static:operator");
    expect(registry.get(s.id)).toBeUndefined();
    expect(hub.lastId).toBe(3);
  });

  it("DELETE（service.close with actor）：先 session_state(→closed, actor=删除者) 后 session_closed(deleted, actor=删除者)", async () => {
    const { registry, hub, service } = setup();
    patchShell(service);
    const s = await service.create({
      kind: "shell",
      params: {},
      createdBy: "agent",
      createdByActor: "agent:ag_x",
      createdByConnectionId: "ag_x",
    });
    await service.close(s, "static:operator");
    expect(registry.get(s.id)).toBeUndefined();
    const evs = (await hub.wait({ since: 1, identity: {} as never, canSee: () => true })).events;
    expect(evs.map((e) => e.type)).toEqual(["session_state", "session_closed"]);
    expect(evs[0]).toMatchObject({ actor: "static:operator", data: { from: "running", to: "closed" } });
    expect(evs[1]).toMatchObject({ actor: "static:operator", data: { reason: "deleted" } });
    // 重复 close 不再发
    await service.close(s, "static:operator");
    expect(hub.lastId).toBe(3);
  });

  it("创建失败不发任何会话事件且不留在 registry", async () => {
    const { registry, hub, service } = setup();
    const adapter = patchSerial(service);
    adapter.open = async () => {
      throw new Error("open failed");
    };
    await expect(
      service.create({ kind: "serial", params: { path: "COM_FAKE" }, createdBy: "operator" }),
    ).rejects.toThrowError("open failed");
    expect(hub.lastId).toBe(0);
    expect(registry.list()).toHaveLength(0);
  });

  it("reconnect 状态转换带请求 actor；失败走 failed；session_created 归属正确", async () => {
    const { hub, service } = setup();
    const adapter = patchSerial(service);
    const s = await service.create({
      kind: "serial",
      params: { path: "COM_FAKE", baudRate: 115200 },
      createdBy: "agent",
      createdByActor: "agent:ag_x",
      createdByConnectionId: "ag_x",
    });
    const created = (await hub.wait({ since: 0, identity: {} as never, canSee: () => true })).events;
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      type: "session_created",
      actor: "agent:ag_x",
      data: {
        kind: "serial",
        name: null,
        state: "running",
        createdBy: "agent",
        createdByConnectionId: "ag_x",
      },
    });

    await service.reconnect(s, "agent:ag_x");
    const afterOk = (await hub.wait({ since: 1, identity: {} as never, canSee: () => true })).events;
    expect(afterOk.map((e) => [e.type, e.actor, e.data])).toEqual([
      ["session_state", "agent:ag_x", { from: "running", to: "reconnecting" }],
      ["session_state", "agent:ag_x", { from: "reconnecting", to: "running" }],
    ]);

    let failOpen = false;
    adapter.open = async () => {
      if (failOpen) throw new Error("reopen failed");
    };
    failOpen = true;
    await expect(service.reconnect(s, "static:operator")).rejects.toThrowError("reopen failed");
    const afterFail = (await hub.wait({ since: afterOk[1]!.id, identity: {} as never, canSee: () => true })).events;
    expect(afterFail.map((e) => [e.type, e.actor, e.data])).toEqual([
      ["session_state", "static:operator", { from: "running", to: "reconnecting" }],
      ["session_state", "static:operator", { from: "reconnecting", to: "failed" }],
    ]);
    await service.close(s, "static:operator");
  });

  it("reconfigure 串口重连状态转换带 actor；仅 writerPolicy 由路由处理不产生额外 state 事件", async () => {
    const { hub, service } = setup();
    const adapter = patchSerial(service);
    const s = await service.create({
      kind: "serial",
      params: { path: "COM_A", baudRate: 115200 },
      createdBy: "operator",
      createdByActor: "static:operator",
    });
    adapter.open = async () => {};
    await service.reconfigure(s, { baudRate: 921600 }, "agent:ag_x");
    const evs = (await hub.wait({ since: 1, identity: {} as never, canSee: () => true })).events;
    expect(evs.map((e) => [e.type, e.actor, e.data])).toEqual([
      ["session_state", "agent:ag_x", { from: "running", to: "reconnecting" }],
      ["session_state", "agent:ag_x", { from: "reconnecting", to: "running" }],
    ]);
    expect(s.params.baudRate).toBe(921600);
    await service.close(s, "static:operator");
  });

  it("DELETE 期间旧 shell 的预期 onExit 被抑制：不误发 process_exit，最终 state/closed 归属删除者", async () => {
    const { registry, hub, service } = setup();
    (service as unknown as { buildShell: (session: Session) => FakeShell }).buildShell = (session: Session) => ({
      start: async () => {},
      write: async () => {},
      resize: () => {},
      close: async () => {
        (service as unknown as { handleShellExit: (s: Session) => void }).handleShellExit(session);
      },
    });
    const s = await service.create({
      kind: "shell",
      params: {},
      createdBy: "operator",
      createdByActor: "static:operator",
    });
    expect(hub.lastId).toBe(1);
    await service.close(s, "static:operator");
    const evs = (await hub.wait({ since: 1, identity: {} as never, canSee: () => true })).events;
    expect(evs.map((e) => [e.type, e.actor, e.data])).toEqual([
      ["session_state", "static:operator", { from: "running", to: "closed" }],
      ["session_closed", "static:operator", { reason: "deleted" }],
    ]);
    expect(registry.get(s.id)).toBeUndefined();
  });

  it("reconfigure 替换旧 shell：旧 onExit 被抑制不发 process_exit；新 shell 真退出才发且仍恰一次", async () => {
    const { hub, service } = setup();
    let made = 0;
    (service as unknown as { buildShell: (session: Session) => FakeShell }).buildShell = (session: Session) => {
      made += 1;
      return {
        start: async () => {},
        write: async () => {},
        resize: () => {},
        close: async () => {
          (service as unknown as { handleShellExit: (s: Session) => void }).handleShellExit(session);
        },
      };
    };
    const s = await service.create({
      kind: "shell",
      params: { shell: "cmd" },
      createdBy: "operator",
      createdByActor: "static:operator",
    });
    await service.reconfigure(s, { shell: "pwsh" }, "agent:ag_x");
    expect(made).toBe(2);
    expect(s.state).toBe("running");
    expect(s.params.shell).toBe("pwsh");
    let evs = (await hub.wait({ since: 1, identity: {} as never, canSee: () => true })).events;
    expect(evs).toEqual([]);
    // 新 shell 自然退出（ShellAdapter onExit → handleShellExit）
    (service as unknown as { handleShellExit: (s: Session) => void }).handleShellExit(s);
    evs = (await hub.wait({ since: 1, identity: {} as never, canSee: () => true })).events;
    expect(evs.map((e) => [e.type, e.actor, e.data])).toEqual([
      ["session_state", null, { from: "running", to: "closed" }],
      ["session_closed", null, { reason: "process_exit" }],
    ]);
    await service.close(s, "static:operator");
    expect(hub.lastId).toBe(3);
  });
});
