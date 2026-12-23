/**
 * 左侧会话卡片顺序的纯函数（便于单测）：
 * - applySessionOrder 按 localStorage 保存的 id 顺序重排当前会话；未记录的会话保持后端顺序追加在末尾；
 * - parseSessionOrder 容错解析存储值，只接受非空字符串数组。
 */

/** 按保存的会话 ID 顺序重排；未知/已删除 ID 自动忽略，新会话按原顺序追加在已知会话之后。 */
export function applySessionOrder<T extends { id: string }>(sessions: readonly T[], order: readonly string[]): T[] {
  if (order.length === 0) return [...sessions];
  const rank = new Map<string, number>();
  for (let i = 0; i < order.length; i += 1) {
    const id = order[i];
    if (id !== undefined && !rank.has(id)) rank.set(id, i);
  }
  return sessions
    .map((session, index) => ({ session, index, rank: rank.get(session.id) }))
    .sort((a, b) => {
      const ar = a.rank;
      const br = b.rank;
      if (ar !== undefined && br !== undefined) return ar - br;
      if (ar !== undefined) return -1;
      if (br !== undefined) return 1;
      return a.index - b.index;
    })
    .map((entry) => entry.session);
}

/** 解析 localStorage 中的会话顺序值；损坏数据安全回退为空数组。 */
export function parseSessionOrder(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}
