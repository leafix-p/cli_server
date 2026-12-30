import { connect, type Socket } from "node:net";
import * as pty from "node-pty";
import {
  ElevatedMessageDecoder,
  ELEVATED_SHELL_PROTOCOL_VERSION,
  encodeElevatedMessage,
  sanitizeElevatedEnvironment,
  type ElevatedShellBrokerMessage,
  type ElevatedShellHostMessage,
} from "./adapters/elevated-shell-protocol";

function optionValue(args: string[], name: string): string {
  const index = args.indexOf(name);
  return index >= 0 ? (args[index + 1] ?? "") : "";
}

function validStart(message: ElevatedShellBrokerMessage): message is Extract<ElevatedShellBrokerMessage, { type: "start" }> {
  if (message.type !== "start") return false;
  const { config } = message;
  return (
    typeof config.command === "string" &&
    config.command.length > 0 &&
    Array.isArray(config.args) &&
    config.args.every((item) => typeof item === "string") &&
    typeof config.cwd === "string" &&
    Number.isSafeInteger(config.cols) &&
    config.cols > 0 &&
    Number.isSafeInteger(config.rows) &&
    config.rows > 0 &&
    !!config.env &&
    typeof config.env === "object" &&
    Object.values(config.env).every((value) => typeof value === "string")
  );
}

/** 由 UAC 提权后的独立 Node 进程执行；管道桥只接受高完整性客户端。 */
export function runElevatedShellHost(args: string[]): void {
  if (process.platform !== "win32") process.exit(2);
  const pipe = optionValue(args, "--pipe");
  if (!/^\\\\\.\\pipe\\ttyhub-elevated-[A-Za-z0-9-]+$/.test(pipe)) {
    process.exit(2);
  }

  let socket: Socket | null = null;
  let terminal: pty.IPty | null = null;
  let exited = false;
  const send = (message: ElevatedShellHostMessage, end = false) => {
    if (!socket || socket.destroyed) return;
    const payload = encodeElevatedMessage(message);
    if (end) socket.end(payload);
    else socket.write(payload);
  };
  const shutdown = (code: number) => {
    if (exited) return;
    exited = true;
    try {
      terminal?.kill();
    } catch {
      /* PTY 可能已经退出 */
    }
    setTimeout(() => process.exit(code), 50);
  };

  socket = connect(pipe);
  socket.setEncoding("utf8");
  socket.on("connect", () => {
    send({ type: "hello", version: ELEVATED_SHELL_PROTOCOL_VERSION });
  });
  const decoder = new ElevatedMessageDecoder<ElevatedShellBrokerMessage>();
  socket.on("data", (chunk: string) => {
    try {
      decoder.push(chunk, (message) => {
        if (!terminal) {
          if (!validStart(message)) {
            send({ type: "error", message: "管理员终端启动参数无效" }, true);
            shutdown(2);
            return;
          }
          const { config } = message;
          try {
            terminal = pty.spawn(config.command, config.args, {
              name: "xterm-256color",
              cols: config.cols,
              rows: config.rows,
              cwd: config.cwd,
              env: sanitizeElevatedEnvironment(process.env, config.env),
            });
          } catch (error) {
            send({ type: "error", message: `无法以管理员身份启动终端：${error instanceof Error ? error.message : String(error)}` }, true);
            shutdown(1);
            return;
          }
          send({ type: "started", pid: terminal.pid });
          terminal.onData((data) => send({ type: "data", data: Buffer.from(data, "utf8").toString("base64") }));
          terminal.onExit(({ exitCode }) => {
            if (exited) return;
            exited = true;
            send({ type: "exit", code: exitCode }, true);
            setTimeout(() => process.exit(exitCode), 80);
          });
          return;
        }
        if (message.type === "input") {
          terminal.write(Buffer.from(message.data, "base64").toString("utf8"));
        } else if (message.type === "resize" && Number.isSafeInteger(message.cols) && Number.isSafeInteger(message.rows)) {
          terminal.resize(Math.max(1, message.cols), Math.max(1, message.rows));
        } else if (message.type === "kill") {
          try {
            terminal.kill();
          } catch {
            shutdown(0);
          }
        }
      });
    } catch (error) {
      send({ type: "error", message: error instanceof Error ? error.message : String(error) }, true);
      shutdown(2);
    }
  });
  socket.on("error", (error) => {
    send({ type: "error", message: error.message }, true);
    shutdown(1);
  });
  // broker 断开或退出时，高权限宿主必须自行结束 PTY，绝不留下孤儿管理员终端。
  socket.on("close", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
}

if (process.argv[1] && /elevated-shell-host\.(?:js|ts)$/i.test(process.argv[1])) {
  runElevatedShellHost(process.argv.slice(2));
}
