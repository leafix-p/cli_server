import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig, Role } from "../../config";
import { AppError } from "../../core/errors";
import type { LeaseManager } from "../../core/leases";
import type { SessionRegistry } from "../../core/registry";
import type { Session } from "../../core/session";
import type { Auth, Identity } from "../auth";
import { roleAtLeast, type McpConnectionStore } from "../mcp-connections";
import { resolveLanUrl } from "../network";
import type { ReconfigureRequest, SessionService } from "../service";
import { newToken } from "../../config";
import { isEncoding } from "../../core/types";
import { listShells, resolveShellIdentity, shellKindForCommand, wslDistributionFromArgs, type ShellIdentity } from "../../core/shells";
import type { EventHub } from "../events";
import {
  assertCanDeleteSession,
  assertSessionVisible,
  canUseElevatedTerminal,
  canSeeSession,
  createdByFieldsFor,
  effectiveWriterPolicy,
  isWriterPolicy,
  liveSessionCountForConnection,
} from "../policy";

export interface SessionRouteCtx {
  auth: Auth;
  registry: SessionRegistry;
  sessions: SessionService;
  config: AppConfig;
  mcpConnections: McpConnectionStore;
  events: EventHub;
  leases: LeaseManager;
}

const MCP_ROLES: readonly Role[] = ["viewer", "agent", "operator"];

/** 会话的终端身份只用于显示：成功时给出实际可执行文件，路径已失效时仍保留可识别的预设类别。 */
function shellIdentityFor(session: Session, config?: AppConfig): ShellIdentity | null {
  if (session.kind !== "shell") return null;
  const rawShell = typeof session.params.shell === "string" ? session.params.shell : undefined;
  const rawArgs = Array.isArray(session.params.args) ? session.params.args.filter((value): value is string => typeof value === "string") : [];
  try {
    return resolveShellIdentity(rawShell, rawArgs, config?.shell.default);
  } catch {
    const command = rawShell ?? config?.shell.default ?? "";
    const kind = shellKindForCommand(command, command);
    const distribution = kind === "wsl" ? wslDistributionFromArgs(rawArgs) : undefined;
    return { kind, command, ...(distribution ? { distribution } : {}) };
  }
}

