import { describe, it, expect } from "vitest";
import path from "node:path";
import { parseDshYaml } from "./helpers/dsh-yaml";
import { AppError } from "../src/core/errors";
import {
  DEFAULT_TOKEN_ENV_VAR,
  TEMPLATE_FORMATS,
  TEMPLATE_LOCATIONS,
  TEMPLATE_TARGETS,
  TEMPLATE_TOKEN_PLACEHOLDER,
  TEMPLATE_TRANSPORTS,
  renderClientTemplates,
  type RenderedTemplate,
  type TemplateRenderInput,
  type TemplateTarget,
} from "../src/mcp/templates";

const CMD = "C:\\Program Files\\nodejs\\node.exe";
const ENTRY = "C:\\ttyhub\\dist\\index.js";
const CWD = "C:\\ttyhub";
const URL_BASE = "http://192.168.1.10:8848";
const TOKEN = "ttyhub_ag_abcdefghijklmnopqrstuvwxyz0123456789_-ABCD";

function baseInput(overrides: Partial<TemplateRenderInput> = {}): TemplateRenderInput {
  return { target: "generic", url: `${URL_BASE}/`, command: CMD, entry: ENTRY, cwd: CWD, ...overrides };
}

function renderOne(target: TemplateTarget, transport: "stdio" | "http", extra: Partial<TemplateRenderInput> = {}): RenderedTemplate {
  const list = renderClientTemplates(baseInput({ target, transport, ...extra }));
  expect(list).toHaveLength(1);
  return list[0]!;
}

function expectBadRequest(fn: () => unknown, notContain?: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(AppError);
  const err = caught as AppError;
  expect(err.code).toBe("BAD_REQUEST");
  expect(err.status).toBe(400);
  if (notContain) expect(`${err.message} ${JSON.stringify(err)}`).not.toContain(notContain);
}

/** 极简 TOML 解析器：只覆盖模板用到的表头、字符串、字符串数组，字符串字面量按 JSON 规则解码。 */
function parseToml(text: string): Record<string, Record<string, unknown>> {
  const tables: Record<string, Record<string, unknown>> = {};
  let current: Record<string, unknown> | undefined;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const tableMatch = /^\[mcp_servers\.([A-Za-z0-9_-]+)\]$/.exec(line);
    if (tableMatch) {
      const key = tableMatch[1]!;
      expect(current).toBeUndefined();
      expect(tables[key]).toBeUndefined();
      current = {};
      tables[key] = current;
      continue;
    }
    expect(current).toBeDefined();
    const eq = line.indexOf(" = ");
    expect(eq).toBeGreaterThan(0);
    const key = line.slice(0, eq);
    const valueText = line.slice(eq + 3);
    let value: unknown;
    if (valueText.startsWith("[")) {
      expect(valueText.endsWith("]")).toBe(true);
      const inner = valueText.slice(1, -1);
      // 按引号与逗号切分（字符串内的逗号被 JSON 字符串包裹）
      const items: string[] = [];
      let i = 0;
      while (i < inner.length) {
        if (inner[i] === " " || inner[i] === ",") {
          i++;
          continue;
        }
        expect(inner[i]).toBe('"');
        let j = i + 1;
        while (j < inner.length) {
          if (inner[j] === "\\") {
            j += 2;
            continue;
          }
          if (inner[j] === '"') break;
          j++;
        }
        items.push(JSON.parse(inner.slice(i, j + 1)) as string);
        i = j + 1;
      }
      value = items;
    } else {
      expect(valueText.startsWith('"')).toBe(true);
      value = JSON.parse(valueText) as string;
    }
    expect(current![key]).toBeUndefined();
    current![key] = value;
  }
  return tables;
}

function expectStdioArgs(args: unknown, opts: { sessionId?: string; token: string }): void {
  expect(args).toEqual([
    ENTRY,
    "mcp",
    "--url",
    URL_BASE,
    ...(opts.sessionId ? ["--session", opts.sessionId] : []),
    "--token",
    opts.token,
  ]);
}

