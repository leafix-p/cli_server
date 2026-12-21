export type Direction = "out" | "in" | "sys";
export type Source = "device" | "process" | "human" | "agent" | "system";
export type Encoding = "utf8" | "gbk" | "binary";
export const ENCODINGS: readonly Encoding[] = ["utf8", "gbk", "binary"];
export function isEncoding(value: unknown): value is Encoding {
  return typeof value === "string" && (ENCODINGS as readonly string[]).includes(value);
}
export type Role = "operator" | "agent" | "viewer";

export type SessionState =
  | "starting"
  | "running"
  | "reconnecting"
  | "closed"
  | "failed"
  | "restored-history";

/** 游标：纯数字表示「已消费到该 seq」，"seq.offset" 表示切在某个 chunk 中间。 */
export type Cursor = number | string;

export interface Chunk {
  seq: number;
  ts: number;
  dir: Direction;
  source: Source;
  data: Uint8Array;
  /** 派生文本：由 Session 级流式解码器在写入时计算，跨 chunk 不会断字。 */
  text?: string;
  binary?: boolean;
}

export interface ReadPage {
  chunks: Chunk[];
  cursor: Cursor;
  /** 半开区间 [from, to)：这段 seq 已被环形缓冲淘汰，客户端应从 to 继续。 */
  dropped: { from: number; to: number } | null;
  more: boolean;
}

export interface Until {
  silence?: number;
  pattern?: string;
  bytes?: number;
  idle?: boolean;
  prompt?: boolean;
}

export interface ReadRequest {
  cursor: Cursor;
  until?: Until;
  timeout?: number;
  maxBytes?: number;
  stripAnsi?: boolean;
}

export interface Matched {
  kind: "silence" | "pattern" | "bytes" | "idle" | "prompt";
  value?: string;
  seq?: number;
}

export interface ReadResponse extends ReadPage {
  matched?: Matched | null;
  timedOut?: boolean;
  state?: SessionState;
}

export interface WriteRequest {
  data: string;
  mode?: "line" | "raw";
  cursor?: Cursor;
  waitFor?: Until;
  timeoutMs?: number;
  stripAnsi?: boolean;
  stripEcho?: boolean;
}

export interface WriteResponse extends ReadPage {
  written: number;
  matched?: Matched | null;
  timedOut?: boolean;
}

export type ErrorCode =
  | "PORT_BUSY"
  | "PORT_NOT_FOUND"
  | "SESSION_EXISTS"
  | "SESSION_NOT_FOUND"
  | "LEASE_HELD"
  | "QUOTA_EXCEEDED"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "BAD_REQUEST"
  | "AGENT_REVOKED"
  | "SESSION_OUT_OF_SCOPE"
  | "WRITER_POLICY_DENIED"
  | "AGENT_NOT_FOUND"
  | "AGENT_NAME_CONFLICT"
  | "AGENT_INACTIVE"
  | "LEASE_NOT_HELD"
  | "LEASE_REQUIRED"
  | "AGENT_LIMIT_REACHED"
  | "INTERNAL";
