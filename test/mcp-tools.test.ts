import { describe, it, expect } from "vitest";
import { callTool, TOOLS, MCP_INSTRUCTIONS } from "../src/mcp/server";
import { USAGE_TOPICS } from "../src/mcp/usage";
import { ApiError, type ApiClient } from "../src/cli/client";

type Call = { method: string; args: unknown[] };

function fakeClient(overrides: Record<string, (...args: unknown[]) => unknown> = {}): {
  client: ApiClient;
  calls: Call[];
  raw: Record<string, (...args: unknown[]) => Promise<unknown>>;
} {
  const calls: Call[] = [];
  const methods = [
    "createSession",
    "listPorts",
    "listSessions",
    "getSession",
    "patchSession",
    "deleteSession",
    "reconnect",
    "read",
    "write",
    "signal",
    "log",
    "events",
    "lease",
    "whoami",
  ];
  const raw: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const method of methods) {
    raw[method] = async (...args: unknown[]) => {
      calls.push({ method, args });
      const override = overrides[method];
      if (override) return await override(...args);
      return { method, args };
    };
  }
  return { client: raw as unknown as ApiClient, calls, raw };
}

function textOf(res: { content: { type: string; text: string }[] }): string {
  return res.content.map((c) => c.text).join("");
}

function expectBadRequest(res: { isError?: boolean; content: { type: string; text: string }[] }, part?: string): void {
  expect(res.isError).toBe(true);
  expect(textOf(res)).toContain("ApiError: BAD_REQUEST:");
  if (part) expect(textOf(res)).toContain(part);
}

describe("MCP 工具：--session 默认会话", () => {
  it("省略 id 时用默认会话", async () => {
    const { client, calls } = fakeClient();
    const res = await callTool(client, "read_session", { silence: 100 }, "sess1");
    expect(res.isError).toBeUndefined();
    expect(calls[0]?.method).toBe("read");
    expect(calls[0]?.args[0]).toBe("sess1");
  });

  it("显式 id 优先于默认会话", async () => {
    const { client, calls } = fakeClient();
    await callTool(client, "write_session", { id: "other", data: "hi" }, "sess1");
    expect(calls[0]?.args[0]).toBe("other");
  });

  it("没有默认会话又没传 id 时返回错误", async () => {
    const { client, calls } = fakeClient();
    const res = await callTool(client, "read_session", {});
    expect(res.isError).toBe(true);
    expect(String(res.content[0]?.text)).toContain("missing id");
    expect(textOf(res)).toBe(
      "missing id：当前 MCP 没有 --session 默认会话，请显式传 id（先 list_sessions 拿会话 id）",
    );
    expect(calls).toEqual([]);
  });

  it("写、信号、关闭都吃默认会话", async () => {
    const { client, calls } = fakeClient();
    await callTool(client, "write_session", { data: "ls" }, "sess1");
    await callTool(client, "signal_session", { kind: "int" }, "sess1");
    await callTool(client, "close_session", {}, "sess1");
    expect(calls.map((c) => [c.method, c.args[0]])).toEqual([
      ["write", "sess1"],
      ["signal", "sess1"],
      ["deleteSession", "sess1"],
    ]);
  });

  it("新会话工具同样遵守默认会话与显式 id 优先", async () => {
    const { client, calls } = fakeClient();
    await callTool(client, "rename_session", { name: " renamed " }, "sess1");
    await callTool(client, "reconnect_session", {}, "sess1");
    await callTool(client, "reconfigure_session", { writerPolicy: "shared" }, "sess1");
    await callTool(client, "read_log", {}, "sess1");
    await callTool(client, "lease_session", { action: "status" }, "sess1");
    await callTool(client, "lease_session", { id: "sess2", action: "status" }, "sess1");
    expect(calls.map((c) => [c.method, c.args[0]])).toEqual([
      ["patchSession", "sess1"],
      ["reconnect", "sess1"],
      ["patchSession", "sess1"],
      ["log", "sess1"],
      ["lease", "sess1"],
      ["lease", "sess2"],
    ]);
  });

  it("新会话工具缺 id 且无默认会话时返回旧固定文本且不调用客户端", async () => {
    for (const [name, args] of [
      ["rename_session", { name: "a" }],
      ["reconnect_session", {}],
      ["reconfigure_session", { cwd: "/tmp" }],
      ["read_log", {}],
      ["lease_session", { action: "status" }],
    ] as const) {
      const { client, calls } = fakeClient();
      const res = await callTool(client, name, args as unknown as Record<string, unknown>);
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("missing id：当前 MCP 没有 --session 默认会话，请显式传 id（先 list_sessions 拿会话 id）");
      expect(calls).toEqual([]);
    }
  });

  it("id 非字符串时返回 BAD_REQUEST", async () => {
    const { client, calls } = fakeClient();
    const res = await callTool(client, "read_session", { id: 123 });
    expectBadRequest(res, "id");
    expect(calls).toEqual([]);
  });
});

