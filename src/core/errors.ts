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
