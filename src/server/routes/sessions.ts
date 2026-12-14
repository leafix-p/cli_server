import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig, Role } from "../../config";
import { AppError } from "../../core/errors";
import type { SessionRegistry } from "../../core/registry";
import type { Session } from "../../core/session";
import type { Auth } from "../auth";
import type { SessionService } from "../service";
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

function deviceKeyOf(body: { kind?: string; path?: string; match?: unknown }): string | undefined {
  if (body.kind !== "serial") return undefined;
  if (body.path) return `serial:${body.path}`;
  if (body.match) return `serial:match:${JSON.stringify(body.match)}`;
  return undefined;
}

export function registerSessionRoutes(app: FastifyInstance, ctx: SessionRouteCtx): void {
  const { auth, registry, sessions } = ctx;

  app.post("/login", async (req, reply) => {
    const body = (req.body ?? {}) as { token?: string };
    const role: Role | null = body.token ? auth.roleOf(body.token) : null;
    if (!role || !body.token) throw new AppError("UNAUTHORIZED", "invalid token");
    const csrf = newToken();
    reply.setCookie("ttyhub_session", body.token, { httpOnly: true, sameSite: "strict", path: "/" });
    reply.setCookie("ttyhub_csrf", csrf, { httpOnly: false, sameSite: "strict", path: "/" });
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

  app.patch("/sessions/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    auth.requireWrite(req);
    auth.assertCsrf(req, reply);
    const { id } = req.params as { id: string };
    const session = registry.get(id);
    if (!session) throw new AppError("SESSION_NOT_FOUND", id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.name === "string") {
      (session as unknown as { name?: string }).name = body.name;
    }
    if (body.writerPolicy) session.params.writerPolicy = body.writerPolicy;
    session.appendSys("patched", body);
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
}