describe("MCP 工具声明", () => {
  it("id 不再强制，说明里提到默认会话", () => {
    for (const name of [
      "read_session",
      "write_session",
      "signal_session",
      "close_session",
      "rename_session",
      "reconnect_session",
      "reconfigure_session",
      "read_log",
      "lease_session",
    ]) {
      const tool = TOOLS.find((t) => t.name === name)!;
      expect(tool).toBeTruthy();
      expect((tool.inputSchema as { required?: string[] }).required ?? []).not.toContain("id");
      expect(tool.description).toContain("--session");
    }
  });

  it("严格声明 15 个工具且顺序固定", () => {
    expect(TOOLS.map((t) => t.name)).toEqual([
      "create_session",
      "list_ports",
      "list_sessions",
      "read_session",
      "write_session",
      "signal_session",
      "close_session",
      "wait_events",
      "rename_session",
      "reconnect_session",
      "reconfigure_session",
      "read_log",
      "lease_session",
      "whoami",
      "get_usage",
    ]);
    for (const tool of TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.description).toBe("string");
      expect(tool.description.length).toBeGreaterThan(10);
    }
  });

  it("工具 schema 关键枚举与必填项", () => {
    const byName = Object.fromEntries(TOOLS.map((t) => [t.name, t.inputSchema as any]));
    expect(byName.create_session.required).toEqual(["kind"]);
    expect(byName.create_session.properties.kind.enum).toEqual(["serial", "shell"]);
    expect(byName.create_session.properties.dataBits.enum).toEqual([5, 6, 7, 8]);
    expect(byName.create_session.properties.stopBits.enum).toEqual([1, 2]);
    expect(byName.create_session.properties.parity.enum).toEqual(["none", "even", "odd", "mark", "space"]);
    expect(byName.create_session.properties.rtscts.type).toBe("boolean");
    expect(byName.create_session.properties.encoding.enum).toEqual(["utf8", "gbk", "binary"]);
    expect(byName.create_session.properties.writerPolicy.enum).toEqual(["shared", "exclusive-lease", "human-only"]);
    expect(byName.write_session.required).toEqual(["data"]);
    expect(byName.write_session.properties.mode.enum).toEqual(["line", "raw"]);
    expect(byName.write_session.properties.cursor.type).toEqual(["number", "string"]);
    expect(byName.write_session.properties.silence.type).toBe("number");
    expect(byName.write_session.properties.stripAnsi.type).toBe("boolean");
    expect(byName.signal_session.required).toEqual(["kind"]);
    expect(byName.signal_session.properties.kind.enum).toEqual(["int", "break"]);
    expect(byName.read_session.properties.tailLines.type).toBe("number");
    expect(byName.read_session.properties.stripAnsi.type).toBe("boolean");
    expect(byName.wait_events.properties.kinds.items.enum).toEqual([
      "session_created",
      "session_closed",
      "session_state",
      "session_renamed",
      "session_reconfigured",
      "lease_claimed",
      "lease_released",
    ]);
    expect(byName.rename_session.required).toEqual(["name"]);
    expect(byName.reconfigure_session.properties.writerPolicy.enum).toEqual([
      "shared",
      "exclusive-lease",
      "human-only",
    ]);
    expect(byName.reconfigure_session.properties.dataBits.enum).toEqual([5, 6, 7, 8]);
    expect(byName.reconfigure_session.properties.stopBits.enum).toEqual([1, 2]);
    expect(byName.reconfigure_session.properties.parity.enum).toEqual(["none", "even", "odd", "mark", "space"]);
    expect(byName.reconfigure_session.properties.rtscts.type).toBe("boolean");
    expect(byName.reconfigure_session.properties.args.items.type).toBe("string");
    expect(byName.reconfigure_session.properties.name).toBeUndefined();
    expect(byName.lease_session.required).toEqual(["action"]);
    expect(byName.lease_session.properties.action.enum).toEqual(["claim", "renew", "release", "status"]);
    expect(byName.whoami.properties).toEqual({});
    expect(byName.list_ports.properties).toEqual({});
    expect(byName.list_sessions.properties).toEqual({});
    expect(byName.get_usage.required).toBeUndefined();
    expect(byName.get_usage.properties.tool.type).toBe("string");
    expect(byName.get_usage.properties.topic.type).toBe("string");
    expect(byName.get_usage.properties.topic.enum).toEqual([...USAGE_TOPICS]);
    expect(USAGE_TOPICS).toEqual(["quickstart", "sessions", "reading", "writing", "lease", "events", "access", "errors"]);
    expect(byName.write_session.properties.data.description).toContain("写入");
    expect(byName.read_session.properties.cursor.description).toContain("next");
  });

  it("instructions 返回简版参数使用说明，并引导智能体调用 get_usage 主动查询详细用法", () => {
    expect(MCP_INSTRUCTIONS).toContain("TTYHub 是终端与串口会话 broker 的 MCP 服务");
    expect(MCP_INSTRUCTIONS).toContain("list_ports");
    expect(MCP_INSTRUCTIONS).toContain("list_sessions");
    expect(MCP_INSTRUCTIONS).toContain("read_session");
    expect(MCP_INSTRUCTIONS).toContain("create_session");
    expect(MCP_INSTRUCTIONS).toContain("lease_session");
    expect(MCP_INSTRUCTIONS).toContain("wait_events");
    expect(MCP_INSTRUCTIONS).toContain("read_log");
    expect(MCP_INSTRUCTIONS).toContain("whoami");
    expect(MCP_INSTRUCTIONS).toContain("get_usage");
    expect(MCP_INSTRUCTIONS).toContain('get_usage({"tool":"<工具名>"})');
    expect(MCP_INSTRUCTIONS).toContain('get_usage({"topic":"<主题>"})');
    expect(MCP_INSTRUCTIONS).toContain("tailLines");
    expect(MCP_INSTRUCTIONS).toContain("waitPrompt");
    expect(MCP_INSTRUCTIONS).toContain("exclusive-lease");
    expect(MCP_INSTRUCTIONS).toContain("ttlMs");
    for (const topic of USAGE_TOPICS) expect(MCP_INSTRUCTIONS).toContain(topic);
    // 简版：仍是连接时下发的短文本，而不是整本手册/全部主题内容。
    expect(MCP_INSTRUCTIONS.length).toBeGreaterThan(800);
    expect(MCP_INSTRUCTIONS.length).toBeLessThan(4000);
  });
});

