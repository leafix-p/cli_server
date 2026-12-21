import type { FastifyRequest } from "fastify";

/**
 * 内部 app.inject 调用的取消信号关联：
 * light-my-request 的 inject signal 不会触发真实路由的 aborted/close 事件，
 * 因此通过内部请求头 + 模块级 map 把外部 MCP 请求的 AbortSignal 接到
 * 内嵌 REST 路由的等待取消逻辑上。仅对 isLightMyRequest 的内部请求生效。
 */
const signals = new Map<string, AbortSignal>();

export function registerInjectSignal(id: string, signal: AbortSignal): void {
  signals.set(id, signal);
}

export function unregisterInjectSignal(id: string): void {
  signals.delete(id);
}

export function linkInjectAbort(req: FastifyRequest, onAbort: () => void): () => void {
  if ((req.raw as { isLightMyRequest?: boolean }).isLightMyRequest !== true) return () => {};
  const raw = req.headers["x-ttyhub-abort-id"];
  const id = Array.isArray(raw) ? raw[0] : raw;
  if (!id) return () => {};
  const signal = signals.get(id);
  if (!signal) return () => {};
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}
