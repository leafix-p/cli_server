import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError } from "../src/cli/client";
import { createLocalApiClient, type RestInvokeInput, type RestInvoker } from "../src/mcp/local-api";
import { callTool } from "../src/mcp/tools";

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function stubFetch(status = 200, payload: unknown = { ok: true }): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: String(init?.method ?? "GET"),
        headers: { ...(init?.headers as Record<string, string> | undefined) },
        body: init?.body === undefined ? undefined : String(init.body),
      });
      const text = typeof payload === "string" ? payload : JSON.stringify(payload);
      return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => text,
      } as Response;
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ApiClient：MCP 工具标记与新增 REST 方法", () => {
  it("withTool 为请求追加 x-ttyhub-mcp-tool 且不修改原实例；不带 withTool 的普通 REST 调用不带该头", async () => {
    const calls = stubFetch();
    const base = new ApiClient({ baseUrl: "http://broker:8848", token: "tok" });
    await base.listSessions();
    expect(calls[0]).toMatchObject({ url: "http://broker:8848/api/v1/sessions", method: "GET" });
    expect(calls[0]!.headers.authorization).toBe("Bearer tok");
    expect(calls[0]!.headers["x-ttyhub-mcp-tool"]).toBeUndefined();

    const tagged = base.withTool("list_sessions");
    await tagged.listSessions();
    await base.listPorts();
    expect(calls[1]!.headers["x-ttyhub-mcp-tool"]).toBe("list_sessions");
    expect(calls[2]!.url).toContain("/ports");
    expect(calls[2]!.headers["x-ttyhub-mcp-tool"]).toBeUndefined();
  });

  it("callTool 通过 withTool 自动给每次工具调用打头", async () => {
    const calls = stubFetch(200, { actor: "agent:ag_1" });
    const base = new ApiClient({ baseUrl: "http://broker:8848", token: "tok" });
    const res = await callTool(base, "whoami", {});
    expect(res.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://broker:8848/api/v1/whoami");
    expect(calls[0]!.headers["x-ttyhub-mcp-tool"]).toBe("whoami");
  });

  it("新方法映射到正确的方法/路径/请求体/查询参数编码", async () => {
    const calls = stubFetch(200, { ok: true });
    const api = new ApiClient({ baseUrl: "http://broker:8848", token: "tok" }).withTool("x");

    await api.getSession("s1");
    await api.patchSession("s1", { name: "renamed" });
    await api.reconnect("s1");
    await api.lease("s1", "status", { ignored: true });
    await api.lease("s1", "claim", { ttlMs: 5000 });
    await api.lease("s1", "renew", {});
    await api.lease("s1", "release", { force: true });
    await api.whoami();
    await api.log("s1", { sinceSeq: 1, limit: 2000, grep: "Error & [x] 中文" });
    await api.events({ since: 5, kinds: "session_created,lease_released", timeoutMs: 25000, limit: 10, ignored: undefined });
    await api.events();

    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["GET", "http://broker:8848/api/v1/sessions/s1"],
      ["PATCH", "http://broker:8848/api/v1/sessions/s1"],
      ["POST", "http://broker:8848/api/v1/sessions/s1/reconnect"],
      ["GET", "http://broker:8848/api/v1/sessions/s1/lease"],
      ["POST", "http://broker:8848/api/v1/sessions/s1/lease/claim"],
      ["POST", "http://broker:8848/api/v1/sessions/s1/lease/renew"],
      ["POST", "http://broker:8848/api/v1/sessions/s1/lease/release"],
      ["GET", "http://broker:8848/api/v1/whoami"],
      ["GET", `http://broker:8848/api/v1/sessions/s1/log?${new URLSearchParams({ sinceSeq: "1", limit: "2000", grep: "Error & [x] 中文" }).toString()}`],
      ["GET", `http://broker:8848/api/v1/events?${new URLSearchParams({ since: "5", kinds: "session_created,lease_released", timeoutMs: "25000", limit: "10" }).toString()}`],
      ["GET", "http://broker:8848/api/v1/events"],
    ]);
    const grepped = new URL(calls[8]!.url).searchParams;
    expect(grepped.get("grep")).toBe("Error & [x] 中文");
    const evQ = new URL(calls[9]!.url).searchParams;
    expect(evQ.get("kinds")).toBe("session_created,lease_released");
    expect(evQ.has("ignored")).toBe(false);

    // body 与 content-type
    expect(calls[0]!.body).toBeUndefined();
    expect(calls[0]!.headers["content-type"]).toBeUndefined();
    expect(calls[1]!.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(calls[1]!.body!)).toEqual({ name: "renamed" });
    expect(calls[2]!.body).toBeUndefined();
    expect(calls[3]!.body).toBeUndefined();
    expect(JSON.parse(calls[4]!.body!)).toEqual({ ttlMs: 5000 });
    expect(JSON.parse(calls[5]!.body!)).toEqual({});
    expect(JSON.parse(calls[6]!.body!)).toEqual({ force: true });
    expect(calls.every((c) => c.headers["x-ttyhub-mcp-tool"] === "x")).toBe(true);
  });

  it("非 2xx 响应抛出 ApiError（带 status/code/message），空体成功返回 null", async () => {
    stubFetch(423, { code: "LEASE_HELD", message: "LEASE_HELD: held by agent:ag_1" });
    const api = new ApiClient({ baseUrl: "http://broker:8848", token: "tok" });
    await expect(api.lease("s1", "claim", {})).rejects.toMatchObject({
      name: "ApiError",
      status: 423,
      code: "LEASE_HELD",
      message: "LEASE_HELD: held by agent:ag_1",
    });
    const err = await api.whoami().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);

    stubFetch(502, "<html>bad gateway</html>");
    const rawErr = await api.whoami().catch((e) => e);
    expect(rawErr).toMatchObject({ status: 502, code: "HTTP_ERROR", message: "<html>bad gateway</html>" });

    stubFetch(204, "");
    await expect(api.deleteSession("s1")).resolves.toBeNull();
  });
});