describe("MCP 工具：create_session / 发现与概览", () => {
  it("create_session 只发送已提供创建字段，reuse 不进 body", async () => {
    const { client, calls } = fakeClient();
    const res = await callTool(client, "create_session", {
      kind: "serial",
      path: "COM3",
      baudRate: 9600,
      name: "board",
      reuse: true,
      unknown: "ignored",
    });
    expect(res.isError).toBeUndefined();
    expect(calls[0]).toEqual({
      method: "createSession",
      args: [{ kind: "serial", path: "COM3", baudRate: 9600, name: "board" }, { reuse: true }],
    });
  });

  it("create_session 透传 shell/args/cwd/cols/rows 且 reuse 默认 false", async () => {
    const { client, calls } = fakeClient();
    await callTool(client, "create_session", {
      kind: "shell",
      shell: "pwsh",
      cwd: "C:\\work",
      args: ["-NoLogo"],
      cols: 100,
      rows: 40,
    });
    expect(calls[0]?.args).toEqual([
      { kind: "shell", shell: "pwsh", cwd: "C:\\work", args: ["-NoLogo"], cols: 100, rows: 40 },
      { reuse: false },
    ]);
  });

  it("create_session 透传串口细参数、encoding 与 writerPolicy", async () => {
    const { client, calls } = fakeClient();
    const res = await callTool(client, "create_session", {
      id: "ignored",
      kind: "serial",
      path: "COM4",
      baudRate: 9600,
      dataBits: 7,
      stopBits: 2,
      parity: "even",
      rtscts: true,
      encoding: "gbk",
      writerPolicy: "exclusive-lease",
    });
    expect(res.isError).toBeUndefined();
    expect(calls[0]).toEqual({
      method: "createSession",
      args: [
        {
          kind: "serial",
          path: "COM4",
          baudRate: 9600,
          dataBits: 7,
          stopBits: 2,
          parity: "even",
          rtscts: true,
          encoding: "gbk",
          writerPolicy: "exclusive-lease",
        },
        { reuse: false },
      ],
    });
    await callTool(client, "create_session", { kind: "shell", encoding: "utf8", writerPolicy: "shared" });
    expect(calls[1]?.args[0]).toEqual({ kind: "shell", encoding: "utf8", writerPolicy: "shared" });
  });

  it("create_session 校验 kind 与字段类型", async () => {
    for (const args of [
      {},
      { kind: "pipe" },
      { kind: "serial", baudRate: "115200" },
      { kind: "shell", args: ["ok", 1] },
      { kind: "shell", args: "ls" },
      { kind: "shell", reuse: "yes" },
      { kind: "shell", cols: Number.NaN },
      { kind: "serial", path: "COM1", dataBits: 9 },
      { kind: "serial", path: "COM1", dataBits: "8" },
      { kind: "serial", path: "COM1", stopBits: 3 },
      { kind: "serial", path: "COM1", parity: "bad" },
      { kind: "serial", path: "COM1", rtscts: "yes" },
      { kind: "shell", encoding: "utf16" },
      { kind: "shell", writerPolicy: "exclusive" },
    ]) {
      const { client, calls } = fakeClient();
      const res = await callTool(client, "create_session", args as Record<string, unknown>);
      expectBadRequest(res);
      expect(calls).toEqual([]);
    }
  });

  it("list_ports / list_sessions / whoami 直接透传 REST 结果", async () => {
    const { client, calls } = fakeClient({
      listPorts: () => ({ ports: [{ path: "COM1" }] }),
      listSessions: () => ({ sessions: [{ id: "s1", next: 9, writerPolicy: "shared", lease: null }] }),
      whoami: () => ({ actor: "agent:ag_1", role: "agent" }),
    });
    const ports = await callTool(client, "list_ports", {});
    expect(JSON.parse(textOf(ports))).toEqual({ ports: [{ path: "COM1" }] });
    const sessions = await callTool(client, "list_sessions", {});
    expect(JSON.parse(textOf(sessions))).toEqual({
      sessions: [{ id: "s1", next: 9, writerPolicy: "shared", lease: null }],
    });
    const who = await callTool(client, "whoami", {});
    expect(JSON.parse(textOf(who))).toEqual({ actor: "agent:ag_1", role: "agent" });
    expect(calls.map((c) => c.method)).toEqual(["listPorts", "listSessions", "whoami"]);
    expect(calls.every((c) => c.args.length === 0)).toBe(true);
  });
});