describe("模板常量与目标矩阵", () => {
  it("targets 顺序与 transport 映射冻结", () => {
    expect(TEMPLATE_TARGETS).toEqual(["generic", "dsh", "claude-desktop", "claude-code", "codex", "cursor"]);
    expect(TEMPLATE_TRANSPORTS).toEqual({
      generic: ["stdio", "http"],
      dsh: ["stdio"],
      "claude-desktop": ["stdio"],
      "claude-code": ["stdio", "http"],
      codex: ["stdio", "http"],
      cursor: ["stdio", "http"],
    });
    expect(TEMPLATE_TOKEN_PLACEHOLDER).toBe("<YOUR_TTYHUB_TOKEN>");
    expect(DEFAULT_TOKEN_ENV_VAR).toBe("TTYHUB_TOKEN");
    expect(TEMPLATE_FORMATS).toEqual({
      generic: "json",
      dsh: "yaml",
      "claude-desktop": "json",
      "claude-code": "json",
      codex: "toml",
      cursor: "json",
    });
    for (const target of TEMPLATE_TARGETS) expect(typeof TEMPLATE_LOCATIONS[target]).toBe("string");
    expect(TEMPLATE_LOCATIONS.dsh).toContain("cordis.patch.yml");
    expect(TEMPLATE_LOCATIONS["claude-desktop"]).toContain("claude_desktop_config.json");
    expect(TEMPLATE_LOCATIONS["claude-code"]).toContain(".mcp.json");
    expect(TEMPLATE_LOCATIONS.codex).toContain("config.toml");
    expect(TEMPLATE_LOCATIONS.cursor).toContain(".cursor/mcp.json");
  });

  it("每个 target 省略 transport 返回全部适用变体（按固定顺序）", () => {
    for (const target of TEMPLATE_TARGETS) {
      const list = renderClientTemplates(baseInput({ target }));
      expect(list.map((t) => t.transport)).toEqual(TEMPLATE_TRANSPORTS[target]);
      for (const t of list) {
        expect(t.target).toBe(target);
        expect(t.format).toBe(TEMPLATE_FORMATS[target]);
        expect(t.location).toBe(TEMPLATE_LOCATIONS[target]);
        expect(t.content.endsWith("\n")).toBe(true);
        expect(t.content).not.toContain("\r\n");
        expect(t.includesToken).toBe(false);
        expect(t.notes.length).toBeGreaterThan(0);
      }
    }
  });

  it("不支持的组合、非法 target/transport/url 返回 BAD_REQUEST", () => {
    expectBadRequest(() => renderClientTemplates(baseInput({ target: "dsh", transport: "http" })));
    expectBadRequest(() => renderClientTemplates(baseInput({ target: "claude-desktop", transport: "http" })));
    expectBadRequest(() => renderClientTemplates(baseInput({ target: "vscode" as TemplateTarget })));
    expectBadRequest(() => renderClientTemplates(baseInput({ transport: "sse" as never })));
    for (const url of [
      "",
      "   ",
      "ftp://example.com",
      "example.com:8848",
      "http://example.com/path",
      "http://example.com/mcp",
      "http://example.com?x=1",
      "http://example.com/#x",
      "http://user:pass@example.com",
      "not a url",
      123,
    ]) {
      expectBadRequest(() => renderClientTemplates(baseInput({ url: url as string })));
    }
    expectBadRequest(() => renderClientTemplates({ target: "generic" } as unknown as TemplateRenderInput));
    expectBadRequest(() => renderClientTemplates(null as unknown as TemplateRenderInput));
  });

  it("url 归一化去掉尾部斜杠，https 保留", () => {
    const http = renderOne("generic", "http", { url: "https://broker.example:9443/" });
    expect(http.content).toContain('"url": "https://broker.example:9443/mcp"');
    expect(http.content).not.toContain("//mcp");
    const stdio = renderOne("generic", "stdio", { url: `${URL_BASE}/` });
    expectStdioArgs((JSON.parse(stdio.content) as any).mcpServers.ttyhub.args, {
      token: TEMPLATE_TOKEN_PLACEHOLDER,
    });
  });
});

