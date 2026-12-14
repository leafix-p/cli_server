export interface ClientOptions {
  baseUrl: string;
  token: string;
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

export class ApiClient {
  constructor(private readonly opts: ClientOptions) {}

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await fetch(`${this.opts.baseUrl}/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.opts.token}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (!res.ok) {
      throw new ApiError(res.status, json?.code ?? "HTTP_ERROR", json?.message ?? text);
    }
    return json;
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

  createSession(body: Record<string, unknown>, opts: { reuse?: boolean } = {}): Promise<any> {
    return this.call("POST", `/sessions${opts.reuse ? "?reuse=true" : ""}`, body);
  }

  deleteSession(id: string): Promise<any> {
    return this.call("DELETE", `/sessions/${id}`);
  }

  read(id: string, body: Record<string, unknown>): Promise<any> {
    return this.call("POST", `/sessions/${id}/read`, body);
  }

  write(id: string, body: Record<string, unknown>): Promise<any> {
    return this.call("POST", `/sessions/${id}/write`, body);
  }

  signal(id: string, kind: string): Promise<any> {
    return this.call("POST", `/sessions/${id}/signal`, { kind });
  }

  log(id: string, query: Record<string, string>): Promise<any> {
    const qs = new URLSearchParams(query).toString();
    return this.call("GET", `/sessions/${id}/log?${qs}`);
  }

  wsUrl(id: string): string {
    return `${this.opts.baseUrl.replace(/^http/, "ws")}/ws/sessions/${id}?token=${encodeURIComponent(this.opts.token)}`;
  }
}
