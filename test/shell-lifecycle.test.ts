import { describe, it, expect } from "vitest";
import type { IPty } from "node-pty";
import { ShellAdapter, SHELL_CLOSE_TIMEOUT_MS, type ShellAdapterDeps, type ShellHooks } from "../src/adapters/shell";

type ExitListener = (e: { exitCode: number; signal?: number }) => void;

/** 不启动真实进程的假 PTY：测试可手动触发 data/exit，并观察 kill/write/resize。 */
class FakePty {
  written: string[] = [];
  resized: [number, number][] = [];
  killCalls = 0;
  private dataListeners: ((d: string) => void)[] = [];
  private exitListeners: ExitListener[] = [];

  constructor(readonly pid: number) {}

  readonly onData = (fn: (d: string) => void) => {
    this.dataListeners.push(fn);
    return { dispose: () => {} };
  };

  readonly onExit = (fn: ExitListener) => {
    this.exitListeners.push(fn);
    return { dispose: () => {} };
  };

  write(data: string): void {
    this.written.push(data);
  }

  resize(cols: number, rows: number): void {
    this.resized.push([cols, rows]);
  }

  kill(): void {
    this.killCalls += 1;
  }

  emitData(d: string): void {
    for (const fn of [...this.dataListeners]) fn(d);
  }

  emitExit(exitCode: number): void {
    for (const fn of [...this.exitListeners]) fn({ exitCode });
  }
}

function setup(closeTimeoutMs = 40) {
  const procs: FakePty[] = [];
  const data: string[] = [];
  const sys: { event: string; detail?: unknown }[] = [];
  const exits: number[] = [];
  let state = "running";
  const spawn = (() => {
    const proc = new FakePty(1000 + procs.length);
    procs.push(proc);
    return proc as unknown as IPty;
  }) as unknown as NonNullable<ShellAdapterDeps["spawn"]>;
  const hooks: ShellHooks = {
    onData: (b) => data.push(Buffer.from(b).toString("utf8")),
    onSys: (event, detail) => {
      sys.push({ event, detail });
    },
    onExit: (code) => {
      exits.push(code);
      state = "closed";
    },
  };
  const make = () =>
    new ShellAdapter({ shell: "cmd", args: [], cols: 80, rows: 24 }, hooks, { spawn, closeTimeoutMs });
  return { procs, data, sys, exits, getState: () => state, setState: (s: string) => { state = s; }, make };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("ShellAdapter 生命周期（假 PTY，无真实进程）", () => {
  it("运行中的 data/exit 正常上抛；自然退出后同一 proc 的重复 exit 与后续写入被忽略", async () => {
    const t = setup();
    const adapter = t.make();
    await adapter.start();
    expect(t.sys).toEqual([{ event: "started", detail: { shell: "cmd", pid: 1000 } }]);
    const proc = t.procs[0]!;

    proc.emitData("hello");
    expect(t.data).toEqual(["hello"]);
    await adapter.write(Buffer.from("ping"));
    proc.resize(100, 40);
    expect(proc.written).toEqual(["ping"]);
    expect(proc.resized).toEqual([[100, 40]]);

    proc.emitExit(0);
    expect(t.exits).toEqual([0]);
    expect(t.getState()).toBe("closed");
    expect(t.sys.at(-1)).toEqual({ event: "exited", detail: { exitCode: 0 } });

    // 自然退出后 proc 已置空：重复 exit、迟到 data、后续写入都不再上抛/不触碰已退出进程
    proc.emitExit(7);
    proc.emitData("late");
    await adapter.write(Buffer.from("after-exit"));
    expect(t.exits).toEqual([0]);
    expect(t.data).toEqual(["hello"]);
    expect(proc.written).toEqual(["ping"]);
  });

  it("close 发起 kill 并等待旧 PTY 的 onExit 才 resolve；关闭期间写入/缩放被忽略，重复 close 共享一次关闭", async () => {
    const t = setup();
    const adapter = t.make();
    await adapter.start();
    const proc = t.procs[0]!;

    const closing = adapter.close();
    expect(adapter.close()).toBe(closing); // 重复调用共享同一次关闭
    let settled = false;
    void closing.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await tick();

    expect(proc.killCalls).toBe(1);
    expect(settled).toBe(false); // 还没收到 onExit，close 必须继续等
    expect(adapter.isClosed).toBe(true);
    await adapter.write(Buffer.from("during-close"));
    adapter.resize(120, 30);
    expect(proc.written).toEqual([]);
    expect(proc.resized).toEqual([]);

    proc.emitExit(-1073741510);
    await closing;
    expect(settled).toBe(true);
    expect(t.exits).toEqual([-1073741510]);
    expect(t.sys.filter((e) => e.event === "exited")).toEqual([
      { event: "exited", detail: { exitCode: -1073741510 } },
    ]);

    // close 完成后旧 proc 再触发任何回调都会被拦掉，不会重复 exited
    proc.emitExit(0);
    proc.emitData("after-close");
    expect(t.exits).toEqual([-1073741510]);
    expect(t.data).toEqual([]);
    expect(proc.killCalls).toBe(1);
    await adapter.close(); // 已关闭：立即完成且不再 kill
    expect(proc.killCalls).toBe(1);
  });

  it("旧 PTY 超时不退出：close 限时返回并摘除回调；旧进程迟到 exit/data 不会关闭或污染接替的新实例", async () => {
    const t = setup(25);
    expect(SHELL_CLOSE_TIMEOUT_MS).toBeGreaterThanOrEqual(1000);
    expect(SHELL_CLOSE_TIMEOUT_MS).toBeLessThanOrEqual(5000);

    const oldAdapter = t.make();
    await oldAdapter.start();
    const oldProc = t.procs[0]!;
    const started = Date.now();
    await oldAdapter.close(); // 假进程永不 emitExit，必须走超时兜底而不是挂住
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(10);
    expect(elapsed).toBeLessThan(1000);
    expect(oldProc.killCalls).toBe(1);
    expect(t.exits).toEqual([]);
    expect(t.getState()).toBe("running");

    // 模拟 service.reconfigure：旧 PTY 关闭超时后立刻启动接替的新 ShellAdapter（共享同一组 session hooks）
    const newAdapter = t.make();
    await newAdapter.start();
    t.setState("running");
    expect(t.procs).toHaveLength(2);
    const newProc = t.procs[1]!;
    expect(t.sys.filter((e) => e.event === "started").map((e) => (e.detail as { pid: number }).pid)).toEqual([1000, 1001]);

    // 旧 PTY 现在才真正退出并吐出残留数据：必须完全忽略，不得把新会话标成 closed
    oldProc.emitData("stale-old-output");
    oldProc.emitExit(-1073741510);
    expect(t.data).toEqual([]);
    expect(t.exits).toEqual([]);
    expect(t.sys.filter((e) => e.event === "exited")).toEqual([]);
    expect(t.getState()).toBe("running");

    // 新 PTY 仍然正常工作；它自己退出时才会触发 exited/closed
    newProc.emitData("fresh-new-output");
    await newAdapter.write(Buffer.from("to-new"));
    expect(t.data).toEqual(["fresh-new-output"]);
    expect(newProc.written).toEqual(["to-new"]);
    expect(oldProc.written).toEqual([]);
    newProc.emitExit(0);
    expect(t.getState()).toBe("closed");
    expect(t.exits).toEqual([0]);
    expect(t.sys.filter((e) => e.event === "exited")).toEqual([{ event: "exited", detail: { exitCode: 0 } }]);
  });
});
