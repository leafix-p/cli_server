import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig, Role } from "../../config";
import { AppError } from "../../core/errors";
import type { SessionRegistry } from "../../core/registry";
import type { Session } from "../../core/session";
import type { Auth } from "../auth";
import type { ReconfigureRequest, SessionService } from "../service";
import { newToken } from "../../config";
import { listShells } from "../../core/shells";

export interface SessionRouteCtx {
  auth: Auth;
  registry: SessionRegistry;
  sessions: SessionService;
  config: AppConfig;
}

export function view(session: Session) {
  return {
    id: session.id,
    kind: session.kind,
    name: session.name ?? null,
    state: session.state,
    head: session.head,
    next: session.next,
    createdBy: session.createdBy,
    params: session.params,
  };
}

/** MCP 配置里给人看的会话名：串口 COM3 @115200 · 板子 1 */
function mcpLabel(session: Session): string {
  const params = session.params as { path?: string; baudRate?: number; shell?: string };
  const tail = session.name ? ` · ${session.name}` : "";
  if (session.kind === "serial") {
    return `串口 ${params.path ?? "?"}${params.baudRate ? ` @${params.baudRate}` : ""}${tail}`;
  }
  return `终端 ${params.shell ?? session.id}${tail}`;
}

function deviceKeyOf(body: { kind?: string; path?: string; match?: unknown }): string | undefined {
  if (body.kind !== "serial") return undefined;
  if (body.path) return `serial:${body.path}`;
  if (body.match) return `serial:match:${JSON.stringify(body.match)}`;
  return undefined;
}

