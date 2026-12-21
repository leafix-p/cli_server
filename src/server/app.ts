import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { NetworkInterfaceInfo } from "node:os";
import path from "node:path";
import { mergeConfig, type AppConfig } from "../config";
import { AppError } from "../core/errors";
import { LeaseManager } from "../core/leases";
import { SessionRegistry } from "../core/registry";
import { ensureDefaultWorkdirFor } from "../core/workspace";
import { Auth } from "./auth";
import { McpConnectionStore } from "./mcp-connections";
import { AgentConnectionStore } from "./agents";
import { AuditLog, registerAuditHooks } from "./audit";
import { EventHub } from "./events";
import { SettingsService } from "./settings";
import { setRuntimeDefaultWorkdir } from "../core/workspace";
import { DefaultSessionService, type SessionService } from "./service";
import { registerSessionRoutes } from "./routes/sessions";
import { registerReadRoutes } from "./routes/read";
import { registerWriteRoutes } from "./routes/write";
import { registerLogRoutes } from "./routes/log";
import { registerPortRoutes } from "./routes/ports";
import { registerFsRoutes } from "./routes/fs";
import { registerSettingsRoutes } from "./routes/settings";
import { registerAgentRoutes } from "./routes/agents";
import { registerAuditRoutes } from "./routes/audit";
import { registerEventRoutes } from "./routes/events";
import { registerLeaseRoutes } from "./routes/leases";
import { registerTemplateRoutes } from "./routes/templates";
import { registerMcpHttp } from "../mcp/http";
import type { RestInvoker } from "../mcp/local-api";
import type { PortLister } from "../core/ports";
import { LockManager } from "../core/locks";
import { registerWs } from "./ws";
import { registerInjectSignal, unregisterInjectSignal } from "./inject-abort";

export interface AppDeps {
  registry?: SessionRegistry;
  config?: Partial<AppConfig>;
  sessions?: SessionService;
  /** 持久化配置路径；只在真实 serve 时传入，测试省略则设置只保存在内存。 */
  configFile?: string;
  /** 串口枚举器，测试可注入假实现 */
  portLister?: PortLister;
  /** 局域网地址探测用的网卡快照；测试可注入，省略用系统实际网卡 */
  lanInterfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** AgentConnection 存储路径；显式 null 纯内存；否则 configFile 同目录 agents.json；再否则纯内存 */
  agentsFile?: string | null;
  /** 审计 JSONL 路径；显式 null 纯内存；否则 configFile 同目录 audit.jsonl；再否则纯内存 */
  auditFile?: string | null;
  /** 启动时从 dataDir/sessions.json 与 journal 恢复上次退出前仍活跃的会话（serve --restore / 桌面内嵌引擎）。 */
  restore?: boolean;
  /** HTTP MCP 空闲会话回收时长；省略用默认值，测试可注入更短值。 */
  mcpSessionIdleMs?: number;
}

export function resolveAgentsFile(deps: Pick<AppDeps, "agentsFile" | "configFile">): string | null {
  if (deps.agentsFile !== undefined) return deps.agentsFile;
  if (deps.configFile) return path.join(path.dirname(deps.configFile), "agents.json");
  return null;
}

