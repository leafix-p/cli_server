import { describe, expect, it } from "vitest";
import {
  LiveSaveSession,
  defaultCommitBytes,
  defaultCommitIntervalMs,
  type LiveSaveHandle,
  type LiveSaveWritable,
} from "../web/live-save";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const utf8 = (text: string): Uint8Array => encoder.encode(text);
const size = (text: string): number => utf8(text).length;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, label = "condition", timeout = 3000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeout) throw new Error(`等待超时：${label}`);
    await sleep(5);
  }
}

class MockWritable implements LiveSaveWritable {
  private buffer: Uint8Array;
  private offset = 0;
  closed = false;
  aborted = false;

  constructor(
    private readonly file: MockFileHandle,
    initial: Uint8Array,
  ) {
    this.buffer = initial.slice();
  }

  async write(data: string | { type: "write"; position?: number; data: string }): Promise<void> {
    if (this.closed || this.aborted) throw new Error("stream is not writable");
    this.file.writeCalls += 1;
    if (this.file.failWriteAt.has(this.file.writeCalls)) {
      throw new Error(this.file.failureMessage);
    }
    const text = typeof data === "string" ? data : data.data;
    const position = typeof data === "string" ? this.offset : (data.position ?? 0);
    const bytes = encoder.encode(text);
    const end = position + bytes.length;
    const next = new Uint8Array(Math.max(this.buffer.length, end));
    next.set(this.buffer);
    next.set(bytes, position);
    this.buffer = next;
    this.offset = end;
  }

  async close(): Promise<void> {
    if (this.closed || this.aborted) throw new Error("stream is not writable");
    this.file.closeCalls += 1;
    const shouldFail =
      this.file.failCloseAt.has(this.file.closeCalls) ||
      (this.file.failCloseFrom !== null && this.file.closeCalls >= this.file.failCloseFrom);
    if (shouldFail) throw new Error(this.file.failureMessage);
    this.closed = true;
    this.file.completedWrites.push(this.buffer.slice());
    this.file.committed = this.buffer.slice();
    this.file.commits += 1;
    this.file.release(this);
  }

  async abort(): Promise<void> {
    this.aborted = true;
    this.file.release(this);
  }
}

class MockFileHandle implements LiveSaveHandle {
  readonly name: string;
  committed: Uint8Array = new Uint8Array(0);
  createCount = 0;
  writeCalls = 0;
  closeCalls = 0;
  commits = 0;
  /** 用于检查同一文件是否存在未释放的 swap 流时又创建新流的情况 */
  concurrentCreates = 0;
  completedWrites: Uint8Array[] = [];
  failureMessage = "An operation that depends on state cached in an interface object was made but the state had changed since it was read from disk.";
  failWriteAt = new Set<number>();
  failCloseAt = new Set<number>();
  failCloseFrom: number | null = null;
  active: MockWritable | null = null;

  constructor(name = "save.log") {
    this.name = name;
  }

  async createWritable(options?: { keepExistingData?: boolean }): Promise<LiveSaveWritable> {
    this.createCount += 1;
    if (this.active) this.concurrentCreates += 1;
    const initial = options?.keepExistingData ? this.committed : new Uint8Array(0);
    const writable = new MockWritable(this, initial);
    this.active = writable;
    return writable;
  }

  release(writable: MockWritable): void {
    if (this.active === writable) this.active = null;
  }

  text(): string {
    return decoder.decode(this.committed);
  }
}

function makeSession(handle: MockFileHandle, overrides: Partial<ConstructorParameters<typeof LiveSaveSession>[0]> = {}) {
  const events = {
    progress: [] as number[],
    retrying: [] as string[],
    interrupted: [] as string[],
    stopped: [] as { position: number; name: string; error?: string }[],
  };
  const session = new LiveSaveSession({
    handle,
    flushDelayMs: 60_000,
    commitBytes: () => Number.MAX_SAFE_INTEGER,
    commitIntervalMs: () => 24 * 3600 * 1000,
    retryDelaysMs: [0, 0, 0],
    callbacks: {
      onProgress: (position) => events.progress.push(position),
      onRetrying: (message) => events.retrying.push(message),
      onInterrupted: (message) => events.interrupted.push(message),
      onStopped: (position, name, error) => events.stopped.push({ position, name, error }),
    },
    ...overrides,
  });
  return { session, events };
}

