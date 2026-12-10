import type { Breadcrumb, DebugImage, ExceptionValue, TraceSpiderEvent } from '@tracespider/core';

const NEWLINE = 0x0a;

/** A Release Health session update from a Sentry SDK. */
export interface SentrySession { session_id: string; release: string; environment: string; started_at: string; status: 'ok' | 'crashed' }

/**
 * Parses a Sentry envelope: an envelope header line, then items made of a header line and a payload. A payload is
 * `length` bytes long when the item header says so (attachments can contain newlines), otherwise it ends at the next
 * newline. `event` and `session` items are returned; other item types and malformed payloads are skipped.
 */
export function parseSentryEnvelope(body: Buffer | string): { events: TraceSpiderEvent[]; sessions: SentrySession[] } {
  const buffer = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  const events: TraceSpiderEvent[] = [];
  const sessions: SentrySession[] = [];
  const lineEnd = (from: number) => { const end = buffer.indexOf(NEWLINE, from); return end === -1 ? buffer.length : end; };
  let offset = lineEnd(0) + 1;
  while (offset < buffer.length) {
    const headerEnd = lineEnd(offset);
    const headerText = buffer.subarray(offset, headerEnd).toString('utf8').trim();
    offset = headerEnd + 1;
    if (!headerText) continue;
    let header: { type?: string; length?: number };
    try { header = JSON.parse(headerText); } catch { break; } // Without a valid item header the remaining items cannot be located.
    let payload: Buffer;
    if (typeof header.length === 'number' && header.length >= 0) {
      payload = buffer.subarray(offset, offset + header.length);
      offset += header.length;
      if (buffer[offset] === NEWLINE) offset++;
    } else {
      const payloadEnd = lineEnd(offset);
      payload = buffer.subarray(offset, payloadEnd);
      offset = payloadEnd + 1;
    }
    if ((header.type !== 'event' && header.type !== 'session') || !payload.length) continue;
    try {
      const item = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
      if (header.type === 'event') events.push(fromSentryEvent(item));
      else { const session = sentrySession(item); if (session) sessions.push(session); }
    } catch { /* Skip a malformed item. */ }
  }
  return { events, sessions };
}

/** Converts an event in the Sentry protocol (from an envelope or the legacy store endpoint) to a TraceSpider event. */
export function fromSentryEvent(input: Record<string, unknown>): TraceSpiderEvent {
  const exception = input.exception as { values?: Array<Record<string, unknown>> } | undefined;
  const values: ExceptionValue[] = (exception?.values ?? []).map((error) => ({
    type: String(error.type ?? 'Error'), value: String(error.value ?? ''),
    stacktrace: error.stacktrace as ExceptionValue['stacktrace'],
    mechanism: error.mechanism as ExceptionValue['mechanism'],
  }));
  const log = (input.logentry ?? (input.message && typeof input.message === 'object' ? input.message : undefined)) as { formatted?: string; message?: string } | undefined;
  const breadcrumbs = Array.isArray(input.breadcrumbs) ? input.breadcrumbs : (input.breadcrumbs as { values?: unknown[] } | undefined)?.values ?? [];
  return {
    event_id: String(input.event_id ?? ''), timestamp: timestamp(input.timestamp),
    platform: input.platform === 'node' ? 'node' : input.platform === 'javascript' ? 'javascript' : 'other',
    level: level(input.level, 'error'),
    message: log?.formatted ?? log?.message ?? (typeof input.message === 'string' ? input.message : undefined),
    logger: typeof input.logger === 'string' ? input.logger : undefined,
    release: input.release ? String(input.release) : undefined,
    environment: String(input.environment ?? 'production'),
    server_name: input.server_name ? String(input.server_name) : undefined,
    transaction: input.transaction ? String(input.transaction) : undefined,
    trace_id: traceId(input.contexts),
    sdk: input.sdk && typeof input.sdk === 'object' ? { name: String((input.sdk as { name?: unknown }).name ?? 'sentry'), version: String((input.sdk as { version?: unknown }).version ?? 'unknown') } : { name: 'sentry', version: 'unknown' },
    user: user(input.user),
    tags: Object.fromEntries((Array.isArray(input.tags) ? input.tags.filter((pair) => Array.isArray(pair) && pair.length === 2) : Object.entries(input.tags ?? {})).map(([key, value]) => [String(key), String(value)])),
    contexts: (input.contexts ?? {}) as TraceSpiderEvent['contexts'],
    extra: input.extra as TraceSpiderEvent['extra'],
    request: request(input.request),
    breadcrumbs: breadcrumbs.map((crumb) => breadcrumb(crumb as Record<string, unknown>)),
    exception: values.length ? { values } : undefined,
    fingerprint: Array.isArray(input.fingerprint) ? input.fingerprint.map(String) : undefined,
    debug_meta: debugMeta(input.debug_meta),
  };
}

