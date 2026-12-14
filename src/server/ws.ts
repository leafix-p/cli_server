import websocket from "@fastify/websocket";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Role } from "../config";
import type { SessionRegistry } from "../core/registry";
import type { Session } from "../core/session";
import type { Auth } from "./auth";
import type { SessionService } from "./service";

export interface WsCtx {
  auth: Auth;
  registry: SessionRegistry;
  sessions: SessionService;
}

function isBrowserUa(ua: string | undefined): boolean {
  return !!ua && /Mozilla|Chrome|Safari|Firefox|Edg\//i.test(ua);
}

/** 浏览器靠 cookie；CLI 靠 query token，且只对非浏览器 UA 生效。 */
export function resolveWsIdentity(req: FastifyRequest, auth: Auth): { role: Role } | null {
  const cookies = req.cookies as Record<string, string | undefined>;
  const cookieToken = cookies?.ttyhub_session;
  if (cookieToken) {
    const role = auth.roleOf(cookieToken);
    if (role) return { role };
  }
  const q = req.query as Record<string, string | undefined>;
  if (q?.token && !isBrowserUa(req.headers["user-agent"] as string | undefined)) {
    const role = auth.roleOf(q.token);
    if (role) return { role };
  }
  return null;
}

function snapshot(session: Session, maxBytes = 8192): string {
  const page = session.read0(Math.max(0, session.head - 1), maxBytes, { split: false });
  // 只回放设备/进程输出；sys 事件是给 AI 和日志看的，混进终端会变成一行 JSON 噪音
  const out = page.chunks.filter((c) => c.dir === "out");
  const buf = Buffer.concat(out.map((c) => Buffer.from(c.data)));
  return buf.subarray(Math.max(0, buf.length - maxBytes)).toString("base64");
}

export function registerWs(app: FastifyInstance, ctx: WsCtx): void {
  const { auth, registry, sessions } = ctx;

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

        socket.on("message", async (raw: Buffer) => {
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
            session.lineGuard.noteHumanChar();
            try {
              await sessions.write(
                session,
                Buffer.from(msg.data as string, "base64"),
                identity.role === "agent" ? "agent" : "human",
              );
              send({ type: "ack", seq: session.lastSeq });
            } catch (err) {
              send({ type: "error", message: (err as Error).message });
            }
          } else if (msg.type === "resize") {
            sessions.resize?.(session, Number(msg.cols), Number(msg.rows));
          } else if (msg.type === "ping") {
            send({ type: "pong" });
          }
        });

        socket.on("close", () => off());
      });
    },
    { prefix: "/ws" },
  );
}
