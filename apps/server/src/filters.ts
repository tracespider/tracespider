import type { TraceSpiderEvent } from '@tracespider/core';

export function isInboundNoise(event: TraceSpiderEvent): boolean {
  const message = event.exception?.values.at(-1)?.value ?? event.message ?? '';
  if (/^(?:Script error\.?|ResizeObserver loop (?:completed with undelivered notifications|limit exceeded))/i.test(message)) return true;
  const frames = event.exception?.values.flatMap((exception) => exception.stacktrace?.frames ?? []) ?? [];
  if (frames.some((frame) => /^(?:chrome|moz|safari)-extension:\/\//.test(frame.abs_path ?? frame.filename ?? ''))) return true;
  const userAgent = String(event.contexts.browser?.name ?? event.request?.headers?.['user-agent'] ?? '');
  return /(?:Googlebot|Bingbot|Baiduspider|DuckDuckBot|YandexBot)/i.test(userAgent);
}

export function isLikelyExternalError(event: TraceSpiderEvent): boolean {
  const message = event.exception?.values.at(-1)?.value ?? event.message ?? '';
  return /(?:Failed to fetch|NetworkError|Network request failed|Load failed|AbortError|ECONNRESET|ETIMEDOUT|Third-party.*timeout)/i.test(message);
}