describe("generic / claude-desktop / claude-code / cursor（JSON）", () => {
  it("generic stdio", () => {
    const t = renderOne("generic", "stdio");
    const parsed = JSON.parse(t.content);
    expect(parsed).toEqual({
      mcpServers: {
        ttyhub: { command: CMD, args: [ENTRY, "mcp", "--url", URL_BASE, "--token", TEMPLATE_TOKEN_PLACEHOLDER] },
      },
    });
    expect(Object.keys(parsed.mcpServers.ttyhub)).toEqual(["command", "args"]);
    expect(t.content).not.toContain("--ensure-server");
    expect(t.includesToken).toBe(false);
  });

  it("generic http", () => {
    const t = renderOne("generic", "http");
    expect(JSON.parse(t.content)).toEqual({
      mcpServers: {
        ttyhub: {
          type: "http",
          url: `${URL_BASE}/mcp`,
          headers: { Authorization: `Bearer ${TEMPLATE_TOKEN_PLACEHOLDER}` },
        },
      },
    });
    expect(t.includesToken).toBe(false);
    expect(t.env).toBeUndefined();
  });

  it("claude-desktop 仅 stdio，不带 type", () => {
    const t = renderOne("claude-desktop", "stdio");
    const entry = JSON.parse(t.content).mcpServers.ttyhub;
    expect(entry).toEqual({
      command: CMD,
      args: [ENTRY, "mcp", "--url", URL_BASE, "--token", TEMPLATE_TOKEN_PLACEHOLDER],
    });
    expect(entry.type).toBeUndefined();
  });

  it("claude-code stdio 带 type:stdio；http 带 type:http + url + headers", () => {
    const stdio = renderOne("claude-code", "stdio");
    expect(JSON.parse(stdio.content).mcpServers.ttyhub).toEqual({
      type: "stdio",
      command: CMD,
      args: [ENTRY, "mcp", "--url", URL_BASE, "--token", TEMPLATE_TOKEN_PLACEHOLDER],
    });
    const http = renderOne("claude-code", "http");
    expect(JSON.parse(http.content).mcpServers.ttyhub).toEqual({
      type: "http",
      url: `${URL_BASE}/mcp`,
      headers: { Authorization: `Bearer ${TEMPLATE_TOKEN_PLACEHOLDER}` },
    });
  });

  it("cursor stdio 不带 type；http 为 url + headers（不带 type）", () => {
    const stdio = renderOne("cursor", "stdio");
    const stdioEntry = JSON.parse(stdio.content).mcpServers.ttyhub;
    expect(stdioEntry).toEqual({
      command: CMD,
      args: [ENTRY, "mcp", "--url", URL_BASE, "--token", TEMPLATE_TOKEN_PLACEHOLDER],
    });
    expect(stdioEntry.type).toBeUndefined();
    const http = renderOne("cursor", "http");
    const httpEntry = JSON.parse(http.content).mcpServers.ttyhub;
    expect(httpEntry).toEqual({
      url: `${URL_BASE}/mcp`,
      headers: { Authorization: `Bearer ${TEMPLATE_TOKEN_PLACEHOLDER}` },
    });
    expect(httpEntry.type).toBeUndefined();
  });

  it("自定义 serverName 用于 mcpServers 键", () => {
    const t = renderOne("generic", "stdio", { serverName: "my_broker-1" });
    expect(Object.keys(JSON.parse(t.content).mcpServers)).toEqual(["my_broker-1"]);
  });

  it("includeToken:true 把真实 token 写入 content 并标记 includesToken", () => {
    const t = renderOne("claude-code", "http", { includeToken: true, token: TOKEN });
    expect(t.includesToken).toBe(true);
    expect(t.content).toContain(`Bearer ${TOKEN}`);
    expect(t.content).not.toContain(TEMPLATE_TOKEN_PLACEHOLDER);
    expect(t.notes.join(" ")).not.toContain(TOKEN);
    const s = renderOne("cursor", "stdio", { includeToken: true, token: TOKEN });
    expectStdioArgs((JSON.parse(s.content) as any).mcpServers.ttyhub.args, { token: TOKEN });
    expect(s.includesToken).toBe(true);
  });

  it("includeToken:false 忽略 token 值且不回显", () => {
    const secret = "super-secret-value-should-not-appear";
    for (const transport of ["stdio", "http"] as const) {
      const t = renderOne("generic", transport, { includeToken: false, token: secret });
      expect(t.includesToken).toBe(false);
      expect(t.content).not.toContain(secret);
      expect(t.content).toContain(TEMPLATE_TOKEN_PLACEHOLDER);
      expect(JSON.stringify(t)).not.toContain(secret);
    }
  });
});