describe("MCP 工具：read_session", () => {
  it("默认 body：cursor 0、until silence 800、timeout 25000、stripAnsi false、不带 maxBytes", async () => {
    const { client, calls } = fakeClient();
    const res = await callTool(client, "read_session", { id: "s1" });
    expect(res.isError).toBeUndefined();
    expect(calls[0]).toEqual({
      method: "read",
      args: ["s1", { cursor: 0, until: { silence: 800 }, timeout: 25000, stripAnsi: false }],
    });
    expect("maxBytes" in (calls[0]!.args[1] as object)).toBe(false);
  });

  it("silence 与 pattern 只传给出的条件；cursor/timeout/maxBytes/stripAnsi 透传", async () => {
    const { client, calls } = fakeClient();
    await callTool(client, "read_session", { id: "s1", cursor: "12", pattern: "ready", timeout: 1000, maxBytes: 4096, stripAnsi: true });
    expect(calls[0]?.args[1]).toEqual({
      cursor: "12",
      until: { pattern: "ready" },
      timeout: 1000,
      stripAnsi: true,
      maxBytes: 4096,
    });
    await callTool(client, "read_session", { id: "s1", silence: 50 });
    expect(calls[1]?.args[1]).toEqual({ cursor: 0, until: { silence: 50 }, timeout: 25000, stripAnsi: false });
    await callTool(client, "read_session", { id: "s1", silence: 50, pattern: "x" });
    expect((calls[2]?.args[1] as any).until).toEqual({ silence: 50, pattern: "x" });
    await callTool(client, "read_session", { id: "s1", cursor: 7 });
    expect((calls[3]?.args[1] as any).cursor).toBe(7);
  });

  it("tail 模式：仅发送 tailLines 与 stripAnsi，忽略 cursor/until/timeout/maxBytes", async () => {
    const { client, calls } = fakeClient({ read: (_id, body) => body });
    const res = await callTool(client, "read_session", {
      id: "s1",
      tailLines: 50,
      stripAnsi: true,
      cursor: 99,
      silence: 10,
      pattern: "x",
      timeout: 5,
      maxBytes: 10,
    });
    expect(calls[0]?.args).toEqual(["s1", { tailLines: 50, stripAnsi: true }]);
    expect(JSON.parse(textOf(res))).toEqual({ tailLines: 50, stripAnsi: true });
    await callTool(client, "read_session", { id: "s1", tailLines: 1 });
    expect(calls[1]?.args[1]).toEqual({ tailLines: 1, stripAnsi: false });
    await callTool(client, "read_session", { id: "s1", tailLines: 5000 });
    expect(calls[2]?.args[1]).toEqual({ tailLines: 5000, stripAnsi: false });
  });

  it("非法 tailLines / 参数类型返回 BAD_REQUEST 且不调用客户端", async () => {
    for (const extra of [
      { tailLines: 0 },
      { tailLines: 5001 },
      { tailLines: 1.5 },
      { tailLines: "10" },
      { tailLines: -3 },
    ]) {
      const { client, calls } = fakeClient();
      const res = await callTool(client, "read_session", { id: "s1", ...extra });
      expectBadRequest(res, "tailLines");
      expect(calls).toEqual([]);
    }
    for (const extra of [
      { cursor: { bad: true } },
      { silence: "100" },
      { pattern: 1 },
      { timeout: "fast" },
      { maxBytes: -1 / 0 },
      { stripAnsi: "true" },
    ]) {
      const { client, calls } = fakeClient();
      const res = await callTool(client, "read_session", { id: "s1", ...extra });
      expectBadRequest(res);
      expect(calls).toEqual([]);
    }
  });
});

describe("MCP 工具：write_session / signal_session / close_session", () => {
  it("write_session 默认 body 无 waitFor", async () => {
    const { client, calls } = fakeClient();
    await callTool(client, "write_session", { id: "s1", data: "ls" });
    expect(calls[0]).toEqual({
      method: "write",
      args: ["s1", { data: "ls", mode: "line", timeoutMs: 10000 }],
    });
    expect("waitFor" in (calls[0]!.args[1] as object)).toBe(false);
  });

  it("write_session pattern 优先于 waitPrompt，pattern 为空时回退 waitPrompt", async () => {
    const { client, calls } = fakeClient();
    await callTool(client, "write_session", {
      id: "s1",
      data: "ls",
      mode: "raw",
      pattern: "ok",
      waitPrompt: true,
      timeoutMs: 5000,
    });
    expect(calls[0]?.args[1]).toEqual({ data: "ls", mode: "raw", timeoutMs: 5000, waitFor: { pattern: "ok" } });
    await callTool(client, "write_session", { id: "s1", data: "ls", pattern: "", waitPrompt: true });
    expect((calls[1]?.args[1] as any).waitFor).toEqual({ prompt: true });
    await callTool(client, "write_session", { id: "s1", data: "ls", pattern: "", waitPrompt: false });
    expect("waitFor" in (calls[2]!.args[1] as object)).toBe(false);
    await callTool(client, "write_session", { id: "s1", data: "ls", waitPrompt: true });
    expect((calls[3]?.args[1] as any).waitFor).toEqual({ prompt: true });
  });

  it("write_session stripEcho 透传，非布尔值被拒", async () => {
    const { client, calls } = fakeClient();
    await callTool(client, "write_session", { id: "s1", data: "ls", stripEcho: true });
    expect((calls[0]?.args[1] as any).stripEcho).toBe(true);
    await callTool(client, "write_session", { id: "s1", data: "ls", stripEcho: false });
    expect((calls[1]?.args[1] as any).stripEcho).toBe(false);
    const bad = await callTool(client, "write_session", { id: "s1", data: "ls", stripEcho: "yes" });
    expectBadRequest(bad);
  });

  it("write_session 支持 cursor、silence 等待与 stripAnsi，且 pattern > waitPrompt > silence", async () => {
    const { client, calls } = fakeClient();
    await callTool(client, "write_session", {
      id: "s1",
      data: "status",
      cursor: "12",
      silence: 300,
      stripAnsi: true,
    });
    expect(calls[0]?.args[1]).toEqual({
      data: "status",
      mode: "line",
      timeoutMs: 10000,
      waitFor: { silence: 300 },
      cursor: "12",
      stripAnsi: true,
    });
    await callTool(client, "write_session", { id: "s1", data: "x", cursor: 7, silence: 300, pattern: "ok" });
    expect((calls[1]?.args[1] as any).waitFor).toEqual({ pattern: "ok" });
    expect((calls[1]?.args[1] as any).cursor).toBe(7);
    await callTool(client, "write_session", { id: "s1", data: "x", silence: 300, waitPrompt: true });
    expect((calls[2]?.args[1] as any).waitFor).toEqual({ prompt: true });
    // silence=0 等同不等待，不发送 waitFor
    await callTool(client, "write_session", { id: "s1", data: "x", silence: 0, stripAnsi: false });
    expect("waitFor" in (calls[3]!.args[1] as object)).toBe(false);
    expect((calls[3]?.args[1] as any).stripAnsi).toBe(false);
  });

  it("write_session 参数校验", async () => {
    for (const args of [
      { id: "s1" },
      { id: "s1", data: 123 },
      { id: "s1", data: "x", mode: "typo" },
      { id: "s1", data: "x", waitPrompt: "yes" },
      { id: "s1", data: "x", pattern: 5 },
      { id: "s1", data: "x", timeoutMs: "1000" },
      { id: "s1", data: "x", stripEcho: 1 },
      { id: "s1", data: "x", silence: -1 },
      { id: "s1", data: "x", silence: "100" },
      { id: "s1", data: "x", stripAnsi: "yes" },
      { id: "s1", data: "x", cursor: { bad: true } },
      { id: "s1", data: "x", cursor: Number.NaN },
    ]) {
      const { client, calls } = fakeClient();
      const res = await callTool(client, "write_session", args as Record<string, unknown>);
      expectBadRequest(res);
      expect(calls).toEqual([]);
    }
  });

  it("signal_session 透传 kind 并校验枚举", async () => {
    const { client, calls } = fakeClient();
    await callTool(client, "signal_session", { id: "s1", kind: "break" });
    expect(calls[0]).toEqual({ method: "signal", args: ["s1", "break"] });
    for (const kind of [undefined, "kill", 1]) {
      const bad = fakeClient();
      const res = await callTool(bad.client, "signal_session", { id: "s1", kind } as Record<string, unknown>);
      expectBadRequest(res, "kind must be int or break");
      expect(bad.calls).toEqual([]);
    }
  });

  it("close_session 调 deleteSession", async () => {
    const { client, calls } = fakeClient({ deleteSession: () => ({ ok: true }) });
    const res = await callTool(client, "close_session", { id: "s1" });
    expect(calls[0]).toEqual({ method: "deleteSession", args: ["s1"] });
    expect(JSON.parse(textOf(res))).toEqual({ ok: true });
  });
});