function debugMeta(input: unknown): TraceSpiderEvent['debug_meta'] {
  const images = (input as { images?: unknown } | undefined)?.images;
  if (!Array.isArray(images)) return undefined;
  const sourceMaps = images.filter((image): image is DebugImage => image?.type === 'sourcemap' && typeof image.code_file === 'string' && typeof image.debug_id === 'string')
    .slice(0, 100)
    .map((image) => ({ type: 'sourcemap' as const, code_file: image.code_file, debug_id: image.debug_id }));
  return sourceMaps.length ? { images: sourceMaps } : undefined;
}

function breadcrumb(input: Record<string, unknown>): Breadcrumb {
  return {
    timestamp: timestamp(input.timestamp), category: String(input.category ?? 'default'),
    type: (['navigation', 'http', 'user', 'console', 'error', 'default'].includes(String(input.type)) ? input.type : 'default') as Breadcrumb['type'],
    level: level(input.level, 'info'),
    message: String(input.message ?? ''), data: input.data as Breadcrumb['data'],
  };
}
function level(value: unknown, fallback: TraceSpiderEvent['level']): TraceSpiderEvent['level'] {
  if (value === 'log') return 'info';
  return (['fatal', 'error', 'warning', 'info', 'debug'].includes(String(value)) ? value : fallback) as TraceSpiderEvent['level'];
}

/** `{{auto}}` asks Sentry to fill in the client IP. TraceSpider doesn't store client IPs, so the placeholder is dropped. */
function user(value: unknown): TraceSpiderEvent['user'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { ip_address: ip, ...rest } = value as NonNullable<TraceSpiderEvent['user']>;
  return ip && ip !== '{{auto}}' ? { ...rest, ip_address: ip } : rest;
}

/** Sentry sends headers as an object or as `[name, value]` pairs. */
function request(value: unknown): TraceSpiderEvent['request'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const input = value as NonNullable<TraceSpiderEvent['request']> & { headers?: unknown };
  const headers = Array.isArray(input.headers)
    ? Object.fromEntries(input.headers.filter((pair) => Array.isArray(pair) && pair.length === 2).map(([name, text]) => [String(name), String(text)]))
    : input.headers as Record<string, string> | undefined;
  return { ...input, headers };
}

/** Sessions report `crashed` once an unhandled error ends them; every other status counts as a healthy session. */
function sentrySession(input: Record<string, unknown>): SentrySession | undefined {
  const attrs = (input.attrs ?? {}) as { release?: unknown; environment?: unknown };
  if (typeof input.sid !== 'string' || !input.sid || !attrs.release) return undefined;
  return {
    session_id: input.sid.slice(0, 128), release: String(attrs.release).slice(0, 256), environment: String(attrs.environment ?? 'production').slice(0, 128),
    started_at: timestamp(input.started), status: input.status === 'crashed' ? 'crashed' : 'ok',
  };
}

/** Sentry timestamps are Unix seconds or RFC 3339 strings. Missing or invalid values fall back to the receive time. */
function timestamp(value: unknown): string {
  const date = typeof value === 'number' ? new Date(value * 1000) : typeof value === 'string' && value ? new Date(value) : new Date();
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}
function traceId(contexts: unknown): string | undefined {
  const trace = (contexts as { trace?: { trace_id?: unknown } } | undefined)?.trace?.trace_id;
  return trace ? String(trace) : undefined;
}