describe("dsh（YAML）", () => {
  it("生成合法 YAML，字段/缩进/注释与契约一致", () => {
    const t = renderOne("dsh", "stdio");
    expect(t.content.startsWith("# ttyhub-mcp: begin\n")).toBe(true);
    expect(t.content.endsWith("# ttyhub-mcp: end\n")).toBe(true);
    expect(t.content).toContain("# TTYHub MCP（stdio 桥接；需已运行 ttyhub serve）\n");
    expect(t.content).toContain('      name: "@deepseek-ai/dsh-mcp-client"\n');
    expect(t.content).toContain("        failOnStartupError: false\n");
    const parsed = parseDshYaml(t.content);
    expect(parsed).toEqual([
      {
        insert: [
          {
            id: "ttyhub-mcp",
            name: "@deepseek-ai/dsh-mcp-client",
            config: {
              serverName: "ttyhub",
              transport: "stdio",
              command: CMD,
              args: [ENTRY, "mcp", "--url", URL_BASE, "--token", TEMPLATE_TOKEN_PLACEHOLDER],
              cwd: CWD,
              failOnStartupError: false,
            },
          },
        ],
      },
    ]);
    expect(t.format).toBe("yaml");
    expect(t.includesToken).toBe(false);
  });

  it("自定义 serverName 时 id 与注释标记一起替换，配置字段保持一致", () => {
    const t = renderOne("dsh", "stdio", { serverName: "codex-box" });
    expect(t.content).toContain("# ttyhub-mcp-codex-box: begin\n");
    expect(t.content).toContain("# ttyhub-mcp-codex-box: end\n");
    const parsed = parseDshYaml(t.content);
    expect(parsed[0].insert[0].id).toBe("ttyhub-mcp-codex-box");
    expect(parsed[0].insert[0].config.serverName).toBe("codex-box");
  });

  it("Windows 路径、引号与特殊字符按双引号标量正确转义并可解析回原值", () => {
    const weirdCwd = 'C:\\work "quoted"\\dir\\';
    const weirdEntry = "C:\\a b\\entry\"x.js";
    const t = renderOne("dsh", "stdio", { cwd: weirdCwd, entry: weirdEntry, command: 'C:\\node "x".exe' });
    const config = parseDshYaml(t.content)[0].insert[0].config;
    expect(config.cwd).toBe(weirdCwd);
    expect(config.command).toBe('C:\\node "x".exe');
    expect(config.args[0]).toBe(weirdEntry);
    expect(t.content).toContain('cwd: "C:\\\\work \\"quoted\\"\\\\dir\\\\"');
  });

  it("sessionId 插入 --session 到 --url 之后；纯函数 cwd 默认 path.dirname(entry)", () => {
    const t = renderOne("dsh", "stdio", { sessionId: "k2m9qa" });
    const config = parseDshYaml(t.content)[0].insert[0].config;
    expect(config.args).toEqual([
      ENTRY,
      "mcp",
      "--url",
      URL_BASE,
      "--session",
      "k2m9qa",
      "--token",
      TEMPLATE_TOKEN_PLACEHOLDER,
    ]);
    const defaults = renderClientTemplates({ target: "dsh", url: URL_BASE });
    const cfg = parseDshYaml(defaults[0]!.content)[0].insert[0].config;
    expect(cfg.command).toBe("ttyhub");
    expect(cfg.args[0]).toBe("dist/index.js");
    expect(cfg.cwd).toBe(path.dirname("dist/index.js"));
    expect(cfg.serverName).toBe("ttyhub");
  });

  it("notes 说明 DSH 仅 stdio 及远程限制", () => {
    const t = renderOne("dsh", "stdio");
    const notes = t.notes.join("\n");
    expect(notes).toContain("cordis.patch.yml");
    expect(notes).toContain("HTTP");
    expect(notes).toContain("Node");
  });
});