/** 增强的会话视图（旧字段只增不改；writerPolicy/lease 需要 config/leases 上下文）。 */
export function view(session: Session, config?: AppConfig, leases?: LeaseManager) {
  const rawPolicy = session.params.writerPolicy;
  const writerPolicy = config
    ? effectiveWriterPolicy(session, config)
    : isWriterPolicy(rawPolicy)
      ? rawPolicy
      : "shared";
  return {
    id: session.id,
    kind: session.kind,
    name: session.name ?? null,
    state: session.state,
    head: session.head,
    next: session.next,
    createdBy: session.createdBy,
    params: session.params,
    /** 终端程序的可识别身份；串口会话为 null。只增字段，旧客户端可忽略。 */
    shell: shellIdentityFor(session, config),
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    lastOutputAt: session.lastOutputAt,
    createdByActor: session.createdByActor,
    createdByConnectionId: session.createdByConnectionId,
    writerPolicy,
    lease: leases ? leases.status(session.id) : null,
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

function buildMcpVariant(command: string, entry: string, url: string, sessionId: string, token: string, serverName: string) {
  const args = [entry, "mcp", "--url", url, "--session", sessionId, "--token", token];
  return {
    url,
    args,
    config: { mcpServers: { [serverName]: { command, args } } },
  };
}

/**
 * 生成会话的 MCP 连接信息（三套地址）：
 * - 顶层 url/args/config 与 local 保持旧的默认行为，供既有客户端直接使用；
 * - local 始终指向本机回环地址；
 * - lan 指向局域网可达地址，仅监听回环时明确标记不可用。
 * 权限：一旦为该会话配置过连接权限，就使用该连接专属 token（角色可实时修改）；
 * 低权限调用者不能查看或使用高于自身角色的连接凭据。
 */
function mcpInfoFor(
  req: FastifyRequest,
  identity: Identity,
  session: Session,
  config: AppConfig,
  mcpConnections: McpConnectionStore,
  leases: LeaseManager,
) {
  const stored = mcpConnections.get(session.id);
  const useStored = stored !== undefined && roleAtLeast(identity.role, stored.role);
  const role: Role = useStored ? stored.role : identity.role;
  const token = useStored ? stored.token : config.tokens[identity.role];
  const command = process.execPath;
  const entry = process.argv[1] ?? "ttyhub";
  const serverName = `ttyhub-${session.id}`;
  const host = req.headers.host ?? `127.0.0.1:${config.port}`;
  const legacyUrl = `${req.protocol}://${host}`;
  const legacy = buildMcpVariant(command, entry, legacyUrl, session.id, token, serverName);
  const local = {
    available: true,
    ...buildMcpVariant(command, entry, `http://127.0.0.1:${config.port}`, session.id, token, serverName),
  };
  const lan = resolveLanUrl({
    bind: config.bind,
    port: config.port,
    hostHeader: req.headers.host,
    protocol: req.protocol,
  });
  const lanView = lan.available
    ? {
        available: true as const,
        addresses: lan.addresses,
        ...buildMcpVariant(command, entry, lan.url, session.id, token, serverName),
      }
    : {
        available: false as const,
        addresses: [] as string[],
        reason: lan.reason,
        url: null,
        args: [] as string[],
        config: null,
      };
  return {
    session: view(session, config, leases),
    label: mcpLabel(session),
    role,
    permission: role,
    configured: useStored,
    permissions: identity.role === "operator" ? [...MCP_ROLES] : [],
    url: legacy.url,
    command,
    args: legacy.args,
    config: legacy.config,
    local,
    lan: lanView,
  };
}

/** 会话名：trim 后 1–64 字符，不含 C0 控制字符与 DEL。 */
function validateSessionName(value: unknown): string {
  if (typeof value !== "string") throw new AppError("BAD_REQUEST", "name must be a string");
  const name = value.trim();
  if (name.length < 1 || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new AppError("BAD_REQUEST", "name must be 1-64 characters without control characters");
  }
  return name;
}

const SERIAL_PARITIES = ["none", "even", "odd", "mark", "space"] as const;

/** 串口细参数校验：非法类型或枚举返回 400，未提供返回 undefined。 */
function parseSerialParams(body: Record<string, unknown>): {
  dataBits?: 5 | 6 | 7 | 8;
  stopBits?: 1 | 2;
  parity?: "none" | "even" | "odd" | "mark" | "space";
  rtscts?: boolean;
} {
  const out: ReturnType<typeof parseSerialParams> = {};
  if (body.dataBits !== undefined) {
    if (typeof body.dataBits !== "number" || ![5, 6, 7, 8].includes(body.dataBits)) {
      throw new AppError("BAD_REQUEST", "dataBits must be 5, 6, 7, or 8");
    }
    out.dataBits = body.dataBits as 5 | 6 | 7 | 8;
  }
  if (body.stopBits !== undefined) {
    if (body.stopBits !== 1 && body.stopBits !== 2) {
      throw new AppError("BAD_REQUEST", "stopBits must be 1 or 2");
    }
    out.stopBits = body.stopBits;
  }
  if (body.parity !== undefined) {
    if (typeof body.parity !== "string" || !(SERIAL_PARITIES as readonly string[]).includes(body.parity)) {
      throw new AppError("BAD_REQUEST", "parity must be none, even, odd, mark, or space");
    }
    out.parity = body.parity as (typeof SERIAL_PARITIES)[number];
  }
  if (body.rtscts !== undefined) {
    if (typeof body.rtscts !== "boolean") throw new AppError("BAD_REQUEST", "rtscts must be a boolean");
    out.rtscts = body.rtscts;
  }
  return out;
}

function parseShellArgs(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new AppError("BAD_REQUEST", "args must be an array of strings");
  }
  return value as string[];
}

export function registerSessionRoutes(app: FastifyInstance, ctx: SessionRouteCtx): void {
  const { auth, registry, sessions, config, mcpConnections, events, leases } = ctx;
  const routeEmitsLifecycle = sessions.emitsSessionEvents !== true;
  /** 已通过配额校验但尚未写入 registry 的创建请求（按连接计数），避免并发创建穿透 maxSessions。 */
  const pendingCreates = new Map<string, number>();

  const lookupVisible = (identity: Identity, id: string): Session => {
    const session = registry.get(id);
    // 管理员终端对非 operator 完全隐藏，避免泄露标题/输出或成为低权限智能体的提权入口。
    if (!session || (session.params.elevated === true && !canUseElevatedTerminal(identity))) {
      throw new AppError("SESSION_NOT_FOUND", id);
    }
    assertSessionVisible(identity, session);
    return session;
  };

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
    const identity = auth.requireRead(req);
    const list = registry
      .list()
      .filter((s) => s.params.elevated !== true || canUseElevatedTerminal(identity))
      .filter((s) => canSeeSession(identity, s.id, registry))
      .map((s) => view(s, config, leases));
    return { sessions: list };
  });

  app.get("/shells", async (req: FastifyRequest) => {
    auth.requireRead(req);
    return { shells: listShells() };
  });

  app.post("/sessions", async (req: FastifyRequest, reply: FastifyReply) => {
    const identity = auth.requireWrite(req);
    auth.assertCsrf(req, reply);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const kind = body.kind;
    if (kind !== "serial" && kind !== "shell") {
      throw new AppError("BAD_REQUEST", "kind must be serial or shell");
    }
    if (body.writerPolicy !== undefined && !isWriterPolicy(body.writerPolicy)) {
      throw new AppError("BAD_REQUEST", "writerPolicy must be shared, exclusive-lease, or human-only");
    }
    if (body.elevated !== undefined && typeof body.elevated !== "boolean") {
      throw new AppError("BAD_REQUEST", "elevated must be a boolean");
    }
    if (body.elevated === true) {
      if (kind !== "shell") throw new AppError("BAD_REQUEST", "只有终端会话可以以管理员身份启动");
      if (!canUseElevatedTerminal(identity)) throw new AppError("FORBIDDEN", "只有 operator 静态凭据可以创建管理员终端");
      if (process.platform !== "win32") throw new AppError("BAD_REQUEST", "管理员终端目前仅支持 Windows");
      if (body.writerPolicy !== undefined && body.writerPolicy !== "human-only") {
        throw new AppError("BAD_REQUEST", "管理员终端必须使用 human-only 写策略");
      }
    }
    const name = body.name === undefined ? undefined : validateSessionName(body.name);
    if (body.encoding !== undefined && !isEncoding(body.encoding)) {
      throw new AppError("BAD_REQUEST", "encoding must be utf8, gbk, or binary");
    }
    parseSerialParams(body);
    parseShellArgs(body.args);
    const deviceKey = deviceKeyOf(body as { kind: string; path?: string; match?: unknown });
    const reuse = (req.query as Record<string, string>)?.reuse === "true";
    if (reuse && deviceKey) {
      const existing = registry.findByDevice(deviceKey);
      if (existing) {
        // 命中已有设备会话：仅当调用者可见才复用返回 200；不可见按未命中处理返回 409。
        if (canSeeSession(identity, existing.id, registry)) {
          return reply.code(200).send(view(existing, config, leases));
        }
        throw new AppError("SESSION_EXISTS", `device ${deviceKey} held by ${existing.id}`, {
          existingId: existing.id,
        });
      }
    }

    // 每连接配额（仅 AgentConnection，含 operator 角色连接），先于全局 registry 配额。
    // 计入在途创建，防止 shell 创建在等待默认目录时被并发请求穿透上限。
    const quotaConnectionId =
      identity.credentialKind === "agent" && identity.connectionId !== null ? identity.connectionId : null;
    if (quotaConnectionId !== null) {
      const limit = identity.limits?.maxSessions ?? 8;
      const active = liveSessionCountForConnection(registry, quotaConnectionId);
      const pending = pendingCreates.get(quotaConnectionId) ?? 0;
      if (active + pending >= limit) {
        throw new AppError("AGENT_LIMIT_REACHED", `agent connection reached maxSessions ${limit}`, {
          connectionId: quotaConnectionId,
          limit,
          active,
        });
      }
      pendingCreates.set(quotaConnectionId, pending + 1);
    }

    try {
      const owner = createdByFieldsFor(identity);
      const session = await sessions.create({
        kind,
        name,
        params: body.elevated === true ? { ...body, writerPolicy: "human-only" } : body,
        createdBy: owner.createdBy,
        createdByActor: owner.createdByActor,
        createdByConnectionId: owner.createdByConnectionId,
        deviceKey,
      });
      if (routeEmitsLifecycle) {
        events.emit({
          type: "session_created",
          sessionId: session.id,
          actor: identity.actor,
          data: {
            kind: session.kind,
            name: session.name ?? null,
            state: "running",
            createdBy: session.createdBy,
            createdByConnectionId: session.createdByConnectionId,
          },
        });
      }
      return reply.code(201).send(view(session, config, leases));
    } finally {
      if (quotaConnectionId !== null) {
        const remaining = (pendingCreates.get(quotaConnectionId) ?? 1) - 1;
        if (remaining > 0) pendingCreates.set(quotaConnectionId, remaining);
        else pendingCreates.delete(quotaConnectionId);
      }
    }
  });

  app.get("/sessions/:id", async (req: FastifyRequest) => {
    const identity = auth.requireRead(req);
    const { id } = req.params as { id: string };
    return view(lookupVisible(identity, id), config, leases);
  });

  /**
   * 会话连上后自动给出的 MCP 连接信息：把这个会话塞进任意 MCP 客户端即可，
   * --session 让 read/write 省略 id 时直接作用于它。token 用调用者自己的角色。
   * AgentConnection 凭据一律 403（防泄露会话专属/静态凭据）。
   */
  app.get("/sessions/:id/mcp", async (req: FastifyRequest) => {
    const identity = auth.requireRead(req);
    if (identity.credentialKind === "agent") {
      throw new AppError("FORBIDDEN", "agent connections cannot access session MCP credentials");
    }
    const { id } = req.params as { id: string };
    const session = lookupVisible(identity, id);
    if (session.params.elevated === true) {
      throw new AppError("FORBIDDEN", "管理员终端不提供 MCP 接入，避免把高权限会话交给智能体");
    }
    return mcpInfoFor(req, identity, session, config, mcpConnections, leases);
  });

  /**
   * 手动配置该会话 MCP 连接的权限。首次配置签发独立 token；之后改权限沿用同一 token，
   * 已复制的配置立即按新角色生效。任何调用者都不能签发高于自身角色的凭据。
   */
  const configureMcp = async (req: FastifyRequest, reply: FastifyReply) => {
    // 只有 operator 能签发/调整 MCP 连接权限；agent/viewer 不能自行提权或改动管理员配置。
    const identity = auth.requireOperator(req);
    auth.assertCsrf(req, reply);
    if (identity.credentialKind === "agent") {
      throw new AppError("FORBIDDEN", "agent connections cannot access session MCP credentials");
    }
    const { id } = req.params as { id: string };
    const session = lookupVisible(identity, id);
    if (session.params.elevated === true) {
      throw new AppError("FORBIDDEN", "管理员终端不提供 MCP 接入，避免把高权限会话交给智能体");
    }
    const body = (req.body ?? {}) as Record<string, unknown>;

    const raw = body.role ?? body.permission;
    if (typeof raw !== "string" || !(MCP_ROLES as readonly string[]).includes(raw)) {
      throw new AppError("BAD_REQUEST", "role must be viewer, agent, or operator");
    }
    const target = raw as Role;
    mcpConnections.configure(id, target);
    return mcpInfoFor(req, identity, session, config, mcpConnections, leases);
  };
  app.patch("/sessions/:id/mcp", configureMcp);
  app.put("/sessions/:id/mcp", configureMcp);

  /** 完整日志下载：浏览器直接 <a download> 就能拿到，不依赖 File System Access */
  app.get("/sessions/:id/export", async (req: FastifyRequest, reply: FastifyReply) => {
    const identity = auth.requireRead(req);
    const { id } = req.params as { id: string };
    const session = lookupVisible(identity, id);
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
    const identity = auth.requireWrite(req);
    auth.assertCsrf(req, reply);
    const { id } = req.params as { id: string };
    const session = lookupVisible(identity, id);
    const body = (req.body ?? {}) as Record<string, unknown>;

    if (body.elevated !== undefined) {
      if (typeof body.elevated !== "boolean") throw new AppError("BAD_REQUEST", "elevated must be a boolean");
      if (session.kind !== "shell") throw new AppError("BAD_REQUEST", "只有终端会话可以修改管理员启动选项");
      if (!canUseElevatedTerminal(identity)) throw new AppError("FORBIDDEN", "只有 operator 静态凭据可以修改管理员启动选项");
      if (body.elevated && process.platform !== "win32") throw new AppError("BAD_REQUEST", "管理员终端目前仅支持 Windows");
    }

    // writerPolicy 严格校验：出现且非合法枚举（含 null/数字等）→400，合法则写入 params 立即生效。
    let newWriterPolicy: string | undefined;
    if (body.writerPolicy !== undefined) {
      if (!isWriterPolicy(body.writerPolicy)) {
        throw new AppError("BAD_REQUEST", "writerPolicy must be shared, exclusive-lease, or human-only");
      }
      if (identity.role !== "operator") {
        throw new AppError("FORBIDDEN", "only operator may change writerPolicy");
      }
      newWriterPolicy = body.writerPolicy;
    }
    const effectiveElevated = body.elevated === true || (body.elevated === undefined && session.params.elevated === true);
    if (newWriterPolicy !== undefined && effectiveElevated && newWriterPolicy !== "human-only") {
      throw new AppError("BAD_REQUEST", "管理员终端必须使用 human-only 写策略");
    }

    const patch: ReconfigureRequest = {};
    if (body.name !== undefined) patch.name = validateSessionName(body.name);
    if (body.path !== undefined) {
      if (typeof body.path !== "string") throw new AppError("BAD_REQUEST", "path must be a string");
      patch.path = body.path.trim();
      if (patch.path === "") throw new AppError("BAD_REQUEST", "path must not be empty");
    }
    if (body.baudRate !== undefined) {
      if (typeof body.baudRate !== "number") throw new AppError("BAD_REQUEST", "baudRate must be a positive integer");
      patch.baudRate = body.baudRate;
      if (!Number.isSafeInteger(patch.baudRate) || patch.baudRate <= 0) {
        throw new AppError("BAD_REQUEST", "baudRate must be a positive integer");
      }
    }
    if (body.shell !== undefined) {
      if (typeof body.shell !== "string") throw new AppError("BAD_REQUEST", "shell must be a string");
      patch.shell = body.shell;
    }
    if (body.cwd !== undefined) {
      if (typeof body.cwd !== "string") throw new AppError("BAD_REQUEST", "cwd must be a string");
      patch.cwd = body.cwd;
    }
    const serialParams = parseSerialParams(body);
    Object.assign(patch, serialParams);
    const args = parseShellArgs(body.args);
    if (args !== undefined) patch.args = args;
    if (body.elevated !== undefined) patch.elevated = body.elevated;

    // 提权前立即撤销该会话旧 MCP 凭据，避免普通会话时期签发的 operator token 绕过管理员会话隔离。
    if (body.elevated === true) mcpConnections.remove(id);

    const oldName = session.name ?? null;
    if (sessions.reconfigure) await sessions.reconfigure(session, patch, identity.actor);
    else if (patch.name !== undefined) session.name = patch.name;

    if (newWriterPolicy !== undefined) {
      session.params.writerPolicy = newWriterPolicy;
      sessions.touch?.(session);
    }

    const newName = session.name ?? null;
    if (patch.name !== undefined && oldName !== newName) {
      events.emit({
        type: "session_renamed",
        sessionId: session.id,
        actor: identity.actor,
        data: { oldName, newName },
      });
    }

    // changes 为实际生效字段名，按固定顺序：path, baudRate, dataBits, stopBits, parity, rtscts, shell, cwd, args, writerPolicy。
    const changes: string[] = [];
    if (session.kind === "serial") {
      if (patch.path !== undefined) changes.push("path");
      if (patch.baudRate !== undefined) changes.push("baudRate");
      if (patch.dataBits !== undefined) changes.push("dataBits");
      if (patch.stopBits !== undefined) changes.push("stopBits");
      if (patch.parity !== undefined) changes.push("parity");
      if (patch.rtscts !== undefined) changes.push("rtscts");
    } else {
      if (patch.shell !== undefined) changes.push("shell");
      if (patch.cwd !== undefined) changes.push("cwd");
      if (patch.args !== undefined) changes.push("args");
      if (patch.elevated !== undefined) changes.push("elevated");
    }
    if (newWriterPolicy !== undefined) changes.push("writerPolicy");
    if (changes.length > 0) {
      events.emit({
        type: "session_reconfigured",
        sessionId: session.id,
        actor: identity.actor,
        data: { changes, writerPolicy: effectiveWriterPolicy(session, config) },
      });
    }
    return view(session, config, leases);
  });

  app.delete("/sessions/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const identity = auth.requireWrite(req);
    auth.assertCsrf(req, reply);
    const { id: sessionId } = req.params as { id: string };
    const session = lookupVisible(identity, sessionId);
    assertCanDeleteSession(identity, session);

    // 清理租约：若存在活跃租约，先发 lease_released {owner, reason:"session_closed"}（actor 为删除者）。
    const activeLease = leases.status(sessionId);
    if (activeLease) {
      events.emit({
        type: "lease_released",
        sessionId,
        actor: identity.actor,
        data: { owner: activeLease.owner, reason: "session_closed" },
      });
    }
    leases.remove(sessionId);

    const oldState = session.state;
    await sessions.close(session, identity.actor);
    if (routeEmitsLifecycle) {
      if (oldState !== "closed") {
        events.emit({
          type: "session_state",
          sessionId,
          actor: identity.actor,
          data: { from: oldState, to: "closed" },
        });
      }
      events.emit({
        type: "session_closed",
        sessionId,
        actor: identity.actor,
        data: { reason: "deleted" },
      });
    }
    mcpConnections.remove(sessionId);
    return { ok: true };
  });

  app.post("/sessions/:id/reconnect", async (req: FastifyRequest, reply: FastifyReply) => {
    const identity = auth.requireWrite(req);
    auth.assertCsrf(req, reply);
    const { id } = req.params as { id: string };
    const session = lookupVisible(identity, id);
    await sessions.reconnect?.(session, identity.actor);
    return view(session, config, leases);
  });
}
