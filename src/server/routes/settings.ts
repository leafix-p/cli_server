import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Auth } from "../auth";
import type { SettingsService } from "../settings";

export interface SettingsRouteCtx {
  auth: Auth;
  settings: SettingsService;
}

export function registerSettingsRoutes(app: FastifyInstance, ctx: SettingsRouteCtx): void {
  const { auth, settings } = ctx;

  app.get("/settings", async (req: FastifyRequest) => {
    auth.requireRead(req);
    return settings.view();
  });

  app.patch("/settings", async (req: FastifyRequest, reply) => {
    auth.requireOperator(req);
    auth.assertCsrf(req, reply);
    return settings.update(req.body);
  });
}
