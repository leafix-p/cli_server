import type { ErrorCode } from "./types";

const STATUS: Record<ErrorCode, number> = {
  PORT_BUSY: 409,
  PORT_NOT_FOUND: 404,
  SESSION_EXISTS: 409,
  SESSION_NOT_FOUND: 404,
  LEASE_HELD: 423,
  QUOTA_EXCEEDED: 429,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  BAD_REQUEST: 400,
  AGENT_REVOKED: 401,
  SESSION_OUT_OF_SCOPE: 403,
  WRITER_POLICY_DENIED: 403,
  AGENT_NOT_FOUND: 404,
  AGENT_NAME_CONFLICT: 409,
  AGENT_INACTIVE: 409,
  LEASE_NOT_HELD: 409,
  LEASE_REQUIRED: 423,
  AGENT_LIMIT_REACHED: 429,
  INTERNAL: 500,
};

export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    message?: string,
    readonly detail?: unknown,
  ) {
    super(message ? `${code}: ${message}` : code);
    this.name = "AppError";
  }

  get status(): number {
    return STATUS[this.code];
  }
}
