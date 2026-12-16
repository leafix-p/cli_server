import { describe, it, expect } from "vitest";
import { Session } from "../src/core/session";
import { tailView } from "../src/server/routes/read";

const enc = new TextEncoder();

function mk(out: Array<string | Uint8Array> = [], ringBytes = 4096, encoding?: "utf8" | "binary"): Session {
  const s = new Session({
    id: "t1",
    kind: "shell",
    params: {},
    createdBy: "operator",
    ringBytes,
    encoding,
  });
  s.setState("running");
  for (const item of out) {
    s.appendOut(typeof item === "string" ? enc.encode(item) : item, "process");
  }
  return s;
}

const tailText = (s: Session, n: number, stripAnsi = false) => tailView(s, n, stripAnsi);

describe("tailLines 精确语义（tailView）", () => {
  it("空会话/无 out chunk：chunks=[]、text=''、returnedLines=0、truncated=false、evicted=false，保留标准字段", () => {
    const s = mk([]);
    const v = tailText(s, 5);
    expect(v).toEqual({
      chunks: [],
      cursor: 0,
      dropped: null,
      more: false,
      matched: null,
      timedOut: false,
      state: "running",
      tail: { lines: 5, returnedLines: 0, text: "", truncated: false, evicted: false },
    });
    expect(v.more).toBe(false);
    expect(v.matched).toBeNull();
    expect(v.timedOut).toBe(false);
  });

  it("行定义：a\\nb\\n→2 行；a\\nb→2 行；a\\n\\nb→3 行；末尾换行不产生额外空行；N 大于行数全取且不含截断", () => {
    expect(tailText(mk(["a\nb\n"]), 1).tail).toEqual({
      lines: 1,
      returnedLines: 1,
      text: "b\n",
      truncated: true,
      evicted: false,
    });
    const all = tailText(mk(["a\nb\n"]), 2);
    expect(all.tail).toEqual({ lines: 2, returnedLines: 2, text: "a\nb\n", truncated: false, evicted: false });
    expect(tailText(mk(["a\nb\n"]), 99).tail).toEqual({
      lines: 99,
      returnedLines: 2,
      text: "a\nb\n",
      truncated: false,
      evicted: false,
    });
    expect(tailText(mk(["a\nb"]), 1).tail.text).toBe("b");
    expect(tailText(mk(["a\nb"]), 2).tail.text).toBe("a\nb");
    const three = tailText(mk(["a\n\nb"]), 2);
    expect(three.tail.returnedLines).toBe(2);
    expect(three.tail.text).toBe("\nb");
    expect(three.tail.truncated).toBe(true);
    expect(tailText(mk(["a\n\nb"]), 3).tail).toEqual({
      lines: 3,
      returnedLines: 3,
      text: "a\n\nb",
      truncated: false,
      evicted: false,
    });
  });

  it("空行与只有换行：'\\n' 计 1 个空行；'a\\n\\n' 计 2 行且 N=1 返回最后一个换行", () => {
    const nl = tailText(mk(["\n"]), 1);
    expect(nl.tail).toEqual({ lines: 1, returnedLines: 1, text: "\n", truncated: false, evicted: false });
    const a2 = tailText(mk(["a\n\n"]), 1);
    expect(a2.tail).toEqual({ lines: 1, returnedLines: 1, text: "\n", truncated: true, evicted: false });
    const a2all = tailText(mk(["a\n\n"]), 2);
    expect(a2all.tail).toEqual({ lines: 2, returnedLines: 2, text: "a\n\n", truncated: false, evicted: false });
  });

  it("\\r\\n 作为行结束符保留在 text 中；单独 \\r 不是分隔符，末尾未换行提示符计为一行", () => {
    const crlf = tailText(mk(["a\r\nb\r\n"]), 1);
    expect(crlf.tail.text).toBe("b\r\n");
    expect(crlf.tail.returnedLines).toBe(1);
    expect(crlf.tail.truncated).toBe(true);
    expect(tailText(mk(["a\r\nb\r\n"]), 2).tail.text).toBe("a\r\nb\r\n");
    const lone = tailText(mk(["a\rb\nc"]), 2);
    expect(lone.tail.returnedLines).toBe(2);
    expect(lone.tail.text).toBe("a\rb\nc");
    expect(lone.tail.truncated).toBe(false);
    const promptSession = mk(["user@host:~$ ", "ls\r\nfile1\r\nfile2\r\nuser@host:~$ "]);
    const p = tailText(promptSession, 2);
    expect(p.tail.text).toBe("file2\r\nuser@host:~$ ");
    expect(p.tail.returnedLines).toBe(2);
    expect(p.tail.truncated).toBe(true);
  });

  it("跨 chunk 行先拼后切；首个相交 chunk 只裁剪 text，保留原 seq/ts/dir/source，不伪造字段", () => {
    const s = mk(["hel", "lo\nwor", "ld\nprompt>"]);
    const chunks = s.retainedChunks();
    const v = tailText(s, 2);
    expect(v.tail.text).toBe("world\nprompt>");
    expect(v.tail.returnedLines).toBe(2);
    expect(v.tail.truncated).toBe(true);
    expect(v.chunks.map((c) => c.seq)).toEqual([2, 3]);
    expect(v.chunks[0]!.text).toBe("wor");
    expect(v.chunks[1]!.text).toBe("ld\nprompt>");
    expect(v.chunks[0]!.ts).toBe(chunks[1]!.ts);
    expect(v.chunks[0]!.dir).toBe("out");
    expect(v.chunks[0]!.source).toBe("process");
    expect(v.chunks[0]!.binary).toBe(false);
    expect(v.tail.text).toBe(v.chunks.map((c) => c.text).join(""));
    expect(v.cursor).toBe(s.lastSeq);
    // 全取时从第一个 out chunk 开始，所有原字段不变
    const all = tailText(s, 3);
    expect(all.chunks.map((c) => c.seq)).toEqual([1, 2, 3]);
    expect(all.tail.text).toBe("hello\nworld\nprompt>");
    expect(all.chunks.map((c) => c.text).join("")).toBe(all.tail.text);
  });

  it("单 chunk 内裁剪只改首块 text；返回更多时中间空 chunk 可跳过/包含但不影响 tail.text", () => {
    const s = mk(["abc\ndef\nghi"]);
    const v = tailText(s, 1);
    expect(v.chunks).toHaveLength(1);
    expect(v.chunks[0]).toMatchObject({ seq: 1, dir: "out", source: "process", text: "ghi", binary: false });
    expect(v.tail.text).toBe("ghi");
    expect(v.cursor).toBe(1);

    // 空 out 文本 chunk 夹在中间（binary 编码下所有 text 为空→C==""；这里用空 Uint8Array 制造空文本）
    const s2 = mk(["line1\n", new Uint8Array(0), "line2\n", "line3\n"]);
    const v2 = tailText(s2, 2);
    expect(v2.tail.text).toBe("line2\nline3\n");
    expect(v2.chunks.map((c) => c.text).join("")).toBe(v2.tail.text);
    expect(v2.chunks[0]!.seq).toBe(3);
  });

  it("只统计 out：不包含 in/sys 文本，chunks 只含 out 且保留原 seq", () => {
    const s = mk(["out-a\n"]);
    s.appendIn(enc.encode("in-text\n"), "agent");
    s.appendSys("started", { pid: 1 });
    s.appendOut(enc.encode("out-b\n"), "process");
    const v = tailText(s, 1);
    expect(v.tail.returnedLines).toBe(1);
    expect(v.tail.text).toBe("out-b\n");
    expect(v.chunks.map((c) => c.dir)).toEqual(["out"]);
    expect(v.chunks[0]!.seq).toBe(4);
    const both = tailText(s, 2);
    expect(both.tail.text).toBe("out-a\nout-b\n");
    expect(both.chunks.map((c) => c.seq)).toEqual([1, 4]);
    expect(both.tail.text).toBe(both.chunks.map((c) => c.text).join(""));
  });

  it("stripAnsi 按 chunk 文本生效，仅影响派生文本，不改存储/seq；binary chunk 的 data 仍为完整原始字节", () => {
    const s = mk(["\x1b[31mred\x1b[0m\n", "plain\n"]);
    const stripped = tailText(s, 2, true);
    expect(stripped.tail.text).toBe("red\nplain\n");
    expect(stripped.chunks.map((c) => c.text).join("")).toBe(stripped.tail.text);
    expect(s.retainedChunks()[0]!.text).toBe("\x1b[31mred\x1b[0m\n");
    const raw = tailText(s, 2, false);
    expect(raw.tail.text).toBe("\x1b[31mred\x1b[0m\nplain\n");
    expect(stripped.cursor).toBe(raw.cursor);

    const binBytes = new Uint8Array([0x61, 0xff, 0x0a, 0x62]);
    const bs = mk([binBytes]);
    const bv = tailText(bs, 1);
    expect(bv.chunks[0]!.binary).toBe(true);
    expect(bv.chunks[0]!.text).toBe("b");
    expect(bv.chunks[0]!.data).toBe(Buffer.from(binBytes).toString("base64"));
    expect(bv.tail.text).toBe("b");
    expect(bv.tail.returnedLines).toBe(1);
    // binary 编码没有派生文本：C=="" → chunks=[]、returnedLines=0、truncated=false
    const emptyBinary = mk(["ignored"], 4096, "binary");
    const ev = tailText(emptyBinary, 3);
    expect(ev.chunks).toEqual([]);
    expect(ev.tail).toEqual({ lines: 3, returnedLines: 0, text: "", truncated: false, evicted: false });
    expect(ev.cursor).toBe(emptyBinary.lastSeq);
  });

  it("cursor=session.lastSeq：tail 后普通增量读取从新游标继续，不重读 tail 之前的块", () => {
    const s = mk(["one\n", "two\n"]);
    const v = tailText(s, 1);
    expect(v.cursor).toBe(2);
    expect(s.read0(v.cursor, 1024).chunks).toEqual([]);
    s.appendOut(enc.encode("three\n"), "process");
    const page = s.read0(v.cursor, 1024);
    expect(page.chunks.map((c) => c.text)).toEqual(["three\n"]);
  });

  it("ring 淘汰 out chunk：evicted=true；returnedLines<N 时 dropped={from:firstEvictedSeq,to:head}；否则 null", () => {
    // ringBytes=8：push "aaaa\n"(5) 后再 push "bbbb\n"(5) 淘汰 seq1(out)
    const s = mk(["aaaa\n", "bbbb\n"], 8);
    expect(s.firstEvictedOutSeq).toBe(1);
    expect(s.firstEvictedSeq).toBe(1);
    expect(s.head).toBe(2);
    const full = tailText(s, 1);
    expect(full.tail).toEqual({ lines: 1, returnedLines: 1, text: "bbbb\n", truncated: false, evicted: true });
    expect(full.dropped).toBeNull(); // 返回行数达到请求 N
    expect(full.chunks.map((c) => c.seq)).toEqual([2]);

    const short = tailText(s, 2);
    expect(short.tail).toEqual({ lines: 2, returnedLines: 1, text: "bbbb\n", truncated: false, evicted: true });
    expect(short.dropped).toEqual({ from: 1, to: 2 });

    // 多条淘汰时 from 始终是第一个被淘汰的 chunk seq（含 in/sys）
    const s2 = mk([], 8);
    s2.appendIn(enc.encode("abc\n"), "agent"); // seq1 (4)
    s2.appendOut(enc.encode("dddd\n"), "process"); // seq2 (5) → 淘汰 seq1(in)
    expect(s2.firstEvictedSeq).toBe(1);
    expect(s2.firstEvictedOutSeq).toBeNull();
    const noOutEvict = tailText(s2, 2);
    expect(noOutEvict.tail.evicted).toBe(false);
    expect(noOutEvict.dropped).toBeNull();
    expect(noOutEvict.tail.returnedLines).toBe(1);
    s2.appendOut(enc.encode("eeee\n"), "process"); // seq3 (5) → 淘汰 seq2(out)
    expect(s2.firstEvictedSeq).toBe(1);
    expect(s2.firstEvictedOutSeq).toBe(2);
    expect(s2.head).toBe(3);
    const ev = tailText(s2, 2);
    expect(ev.tail).toEqual({ lines: 2, returnedLines: 1, text: "eeee\n", truncated: false, evicted: true });
    expect(ev.dropped).toEqual({ from: 1, to: 3 });
    // N=1 返回行数达标 → dropped=null
    const evFull = tailText(s2, 1);
    expect(evFull.dropped).toBeNull();
    expect(evFull.tail.evicted).toBe(true);

    // 最后只剩空文本 out chunk 的极端淘汰：C=="" → chunks=[]、returnedLines=0，evicted 仍为 true
    const s3 = mk([], 8);
    s3.appendOut(enc.encode("12345\n"), "process"); // seq1
    s3.appendOut(new Uint8Array(0), "process"); // seq2 (0 bytes) → 不淘汰
    s3.appendOut(enc.encode("67890\n"), "process"); // seq3 → 淘汰 seq1(out), 保留 seq2(empty),seq3
    expect(s3.firstEvictedOutSeq).toBe(1);
    // C = "" + "67890\n" = "67890\n"，不是空
    expect(tailText(s3, 1).tail.text).toBe("67890\n");
  });

  it("tailLines 参数校验：仅接受整数 1..5000，其余 400 BAD_REQUEST", () => {
    const s = mk(["x\n"]);
    for (const bad of [0, -1, 1.5, 5001, 1e9, NaN, Infinity, "5", null, undefined, {}]) {
      let err: any;
      try {
        tailView(s, bad as never);
      } catch (e) {
        err = e;
      }
      expect(err?.code).toBe("BAD_REQUEST");
      expect(err?.status).toBe(400);
    }
    expect(tailView(s, 1).tail.lines).toBe(1);
    expect(tailView(s, 5000).tail.lines).toBe(5000);
    expect(tailView(s, 5000).tail.returnedLines).toBe(1);
    expect(tailView(s, 5000).tail.truncated).toBe(false);
  });

  it("tail.text 恒等于返回 chunks 的 text 拼接（多组随机切分/行数）", () => {
    const pieces = ["al", "pha\nbe", "ta\ngam", "ma\ndelta\n", "eps", "ilon", "\r\nzeta"];
    const s = mk(pieces);
    for (let n = 1; n <= 10; n++) {
      const v = tailText(s, n);
      expect(v.tail.text).toBe(v.chunks.map((c) => c.text).join(""));
      expect(v.tail.returnedLines).toBe(Math.min(n, 6));
      expect(v.tail.lines).toBe(n);
    }
  });
});
