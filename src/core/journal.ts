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
  private readonly maxBytes: number;

  constructor(
    dataDir: string,
    readonly sessionId: string,
    opts: { subdir?: string; createDir?: boolean; maxBytes?: number } = {},
  ) {
    this.dir = path.join(dataDir, opts.subdir ?? "sessions", sessionId);
    // 只读查询不应在数据目录下创建空目录。
    if (opts.createDir !== false) mkdirSync(this.dir, { recursive: true });
    this.file = path.join(this.dir, "journal.jsonl");
    const max = opts.maxBytes;
    this.maxBytes = typeof max === "number" && Number.isFinite(max) && max >= 0 ? Math.floor(max) : 0;
  }

  get path(): string {
    return this.file;
  }

  /** 历史备份在前、当前文件在后；轮转只保留 1 份 `.1` 备份。 */
  private dataFiles(): string[] {
    const files: string[] = [];
    const backup = `${this.file}.1`;
    if (existsSync(backup)) files.push(backup);
    if (existsSync(this.file)) files.push(this.file);
    return files;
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
      if (this.maxBytes > 0) {
        const info = await fsp.stat(this.file).catch(() => null);
        if (info && info.isFile() && info.size > 0 && info.size + bytes > this.maxBytes) {
          const backup = `${this.file}.1`;
          try {
            await fsp.unlink(backup).catch(() => {});
            await fsp.rename(this.file, backup);
          } catch (err) {
            // 轮转失败时继续追加到当前文件，避免丢失本批输出。
            console.error(`[journal ${this.sessionId}] rotate failed: ${(err as Error)?.message ?? err}`);
          }
        }
      }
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
    const out: Chunk[] = [];
    for (const file of this.dataFiles()) {
      if (out.length >= limit) break;
      const stream = createReadStream(file, { encoding: "utf8" });
      const reader = createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of reader) {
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
      } finally {
        reader.close();
        stream.destroy();
      }
    }
    return out;
  }

  /** 导出：按 seq 顺序流式吐出 out 方向的内容，不把整个文件读进内存 */
  async *outText(): AsyncGenerator<string> {
    await this.flush();
    for (const file of this.dataFiles()) {
      const stream = createReadStream(file);
      const reader = createInterface({ input: stream, crlfDelay: Infinity });
      try {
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
      } finally {
        reader.close();
        stream.destroy();
      }
    }
  }

  private async readTailSegment(
    file: string,
    readSize: number,
  ): Promise<{ chunks: Chunk[]; lastSeq: number; reachedStart: boolean; bytesRead: number }> {
    let handle: Awaited<ReturnType<typeof fsp.open>>;
    try {
      handle = await fsp.open(file, "r");
    } catch {
      return { chunks: [], lastSeq: 0, reachedStart: true, bytesRead: 0 };
    }
    try {
      const info = await handle.stat();
      if (info.size <= 0) return { chunks: [], lastSeq: 0, reachedStart: true, bytesRead: 0 };
      const start = Math.max(0, info.size - Math.max(1, readSize));
      const length = info.size - start;
      const buf = Buffer.alloc(length);
      await handle.read(buf, 0, length, start);
      let text = buf.toString("utf8");
      if (start > 0) {
        const firstNl = text.indexOf("\n");
        text = firstNl >= 0 ? text.slice(firstNl + 1) : "";
      }
      const chunks: Chunk[] = [];
      let lastSeq = 0;
      for (const line of text.split("\n")) {
        if (!line) continue;
        let row: Row;
        try {
          row = JSON.parse(line) as Row;
        } catch {
          continue;
        }
        if (!row || typeof row.seq !== "number" || typeof row.data !== "string") continue;
        if (row.seq > lastSeq) lastSeq = row.seq;
        const data = Buffer.from(row.data, "base64");
        chunks.push({
          seq: row.seq,
          ts: typeof row.ts === "number" ? row.ts : 0,
          dir: (row.dir as Chunk["dir"]) ?? "out",
          source: (row.source as Chunk["source"]) ?? "system",
          data: new Uint8Array(data),
          text: data.toString("utf8"),
          binary: false,
        });
      }
      return { chunks, lastSeq, reachedStart: start === 0, bytesRead: length };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  /**
   * 读取 journal 尾部用于重启恢复：最多读取 maxBytes 的历史 chunk（至少额外覆盖 1MiB，确保拿到最后一行），
   * 按旧备份 → 当前文件顺序合并；返回按 seq 升序的 chunk 与最后一条记录的 seq。
   */
  async readTail(maxBytes: number): Promise<{ chunks: Chunk[]; lastSeq: number }> {
    await this.flush();
    const files = this.dataFiles();
    if (files.length === 0) return { chunks: [], lastSeq: 0 };
    let remaining = Math.max(0, Math.floor(maxBytes), 1024 * 1024);
    const chunks: Chunk[] = [];
    let lastSeq = 0;
    for (let i = files.length - 1; i >= 0; i -= 1) {
      if (remaining <= 0) break;
      const seg = await this.readTailSegment(files[i]!, remaining);
      lastSeq = Math.max(lastSeq, seg.lastSeq);
      if (seg.chunks.length > 0) chunks.unshift(...seg.chunks);
      if (!seg.reachedStart) break;
      remaining -= seg.bytesRead;
    }
    return { chunks, lastSeq };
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
  createdAt?: number;
  createdByActor?: string;
  createdByConnectionId?: string | null;
}

/** 保存会话元数据（含 lastSeq），供 --restore 时恢复会话与续接 seq。 */
export class SessionMetaStore {
  private readonly file: string;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, "sessions.json");
  }

  async load(): Promise<Record<string, SessionMeta>> {
    try {
      const raw = await fsp.readFile(this.file, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      return parsed as Record<string, SessionMeta>;
    } catch {
      return {};
    }
  }

  async save(meta: Record<string, SessionMeta>): Promise<void> {
    // 先写临时文件再原子替换，避免崩溃/并发时留下半截 sessions.json。
    const tmp = `${this.file}.tmp-${process.pid}`;
    await fsp.writeFile(tmp, JSON.stringify(meta, null, 2), "utf8");
    await fsp.rename(tmp, this.file);
  }
}
