/** 普通 broker 与提权终端宿主之间的私有换行 JSON 协议。 */
export const ELEVATED_SHELL_PROTOCOL_VERSION = 1;
export const ELEVATED_SHELL_MAX_MESSAGE_BYTES = 1024 * 1024;

const SENSITIVE_ENV_KEY = /^(?:TTYHUB|CODEX|BROWSER_USE|OPENAI|ANTHROPIC|AWS|AZURE|GOOGLE)_|(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|API_KEY|AUTH|IDENTITY|COOKIE)/i;

/** 管理员终端继承系统/用户变量，但剔除 broker 自身与常见凭据变量，避免高权限 shell 读取服务密钥。 */
export function sanitizeElevatedEnvironment(source: NodeJS.ProcessEnv, overrides: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...source, ...overrides })) {
    if (typeof value === "string" && !SENSITIVE_ENV_KEY.test(key)) out[key] = value;
  }
  return out;
}

export interface ElevatedShellStartConfig {
  command: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
  env: Record<string, string>;
}

export type ElevatedShellHostMessage =
  | { type: "hello"; version: number }
  | { type: "started"; pid: number }
  | { type: "data"; data: string }
  | { type: "exit"; code: number }
  | { type: "error"; message: string };

export type ElevatedShellBrokerMessage =
  | { type: "start"; config: ElevatedShellStartConfig }
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "kill" };

export function encodeElevatedMessage(message: ElevatedShellHostMessage | ElevatedShellBrokerMessage): string {
  return `${JSON.stringify(message)}\n`;
}

/** 有界按行解码；畸形消息或超长帧直接报错，避免提权进程被单个客户端拖垮。 */
export class ElevatedMessageDecoder<T> {
  private buffer = "";

  constructor(private readonly maxBytes = ELEVATED_SHELL_MAX_MESSAGE_BYTES) {}

  push(chunk: string | Buffer, onMessage: (message: T) => void): void {
    this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (Buffer.byteLength(this.buffer, "utf8") > this.maxBytes) throw new Error("管理员终端协议消息过大");
    while (true) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof (parsed as { type?: unknown }).type !== "string") {
        throw new Error("管理员终端协议消息格式错误");
      }
      onMessage(parsed as T);
    }
  }
}
