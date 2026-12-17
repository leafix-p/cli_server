import { createReadStream, existsSync, mkdirSync } from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Chunk } from "./types";

const FLUSH_BYTES = 64 * 1024;
const FLUSH_MS = 50;

interface Row {
  seq: number;
  ts: number;
  dir: string;
  source: string;
  data: string;
}

/**
 * 磁盘 journal：每行一个 base64 chunk，带 seq。
 * append 永不 await（只入缓冲），保证高流量下不阻塞读路径。
 */
export class Journal {
  private readonly dir: string;
  private readonly file: string;
  private buf: string[] = [];
  private bufBytes = 0;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  private flushChain: Promise<void> = Promise.resolve();

  constructor(
    dataDir: string,
    readonly sessionId: string,
    opts: { subdir?: string } = {},
  ) {
    this.dir = path.join(dataDir, opts.subdir ?? "sessions", sessionId);
    mkdirSync(this.dir, { recursive: true });
    this.file = path.join(this.dir, "journal.jsonl");
  }

  get path(): string {
    return this.file;
  }

  append(c: Chunk): void {
    if (this.closed) return;
    const row: Row = {
      seq: c.seq,
      ts: c.ts,
      dir: c.dir,
      source: c.source,
      data: Buffer.from(c.data).toString("base64"),
    };
    const line = JSON.stringify(row) + "\n";
    this.buf.push(line);
    this.bufBytes += Buffer.byteLength(line);
    if (this.bufBytes >= FLUSH_BYTES) {
      this.flushInBackground();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.flushInBackground(), FLUSH_MS);
      this.timer.unref?.();
    }
  }

  /** 后台落盘失败只记录，不让未处理的 Promise rejection 结束 broker 进程。 */
  private flushInBackground(): void {
    void this.flush().catch((err) => {
      console.error(`[journal ${this.sessionId}] flush failed: ${(err as Error)?.message ?? err}`);
    });
  }

  /** 串行化所有落盘：查询、导出、关闭和后台 flush 都排在同一队列，避免并发 appendFile 乱序或漏批。 */
  async flush(): Promise<void> {
    const run = this.flushChain.then(
      () => this.flushBuffered(),
      () => this.flushBuffered(),
    );
    this.flushChain = run.catch(() => {});
    return run;
  }

  private async flushBuffered(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.buf.length === 0) return;
    // 每次只写进入本批次时的快照：持续输出期间新追加的数据留给下一次 flush/定时器，
    // 避免 query()/outText()/close() 在高吞吐下被排空循环无限饿死。
    const payload = this.buf.join("");
    const bytes = this.bufBytes;
    this.buf = [];
    this.bufBytes = 0;
    try {
      await fsp.appendFile(this.file, payload, "utf8");
      // 写入期间若有新数据到达且没有待触发的定时器/队列，由 append() 设置 50ms 定时器兜底。
    } catch (err) {
      // 失败时把本批放回队首，后续 flush 或 close 可重试，不静默丢日志。
      this.buf.unshift(payload);
      this.bufBytes += bytes;
      throw err;
    }
  }

  async query(fromSeq: number, limit: number, grep?: string): Promise<Chunk[]> {
    await this.flush();
    if (!existsSync(this.file)) return [];
    const text = await fsp.readFile(this.file, "utf8");
    const out: Chunk[] = [];
    for (const line of text.split("\n")) {
      if (!line) continue;
      let row: Row;
      try {
        row = JSON.parse(line) as Row;
      } catch {
        continue;
      }
      if (row.seq < fromSeq) continue;
      const data = Buffer.from(row.data, "base64");
      if (grep && !data.toString("utf8").includes(grep)) continue;
      out.push({
        seq: row.seq,
        ts: row.ts,
        dir: row.dir as Chunk["dir"],
        source: row.source as Chunk["source"],
        data: new Uint8Array(data),
        text: data.toString("utf8"),
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  /** 导出：按 seq 顺序流式吐出 out 方向的内容，不把整个文件读进内存 */
  async *outText(): AsyncGenerator<string> {
    await this.flush();
    if (!existsSync(this.file)) return;
    const reader = createInterface({ input: createReadStream(this.file), crlfDelay: Infinity });
    for await (const line of reader) {
      if (!line) continue;
      let row: Row;
      try {
        row = JSON.parse(line) as Row;
      } catch {
        continue;
      }
      if (row.dir !== "out") continue;
      yield Buffer.from(row.data, "base64").toString("utf8");
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
  }
}

export interface SessionMeta {
  id: string;
  kind: "serial" | "shell";
  name?: string;
  params: Record<string, unknown>;
  createdBy: "operator" | "agent";
  lastSeq: number;
  state: string;
}

/** 保存会话元数据（含 lastSeq），供 --restore 时续接 seq。 */
export class SessionMetaStore {
  private readonly file: string;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, "sessions.json");
  }

  async load(): Promise<Record<string, SessionMeta>> {
    try {
      const raw = await fsp.readFile(this.file, "utf8");
      return JSON.parse(raw) as Record<string, SessionMeta>;
    } catch {
      return {};
    }
  }

  async save(meta: Record<string, SessionMeta>): Promise<void> {
    await fsp.writeFile(this.file, JSON.stringify(meta, null, 2), "utf8");
  }
}