describe("MCP 工具：wait_events", () => {
  it("默认只发送 timeoutMs=25000（不需要 id）", async () => {
    const { client, calls } = fakeClient();
    const res = await callTool(client, "wait_events", {});
    expect(res.isError).toBeUndefined();
    expect(calls[0]).toEqual({ method: "events", args: [{ timeoutMs: 25000 }] });
  });

  it("透传 since/kinds/sessionId/timeoutMs/limit，kinds 逗号连接", async () => {
    const { client, calls } = fakeClient({ events: (q) => q });
    const res = await callTool(client, "wait_events", {
      since: 5,
      kinds: ["session_created", "lease_released"],
      sessionId: "s1",
      timeoutMs: 1000,
      limit: 10,
    });
    expect(calls[0]?.args[0]).toEqual({
      since: 5,
      kinds: "session_created,lease_released",
      sessionId: "s1",
      timeoutMs: 1000,
      limit: 10,
    });
    expect(JSON.parse(textOf(res))).toEqual(calls[0]?.args[0]);
  });

  it("since=0、空 kinds、超过服务端上限的值仍透传由 REST 截断", async () => {
    const { client, calls } = fakeClient();
    await callTool(client, "wait_events", { since: 0, kinds: [], timeoutMs: 60000, limit: 999 });
    expect(calls[0]?.args[0]).toEqual({ since: 0, timeoutMs: 60000, limit: 999 });
  });

  it("非法 kinds 与非法数值返回 BAD_REQUEST 且不调用客户端", async () => {
    for (const args of [
      { kinds: ["nope"] },
      { kinds: ["session_created", "bad"] },
      { kinds: "session_created" },
      { kinds: [1] },
      { since: -1 },
      { since: 1.5 },
      { since: "3" },
      { timeoutMs: -1 },
      { timeoutMs: 1.5 },
      { timeoutMs: "100" },
      { limit: 0 },
      { limit: 2.5 },
      { sessionId: 12 },
    ]) {
      const { client, calls } = fakeClient();
      const res = await callTool(client, "wait_events", args as Record<string, unknown>);
      expectBadRequest(res);
      expect(calls).toEqual([]);
    }
  });
});

