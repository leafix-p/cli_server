import { describe, it, expect } from "vitest";
import { callTool, TOOLS } from "../src/mcp/server";
import type { ApiClient } from "../src/cli/client";

function fakeClient(): { client: ApiClient; calls: { method: string; args: unknown[] }[] } {
  const calls: { method: string; args: unknown[] }[] = [];
  const record =
    (method: string) =>
    async (...args: unknown[]) => {
      calls.push({ method, args });
      return { method, args };
    };
  const client = {
    createSession: record("createSession"),
    listPorts: record("listPorts"),
    listSessions: record("listSessions"),
    read: record("read"),
    write: record("write"),
    signal: record("signal"),
    deleteSession: record("deleteSession"),
  } as unknown as ApiClient;
  return { client, calls };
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
});

describe("MCP 工具声明", () => {
  it("id 不再强制，说明里提到默认会话", () => {
    for (const name of ["read_session", "write_session", "signal_session", "close_session"]) {
      const tool = TOOLS.find((t) => t.name === name)!;
      expect((tool.inputSchema as { required?: string[] }).required ?? []).not.toContain("id");
      expect(tool.description).toContain("--session");
    }
  });
});