describe("实时保存会话", () => {
  it("连续多批实时输出写入同一个流，不再每批 createWritable/close", async () => {
    const handle = new MockFileHandle();
    const { session, events } = makeSession(handle);

    expect(await session.startHistory()).toBe(true);
    expect(await session.writeHistory("历史输出\n")).toBe(true);
    expect(await session.finishHistory(10)).toBe(true);
    await session.whenIdle();
    // 初始流写入历史并 close 提交，然后 keepExistingData 重开一个流进入实时阶段
    expect(handle.commits).toBe(1);
    expect(handle.text()).toBe("历史输出\n");
    expect(handle.createCount).toBe(2);

    for (let i = 0; i < 20; i += 1) {
      session.pushBytes(10 + i, utf8(`第${i}段-中文-🙂\n`));
      await session.flushNow();
    }
    const expected = "历史输出\n" + Array.from({ length: 20 }, (_, i) => `第${i}段-中文-🙂\n`).join("");
    expect(session.bytes).toBe(size(expected));
    // 20 次 flush 没有再新建流，目标文件仍是上次提交的历史（数据在长期流里）
    expect(handle.createCount).toBe(2);
    expect(handle.commits).toBe(1);
    expect(handle.text()).toBe("历史输出\n");
    expect(events.progress.length).toBeGreaterThan(0);
    expect(events.interrupted).toEqual([]);

    await session.stop();
    expect(handle.createCount).toBe(2);
    expect(handle.commits).toBe(2);
    expect(handle.text()).toBe(expected);
    expect(handle.concurrentCreates).toBe(0);
    expect(events.stopped).toEqual([{ position: size(expected), name: "save.log", error: undefined }]);
    expect(await session.writeHistory("stop 后不能再写")).toBe(false);
    session.pushBytes(999, utf8("stop 后输出应忽略"));
    await session.stop();
    expect(events.stopped).toHaveLength(1);
  });

  it("滚动提交遇到 InvalidStateError 时自动重建重放，恢复期间新输出不重不漏", async () => {
    const handle = new MockFileHandle();
    // 第 1 次 close 是历史提交成功；第 2 次 close 是实时提交，模拟 Windows 替换失败
    handle.failCloseAt.add(2);
    const { session, events } = makeSession(handle, { commitBytes: () => 1 });

    expect(await session.startHistory()).toBe(true);
    expect(await session.writeHistory("历史:")).toBe(true);
    expect(await session.finishHistory(5)).toBe(true);
    await waitFor(() => handle.commits === 1 && handle.createCount === 2, "历史首次提交成功");

    session.pushBytes(5, utf8("实时A-"));
    await session.flushNow();
    await session.whenIdle();
    // 实时提交 close 失败后进入恢复（0ms 定时器），在恢复前再收到一批输出
    session.pushBytes(6, utf8("实时B-"));
    await waitFor(() => events.retrying.length > 0, "出现保存重试提示");
    await waitFor(() => handle.commits === 2, "恢复后重新提交成功");
    expect(handle.text()).toBe("历史:实时A-实时B-");
    expect(events.interrupted).toEqual([]);

    session.pushBytes(7, utf8("实时C"));
    await session.flushNow();
    await waitFor(() => handle.commits === 3, "继续实时提交");
    await session.stop();
    expect(handle.text()).toBe("历史:实时A-实时B-实时C");
    expect(handle.concurrentCreates).toBe(0);
    expect(events.interrupted).toEqual([]);
    expect(events.stopped).toEqual([
      { position: size("历史:实时A-实时B-实时C"), name: "save.log", error: undefined },
    ]);
  });

  it("写入失败后重建流并从上次提交位置重放，顺序保持完整", async () => {
    const handle = new MockFileHandle();
    // 第 1 次 write 写历史，第 2 次 write 是第一批实时输出
    handle.failWriteAt.add(2);
    const { session, events } = makeSession(handle, { flushDelayMs: 60_000 });

    expect(await session.startHistory()).toBe(true);
    expect(await session.writeHistory("历史|")).toBe(true);
    expect(await session.finishHistory(3)).toBe(true);
    await session.whenIdle();

    session.pushBytes(3, utf8("第一段|"));
    await session.flushNow();
    await session.whenIdle();
    // 恢复任务会保留失败批并重放；等它自动完成
    await waitFor(() => handle.createCount === 3 && session.bytes === size("历史|第一段|"), "写入失败恢复完成");
    session.pushBytes(4, utf8("第二段"));
    await session.flushNow();
    await waitFor(() => session.bytes === size("历史|第一段|第二段"), "恢复后继续写入");
    await session.stop();
    expect(handle.text()).toBe("历史|第一段|第二段");
    expect(handle.concurrentCreates).toBe(0);
    expect(events.interrupted).toEqual([]);
    expect(events.retrying.length).toBeGreaterThan(0);
  });

  it("停止时若正处于恢复中，会尝试重建重放并提交未提交数据", async () => {
    const handle = new MockFileHandle();
    handle.failCloseAt.add(2);
    const { session, events } = makeSession(handle, { commitBytes: () => 1 });

    expect(await session.startHistory()).toBe(true);
    expect(await session.writeHistory("历史|")).toBe(true);
    expect(await session.finishHistory(3)).toBe(true);
    await waitFor(() => handle.commits === 1, "历史提交");

    session.pushBytes(3, utf8("最后一批"));
    await session.flushNow();
    await session.whenIdle();
    // close 失败后定时器尚未到点，立刻停止
    session.stop();
    // 再调用 stop 返回同一流程
    await session.stop();
    expect(handle.text()).toBe("历史|最后一批");
    expect(events.interrupted).toEqual([]);
    expect(events.stopped).toEqual([{ position: size("历史|最后一批"), name: "save.log", error: undefined }]);
    expect(handle.concurrentCreates).toBe(0);
  });

  it("首次提交历史失败时直接中断，保留目标文件原内容且不产生错位写入", async () => {
    const handle = new MockFileHandle();
    handle.committed = utf8("已有旧文件内容");
    handle.failCloseAt.add(1);
    const { session, events } = makeSession(handle);

    expect(await session.startHistory()).toBe(true);
    expect(await session.writeHistory("新的历史输出")).toBe(true);
    expect(await session.finishHistory(5)).toBe(true);
    await waitFor(() => events.interrupted.length > 0, "历史提交失败后中断");
    expect(events.interrupted[0]).toContain("An operation that depends on state cached");
    expect(events.interrupted[0]).toContain("写入历史输出失败");
    expect(handle.commits).toBe(0);
    expect(session.committedBytes).toBe(0);
    expect(handle.text()).toBe("已有旧文件内容");
    expect(events.stopped).toEqual([]);

    session.pushBytes(6, utf8("中断后的实时输出"));
    await session.stop();
    expect(handle.text()).toBe("已有旧文件内容");
    expect(events.stopped).toEqual([]);
    expect(handle.concurrentCreates).toBe(0);
  });

  it("连续失败达到上限后中断保存并保留上次已提交内容", async () => {
    const handle = new MockFileHandle();
    // 历史提交（第 1 次 close）成功；之后所有实时提交 close 都失败
    handle.failCloseFrom = 2;
    const { session, events } = makeSession(handle, {
      commitBytes: () => 1,
      retryDelaysMs: [0, 0],
    });

    expect(await session.startHistory()).toBe(true);
    expect(await session.writeHistory("已提交历史")).toBe(true);
    expect(await session.finishHistory(10)).toBe(true);
    await waitFor(() => handle.commits === 1, "历史提交");
    await waitFor(() => handle.createCount === 2, "历史提交后重开流");

    session.pushBytes(10, utf8("新输出"));
    await session.flushNow();
    await waitFor(() => events.interrupted.length > 0, "连续失败后中断", 5000);
    expect(events.interrupted[0]).toContain("An operation that depends on state cached");
    expect(handle.text()).toBe("已提交历史");
    expect(events.stopped).toEqual([]);
    await session.stop();
    expect(handle.concurrentCreates).toBe(0);
  });

  it("历史阶段收到的实时输出按 seq 边界拼接，不重复也不漏写", async () => {
    const handle = new MockFileHandle();
    const { session, events } = makeSession(handle);

    expect(await session.startHistory()).toBe(true);
    expect(await session.writeHistory("历史内容\n")).toBe(true);
    // seq 9 已经在 journal/历史里；seq 10 是历史读取期间新到的输出
    session.pushBytes(9, utf8("重复旧输出"));
    session.pushBytes(10, utf8("新输出A\n"));
    session.pushBytes(11, utf8("新输出B\n"));
    expect(await session.finishHistory(10)).toBe(true);
    await session.whenIdle();
    expect(handle.text()).toBe("历史内容\n新输出A\n新输出B\n");

    session.pushBytes(12, utf8("之后的新输出"));
    await session.flushNow();
    session.pushBytes(13, utf8("-结尾"));
    await session.stop();
    expect(handle.text()).toBe("历史内容\n新输出A\n新输出B\n之后的新输出-结尾");
    expect(handle.text()).not.toContain("重复旧输出");
    expect(events.stopped[0]?.position).toBe(size("历史内容\n新输出A\n新输出B\n之后的新输出-结尾"));
  });

  it("UTF-8 多字节字符被拆到两个 WebSocket 帧时正确解码", async () => {
    const handle = new MockFileHandle();
    const { session } = makeSession(handle);
    const bytes = utf8("中");
    expect(bytes.length).toBe(3);

    expect(await session.startHistory()).toBe(true);
    expect(await session.writeHistory("H:")).toBe(true);
    session.pushBytes(5, bytes.slice(0, 2));
    session.pushBytes(5, bytes.slice(2));
    session.pushBytes(6, utf8("文"));
    expect(await session.finishHistory(5)).toBe(true);
    await session.whenIdle();
    await session.stop();
    expect(handle.text()).toBe("H:中文");
  });

  it("历史写入期间停止会提交已写入的历史，并忽略之后的实时输出", async () => {
    const handle = new MockFileHandle();
    const { session, events } = makeSession(handle);

    expect(await session.startHistory()).toBe(true);
    expect(await session.writeHistory("已读到的历史")).toBe(true);
    session.pushBytes(7, utf8("尚未进入实时阶段的输出"));
    const stopPromise = session.stop();
    await stopPromise;
    expect(handle.text()).toBe("已读到的历史");
    expect(handle.commits).toBe(1);
    expect(handle.createCount).toBe(1);
    expect(events.stopped).toEqual([{ position: size("已读到的历史"), name: "save.log", error: undefined }]);
    expect(await session.finishHistory(7)).toBe(false);
    expect(await session.writeHistory("停止后的历史")).toBe(false);
    session.pushBytes(8, utf8("停止后的实时输出"));
    expect(handle.text()).toBe("已读到的历史");
  });

  it("启动流创建失败时向调用方抛错，abort 后不残留活动流", async () => {
    const handle = new MockFileHandle();
    handle.createWritable = async () => {
      throw new Error("磁盘不可写");
    };
    const { session, events } = makeSession(handle);
    await expect(session.startHistory()).rejects.toThrow("磁盘不可写");
    await session.abort();
    expect(events.stopped).toEqual([]);
    expect(events.interrupted).toEqual([]);
  });

  it("滚动提交阈值与时间兜底随已提交大小自适应", () => {
    expect(defaultCommitBytes(0)).toBe(256 * 1024);
    expect(defaultCommitBytes(4 * 1024 * 1024)).toBe(1024 * 1024);
    expect(defaultCommitBytes(10 * 1024 * 1024 * 1024)).toBe(32 * 1024 * 1024);
    expect(defaultCommitIntervalMs(0)).toBe(2000);
    expect(defaultCommitIntervalMs(1024 * 1024)).toBe(2000);
    expect(defaultCommitIntervalMs(10 * 1024 * 1024)).toBe(20000);
    expect(defaultCommitIntervalMs(1024 * 1024 * 1024)).toBe(2048000);
  });
});
