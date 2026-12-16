import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { NetworkInterfaceInfo } from "node:os";
import type { AppConfig } from "../../config";
import { AppError } from "../../core/errors";
import type { Auth } from "../auth";
import { resolveLanUrl } from "../network";
import {
  DEFAULT_TOKEN_ENV_VAR,
  TEMPLATE_FORMATS,
  TEMPLATE_LOCATIONS,
  TEMPLATE_TARGETS,
  TEMPLATE_TOKEN_PLACEHOLDER,
  TEMPLATE_TRANSPORTS,
  renderClientTemplates,
  type TemplateRenderInput,
  type TemplateTransport,
} from "../../mcp/templates";

export interface TemplateRouteCtx {
  auth: Auth;
  config: AppConfig;
  /** 局域网地址探测用的网卡快照；测试可注入，省略用 os.networkInterfaces()。 */
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
}

const ALLOWED_BODY_KEYS = new Set([
  "target",
  "transport",
  "url",
  "command",
  "entry",
  "cwd",
  "serverName",
  "sessionId",
  "includeToken",
  "token",
  "tokenEnvVar",
]);

export function registerTemplateRoutes(app: FastifyInstance, ctx: TemplateRouteCtx): void {
  const { auth, config } = ctx;

  // 能力目录：不含任何密钥，任何有效身份（含 viewer / AgentConnection）可读；不写审计。
  app.get("/mcp/templates", async (req: FastifyRequest, reply: FastifyReply) => {
    auth.requireRead(req);
    reply.header("cache-control", "no-store");
    // 模板目录同时返回当前服务的局域网可达地址：浏览器经 localhost 打开时，
    // 前端可据此把“局域网 / 自定义地址留空”自动解析为当前设备的局域网 IP。
    const port = req.socket?.localPort || config.port;
    const lan = resolveLanUrl({
      bind: config.bind,
      port,
      interfaces: ctx.interfaces,
    });
    return {
      targets: TEMPLATE_TARGETS.map((target) => ({
        target,
        transports: [...TEMPLATE_TRANSPORTS[target]],
        format: TEMPLATE_FORMATS[target],
        location: TEMPLATE_LOCATIONS[target],
      })),
      tokenPlaceholder: TEMPLATE_TOKEN_PLACEHOLDER,
      tokenEnvVar: DEFAULT_TOKEN_ENV_VAR,
      network: { bind: config.bind, port, lan },
    };
  });

  // 渲染模板：默认返回占位版本；仅实时 operator 可请求真实 token 版本。
  // 请求/响应都不写审计与普通日志，响应禁止缓存，错误信息不回显 token。
  app.post("/mcp/templates", async (req: FastifyRequest, reply: FastifyReply) => {
    const identity = auth.requireRead(req);
    const raw = req.body;
    if (raw !== undefined && raw !== null && (typeof raw !== "object" || Array.isArray(raw))) {
      throw new AppError("BAD_REQUEST", "request body must be a JSON object");
    }
    const body = (raw ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(body)) {
      if (!ALLOWED_BODY_KEYS.has(key)) throw new AppError("BAD_REQUEST", `unknown field: ${key}`);
    }
    if (body.includeToken !== undefined && typeof body.includeToken !== "boolean") {
      throw new AppError("BAD_REQUEST", "includeToken must be a boolean");
    }
    if (body.includeToken === true && identity.role !== "operator") {
      throw new AppError("FORBIDDEN", "operator role required to render templates with a real token");
    }
    if (body.token !== undefined && typeof body.token !== "string") {
      throw new AppError("BAD_REQUEST", "token must be a string");
    }

    const host = req.headers.host;
    const defaultUrl = host ? `${req.protocol}://${host}` : `http://127.0.0.1:${config.port}`;
    const input = {
      target: body.target,
      transport: body.transport,
      url: body.url !== undefined ? body.url : defaultUrl,
      command: body.command !== undefined ? body.command : process.execPath,
      entry: body.entry !== undefined ? body.entry : (process.argv[1] ?? "dist/index.js"),
      cwd: body.cwd !== undefined ? body.cwd : process.cwd(),
      serverName: body.serverName,
      sessionId: body.sessionId,
      includeToken: body.includeToken,
      token: body.token,
      tokenEnvVar: body.tokenEnvVar,
    } as TemplateRenderInput & { transport?: TemplateTransport };

    const templates = renderClientTemplates(input);
    reply.header("cache-control", "no-store");
    return { templates };
  });
}