describe("codex（TOML）", () => {
  it("stdio 生成可解析的 TOML 表、字符串数组与转义", () => {
    const t = renderOne("codex", "stdio");
    expect(t.content).toBe(
      `[mcp_servers.ttyhub]\ncommand = "C:\\\\Program Files\\\\nodejs\\\\node.exe"\nargs = ["C:\\\\ttyhub\\\\dist\\\\index.js", "mcp", "--url", "http://192.168.1.10:8848", "--token", "<YOUR_TTYHUB_TOKEN>"]\n`,
    );
    const parsed = parseToml(t.content);
    expect(parsed).toEqual({
      ttyhub: {
        command: CMD,
        args: [ENTRY, "mcp", "--url", URL_BASE, "--token", TEMPLATE_TOKEN_PLACEHOLDER],
      },
    });
    expect(t.env).toBeUndefined();
    expect(t.includesToken).toBe(false);
  });

  it("stdio 自定义 serverName、引号/反斜杠/逗号转义正确", () => {
    const weirdCmd = 'C:\\Program Files\\no"de,1\\node.exe';
    const weirdEntry = 'E:\\a,b "c"\\entry.js';
    const t = renderOne("codex", "stdio", { serverName: "box_1-a", command: weirdCmd, entry: weirdEntry });
    expect(t.content.startsWith("[mcp_servers.box_1-a]\n")).toBe(true);
    const parsed = parseToml(t.content);
    expect(parsed["box_1-a"]!.command).toBe(weirdCmd);
    expect(parsed["box_1-a"]!.args).toEqual([
      weirdEntry,
      "mcp",
      "--url",
      URL_BASE,
      "--token",
      TEMPLATE_TOKEN_PLACEHOLDER,
    ]);
  });

  it("http 只写环境变量名，占位符在 env 中，TOML 不含 token 值", () => {
    const t = renderOne("codex", "http");
    expect(t.content).toBe(
      `[mcp_servers.ttyhub]\nurl = "http://192.168.1.10:8848/mcp"\nbearer_token_env_var = "TTYHUB_TOKEN"\n`,
    );
    expect(parseToml(t.content)).toEqual({
      ttyhub: { url: `${URL_BASE}/mcp`, bearer_token_env_var: "TTYHUB_TOKEN" },
    });
    expect(t.env).toEqual({ TTYHUB_TOKEN: TEMPLATE_TOKEN_PLACEHOLDER });
    expect(t.includesToken).toBe(false);
    expect(t.content).not.toContain("Authorization");
    const notes = t.notes.join("\n");
    expect(notes).toContain("TTYHUB_TOKEN");
    expect(notes).toContain("PowerShell");
    expect(notes).toContain("bash");
    expect(notes).toContain("无需安装");
  });

  it("http includeToken:true：真实 token 只在 env 中，content 仍为环境变量引用", () => {
    const t = renderOne("codex", "http", { includeToken: true, token: TOKEN });
    expect(t.includesToken).toBe(true);
    expect(t.env).toEqual({ TTYHUB_TOKEN: TOKEN });
    expect(t.content).not.toContain(TOKEN);
    expect(t.content).not.toContain(TEMPLATE_TOKEN_PLACEHOLDER);
    expect(parseToml(t.content).ttyhub!.bearer_token_env_var).toBe("TTYHUB_TOKEN");
    expect(t.notes.join(" ")).not.toContain(TOKEN);
  });

  it("http 支持自定义 tokenEnvVar", () => {
    const t = renderOne("codex", "http", { tokenEnvVar: "MY_TTYHUB_TOKEN", serverName: "broker2" });
    expect(t.content).toBe(
      `[mcp_servers.broker2]\nurl = "http://192.168.1.10:8848/mcp"\nbearer_token_env_var = "MY_TTYHUB_TOKEN"\n`,
    );
    expect(t.env).toEqual({ MY_TTYHUB_TOKEN: TEMPLATE_TOKEN_PLACEHOLDER });
    expect(t.notes.join("\n")).toContain("MY_TTYHUB_TOKEN");
  });
});