describe("MCP 工具：rename / reconnect / reconfigure", () => {
  it("rename_session trim 后仅 PATCH name", async () => {
    const { client, calls } = fakeClient({ patchSession: (_id, body) => body });
    const res = await callTool(client, "rename_session", { id: "s1", name: "  build  " });
    expect(calls[0]).toEqual({ method: "patchSession", args: ["s1", { name: "build" }] });
    expect(JSON.parse(textOf(res))).toEqual({ name: "build" });
    await callTool(client, "rename_session", { id: "s1", name: "a".repeat(64) });
    expect((calls[1]?.args[1] as any).name).toHaveLength(64);
  });

  it("rename_session 空白/超长/控制字符/缺失返回 BAD_REQUEST", async () => {
    for (const args of [
      { id: "s1" },
      { id: "s1", name: "" },
      { id: "s1", name: "   " },
      { id: "s1", name: "a".repeat(65) },
      { id: "s1", name: "bad\nname" },
      { id: "s1", name: "bad\u0000name" },
      { id: "s1", name: "bad\u007fname" },
      { id: "s1", name: 12 },
    ]) {
      const { client, calls } = fakeClient();
      const res = await callTool(client, "rename_session", args as Record<string, unknown>);
      expectBadRequest(res);
      expect(calls).toEqual([]);
    }
  });

  it("reconnect_session 调 reconnect(id)", async () => {
    const { client, calls } = fakeClient({ reconnect: () => ({ id: "s1", state: "running" }) });
    const res = await callTool(client, "reconnect_session", { id: "s1" });
    expect(calls[0]).toEqual({ method: "reconnect", args: ["s1"] });
    expect(JSON.parse(textOf(res))).toEqual({ id: "s1", state: "running" });
  });

  it("reconfigure_session 只发送给出的字段（不含 id/name）", async () => {
    const { client, calls } = fakeClient();
    await callTool(client, "reconfigure_session", {
      id: "s1",
      path: "COM4",
      baudRate: 9600,
      shell: "pwsh",
      cwd: "C:\\work",
      writerPolicy: "exclusive-lease",
    });
    expect(calls[0]).toEqual({
      method: "patchSession",
      args: ["s1", { path: "COM4", baudRate: 9600, shell: "pwsh", cwd: "C:\\work", writerPolicy: "exclusive-lease" }],
    });
    await callTool(client, "reconfigure_session", { id: "s1", writerPolicy: "shared" });
    expect(calls[1]?.args).toEqual(["s1", { writerPolicy: "shared" }]);
    await callTool(client, "reconfigure_session", { id: "s1", baudRate: 115200 });
    expect(calls[2]?.args).toEqual(["s1", { baudRate: 115200 }]);
    await callTool(client, "reconfigure_session", { id: "s1", path: "COM9" });
    expect(calls[3]?.args).toEqual(["s1", { path: "COM9" }]);
    await callTool(client, "reconfigure_session", {
      id: "s1",
      dataBits: 7,
      stopBits: 2,
      parity: "odd",
      rtscts: true,
      args: ["-NoLogo"],
    });
    expect(calls[4]?.args).toEqual([
      "s1",
      { dataBits: 7, stopBits: 2, parity: "odd", rtscts: true, args: ["-NoLogo"] },
    ]);
  });

  it("reconfigure_session 拒绝 name、空字段、非法枚举与范围", async () => {
    for (const args of [
      { id: "s1" },
      { id: "s1", name: "new" },
      { id: "s1", name: "new", cwd: "/tmp" },
      { id: "s1", path: "" },
      { id: "s1", path: "   " },
      { id: "s1", path: 3 },
      { id: "s1", baudRate: 0 },
      { id: "s1", baudRate: -9600 },
      { id: "s1", baudRate: 1.5 },
      { id: "s1", baudRate: "9600" },
      { id: "s1", dataBits: 9 },
      { id: "s1", stopBits: 3 },
      { id: "s1", parity: "bad" },
      { id: "s1", rtscts: "yes" },
      { id: "s1", args: "ls" },
      { id: "s1", args: ["ok", 2] },
      { id: "s1", shell: 1 },
      { id: "s1", cwd: 1 },
      { id: "s1", writerPolicy: "exclusive" },
      { id: "s1", writerPolicy: 1 },
    ]) {
      const { client, calls } = fakeClient();
      const res = await callTool(client, "reconfigure_session", args as Record<string, unknown>);
      expectBadRequest(res);
      expect(calls).toEqual([]);
    }
  });
});

describe("MCP 工具：read_log / lease_session", () => {
  it("read_log 默认发送 sinceSeq=1、limit=2000，grep 仅给出时发送", async () => {
    const { client, calls } = fakeClient();
    const res = await callTool(client, "read_log", { id: "s1" });
    expect(res.isError).toBeUndefined();
    expect(calls[0]).toEqual({ method: "log", args: ["s1", { sinceSeq: 1, limit: 2000 }] });
    await callTool(client, "read_log", { id: "s1", sinceSeq: 0, limit: 99999, grep: "ERROR" });
    expect(calls[1]).toEqual({ method: "log", args: ["s1", { sinceSeq: 0, limit: 99999, grep: "ERROR" }] });
  });

  it("read_log 校验整数范围与类型", async () => {
    for (const args of [
      { id: "s1", sinceSeq: -1 },
      { id: "s1", sinceSeq: 1.5 },
      { id: "s1", sinceSeq: "1" },
      { id: "s1", limit: 0 },
      { id: "s1", limit: -5 },
      { id: "s1", limit: 2.5 },
      { id: "s1", limit: "100" },
      { id: "s1", grep: 5 },
    ]) {
      const { client, calls } = fakeClient();
      const res = await callTool(client, "read_log", args as Record<string, unknown>);
      expectBadRequest(res);
      expect(calls).toEqual([]);
    }
  });

  it("lease_session 映射 status/claim/renew/release 及 force", async () => {
    const { client, calls } = fakeClient();
    await callTool(client, "lease_session", { id: "s1", action: "status" });
    await callTool(client, "lease_session", { id: "s1", action: "claim" });
    await callTool(client, "lease_session", { id: "s1", action: "claim", ttlMs: 30000 });
    await callTool(client, "lease_session", { id: "s1", action: "renew" });
    await callTool(client, "lease_session", { id: "s1", action: "renew", ttlMs: 5000 });
    await callTool(client, "lease_session", { id: "s1", action: "release" });
    await callTool(client, "lease_session", { id: "s1", action: "release", force: false });
    await callTool(client, "lease_session", { id: "s1", action: "release", force: true });
    await callTool(client, "lease_session", { id: "s1", action: "release", ttlMs: 5000 });
    expect(calls).toEqual([
      { method: "lease", args: ["s1", "status", {}] },
      { method: "lease", args: ["s1", "claim", {}] },
      { method: "lease", args: ["s1", "claim", { ttlMs: 30000 }] },
      { method: "lease", args: ["s1", "renew", {}] },
      { method: "lease", args: ["s1", "renew", { ttlMs: 5000 }] },
      { method: "lease", args: ["s1", "release", {}] },
      { method: "lease", args: ["s1", "release", {}] },
      { method: "lease", args: ["s1", "release", { force: true }] },
      { method: "lease", args: ["s1", "release", {}] },
    ]);
  });

  it("lease_session 校验 action、TWL 范围、force 规则", async () => {
    for (const args of [
      { id: "s1" },
      { id: "s1", action: "acquire" },
      { id: "s1", action: 1 },
      { id: "s1", action: "claim", ttlMs: 4999 },
      { id: "s1", action: "claim", ttlMs: 300001 },
      { id: "s1", action: "claim", ttlMs: 1.5 },
      { id: "s1", action: "claim", ttlMs: "30000" },
      { id: "s1", action: "renew", ttlMs: 0 },
      { id: "s1", action: "release", force: "true" },
      { id: "s1", action: "claim", force: true },
      { id: "s1", action: "renew", force: true },
      { id: "s1", action: "status", force: true },
    ]) {
      const { client, calls } = fakeClient();
      const res = await callTool(client, "lease_session", args as Record<string, unknown>);
      expectBadRequest(res);
      expect(calls).toEqual([]);
    }
  });
});

