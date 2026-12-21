import { ApiClient, ApiError } from "../cli/client";

export interface RestInvokeInput {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  token: string;
  body?: unknown;
  mcpTool?: string;
  signal?: AbortSignal;
}

export interface RestInvokeResult {
  statusCode: number;
  body: string;
  json(): any;
}

export type RestInvoker = (input: RestInvokeInput) => Promise<RestInvokeResult>;

/**
 * 进程内 ApiClient：与网络 ApiClient 同形，但每个 REST 调用经 invokeRest 走
 * 同一个 Fastify 实例的 /api/v1 路由（内部 inject），沿用调用者 token 与全部校验/审计。
 */
class LocalApiClient extends ApiClient {
  constructor(
    private readonly invoke: RestInvoker,
    private readonly localToken: string,
    private readonly localTool?: string,
    private readonly abortSignal?: AbortSignal,
  ) {
    super({ baseUrl: "", token: localToken, mcpTool: localTool });
  }

  protected override async send(method: string, path: string, body?: unknown, mcpTool?: string): Promise<any> {
    const tool = mcpTool ?? this.localTool;
    const input: RestInvokeInput = {
      method: method as RestInvokeInput["method"],
      path,
      token: this.localToken,
    };
    if (body !== undefined) input.body = body;
    if (tool) input.mcpTool = tool;
    if (this.abortSignal) {
      this.abortSignal.throwIfAborted();
      input.signal = this.abortSignal;
    }
    const res = await this.invoke(input);
    const raw = res.body ?? "";
    let json: any = null;
    if (raw) {
      try {
        json = res.json();
      } catch {
        json = null;
      }
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new ApiError(res.statusCode, json?.code ?? "HTTP_ERROR", json?.message ?? raw);
    }
    return json;
  }

  override withTool(tool: string): ApiClient {
    return new LocalApiClient(this.invoke, this.localToken, tool, this.abortSignal);
  }
}

export function createLocalApiClient(
  invoke: RestInvoker,
  token: string,
  mcpTool?: string,
  signal?: AbortSignal,
): ApiClient {
  return new LocalApiClient(invoke, token, mcpTool, signal);
}
