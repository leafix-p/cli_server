import websocket from "@fastify/websocket";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppConfig } from "../config";
import type { LeaseManager } from "../core/leases";
import type { SessionRegistry } from "../core/registry";
import type { Session } from "../core/session";
import type { Auth, Identity } from "./auth";
import { assertWriteAllowed } from "./policy";
import type { SessionService } from "./service";

export interface WsCtx {
  auth: Auth;
  registry: SessionRegistry;
  sessions: SessionService;
  leases: LeaseManager;
  config: AppConfig;
}

function isBrowserUa(ua: string | undefined): boolean {
  return !!ua && /Mozilla|Chrome|Safari|Firefox|Edg\//i.test(ua);
}

/** 浏览器靠 cookie；CLI 靠 query token，且只对非浏览器 UA 生效。 */
export function resolveWsIdentity(req: FastifyRequest, auth: Auth): Identity | null {
  const cookies = req.cookies as Record<string, string | undefined>;
  const cookieToken = cookies?.ttyhub_session;
  if (cookieToken) {
    const identity = auth.resolveLegacy(cookieToken, "cookie");
    if (identity) return identity;
  }
  const q = req.query as Record<string, string | undefined>;
  if (q?.token && !isBrowserUa(req.headers["user-agent"] as string | undefined)) {
    const identity = auth.resolveLegacy(q.token, "bearer");
    if (identity) return identity;
  }
  return null;
}

function snapshot(session: Session, maxBytes = 8192): string {
  // 只回放设备/进程输出；sys 事件是给 AI 和日志看的，混进终端会变成一行 JSON 噪音。
  // 从 ring 末尾反向收集，确保拿到的是最近输出而不是最旧输出。
  const out = session.retainedChunks().filter((c) => c.dir === "out");
  const parts: Buffer[] = [];
  let remaining = maxBytes;
  for (let i = out.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const data = out[i]!.data;
    const take = Math.min(data.length, remaining);
    parts.push(Buffer.from(data.subarray(data.length - take)));
    remaining -= take;
  }
  parts.reverse();
  return Buffer.concat(parts).toString("base64");
}

export function registerWs(app: FastifyInstance, ctx: WsCtx): void {
  const { auth, registry, sessions, leases, config } = ctx;

  app.register(websocket);

  app.register(
    async (scoped) => {
      scoped.get("/sessions/:id", { websocket: true }, (socket, req) => {
        const identity = resolveWsIdentity(req, auth);
        if (!identity) {
          socket.close(4401, "unauthorized");
          return;
        }
        const { id } = req.params as { id: string };
        const session = registry.get(id);
        if (!session) {
          socket.close(4404, "session not found");
          return;
        }

        const send = (o: unknown) => {
          try {
            socket.send(JSON.stringify(o));
          } catch {
            /* 连接已关闭 */
          }
        };

        let lastSeq = session.lastSeq;
        send({
          type: "init",
          state: session.state,
          head: session.head,
          next: session.next,
          snapshot: snapshot(session),
          role: identity.role,
        });

        const off = session.subscribe((c) => {
          if (c.seq <= lastSeq) return;
          lastSeq = c.seq;
          send({
            type: "chunk",
            seq: c.seq,
            dir: c.dir,
            source: c.source,
            data: Buffer.from(c.data).toString("base64"),
          });
        });
        // 状态变化（如串口断开自动重连、手动重连、进程退出）实时推给已订阅页面。
        const offState = session.onStateChange((next) => send({ type: "state", state: next }));

        socket.on("message", async (raw: Buffer) => {
          try {
            let msg: Record<string, unknown>;
            try {
              msg = JSON.parse(raw.toString()) as Record<string, unknown>;
            } catch {
              return send({ type: "error", message: "invalid json" });
            }
            if (msg.type === "input") {
              if (identity.role === "viewer") {
                return send({ type: "error", message: "viewer is read-only" });
              }
              // writerPolicy/租约门禁与 REST 写入共用同一入口；被拒时不写字节、不产生 in chunk、不改 lineGuard。
              try {
                assertWriteAllowed({ session, config, identity, kind: "write", leases });
              } catch (err) {
                return send({ type: "error", message: (err as Error).message });
              }
              session.lineGuard.noteHumanChar();
              try {
                await leases.withRenewal(session.id, identity.actor, () =>
                  sessions.write(
                    session,
                    Buffer.from(msg.data as string, "base64"),
                    identity.role === "agent" ? "agent" : "human",
                  ),
                );
                send({ type: "ack", seq: session.lastSeq });
              } catch (err) {
                send({ type: "error", message: (err as Error).message });
              }
            } else if (msg.type === "resize") {
              if (identity.role === "viewer") {
                return send({ type: "error", message: "viewer is read-only" });
              }
              const cols = Number(msg.cols);
              const rows = Number(msg.rows);
              if (
                !Number.isInteger(cols) ||
                !Number.isInteger(rows) ||
                cols < 1 ||
                rows < 1 ||
                cols > 2000 ||
                rows > 1000
              ) {
                return send({ type: "error", message: "invalid resize dimensions" });
              }
              sessions.resize?.(session, cols, rows);
            } else if (msg.type === "ping") {
              send({ type: "pong" });
            }
          } catch (err) {
            send({ type: "error", message: (err as Error)?.message ?? String(err) });
          }
        });

        socket.on("close", () => {
          off();
          offState();
        });
      });
    },
    { prefix: "/ws" },
  );
}