describe("MCP 工具：错误处理与 mcpTool 标记", () => {
  it("ApiError 转为 isError 文本并带错误码，不抛协议错误", async () => {
    const cases: [ApiError, string][] = [
      [new ApiError(423, "LEASE_HELD", "LEASE_HELD: held by agent:ag_1"), "ApiError: LEASE_HELD: held by agent:ag_1"],
      [new ApiError(400, "BAD_REQUEST", "plain detail"), "ApiError: BAD_REQUEST: plain detail"],
      [new ApiError(409, "SESSION_EXISTS", ""), "ApiError: SESSION_EXISTS"],
      [new ApiError(403, "SESSION_OUT_OF_SCOPE", "SESSION_OUT_OF_SCOPE: nope"), "ApiError: SESSION_OUT_OF_SCOPE: nope"],
    ];
    for (const [error, expected] of cases) {
      const { client } = fakeClient({
        write: () => {
          throw error;
        },
        whoami: () => {
          throw error;
        },
      });
      const res = await callTool(client, "whoami", {});
      expect(res.isError).toBe(true);
      expect(textOf(res)).toBe(expected);
    }
  });

  it("非 ApiError 异常与未知工具也返回 isError", async () => {
    const { client } = fakeClient({
      listPorts: () => {
        throw new TypeError("fetch failed");
      },
    });
    const res = await callTool(client, "list_ports", {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toBe("TypeError: fetch failed");
    const unknown = await callTool(client, "no_such_tool", {});
    expect(unknown.isError).toBe(true);
    expect(textOf(unknown)).toBe("unknown tool: no_such_tool");
  });

  it("通过 withTool 为本次工具调用标记 x-ttyhub-mcp-tool", async () => {
    const { client, raw } = fakeClient();
    const tags: string[] = [];
    raw.withTool = ((tool: string) => {
      tags.push(tool);
      return raw;
    }) as never;
    await callTool(client, "list_sessions", {});
    await callTool(client, "read_log", { id: "s1" });
    expect(tags).toEqual(["list_sessions", "read_log"]);
  });
});

describe("MCP 工具：get_usage 用法查询（本地、无副作用）", () => {
  it("不传参数返回全部 15 个工具的速查与主动查询入口，不访问 broker", async () => {
    const { client, calls } = fakeClient();
    const res = await callTool(client, "get_usage", {});
    expect(res.isError).toBeUndefined();
    const text = textOf(res);
    expect(text).toContain("# TTYHub MCP 参数使用说明");
    expect(text).toContain(`## 工具速查（${TOOLS.length} 个）`);
    expect(TOOLS.length).toBe(15);
    for (const tool of TOOLS) expect(text).toContain(`\`${tool.name}(`);
    for (const needle of ["get_usage", "tailLines", "exclusive-lease", "human-only", "wait_events", "read_log", "ttlMs", "next"]) {
      expect(text).toContain(needle);
    }
    expect(text).toContain('get_usage({"tool":"<工具名>"})');
    expect(text).toContain(USAGE_TOPICS.join(" / "));
    expect(text).toContain("没有默认会话");
    expect(calls).toEqual([]);
  });

  it("反映 stdio --session 默认会话；HTTP/未设置时提示显式 id", async () => {
    const { client, calls } = fakeClient();
    const withDefault = await callTool(client, "get_usage", {}, "sess-abc");
    expect(withDefault.isError).toBeUndefined();
    expect(textOf(withDefault)).toContain("stdio 默认会话 `sess-abc`");
    expect(textOf(withDefault)).toContain("显式 id 优先");
    const noDefault = await callTool(client, "get_usage", {});
    expect(textOf(noDefault)).toContain("没有默认会话");
    expect(textOf(noDefault)).not.toContain("stdio 默认会话");
    expect(calls).toEqual([]);
  });

  it("tool=<每个工具> 返回名称/描述/调用形式/完整参数与示例，且不调用 API", async () => {
    for (const tool of TOOLS) {
      const { client, calls } = fakeClient();
      const res = await callTool(client, "get_usage", { tool: tool.name }, "sess-x");
      expect(res.isError, tool.name).toBeUndefined();
      const text = textOf(res);
      expect(text, tool.name).toContain(`# ${tool.name} — `);
      expect(text, tool.name).toContain(tool.description);
      expect(text, tool.name).toContain(`调用形式：\`${tool.name}(`);
      expect(text, tool.name).toContain("示例：");
      expect(text, tool.name).toContain("注意事项：");
      expect(text, tool.name).toContain("stdio 默认会话 `sess-x`");
      expect(text, tool.name).not.toContain("undefined");
      const schema = tool.inputSchema as { required?: string[]; properties?: Record<string, unknown> };
      for (const param of Object.keys(schema.properties ?? {})) expect(text, `${tool.name}.${param}`).toContain(`\`${param}\`（`);
      for (const req of schema.required ?? []) expect(text, `${tool.name}.${req} required`).toMatch(new RegExp(`\`${req}\`（必填，`));
      expect(calls, tool.name).toEqual([]);
    }
  });

  it("具体工具说明包含关键默认值、范围与示例", async () => {
    const { client } = fakeClient();
    const read = textOf(await callTool(client, "get_usage", { tool: "read_session" }));
    expect(read).toContain("tailLines");
    expect(read).toContain("1–5000");
    expect(read).toContain("默认 0");
    expect(read).toContain("默认 800");
    expect(read).toContain("默认 25000");
    expect(read).toContain("256KiB");
    expect(read).toContain('"tailLines":40');
    const write = textOf(await callTool(client, "get_usage", { tool: "write_session" }));
    expect(write).toContain("默认 10000");
    expect(write).toContain("line（默认）");
    expect(write).toContain("pattern 优先");
    expect(write).toContain("writerPolicy");
    expect(write).toContain("silence");
    expect(write).toContain("stripAnsi");
    expect(write).toContain("cursor");
    const lease = textOf(await callTool(client, "get_usage", { tool: "lease_session" }));
    expect(lease).toContain("5000–300000");
    expect(lease).toContain("LEASE_HELD");
    expect(lease).toContain("LEASE_NOT_HELD");
    expect(lease).toContain("force:true");
    const events = textOf(await callTool(client, "get_usage", { tool: "wait_events" }));
    expect(events).toContain("session_created");
    expect(events).toContain("lease_released");
    expect(events).toContain("30000");
    const create = textOf(await callTool(client, "get_usage", { tool: "create_session" }));
    expect(create).toContain("115200");
    expect(create).toContain("tmp_cli");
    expect(create).toContain("默认 120");
    expect(create).toContain("默认 30");
    expect(create).toContain("dataBits");
    expect(create).toContain("writerPolicy");
    expect(create).toContain("encoding");
    const who = textOf(await callTool(client, "get_usage", { tool: "whoami" }));
    expect(who).toContain("无参数");
  });

  it("topic=<每个主题> 返回对应主题说明且不调用 API", async () => {
    for (const topic of USAGE_TOPICS) {
      const { client, calls } = fakeClient();
      const res = await callTool(client, "get_usage", { topic });
      expect(res.isError, topic).toBeUndefined();
      const text = textOf(res);
      expect(text, topic).toContain(`（${topic}）`);
      expect(text, topic).toContain("当前调用环境");
      expect(text, topic).toContain("get_usage");
      expect(text, topic).not.toContain("undefined");
      expect(calls, topic).toEqual([]);
    }
    const { client } = fakeClient();
    const quick = textOf(await callTool(client, "get_usage", { topic: "quickstart" }));
    for (const needle of ["whoami", "tailLines", "claim", "release", "get_usage"]) expect(quick).toContain(needle);
    const reading = textOf(await callTool(client, "get_usage", { topic: "reading" }));
    for (const needle of ["tailLines", "cursor", "read_log", "more:true", "grep"]) expect(reading).toContain(needle);
    const writing = textOf(await callTool(client, "get_usage", { topic: "writing" }));
    for (const needle of ["WRITER_POLICY_DENIED", "LEASE_REQUIRED", "LEASE_HELD", "1000ms", "force:true"]) expect(writing).toContain(needle);
    const lease = textOf(await callTool(client, "get_usage", { topic: "lease" }));
    for (const needle of ["LEASE_HELD", "LEASE_NOT_HELD", "release", "force:true", "30000"]) expect(lease).toContain(needle);
    const events = textOf(await callTool(client, "get_usage", { topic: "events" }));
    for (const kind of ["session_created", "session_closed", "session_state", "session_renamed", "session_reconfigured", "lease_claimed", "lease_released"]) {
      expect(events).toContain(kind);
    }
    expect(events).toContain("dropped");
    const access = textOf(await callTool(client, "get_usage", { topic: "access" }));
    for (const needle of ["owned", "selected", "all", "maxSessions", "SESSION_OUT_OF_SCOPE", "whoami"]) expect(access).toContain(needle);
    const errors = textOf(await callTool(client, "get_usage", { topic: "errors" }));
    for (const code of ["LEASE_REQUIRED", "LEASE_HELD", "LEASE_NOT_HELD", "WRITER_POLICY_DENIED", "SESSION_OUT_OF_SCOPE", "AGENT_LIMIT_REACHED", "BAD_REQUEST", "timedOut:true"]) {
      expect(errors).toContain(code);
    }
  });

  it("非法查询返回 BAD_REQUEST 并列出可选项，且不调用 API", async () => {
    const cases: Record<string, unknown>[] = [
      { tool: "no_such_tool" },
      { tool: "" },
      { topic: "no_such_topic" },
      { topic: "" },
      { tool: "whoami", topic: "lease" },
      { tool: 123 },
      { topic: 5 },
      { tool: null },
      { topic: true },
    ];
    for (const args of cases) {
      const { client, calls } = fakeClient();
      const res = await callTool(client, "get_usage", args);
      expectBadRequest(res);
      expect(calls).toEqual([]);
    }
    const { client } = fakeClient();
    const unknown = await callTool(client, "get_usage", { tool: "no_such_tool" });
    expect(textOf(unknown)).toContain("available tools:");
    expect(textOf(unknown)).toContain(TOOLS.map((t) => t.name).join(", "));
    const badTopic = await callTool(client, "get_usage", { topic: "nope" });
    expect(textOf(badTopic)).toContain("available topics:");
    expect(textOf(badTopic)).toContain(USAGE_TOPICS.join(", "));
    const both = await callTool(client, "get_usage", { tool: "whoami", topic: "lease" });
    expect(textOf(both)).toContain("tool and topic cannot both be provided");
  });
});
