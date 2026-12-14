import iconv from "iconv-lite";
import type { Encoding } from "./types";

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

export interface DecodeResult {
  text: string;
  binary: boolean;
}

/**
 * 流式解码器：跨 chunk 保留不完整的多字节序列。
 * binary 判定采用「解码结果含 U+FFFD」的实用启发式（原字节恰好是 UTF-8 的 U+FFFD 时会误判，可接受）。
 */
export class StreamingDecoder {
  private utf8: TextDecoder | null = null;
  private gbk: iconv.DecoderStream | null = null;

  constructor(private readonly encoding: Encoding) {
    if (encoding === "utf8") this.utf8 = new TextDecoder("utf-8");
    if (encoding === "gbk") this.gbk = iconv.getDecoder("gbk");
  }

  feed(bytes: Uint8Array): DecodeResult {
    if (this.encoding === "binary") return { text: "", binary: true };
    if (this.encoding === "gbk") {
      const text = this.gbk!.write(Buffer.from(bytes));
      return { text, binary: text.includes("\uFFFD") };
    }
    const text = this.utf8!.decode(bytes, { stream: true });
    return { text, binary: text.includes("\uFFFD") };
  }

  reset(): void {
    if (this.utf8) this.utf8 = new TextDecoder("utf-8");
    if (this.gbk) this.gbk = iconv.getDecoder("gbk");
  }
}

/** 跨 chunk 的匹配窗口：保留尾部 size 个字符，防止 pattern 恰好跨越边界时漏匹配。 */
export class MatchWindow {
  private buf = "";

  constructor(private readonly size = 4096) {}

  push(text: string): string {
    this.buf += text;
    if (this.buf.length > this.size) {
      this.buf = this.buf.slice(this.buf.length - this.size);
    }
    return this.buf;
  }

  get value(): string {
    return this.buf;
  }

  reset(): void {
    this.buf = "";
  }
}
