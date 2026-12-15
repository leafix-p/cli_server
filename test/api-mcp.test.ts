import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server/app";
import { SessionRegistry } from "../src/core/registry";
import type { SessionService } from "../src/server/service";
import type { Session } from "../src/core/session";

const cfg = {
  tokens: { operator: "op", agent: "ag", viewer: "vw" },
  port: 8848,
} as any;
const OP = { authorization: "Bearer op" };
const VIEWER = { authorization: "Bearer vw" };

function fakeService(registry: SessionRegistry): SessionService {
  let n = 0;
  return {
    async create(input) {
      return registry.create({
        id: `s${++n}`,
        kind: input.kind,
        name: input.name,
        params: input.params,
        createdBy: input.createdBy,
        deviceKey: input.deviceKey,
      });
    },
    async write() {},
    async signal() {},
    async close(s: Session) {
      s.close();
      registry.remove(s.id);
    },
  };
}

describe("GET /sessions/:id/mcp", () => {
  let app: FastifyInstance;
  let registry: SessionRegistry;

  beforeEach(async () => {
    registry = new SessionRegistry({ ringBytes: 16 * 1024, maxSessions: 16, ringBytesTotal: 64 * 1024 * 1024 });
    app = buildApp({ config: cfg, registry, sessions: fakeService(registry) });
    await app.ready();
  });

  async function serial(): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "serial", path: "COM3", baudRate: 115200, name: "板子 1" },
    });
    return res.json().id as string;
  }

  it("生成的配置带着会话 id 和调用者角色的 token", async () => {
    const id = await serial();
    const res = await app.inject({ method: "GET", url: `/api/v1/sessions/${id}/mcp`, headers: OP });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.session.id).toBe(id);
    expect(body.label).toContain("COM3");
    expect(body.label).toContain("板子 1");
    expect(body.args.slice(0, 2)).toEqual([expect.any(String), "mcp"]);
    expect(body.args).toContain("--session");
    expect(body.args[body.args.indexOf("--session") + 1]).toBe(id);
    expect(body.args[body.args.indexOf("--token") + 1]).toBe("op");
    expect(body.url).toMatch(/^http:\/\//);
    const entry = body.config.mcpServers[`ttyhub-${id}`];
    expect(entry.command).toBe(body.command);
    expect(entry.args).toEqual(body.args);
  });

  it("viewer 拿到的是 viewer token", async () => {
    const id = await serial();
    const res = await app.inject({ method: "GET", url: `/api/v1/sessions/${id}/mcp`, headers: VIEWER });
    expect(res.statusCode).toBe(200);
    expect(res.json().role).toBe("viewer");
    expect(res.json().args[res.json().args.indexOf("--token") + 1]).toBe("vw");
  });

  it("会话不存在时 404", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/sessions/nope/mcp", headers: OP });
    expect(res.statusCode).toBe(404);
  });

  it("未登录时 401", async () => {
    const id = await serial();
    const res = await app.inject({ method: "GET", url: `/api/v1/sessions/${id}/mcp` });
    expect(res.statusCode).toBe(401);
  });

  it("operator 可手动配置该连接的权限；独立 token 沿用且角色实时生效，删除会话后失效", async () => {
    const id = await serial();
    const tokenOf = (body: any, key: "args" | "local" = "args"): string => {
      const args: string[] = key === "args" ? body.args : body.local.args;
      return args[args.indexOf("--token") + 1]!;
    };

    const viewerRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${id}/mcp`,
      headers: OP,
      payload: { role: "viewer" },
    });
    expect(viewerRes.statusCode).toBe(200);
    const viewerBody = viewerRes.json();
    expect(viewerBody.role).toBe("viewer");
    expect(viewerBody.configured).toBe(true);
    const connectionToken = tokenOf(viewerBody);
    expect(connectionToken).not.toBe("op");
    expect(connectionToken).not.toBe("vw");
    expect(connectionToken).not.toBe("ag");
    expect(tokenOf(viewerBody, "local")).toBe(connectionToken);
    expect(viewerBody.local.url).toBe("http://127.0.0.1:8848");
    expect(viewerBody.local.args).toContain("--session");
    expect(viewerBody.local.config.mcpServers[`ttyhub-${id}`].args).toEqual(viewerBody.local.args);

    // 该连接专属 token 初始只有只读权限
    const tokenHeaders = { authorization: `Bearer ${connectionToken}` };
    expect((await app.inject({ method: "POST", url: "/api/v1/sessions", headers: tokenHeaders, payload: { kind: "shell" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/v1/sessions", headers: tokenHeaders })).statusCode).toBe(200);
    // 再次读取仍显示已配置的只读连接
    const again = (await app.inject({ method: "GET", url: `/api/v1/sessions/${id}/mcp`, headers: OP })).json();
    expect(again.role).toBe("viewer");
    expect(tokenOf(again)).toBe(connectionToken);

    // 升为 agent：同一 token 立即获得写入能力
    const agentRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${id}/mcp`,
      headers: OP,
      payload: { role: "agent" },
    });
    expect(agentRes.statusCode).toBe(200);
    expect(agentRes.json().role).toBe("agent");
    expect(tokenOf(agentRes.json())).toBe(connectionToken);
    expect((await app.inject({ method: "POST", url: "/api/v1/sessions", headers: tokenHeaders, payload: { kind: "shell" } })).statusCode).toBe(201);

    // 升为 operator：可关闭任意会话
    const operatorRes = await app.inject({
      method: "PUT",
      url: `/api/v1/sessions/${id}/mcp`,
      headers: OP,
      payload: { permission: "operator" },
    });
    expect(operatorRes.statusCode).toBe(200);
    expect(operatorRes.json().role).toBe("operator");
    expect(tokenOf(operatorRes.json())).toBe(connectionToken);
    const del = await app.inject({ method: "DELETE", url: `/api/v1/sessions/${id}`, headers: tokenHeaders });
    expect(del.statusCode).toBe(200);
    // 会话删除后，该连接 token 立即失效
    expect((await app.inject({ method: "GET", url: "/api/v1/sessions", headers: tokenHeaders })).statusCode).toBe(401);
  });

  it("低权限角色不能授予更高权限，也看不到高于自身角色的连接凭据", async () => {
    const id = await serial();
    const AG = { authorization: "Bearer ag" };
    // 未配置时保持旧行为：各自的静态角色 token
    expect((await app.inject({ method: "GET", url: `/api/v1/sessions/${id}/mcp`, headers: AG })).json().role).toBe("agent");
    // agent 不能签发 operator
    const escalate = await app.inject({
      method: "PATCH",
      url: `/api/v1/sessions/${id}/mcp`,
      headers: AG,
      payload: { role: "operator" },
    });
    expect(escalate.statusCode).toBe(403);
    // 即使不提权，agent 也不能改动管理员为连接配置的权限
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/v1/sessions/${id}/mcp`,
          headers: AG,
          payload: { role: "viewer" },
        })
      ).statusCode,
    ).toBe(403);
    // viewer 不能修改任何连接权限
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/v1/sessions/${id}/mcp`,
          headers: VIEWER,
          payload: { role: "viewer" },
        })
      ).statusCode,
    ).toBe(403);
    // 非法角色返回 400
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/v1/sessions/${id}/mcp`,
          headers: OP,
          payload: { role: "root" },
        })
      ).statusCode,
    ).toBe(400);

    // operator 配置 operator 连接后，agent/viewer 读取仍只拿到自己角色的静态 token
    const high = (
      await app.inject({
        method: "PATCH",
        url: `/api/v1/sessions/${id}/mcp`,
        headers: OP,
        payload: { role: "operator" },
      })
    ).json();
    const highToken = high.args[high.args.indexOf("--token") + 1];
    expect(highToken).not.toBe("op");
    for (const [headers, role, staticToken] of [
      [AG, "agent", "ag"],
      [VIEWER, "viewer", "vw"],
    ] as const) {
      const view = (await app.inject({ method: "GET", url: `/api/v1/sessions/${id}/mcp`, headers })).json();
      expect(view.role).toBe(role);
      expect(view.configured).toBe(false);
      expect(view.args[view.args.indexOf("--token") + 1]).toBe(staticToken);
      expect(JSON.stringify(view)).not.toContain(highToken);
    }
  });

  it("本地与局域网配置分开给出；仅监听回环时局域网不可用", async () => {
    const id = await serial();
    const viaLanHost = (
      await app.inject({
        method: "GET",
        url: `/api/v1/sessions/${id}/mcp`,
        headers: { ...OP, host: "192.168.1.50:8848" },
      })
    ).json();
    expect(viaLanHost.local.url).toBe("http://127.0.0.1:8848");
    expect(viaLanHost.lan.available).toBe(true);
    expect(viaLanHost.lan.url).toBe("http://192.168.1.50:8848");
    expect(viaLanHost.lan.config.mcpServers[`ttyhub-${id}`].args).toEqual(viaLanHost.lan.args);
    expect(viaLanHost.local.args[viaLanHost.local.args.indexOf("--url") + 1]).toBe("http://127.0.0.1:8848");
    expect(viaLanHost.lan.args[viaLanHost.lan.args.indexOf("--url") + 1]).toBe("http://192.168.1.50:8848");
    // 顶层旧字段仍与请求 Host 一致
    expect(viaLanHost.url).toBe("http://192.168.1.50:8848");
    expect(viaLanHost.args).toEqual(viaLanHost.config.mcpServers[`ttyhub-${id}`].args);

    const registryLocal = new SessionRegistry({ ringBytes: 16 * 1024, maxSessions: 16, ringBytesTotal: 1024 * 1024 });
    const localOnly = buildApp({
      config: { ...cfg, bind: "127.0.0.1" },
      registry: registryLocal,
      sessions: fakeService(registryLocal),
    });
    await localOnly.ready();
    const created = await localOnly.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OP,
      payload: { kind: "shell" },
    });
    const lid = created.json().id as string;
    const body = (await localOnly.inject({ method: "GET", url: `/api/v1/sessions/${lid}/mcp`, headers: OP })).json();
    expect(body.local.available).toBe(true);
    expect(body.lan.available).toBe(false);
    expect(body.lan.config).toBeNull();
    expect(body.lan.reason).toContain("仅监听本机地址");
    await localOnly.close();
  });
});
