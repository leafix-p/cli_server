export interface ClientOptions {
  baseUrl: string;
  token: string;
  /** 仅 MCP 工具层使用：附加 x-ttyhub-mcp-tool 头，供服务端审计补记 mcp.tool_call。 */
  mcpTool?: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function sessionPath(id: string): string {
  return encodeURIComponent(id);
}

function queryString(query: Record<string, string | number | boolean | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export class ApiClient {
  constructor(protected readonly opts: ClientOptions) {}

  /** 低层 HTTP 调用；LocalApiClient 覆写此方法以走进程内 inject。 */
  protected async send(method: string, path: string, body?: unknown, mcpTool?: string): Promise<any> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.opts.token}`,
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (mcpTool) headers["x-ttyhub-mcp-tool"] = mcpTool;
    const res = await fetch(`${this.opts.baseUrl}/api/v1${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (!res.ok) {
      throw new ApiError(res.status, json?.code ?? "HTTP_ERROR", json?.message ?? text);
    }
    return json;
  }

  private call(method: string, path: string, body?: unknown): Promise<any> {
    return this.send(method, path, body, this.opts.mcpTool);
  }

  /** 返回一个给所有请求附加 x-ttyhub-mcp-tool 头的客户端视图（不修改当前实例）。 */
  withTool(tool: string): ApiClient {
    return new ApiClient({ ...this.opts, mcpTool: tool });
  }

  health(): Promise<any> {
    return fetch(`${this.opts.baseUrl}/api/v1/health`).then((r) => r.json());
  }

  listSessions(): Promise<{ sessions: any[] }> {
    return this.call("GET", "/sessions");
  }

  listPorts(): Promise<{ ports: any[] }> {
    return this.call("GET", "/ports");
  }

  getSession(id: string): Promise<any> {
    return this.call("GET", `/sessions/${sessionPath(id)}`);
  }

  createSession(body: Record<string, unknown>, opts: { reuse?: boolean } = {}): Promise<any> {
    return this.call("POST", `/sessions${opts.reuse ? "?reuse=true" : ""}`, body);
  }

  patchSession(id: string, body: Record<string, unknown>): Promise<any> {
    return this.call("PATCH", `/sessions/${sessionPath(id)}`, body);
  }

  deleteSession(id: string): Promise<any> {
    return this.call("DELETE", `/sessions/${sessionPath(id)}`);
  }

  reconnect(id: string): Promise<any> {
    return this.call("POST", `/sessions/${sessionPath(id)}/reconnect`);
  }

  read(id: string, body: Record<string, unknown>): Promise<any> {
    return this.call("POST", `/sessions/${sessionPath(id)}/read`, body);
  }

  write(id: string, body: Record<string, unknown>): Promise<any> {
    return this.call("POST", `/sessions/${sessionPath(id)}/write`, body);
  }

  signal(id: string, kind: string): Promise<any> {
    return this.call("POST", `/sessions/${sessionPath(id)}/signal`, { kind });
  }

  log(id: string, query: Record<string, string | number | undefined>): Promise<any> {
    const qs = queryString(query);
    return this.call("GET", `/sessions/${sessionPath(id)}/log${qs}`);
  }

  events(query: Record<string, string | number | undefined> = {}): Promise<any> {
    return this.call("GET", `/events${queryString(query)}`);
  }

  lease(id: string, action: "status" | "claim" | "renew" | "release" | string, body: Record<string, unknown> = {}): Promise<any> {
    const base = `/sessions/${sessionPath(id)}/lease`;
    if (action === "status") return this.call("GET", base);
    return this.call("POST", `${base}/${encodeURIComponent(action)}`, body);
  }

  whoami(): Promise<any> {
    return this.call("GET", "/whoami");
  }

  wsUrl(id: string): string {
    return `${this.opts.baseUrl.replace(/^http/, "ws")}/ws/sessions/${id}?token=${encodeURIComponent(this.opts.token)}`;
  }
}