describe("参数校验、session 规则与纯函数性质", () => {
  it("serverName / sessionId / tokenEnvVar 校验", () => {
    for (const serverName of ["", "-bad", "_bad", "has space", "a".repeat(33), "中文"]) {
      expectBadRequest(() => renderClientTemplates(baseInput({ serverName })));
    }
    expect(renderOne("generic", "stdio", { serverName: "A" }).content).toContain('"A"');
    expect(renderOne("generic", "stdio", { serverName: "a".repeat(32) }).includesToken).toBe(false);
    for (const sessionId of ["", "has space", "a".repeat(25), "bad/id", "中文"]) {
      expectBadRequest(() => renderClientTemplates(baseInput({ sessionId })));
    }
    for (const tokenEnvVar of ["", "1BAD", "BAD-NAME", "has space", "中文"]) {
      expectBadRequest(() => renderClientTemplates(baseInput({ target: "codex", transport: "http", tokenEnvVar })));
    }
  });

  it("提供 sessionId 且未指定 transport 时只返回 stdio 变体；显式 http 冲突报错", () => {
    for (const target of ["generic", "claude-code", "codex", "cursor"] as TemplateTarget[]) {
      const list = renderClientTemplates(baseInput({ target, sessionId: "k2m9qa" }));
      expect(list.map((t) => t.transport)).toEqual(["stdio"]);
      expect(list[0]!.content).toContain("--session");
      expect(list[0]!.content).toContain("k2m9qa");
      expectBadRequest(() => renderClientTemplates(baseInput({ target, transport: "http", sessionId: "k2m9qa" })));
    }
    const dsh = renderClientTemplates(baseInput({ target: "dsh", sessionId: "K2M9QA" }));
    expect(dsh).toHaveLength(1);
    expect(parseDshYaml(dsh[0]!.content)[0].insert[0].config.args).toContain("K2M9QA");
    expect(renderOne("claude-code", "stdio", { sessionId: "a".repeat(24) }).includesToken).toBe(false);
  });

  it("includeToken 与 token 校验；错误信息绝不包含 token", () => {
    expectBadRequest(() => renderClientTemplates(baseInput({ includeToken: "true" as never })));
    expectBadRequest(() => renderClientTemplates(baseInput({ includeToken: true })));
    const secret = "ttyhub_ag_LEAKME_1234567890";
    for (const token of ["", "has space", "line\nbreak", "a".repeat(513), "tab\tchar", 123 as never]) {
      expectBadRequest(() => renderClientTemplates(baseInput({ includeToken: true, token })));
    }
    expectBadRequest(() => renderClientTemplates(baseInput({ includeToken: true, token: `bad ${secret}` })), secret);
    expect(renderOne("generic", "stdio", { includeToken: true, token: "a".repeat(512) }).includesToken).toBe(true);
    const placeholderish = renderOne("generic", "stdio", { includeToken: true, token: "<YOUR_TTYHUB_TOKEN>" });
    expect(placeholderish.includesToken).toBe(true);
  });

  it("纯函数不修改入参，结果不受环境变量影响", () => {
    const input = Object.freeze({
      target: "codex" as const,
      url: URL_BASE,
      includeToken: true,
      token: TOKEN,
      command: "node",
      entry: "dist/index.js",
    });
    const before = process.env.TTYHUB_TOKEN;
    process.env.TTYHUB_TOKEN = "host-env-token-must-not-be-read";
    try {
      const list = renderClientTemplates(input);
      expect(JSON.stringify(input)).not.toContain("host-env-token");
      expect(JSON.stringify(list)).not.toContain("host-env-token-must-not-be-read");
      expect(list[0]!.env).toBeUndefined();
      expect(list[1]!.env).toEqual({ TTYHUB_TOKEN: TOKEN });
      expect(list.map((t) => t.transport)).toEqual(["stdio", "http"]);
      expect(input).toEqual({
        target: "codex",
        url: URL_BASE,
        includeToken: true,
        token: TOKEN,
        command: "node",
        entry: "dist/index.js",
      });
    } finally {
      if (before === undefined) delete process.env.TTYHUB_TOKEN;
      else process.env.TTYHUB_TOKEN = before;
    }
  });

  it("stdio/http notes 包含路径、远端无需安装、明文提示", () => {
    const stdio = renderOne("generic", "stdio");
    expect(stdio.notes.join("\n")).toContain("Node");
    expect(stdio.notes.join("\n")).toContain("command");
    const http = renderOne("claude-code", "http");
    const notes = http.notes.join("\n");
    expect(notes).toContain(`${URL_BASE}/mcp`);
    expect(notes).toContain("无需安装 cli_server 或 Node");
    expect(notes).toContain("明文");
    expect(notes).toContain("Authorization: Bearer");
  });
});