export function registerSessionRoutes(app: FastifyInstance, ctx: SessionRouteCtx): void {
  const { auth, registry, sessions, config } = ctx;

  app.post("/login", async (req, reply) => {
    const body = (req.body ?? {}) as { token?: string; remember?: unknown };
    const role: Role | null = body.token ? auth.roleOf(body.token) : null;
    if (!role || !body.token) throw new AppError("UNAUTHORIZED", "invalid token");
    const csrf = newToken();
    // 勾了「记住 token」：会话 cookie 一并延到 30 天，重开浏览器也不用再登
    const base = { sameSite: "strict" as const, path: "/" };
    const age = body.remember === true ? { maxAge: 30 * 24 * 60 * 60 } : {};
    reply.setCookie("ttyhub_session", body.token, { ...base, httpOnly: true, ...age });
    reply.setCookie("ttyhub_csrf", csrf, { ...base, httpOnly: false, ...age });
    return { role, csrfToken: csrf };
  });

  app.get("/sessions", async (req: FastifyRequest) => {
    auth.requireRead(req);
    return { sessions: registry.list().map(view) };
  });

  app.get("/shells", async (req: FastifyRequest) => {
    auth.requireRead(req);
    return { shells: listShells() };
  });

  app.post("/sessions", async (req: FastifyRequest, reply: FastifyReply) => {
    const id = auth.requireWrite(req);
    auth.assertCsrf(req, reply);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const kind = body.kind;
    if (kind !== "serial" && kind !== "shell") {
      throw new AppError("BAD_REQUEST", "kind must be serial or shell");
    }
    const deviceKey = deviceKeyOf(body as { kind: string; path?: string; match?: unknown });
    const reuse = (req.query as Record<string, string>)?.reuse === "true";
    if (reuse && deviceKey) {
      const existing = registry.findByDevice(deviceKey);
      if (existing) return reply.code(200).send(view(existing));
    }
    const session = await sessions.create({
      kind,
      name: body.name as string | undefined,
      params: body,
      createdBy: id.role === "agent" ? "agent" : "operator",
      deviceKey,
    });
    return reply.code(201).send(view(session));
  });

  app.get("/sessions/:id", async (req: FastifyRequest) => {
    auth.requireRead(req);
    const { id } = req.params as { id: string };
    const session = registry.get(id);
    if (!session) throw new AppError("SESSION_NOT_FOUND", id);
    return view(session);
  });

  /**
   * 会话连上后自动给出的 MCP 连接信息：把这个会话塞进任意 MCP 客户端即可，
   * --session 让 read/write 省略 id 时直接作用于它。token 用调用者自己的角色。
   */
  app.get("/sessions/:id/mcp", async (req: FastifyRequest) => {
    const identity = auth.requireRead(req);
    const { id } = req.params as { id: string };
    const session = registry.get(id);
    if (!session) throw new AppError("SESSION_NOT_FOUND", id);

    const url = `${req.protocol}://${req.headers.host ?? `127.0.0.1:${config.port}`}`;
    const entry = process.argv[1] ?? "ttyhub";
    const args = [
      entry,
      "mcp",
      "--url",
      url,
      "--session",
      session.id,
      "--token",
      config.tokens[identity.role],
    ];
    const serverName = `ttyhub-${session.id}`;
    return {
      session: view(session),
      label: mcpLabel(session),
      role: identity.role,
      url,
      command: process.execPath,
      args,
      config: { mcpServers: { [serverName]: { command: process.execPath, args } } },
    };
  });

  /** 完整日志下载：浏览器直接 <a download> 就能拿到，不依赖 File System Access */
  app.get("/sessions/:id/export", async (req: FastifyRequest, reply: FastifyReply) => {
    auth.requireRead(req);
    const { id } = req.params as { id: string };
    const session = registry.get(id);
    if (!session) throw new AppError("SESSION_NOT_FOUND", id);
    const stream = sessions.exportStream?.(session);
    if (!stream) throw new AppError("SESSION_NOT_FOUND", `${id} has no journal attached`);
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    // 客户端可以指定文件名（只接受安全字符），否则用默认名
    const wanted = (req.query as Record<string, string> | undefined)?.name;
    const safeName = wanted && /^[A-Za-z0-9._-]{1,80}$/.test(wanted) ? wanted : `ttyhub-${session.id}-${stamp}.log`;
    reply.header("content-type", "text/plain; charset=utf-8");
    reply.header("content-disposition", `attachment; filename="${safeName}"`);
    return reply.send(stream);
  });

  app.patch("/sessions/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    auth.requireWrite(req);
    auth.assertCsrf(req, reply);
    const { id } = req.params as { id: string };
    const session = registry.get(id);
    if (!session) throw new AppError("SESSION_NOT_FOUND", id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: ReconfigureRequest = {};
    if (typeof body.name === "string") patch.name = body.name.trim();
    if (typeof body.path === "string") patch.path = body.path.trim();
    if (typeof body.baudRate === "number") patch.baudRate = body.baudRate;
    if (typeof body.shell === "string") patch.shell = body.shell;
    if (typeof body.cwd === "string") patch.cwd = body.cwd;
    if (patch.path === "") throw new AppError("BAD_REQUEST", "path must not be empty");
    if (patch.baudRate !== undefined && (!Number.isSafeInteger(patch.baudRate) || patch.baudRate <= 0)) {
      throw new AppError("BAD_REQUEST", "baudRate must be a positive integer");
    }
    if (body.writerPolicy) session.params.writerPolicy = body.writerPolicy;
    if (sessions.reconfigure) await sessions.reconfigure(session, patch);
    else if (patch.name !== undefined) session.name = patch.name;
    return view(session);
  });

  app.delete("/sessions/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const id = auth.requireWrite(req);
    auth.assertCsrf(req, reply);
    const { id: sessionId } = req.params as { id: string };
    const session = registry.get(sessionId);
    if (!session) throw new AppError("SESSION_NOT_FOUND", sessionId);
    if (id.role === "agent" && session.createdBy !== "agent") {
      throw new AppError("FORBIDDEN", "agent can only delete sessions it created");
    }
    await sessions.close(session);
    return { ok: true };
  });

  app.post("/sessions/:id/reconnect", async (req: FastifyRequest, reply: FastifyReply) => {
    auth.requireWrite(req);
    auth.assertCsrf(req, reply);
    const { id } = req.params as { id: string };
    const session = registry.get(id);
    if (!session) throw new AppError("SESSION_NOT_FOUND", id);
    await sessions.reconnect?.(session);
    return view(session);
  });
}