export function resolveAuditFile(deps: Pick<AppDeps, "auditFile" | "configFile">): string | null {
  if (deps.auditFile !== undefined) return deps.auditFile;
  if (deps.configFile) return path.join(path.dirname(deps.configFile), "audit.jsonl");
  return null;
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
  // 持久化的用户设置在启动时立即生效，优先于环境变量提供的基础默认目录。
  setRuntimeDefaultWorkdir(config.workspace.defaultDir);
  const registry = deps.registry ?? ensureRegistry(config);
  const events = new EventHub();
  const mcpConnections = new McpConnectionStore();
  const leases = new LeaseManager();
  const sessions = deps.sessions ?? new DefaultSessionService(registry, config, events);
  if (sessions instanceof DefaultSessionService) {
    sessions.setClosedListener((sessionId, reason) => {
      if (reason === "idle") {
        const activeLease = leases.status(sessionId);
        if (activeLease) {
          events.emit({
            type: "lease_released",
            sessionId,
            actor: "system:idle",
            data: { owner: activeLease.owner, reason: "session_closed" },
          });
        }
      }
      mcpConnections.remove(sessionId);
      leases.remove(sessionId);
    });
  }
  const agents = new AgentConnectionStore(resolveAgentsFile(deps), {
    staticTokens: [config.tokens.operator, config.tokens.agent, config.tokens.viewer],
  });
  const audit = new AuditLog(resolveAuditFile(deps), { maxBytes: config.limits?.auditMaxBytes });
  const auth = new Auth(config, { mcpConnections, agents });
  const settings = new SettingsService(config, deps.configFile);
  const locks = new LockManager();
  // 未选择工作目录时终端与目录选择器都使用默认工作目录（可被配置覆盖，失效时回退），启动时确保存在并缓存可用结果。
  ensureDefaultWorkdirFor(config.workspace.defaultDir);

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
      registerSessionRoutes(api as unknown as FastifyInstance, {
        auth,
        registry,
        sessions,
        config,
        mcpConnections,
        events,
        leases,
      });
      registerReadRoutes(api as unknown as FastifyInstance, { auth, registry, config });
      registerWriteRoutes(api as unknown as FastifyInstance, { auth, registry, sessions, config, locks, leases });
      registerLogRoutes(api as unknown as FastifyInstance, { auth, registry, config, sessions });
      registerPortRoutes(api as unknown as FastifyInstance, { auth, registry, lister: deps.portLister });
      registerFsRoutes(api as unknown as FastifyInstance, { auth, config });
      registerSettingsRoutes(api as unknown as FastifyInstance, { auth, settings });
      registerAgentRoutes(api as unknown as FastifyInstance, { auth, agents, registry, audit });
      registerAuditRoutes(api as unknown as FastifyInstance, { auth, audit });
      registerEventRoutes(api as unknown as FastifyInstance, { auth, events, registry });
      registerLeaseRoutes(api as unknown as FastifyInstance, { auth, registry, leases, events, config });
      registerTemplateRoutes(api as unknown as FastifyInstance, { auth, config, interfaces: deps.lanInterfaces });
    },
    { prefix: "/api/v1" },
  );

  registerWs(app, { auth, registry, sessions, leases, config });

  if (deps.restore && sessions instanceof DefaultSessionService) {
    // 在开始接收请求前完成恢复：首个 /sessions 请求就能看到恢复后的会话与历史。
    app.addHook("onReady", async () => {
      await sessions.restore();
    });
  }

  app.addHook("onClose", async () => {
    // 退出前把会话元数据、journal 与审计缓冲落盘；下次 --restore 可恢复会话并续接 seq。
    await sessions.shutdown?.();
    await audit.close();
    events.close();
  });

  registerAuditHooks(app, { audit, auth });

  // 进程内 REST 调用器：HTTP MCP 的工具最终经根实例 inject 命中同一套 `/api/v1` 路由，
  // 沿用调用者 Bearer 身份、scope/配额/写策略/租约/事件与审计。
  const invokeRest: RestInvoker = async (input) => {
    const headers: Record<string, string> = { authorization: `Bearer ${input.token}` };
    if (input.body !== undefined) headers["content-type"] = "application/json";
    if (input.mcpTool) headers["x-ttyhub-mcp-tool"] = input.mcpTool;
    const abortId = input.signal ? randomUUID() : null;
    if (abortId && input.signal) {
      headers["x-ttyhub-abort-id"] = abortId;
      registerInjectSignal(abortId, input.signal);
    }
    try {
      const res = await app.inject({
        method: input.method,
        url: `/api/v1${input.path}`,
        headers,
        ...(input.body !== undefined ? { payload: input.body as never } : {}),
      });
      return {
        statusCode: res.statusCode,
        body: res.body,
        json: () => res.json(),
      };
    } finally {
      if (abortId) unregisterInjectSignal(abortId);
    }
  };
  registerMcpHttp(app, { auth, config, agents, audit, invokeRest, sessionIdleMs: deps.mcpSessionIdleMs });

  app.addHook("onRequest", async (req: FastifyRequest) => {
    const url = req.url.split("?")[0] ?? "";
    if (url === "/api/v1/health" || url === "/api/v1/login") return;
    // 认证统一在路由层用 requireRead/requireWrite 完成，这里只兜底校验写请求的 CSRF。
    // `/mcp` 不在 /api/v1 下，不读取 cookie、不参与 CSRF。
    if (url.startsWith("/api/v1/")) {
      const identity = auth.identity(req);
      if (identity && identity.via === "cookie") auth.assertCsrf(req, {} as never);
    }
  });

  return app;
}
