import { describe, it, expect } from "vitest";
import { ShellAdapter } from "../src/adapters/shell";

describe("ShellAdapter", () => {
  it("启动进程并收到输出", async () => {
    const out: Uint8Array[] = [];
    let exited = -1;
    const a = new ShellAdapter(
      { shell: process.env.ComSpec ?? "cmd.exe", args: ["/c", "echo hi"], cols: 80, rows: 24 },
      { onData: (b) => out.push(b), onSys: () => {}, onExit: (c) => { exited = c; } },
    );
    await a.start();
    await new Promise((r) => setTimeout(r, 1200));
    const text = Buffer.concat(out.map((b) => Buffer.from(b))).toString();
    expect(text).toContain("hi");
    expect(exited).toBe(0);
  }, 15000);
});
