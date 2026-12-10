import type { JsonObject, TraceSpiderEvent } from './types.js';

export const DEFAULT_DENY_KEYS = [
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'password', 'passwd',
  'secret', 'token', 'access_token', 'refresh_token', 'api_key', 'apikey', 'private_key',
  'credit_card', 'card_number', 'cvv', 'ssn', 'sessionid',
];

export function redact(value: unknown, denyKeys: string[] = DEFAULT_DENY_KEYS): unknown {
  const denied = new Set(denyKeys.map((key) => key.toLowerCase()));
  const seen = new WeakSet<object>();
  const visit = (input: unknown, depth: number): unknown => {
    if (input == null || typeof input === 'boolean' || typeof input === 'number') return input;
    if (typeof input === 'bigint') return String(input);
    if (typeof input === 'string') return input.length > 16_384 ? `${input.slice(0, 16_384)}…[truncated]` : input;
    if (typeof input === 'function' || typeof input === 'symbol') return String(input);
    if (input instanceof Error) return { name: input.name, message: input.message, stack: input.stack };
    if (depth > 8) return '[Max depth]';
    if (seen.has(input as object)) return '[Circular]';
    seen.add(input as object);
    if (Array.isArray(input)) return input.slice(0, 200).map((item) => visit(item, depth + 1));
    const output: JsonObject = {};
    for (const [key, item] of Object.entries(input as object).slice(0, 200)) {
      output[key] = denied.has(key.toLowerCase()) ? '[Filtered]' : visit(item, depth + 1);
    }
    return output;
  };
  return visit(value, 0);
}

export function sanitizeUrl(value: string): string {
  try {
    const url = new URL(value, 'http://relative.local');
    url.username = '';
    url.password = '';
    for (const key of [...url.searchParams.keys()]) {
      if (DEFAULT_DENY_KEYS.some((denied) => key.toLowerCase().includes(denied))) {
        url.searchParams.set(key, '[Filtered]');
      }
    }
    return value.startsWith('http') ? url.toString() : `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return value.slice(0, 2048);
  }
}

export function sanitizeEvent(event: TraceSpiderEvent, denyKeys?: string[]): TraceSpiderEvent {
  const clean = redact(event, denyKeys) as TraceSpiderEvent;
  if (clean.request?.url) clean.request.url = sanitizeUrl(clean.request.url);
  if (clean.request?.query_string && typeof clean.request.query_string === 'string') {
    clean.request.query_string = sanitizeUrl(`http://query.local/?${clean.request.query_string}`).replace(/^\/\?/, '');
  }
  return clean;
}
