import WebSocket from "ws";

export interface AttachOptions {
  wsUrl: string;
  /** Ctrl-A 后按 d 脱离；按 q 关闭会话。 */
  onQuit?: () => void;
}

export function attach(opts: AttachOptions): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(opts.wsUrl);
    let ctrlA = false;

    ws.on("open", () => {
      process.stdin.setRawMode?.(true);
      process.stdin.resume();
      process.stdin.on("data", (buf: Buffer) => {
        for (const byte of buf) {
          if (ctrlA) {
            ctrlA = false;
            if (byte === 0x64) {
              // Ctrl-A d：脱离，保持会话
              ws.close();
              return;
            }
            if (byte === 0x71) {
              // Ctrl-A q：关闭会话
              opts.onQuit?.();
              ws.close();
              return;
            }
            // 其它字符原样发送
            ws.send(JSON.stringify({ type: "input", data: Buffer.from([byte]).toString("base64") }));
            continue;
          }
          if (byte === 0x01) {
            ctrlA = true;
            continue;
          }
          ws.send(JSON.stringify({ type: "input", data: Buffer.from([byte]).toString("base64") }));
        }
      });
      const sendResize = () =>
        ws.send(JSON.stringify({ type: "resize", cols: process.stdout.columns ?? 120, rows: process.stdout.rows ?? 30 }));
      process.stdout.on("resize", sendResize);
      sendResize();
    });

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "init" && msg.snapshot) {
        process.stdout.write(Buffer.from(msg.snapshot, "base64"));
      } else if (msg.type === "chunk" && msg.dir === "out") {
        process.stdout.write(Buffer.from(msg.data, "base64"));
      } else if (msg.type === "error") {
        process.stderr.write(`\n[error] ${msg.message}\n`);
      }
    });

    ws.on("close", () => {
      process.stdin.setRawMode?.(false);
      process.stdin.pause();
      resolve(0);
    });
    ws.on("error", (err) => {
      process.stdin.setRawMode?.(false);
      reject(err);
    });
  });
}
