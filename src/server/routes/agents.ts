import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AppError } from "../../core/errors";
import type { SessionRegistry } from "../../core/registry";
import {
  agentView,
  countActiveSessionsForConnection,
  type AgentConnectionStore,
  type CreateAgentInput,
  type UpdateAgentInput,
} from "../agents";
import type { AuditLog } from "../audit";
import type { Auth, Identity } from "../auth";

export interface AgentRouteCtx {
  auth: Auth;
  agents: AgentConnectionStore;
  registry: SessionRegistry;
  audit: AuditLog;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function viewOf(ctx: AgentRouteCtx, agent: Parameters<typeof agentView>[0]) {
  return agentView(agent, countActiveSessionsForConnection(ctx.registry, agent.id));
}

function parseIncludeRevoked(req: FastifyRequest): boolean {
  const raw = (req.query as Record<string, unknown> | undefined)?.includeRevoked;
  if (raw === undefined || raw === "") return false;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new AppError("BAD_REQUEST", "includeRevoked must be true or false");
}

function requireObjectBody(req: FastifyRequest): Record<string, unknown> {
  if (req.body === undefined || req.body === null) return {};
  if (!isPlainObject(req.body)) throw new AppError("BAD_REQUEST", "request body must be a JSON object");
  return req.body;
}

function rejectNonEmptyBody(req: FastifyRequest, message: string): void {
  if (req.body === undefined || req.body === null) return;
  if (!isPlainObject(req.body) || Object.keys(req.body).length > 0) {
    throw new AppError("BAD_REQUEST", message);
  }
}

export function whoamiView(identity: Identity) {
  const isOperator = identity.role === "operator";
  return {
    actor: identity.actor,
    role: identity.role,
    via: identity.via,
    credentialKind: identity.credentialKind,
    connectionId: identity.connectionId,
    connectionName: identity.connectionName,
    client: identity.client,
    scope: identity.scope,
    sessionIds: [...identity.sessionIds],
    limits: identity.limits === null ? null : { ...identity.limits },
    capabilities: {
      read: true,
      write: identity.role !== "viewer",
      manageAgents: isOperator,
      readAudit: isOperator,
      renderRealTokenTemplates: isOperator,
    },
  };
}

export function registerAgentRoutes(app: FastifyInstance, ctx: AgentRouteCtx): void {
  const { auth, agents } = ctx;

  app.get("/agents", async (req: FastifyRequest) => {
    auth.requireOperator(req);
    const includeRevoked = parseIncludeRevoked(req);
    const list = agents.list({ includeRevoked }).map((agent) => viewOf(ctx, agent));
    return { agents: list };
  });

  app.post("/agents", async (req: FastifyRequest, reply: FastifyReply) => {
    auth.requireOperator(req);
    auth.assertCsrf(req, reply);
    const body = requireObjectBody(req);
    const created = agents.create(body as unknown as CreateAgentInput);
    return reply.code(201).send({ agent: viewOf(ctx, created.agent), token: created.token });
  });

  app.get("/agents/:id", async (req: FastifyRequest) => {
    auth.requireOperator(req);
    const { id } = req.params as { id: string };
    const agent = agents.get(id);
    if (!agent) throw new AppError("AGENT_NOT_FOUND", `agent not found: ${id}`);
    return { agent: viewOf(ctx, agent) };
  });

  app.patch("/agents/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    auth.requireOperator(req);
    auth.assertCsrf(req, reply);
    const body = requireObjectBody(req);
    const { id } = req.params as { id: string };
    const updated = agents.update(id, body as unknown as UpdateAgentInput);
    return { agent: viewOf(ctx, updated) };
  });

  app.delete("/agents/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    auth.requireOperator(req);
    auth.assertCsrf(req, reply);
    rejectNonEmptyBody(req, "DELETE /agents/:id does not accept a body");
    const { id } = req.params as { id: string };
    const agent = agents.revoke(id);
    return { ok: true, agent: viewOf(ctx, agent) };
  });

  app.post("/agents/:id/rotate-token", async (req: FastifyRequest, reply: FastifyReply) => {
    auth.requireOperator(req);
    auth.assertCsrf(req, reply);
    rejectNonEmptyBody(req, "rotate-token does not accept body fields");
    const { id } = req.params as { id: string };
    const rotated = agents.rotateToken(id);
    return { agent: viewOf(ctx, rotated.agent), token: rotated.token };
  });

  app.get("/whoami", async (req: FastifyRequest) => {
    const identity = auth.requireRead(req);
    return whoamiView(identity);
  });
}