function makeInvoker(
  responses: Array<{ statusCode: number; body?: string }> = [],
): { invoke: RestInvoker; calls: RestInvokeInput[] } {
  const calls: RestInvokeInput[] = [];
  let i = 0;
  const invoke: RestInvoker = async (input) => {
    calls.push(input);
    const next = responses[i++] ?? { statusCode: 200, body: JSON.stringify({ ok: true }) };
    const body = next.body ?? "";
    return {
      statusCode: next.statusCode,
      body,
      json() {
        return body ? JSON.parse(body) : null;
      },
    };
  };
  return { invoke, calls };
}

describe("createLocalApiClient（内嵌 REST 客户端）", () => {
  it("与网络 ApiClient 同形：正确传递 method/path/token/body/mcpTool", async () => {
    const { invoke, calls } = makeInvoker();
    const base = createLocalApiClient(invoke, "raw-token");
    await base.listSessions();
    await base.patchSession("s1", { name: "n" });
    await base.events({ since: 3, kinds: "session_closed" });
    await base.lease("s1", "status", {});
    await base.log("s1", { sinceSeq: 1, limit: 20, grep: "x" });
    expect(calls).toEqual([
      { method: "GET", path: "/sessions", token: "raw-token" },
      { method: "PATCH", path: "/sessions/s1", token: "raw-token", body: { name: "n" } },
      { method: "GET", path: "/events?since=3&kinds=session_closed", token: "raw-token" },
      { method: "GET", path: "/sessions/s1/lease", token: "raw-token" },
      { method: "GET", path: "/sessions/s1/log?sinceSeq=1&limit=20&grep=x", token: "raw-token" },
    ]);
    expect("mcpTool" in calls[0]!).toBe(false);
  });

  it("构造参数 mcpTool 与 withTool 都会附加 mcpTool；withTool 返回新视图不改原实例", async () => {
    const { invoke, calls } = makeInvoker();
    const named = createLocalApiClient(invoke, "tok", "list_sessions");
    await named.listSessions();
    expect(calls[0]!.mcpTool).toBe("list_sessions");

    const plain = createLocalApiClient(invoke, "tok");
    const tagged = plain.withTool("rename_session");
    await tagged.patchSession("s1", { name: "n" });
    await plain.whoami();
    expect(calls[1]).toMatchObject({ method: "PATCH", path: "/sessions/s1", mcpTool: "rename_session" });
    expect(calls[2]!.mcpTool).toBeUndefined();
    expect(calls[1]!.token).toBe("tok");
  });

  it("callTool 经本地客户端执行：REST 成功原样返回，错误转 ApiError isError 文本", async () => {
    const { invoke, calls } = makeInvoker([
      { statusCode: 200, body: JSON.stringify({ chunks: [], cursor: 3, tail: { lines: 3 } }) },
      { statusCode: 403, body: JSON.stringify({ code: "SESSION_OUT_OF_SCOPE", message: "SESSION_OUT_OF_SCOPE: nope" }) },
      { statusCode: 409, body: JSON.stringify({ code: "LEASE_NOT_HELD", message: "LEASE_NOT_HELD" }) },
      { statusCode: 500, body: "not json" },
    ]);
    const local = createLocalApiClient(invoke, "agent-token");

    const ok = await callTool(local, "read_session", { id: "s1", tailLines: 3 });
    expect(ok.isError).toBeUndefined();
    expect(JSON.parse(ok.content[0]!.text)).toEqual({ chunks: [], cursor: 3, tail: { lines: 3 } });
    expect(calls[0]).toEqual({
      method: "POST",
      path: "/sessions/s1/read",
      token: "agent-token",
      body: { tailLines: 3, stripAnsi: false },
      mcpTool: "read_session",
    });

    const denied = await callTool(local, "write_session", { id: "s1", data: "ls" });
    expect(denied.isError).toBe(true);
    expect(denied.content[0]!.text).toBe("ApiError: SESSION_OUT_OF_SCOPE: nope");
    expect(calls[1]).toEqual({
      method: "POST",
      path: "/sessions/s1/write",
      token: "agent-token",
      body: { data: "ls", mode: "line", timeoutMs: 10000 },
      mcpTool: "write_session",
    });

    const missing = await callTool(local, "lease_session", { id: "s1", action: "renew" });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]!.text).toBe("ApiError: LEASE_NOT_HELD");

    const internal = await callTool(local, "whoami", {});
    expect(internal.isError).toBe(true);
    expect(internal.content[0]!.text).toBe("ApiError: HTTP_ERROR: not json");
  });

  it("本地客户端也支持 withTool 链式更改工具名；空体成功返回 null", async () => {
    const { invoke, calls } = makeInvoker([{ statusCode: 200, body: JSON.stringify({ ok: true }) }, { statusCode: 204, body: "" }]);
    const local = createLocalApiClient(invoke, "tok", "list_ports");
    await local.withTool("create_session").createSession({ kind: "shell" }, { reuse: true });
    await expect(local.deleteSession("s1")).resolves.toBeNull();
    expect(calls[0]).toEqual({
      method: "POST",
      path: "/sessions?reuse=true",
      token: "tok",
      body: { kind: "shell" },
      mcpTool: "create_session",
    });
    expect(calls[1]).toMatchObject({ method: "DELETE", path: "/sessions/s1", mcpTool: "list_ports" });
  });
});
