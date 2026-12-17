import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { Encoding } from "./core/types";

export type WriterPolicy = "shared" | "exclusive-lease" | "human-only";
export type Role = "operator" | "agent" | "viewer";

export interface AppConfig {
  bind: string;
  port: number;
  dataDir: string;
  tokens: Record<Role, string>;
  defaults: {
    ringBytes: number;
    readTimeoutMs: number;
    silenceMs: number;
    maxBytes: number;
    writerPolicy: WriterPolicy;
    lineEnding: "cr" | "crlf" | "lf";
    encoding: Encoding;
  };
  limits: { maxSessions: number; ringBytesTotal: number; idleTimeoutMs: number };
  serial: { reconnect: { enabled: boolean; maxDelayMs: number } };
  shell: { default: string };
  /** 桌面/网页系统设置可修改的默认工作目录；空字符串表示使用运行时默认（TTYHUB_WORKDIR 或 <项目根>/tmp_cli）。 */
  workspace: { defaultDir: string };
}

export function newToken(): string {
  return randomBytes(24).toString("base64url");
}

export function defaultConfig(): AppConfig {
  return {
    bind: "0.0.0.0",
    port: 8848,
    dataDir: path.join(os.homedir(), ".ttyhub", "data"),
    tokens: {
      operator: process.env.TTYHUB_TOKEN_OPERATOR ?? newToken(),
      agent: process.env.TTYHUB_TOKEN_AGENT ?? newToken(),
      viewer: process.env.TTYHUB_TOKEN_VIEWER ?? newToken(),
    },
    defaults: {
      ringBytes: 8 * 1024 * 1024,
      readTimeoutMs: 25000,
      silenceMs: 800,
      maxBytes: 256 * 1024,
      writerPolicy: "shared",
      lineEnding: "cr",
      encoding: "utf8",
    },
    limits: { maxSessions: 16, ringBytesTotal: 256 * 1024 * 1024, idleTimeoutMs: 0 },
    serial: { reconnect: { enabled: true, maxDelayMs: 5000 } },
    shell: { default: process.platform === "win32" ? "powershell" : "bash" },
    workspace: { defaultDir: "" },
  };
}

/** 深合并默认值，保证测试或部分配置也能运行。 */
export function mergeConfig(input: Partial<AppConfig>): AppConfig {
  const base = defaultConfig();
  const rawWorkspace = (input as { workspace?: { defaultDir?: unknown } } | undefined)?.workspace;
  const defaultDir = typeof rawWorkspace?.defaultDir === "string" ? rawWorkspace.defaultDir : base.workspace.defaultDir;
  return {
    ...base,
    ...input,
    tokens: { ...base.tokens, ...(input.tokens ?? {}) },
    defaults: { ...base.defaults, ...(input.defaults ?? {}) },
    limits: { ...base.limits, ...(input.limits ?? {}) },
    serial: {
      reconnect: { ...base.serial.reconnect, ...(input.serial?.reconnect ?? {}) },
    },
    shell: { ...base.shell, ...(input.shell ?? {}) },
    workspace: { defaultDir },
  };
}

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

export function defaultConfigPath(): string {
  return path.join(os.homedir(), ".ttyhub", "config.json");
}

/** 从磁盘加载配置；首次运行生成并持久化三个 token。 */
export function loadConfig(file?: string): AppConfig {
  const p = file ?? defaultConfigPath();
  let existing: Partial<AppConfig> = {};
  if (existsSync(p)) {
    try {
      existing = JSON.parse(readFileSync(p, "utf8")) as Partial<AppConfig>;
    } catch {
      existing = {};
    }
  }
  const cfg = mergeConfig(existing);
  if (process.env.TTYHUB_TOKEN_OPERATOR) cfg.tokens.operator = process.env.TTYHUB_TOKEN_OPERATOR;
  if (process.env.TTYHUB_TOKEN_AGENT) cfg.tokens.agent = process.env.TTYHUB_TOKEN_AGENT;
  if (process.env.TTYHUB_TOKEN_VIEWER) cfg.tokens.viewer = process.env.TTYHUB_TOKEN_VIEWER;
  try {
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(cfg, null, 2), "utf8");
  } catch {
    /* 无写权限时退化为内存配置 */
  }
  return cfg;
}

export function saveConfig(cfg: AppConfig, file?: string): void {
  const p = file ?? defaultConfigPath();
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(cfg, null, 2), "utf8");
}
