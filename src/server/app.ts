import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import path from "node:path";
import { mergeConfig, type AppConfig } from "../config";
import { AppError } from "../core/errors";
import { SessionRegistry } from "../core/registry";
import { Auth } from "./auth";
import { DefaultSessionService, type SessionService } from "./service";
import { registerSessionRoutes } from "./routes/sessions";
import { registerReadRoutes } from "./routes/read";
import { registerWriteRoutes } from "./routes/write";
import { registerLogRoutes } from "./routes/log";
import { registerPortRoutes } from "./routes/ports";
import { registerFsRoutes } from "./routes/fs";
import type { PortLister } from "../core/ports";
import { LockManager } from "../core/locks";
import { registerWs } from "./ws";

export interface AppDeps {
  registry?: SessionRegistry;
  config?: Partial<AppConfig>;
  sessions?: SessionService;
  /** 串口枚举器，测试可注入假实现 */
  portLister?: PortLister;
}

export function ensureRegistry(config: AppConfig): SessionRegistry {
  return new SessionRegistry({
    ringBytes: config.defaults.ringBytes,
    maxSessions: config.limits.maxSessions,
    ringBytesTotal: config.limits.ringBytesTotal,
  });
}

export function buildApp(deps: AppDeps = {}): FastifyInstance {
  const config = mergeConfig(deps.config ?? {});
  const registry = deps.registry ?? ensureRegistry(config);
  const sessions = deps.sessions ?? new DefaultSessionService(registry, config);
  const auth = new Auth(config);
  const locks = new LockManager();

  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });

  app.register(cookie);

  const webRoot = path.resolve(process.cwd(), "public");
  if (existsSync(webRoot)) {
    app.register(fastifyStatic, { root: webRoot, prefix: "/", index: ["index.html"] });
  }

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send({ code: err.code, message: err.message, detail: err.detail });
    }
    const status = (err as { statusCode?: number } | undefined)?.statusCode ?? 500;
    return reply.status(status).send({ code: "INTERNAL", message: (err as Error)?.message ?? String(err) });
  });

  app.register(
    async (api) => {
      api.get("/health", async () => ({ ok: true, app: "ttyhub", sessions: registry.list().length }));
      registerSessionRoutes(api as unknown as FastifyInstance, { auth, registry, sessions, config });
      registerPortRoutes(api as unknown as FastifyInstance, { auth, registry, lister: deps.portLister });
      registerReadRoutes(api as unknown as FastifyInstance, { auth, registry, config });
      registerWriteRoutes(api as unknown as FastifyInstance, { auth, registry, sessions, config, locks });
      registerLogRoutes(api as unknown as FastifyInstance, { auth, config });
      registerFsRoutes(api as unknown as FastifyInstance, { auth });
    },
    { prefix: "/api/v1" },
  );

  registerWs(app, { auth, registry, sessions });

  app.addHook("onRequest", async (req: FastifyRequest) => {
    const url = req.url.split("?")[0] ?? "";
    if (url === "/api/v1/health" || url === "/api/v1/login") return;
    // 认证统一在路由层用 requireRead/requireWrite 完成，这里只兜底校验写请求的 CSRF
    if (url.startsWith("/api/v1/")) {
      const identity = auth.identity(req);
      if (identity && identity.via === "cookie") auth.assertCsrf(req, {} as never);
    }
  });

  return app;
}
