import { describe, it, expect } from "vitest";
import { applySessionOrder, parseSessionOrder } from "../web/session-order";

const sessions = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];

describe("web 会话卡片拖拽排序", () => {
  it("没有保存顺序时保持后端原顺序并返回新数组", () => {
    const result = applySessionOrder(sessions, []);
    expect(result.map((s) => s.id)).toEqual(["a", "b", "c", "d"]);
    expect(result).not.toBe(sessions);
  });

  it("按保存的 id 顺序重排，新会话按后端顺序追加在末尾", () => {
    expect(applySessionOrder(sessions, ["c", "b"]).map((s) => s.id)).toEqual(["c", "b", "a", "d"]);
    expect(applySessionOrder(sessions, ["d", "a"]).map((s) => s.id)).toEqual(["d", "a", "b", "c"]);
  });

  it("忽略已删除或未知的 id，重复 id 以首次出现为准", () => {
    expect(applySessionOrder(sessions, ["x", "c", "y"]).map((s) => s.id)).toEqual(["c", "a", "b", "d"]);
    expect(applySessionOrder(sessions, ["b", "a", "b"]).map((s) => s.id)).toEqual(["b", "a", "c", "d"]);
  });

  it("不修改传入的会话数组", () => {
    const input = [...sessions];
    applySessionOrder(input, ["d", "c", "b", "a"]);
    expect(input.map((s) => s.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("容错解析本地保存的顺序值", () => {
    expect(parseSessionOrder(null)).toEqual([]);
    expect(parseSessionOrder("")).toEqual([]);
    expect(parseSessionOrder("not-json")).toEqual([]);
    expect(parseSessionOrder('{"a":1}')).toEqual([]);
    expect(parseSessionOrder('"single"')).toEqual([]);
    expect(parseSessionOrder('["b","a"]')).toEqual(["b", "a"]);
    expect(parseSessionOrder('["a",1,null,"","b",{}]')).toEqual(["a", "b"]);
  });
});
