import type { AppConfig, WriterPolicy } from "../config";
import { AppError } from "../core/errors";
import type { LeaseManager } from "../core/leases";
import type { SessionRegistry } from "../core/registry";
import type { Session } from "../core/session";
import type { Identity } from "./auth";

export function isWriterPolicy(v: unknown): v is WriterPolicy {
  return v === "shared" || v === "exclusive-lease" || v === "human-only";
}

/** 管理员终端只接受 operator 静态凭据（桌面 cookie / 运维 token），不接受 agent 或会话专属连接。 */
export function canUseElevatedTerminal(identity: Identity): boolean {
  return identity.role === "operator" && identity.credentialKind === "static";
}

/** 计入连接配额/活跃数的会话状态：starting、running、reconnecting。 */
export function isLiveSession(session: Session): boolean {
  return session.state === "starting" || session.state === "running" || session.state === "reconnecting";
}

export function liveSessionCountForConnection(registry: SessionRegistry, connectionId: string): number {
  return registry
    .list()
    .filter((s) => s.createdByConnectionId === connectionId && isLiveSession(s)).length;
}

/** 有效写策略：params.writerPolicy 为合法枚举时用它，否则回退 config.defaults.writerPolicy。 */
export function effectiveWriterPolicy(session: Session, config: AppConfig): WriterPolicy {
  // 管理员终端不能交给 agent 写入或通过配置降级；只有 operator 角色沿用既有管理权限。
  if (session.params.elevated === true) return "human-only";
  const p = session.params.writerPolicy;
  if (isWriterPolicy(p)) return p;
  const fallback = config.defaults.writerPolicy;
  return isWriterPolicy(fallback) ? fallback : "shared";
}

/**
 * 会话可见性：
 * - scope=all（静态/会话 token 与 all 连接）：任意 id（含历史日志 id）；
 * - owned：仅自己创建的会话（活跃会话读 Session.createdByConnectionId，非活跃读 registry.ownerOf）；
 * - selected：自己创建的，或显式列入 identity.sessionIds 的。
 */
export function canSeeSession(identity: Identity, sessionId: string, registry: SessionRegistry): boolean {
  const activeSession = registry.get(sessionId);
  if (activeSession?.params.elevated === true && !canUseElevatedTerminal(identity)) return false;
  if (identity.scope === "all") return true;
  const ownerId = activeSession ? activeSession.createdByConnectionId : registry.ownerOf(sessionId);
  const owned = identity.connectionId !== null && ownerId === identity.connectionId;
  if (identity.scope === "owned") return owned;
  if (identity.scope === "selected") return owned || identity.sessionIds.includes(sessionId);
  return false;
}

/** 已取到活跃 Session 时的可见性断言；不可见抛 403 SESSION_OUT_OF_SCOPE。 */
export function assertSessionVisible(identity: Identity, session: Session): void {
  if (session.params.elevated === true && !canUseElevatedTerminal(identity)) {
    throw new AppError("SESSION_NOT_FOUND", session.id);
  }
  if (identity.scope === "all") return;
  const owned = identity.connectionId !== null && session.createdByConnectionId === identity.connectionId;
  if (owned) return;
  if (identity.scope === "selected" && identity.sessionIds.includes(session.id)) return;
  throw new AppError("SESSION_OUT_OF_SCOPE", `session ${session.id} is out of scope`);
}

/**
 * 删除权限（调用前必须先通过 scope 校验）：
 * - operator 角色可删任意可见会话；
 * - agent 角色：AgentConnection 必须为自己创建（createdByConnectionId 匹配）；
 *   静态/会话专属凭据沿用旧规则 createdBy === "agent"；
 * - viewer 不可删除。
 */
export function assertCanDeleteSession(identity: Identity, session: Session): void {
  if (identity.role === "operator") return;
  if (identity.role !== "agent") throw new AppError("FORBIDDEN", "viewer token is read-only");
  if (identity.credentialKind === "agent") {
    if (identity.connectionId !== null && session.createdByConnectionId === identity.connectionId) return;
    throw new AppError("FORBIDDEN", "agent can only delete sessions it created");
  }
  if (session.createdBy === "agent") return;
  throw new AppError("FORBIDDEN", "agent can only delete sessions it created");
}

/**
 * 写入/信号门的统一入口（REST write/signal、WS input、测试共用）。
 * 角色实时判定：operator 一律豁免；agent 类写入者按 shared / exclusive-lease / human-only 受限；
 * viewer 由 requireWrite（或此处兜底）拒绝。被拒时不产生任何写入副作用。
 */
export function assertWriteAllowed(input: {
  session: Session;
  config: AppConfig;
  identity: Identity;
  kind: "write" | "signal";
  leases: LeaseManager;
}): WriterPolicy {
  const { session, config, identity, leases } = input;
  void input.kind;
  if (identity.role === "viewer") throw new AppError("FORBIDDEN", "viewer token is read-only");
  if (session.params.elevated === true && !canUseElevatedTerminal(identity)) {
    throw new AppError("FORBIDDEN", "管理员终端只允许 operator 静态凭据访问");
  }
  const policy = effectiveWriterPolicy(session, config);
  if (identity.role === "operator") return policy;
  if (identity.role !== "agent") throw new AppError("FORBIDDEN", "write not allowed");
  if (policy === "human-only") {
    throw new AppError("WRITER_POLICY_DENIED", `session ${session.id} is human-only`, {
      policy: "human-only",
      sessionId: session.id,
    });
  }
  if (policy === "exclusive-lease") {
    leases.requireHolder(session.id, identity.actor);
  }
  return policy;
}

/** 新会话所有权元数据（旧字段 createdBy 保持 role==="agent" ? "agent" : "operator"）。 */
export function createdByFieldsFor(identity: Identity): {
  createdBy: "operator" | "agent";
  createdByActor: string;
  createdByConnectionId: string | null;
} {
  return {
    createdBy: identity.role === "agent" ? "agent" : "operator",
    createdByActor: identity.actor,
    createdByConnectionId: identity.connectionId ?? null,
  };
}
