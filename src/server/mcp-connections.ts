import { newToken, type Role } from "../config";

/** 角色权限高低：operator > agent > viewer。 */
export const ROLE_RANK: Record<Role, number> = { viewer: 0, agent: 1, operator: 2 };

export function roleAtLeast(actual: Role, required: Role): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

/**
 * 每条会话的 MCP 连接凭据：独立 token + 可手动修改的角色权限。
 * 仅保存在当前服务进程内；会话删除或服务重启后一并失效（会话本身也不会跨重启恢复）。
 */
export interface McpConnection {
  sessionId: string;
  role: Role;
  token: string;
  updatedAt: number;
}

export class McpConnectionStore {
  private readonly bySession = new Map<string, McpConnection>();
  private readonly byToken = new Map<string, McpConnection>();

  roleOfToken(token: string): Role | null {
    return this.byToken.get(token)?.role ?? null;
  }

  /** 按 token 返回会话专属连接记录（供 Auth 生成 session 身份）；不识别 AgentConnection。 */
  getByToken(token: string): McpConnection | undefined {
    return this.byToken.get(token);
  }

  get(sessionId: string): McpConnection | undefined {
    return this.bySession.get(sessionId);
  }

  /** 首次配置时签发该连接专属的 token；后续改权限沿用同一个 token，让已复制的配置立即按新权限生效。 */
  configure(sessionId: string, role: Role): McpConnection {
    const existing = this.bySession.get(sessionId);
    if (existing) {
      existing.role = role;
      existing.updatedAt = Date.now();
      return existing;
    }
    let token = newToken();
    while (this.byToken.has(token)) token = newToken();
    const connection: McpConnection = { sessionId, role, token, updatedAt: Date.now() };
    this.bySession.set(sessionId, connection);
    this.byToken.set(token, connection);
    return connection;
  }

  remove(sessionId: string): void {
    const existing = this.bySession.get(sessionId);
    if (!existing) return;
    this.bySession.delete(sessionId);
    this.byToken.delete(existing.token);
  }
}
