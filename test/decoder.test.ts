import { describe, it, expect } from "vitest";
import { StreamingDecoder, stripAnsi, MatchWindow } from "../src/core/decoder";

describe("StreamingDecoder", () => {
  it("UTF-8 中文被切在两个 chunk 之间不产生替换字符", () => {
    const d = new StreamingDecoder("utf8");
    const buf = new TextEncoder().encode("你好");
    const a = d.feed(buf.subarray(0, 2));
    const b = d.feed(buf.subarray(2));
    expect(a.binary).toBe(false);
    expect(b.binary).toBe(false);
    expect(a.text + b.text).toBe("你好");
  });

  it("GBK 解码", () => {
    const d = new StreamingDecoder("gbk");
    expect(d.feed(Buffer.from([0xc4, 0xe3])).text).toBe("你");
  });

  it("非法字节标记 binary", () => {
    const d = new StreamingDecoder("utf8");
    expect(d.feed(Buffer.from([0xff, 0xfe])).binary).toBe(true);
  });

  it("binary 编码一律标记", () => {
    expect(new StreamingDecoder("binary").feed(Buffer.from("a")).binary).toBe(true);
  });
});

describe("stripAnsi", () => {
  it("剥离颜色与光标序列", () => {
    expect(stripAnsi("\x1b[32mok\x1b[0m")).toBe("ok");
    expect(stripAnsi("a\x1b[2Kb")).toBe("ab");
  });
});

describe("MatchWindow", () => {
  it("跨两次 push 命中 pattern", () => {
    const w = new MatchWindow(64);
    w.push("login: ");
    w.push("admin");
    expect(/login:\s*\w+/.test(w.value)).toBe(true);
  });

  it("只保留尾部 size 个字符", () => {
    const w = new MatchWindow(4);
    w.push("abcdefgh");
    expect(w.value).toBe("efgh");
  });
});
