import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { existsSync } from "node:fs";
import { ElevatedShellAdapter } from "../src/adapters/elevated-shell";
import {
  ElevatedMessageDecoder,
  encodeElevatedMessage,
  type ElevatedShellBrokerMessage,
  type ElevatedShellHostMessage,
} from "../src/adapters/elevated-shell-protocol";

let child: ChildProcess | null = null;
let server: Server | null = null;

afterEach(() => {
  child?.kill();
  child = null;
  server?.close();
  server = null;
});

describe("管理员终端高权限宿主", () => {
  it.skipIf(process.platform !== "win32")("完成协议握手、ConPTY 创建、输入输出与退出回收", async () => {
    const pipe = `\\\\.\\pipe\\ttyhub-elevated-test-${process.pid}-${randomUUID()}`;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (typeof value === "string") env[key] = value;
    let output = "";
    let markStarted!: () => void;
    let markOutput!: () => void;
    let markExited!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const matched = new Promise<void>((resolve) => (markOutput = resolve));
    const exited = new Promise<void>((resolve) => (markExited = resolve));
    let socket: Socket | null = null;
    server = createServer((connection) => {
      socket = connection;
      socket.setEncoding("utf8");
      const decoder = new ElevatedMessageDecoder<ElevatedShellHostMessage>();
      socket.on("data", (chunk: string) =>
        decoder.push(chunk, (message) => {
          if (message.type === "hello") {
            expect(message.version).toBe(1);
            const start: ElevatedShellBrokerMessage = {
              type: "start",
              config: { command: "cmd.exe", args: ["/Q", "/D"], cwd: process.cwd(), cols: 80, rows: 24, env },
            };
            connection.write(encodeElevatedMessage(start));
          } else if (message.type === "started") {
            markStarted();
            connection.write(encodeElevatedMessage({ type: "input", data: Buffer.from("echo ELEVATED_HOST_OK\r\n").toString("base64") }));
          } else if (message.type === "data") {
            output += Buffer.from(message.data, "base64").toString("utf8");
            if (output.includes("ELEVATED_HOST_OK")) markOutput();
          } else if (message.type === "exit") {
            markExited();
          } else if (message.type === "error") {
            throw new Error(message.message);
          }
        }),
      );
    });
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(pipe, resolve);
    });
    child = spawn(process.execPath, ["--import", "tsx", "src/elevated-shell-host.ts", "--pipe", pipe], {
      cwd: process.cwd(),
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const within = <T>(promise: Promise<T>, label: string): Promise<T> =>
      Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} timeout`)), 8000))]);
    await within(started, "host start");
    await within(matched, "host output");
    (socket as Socket | null)?.write(encodeElevatedMessage({ type: "kill" }));
    await within(exited, "host exit");
    expect(output).toContain("ELEVATED_HOST_OK");
  }, 15_000);

  it.skipIf(process.platform !== "win32" || !existsSync("dist/elevated-pipe-bridge.exe"))("父适配器经完整性校验管道桥完成启动、写入与关闭", async () => {
    let output = "";
    let markOutput!: () => void;
    const matched = new Promise<void>((resolve) => (markOutput = resolve));
    const sys: Array<{ event: string; detail?: unknown }> = [];
    const adapter = new ElevatedShellAdapter(
      { shell: "cmd.exe", args: ["/Q", "/D"], cwd: process.cwd(), cols: 80, rows: 24 },
      {
        onData: (bytes) => {
          output += Buffer.from(bytes).toString("utf8");
          if (output.includes("ELEVATED_ADAPTER_OK")) markOutput();
        },
        onSys: (event, detail) => sys.push({ event, detail }),
        onExit: () => {},
      },
      {
        platform: "win32",
        allowMedium: true,
        launch: (pipe) => {
          child = spawn(process.execPath, ["--import", "tsx", "src/elevated-shell-host.ts", "--pipe", pipe], {
            cwd: process.cwd(),
            windowsHide: true,
            stdio: ["ignore", "ignore", "pipe"],
          });
          return child;
        },
      },
    );
    await adapter.start();
    await adapter.write(Buffer.from("echo ELEVATED_ADAPTER_OK\r\n"));
    await Promise.race([matched, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("adapter output timeout")), 8000))]);
    await adapter.close();
    expect(output).toContain("ELEVATED_ADAPTER_OK");
    expect(sys.find((item) => item.event === "started")?.detail).toMatchObject({ elevated: true });
  }, 15_000);
});
