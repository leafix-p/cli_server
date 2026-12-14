import type { FastifyInstance, FastifyRequest } from "fastify";
import { defaultPortLister, toPortViews, type PortLister } from "../../core/ports";
import type { SessionRegistry } from "../../core/registry";
import type { Auth } from "../auth";

export interface PortRouteCtx {
  auth: Auth;
  registry: SessionRegistry;
  /** 测试可注入假的枚举器，默认走 serialport */
  lister?: PortLister;
}

export function registerPortRoutes(app: FastifyInstance, ctx: PortRouteCtx): void {
  const { auth, registry } = ctx;
  const lister = ctx.lister ?? defaultPortLister;

  app.get("/ports", async (req: FastifyRequest) => {
    auth.requireRead(req);
    const ports = await lister();
    return { ports: toPortViews(ports, registry) };
  });
}
