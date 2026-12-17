/** 会话已被其它客户端删除或引擎重启后丢失：API 错误码或带前缀的消息都应视为已关闭。 */
export function isSessionNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; message?: unknown };
  return (
    record.code === "SESSION_NOT_FOUND" ||
    (typeof record.message === "string" && record.message.startsWith("SESSION_NOT_FOUND"))
  );
}
