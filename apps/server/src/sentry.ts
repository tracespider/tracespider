import type { Breadcrumb, DebugImage, ExceptionValue, TraceSpiderEvent } from '@tracespider/core';

const NEWLINE = 0x0a;

/**
 * Parses a Sentry envelope: an envelope header line, then items made of a header line and a payload. A payload is
 * `length` bytes long when the item header says so (attachments can contain newlines), otherwise it ends at the next
 * newline. Only `event` items are returned; malformed event payloads are skipped.
 */
export function parseSentryEnvelope(body: Buffer | string): TraceSpiderEvent[] {
  const buffer = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  const events: TraceSpiderEvent[] = [];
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
    if (header.type !== 'event' || !payload.length) continue;
    try { events.push(sentryEvent(JSON.parse(payload.toString('utf8')))); } catch { /* Skip a malformed event item. */ }
  }
  return events;
}

function sentryEvent(input: Record<string, unknown>): TraceSpiderEvent {
  const exception = input.exception as { values?: Array<Record<string, unknown>> } | undefined;
  const values: ExceptionValue[] = (exception?.values ?? []).map((error) => ({
    type: String(error.type ?? 'Error'), value: String(error.value ?? ''),
    stacktrace: error.stacktrace as ExceptionValue['stacktrace'],
    mechanism: error.mechanism as ExceptionValue['mechanism'],
  }));
  const log = input.logentry as { formatted?: string; message?: string } | undefined;
  const breadcrumbs = Array.isArray(input.breadcrumbs) ? input.breadcrumbs : (input.breadcrumbs as { values?: unknown[] } | undefined)?.values ?? [];
  return {
    event_id: String(input.event_id ?? ''), timestamp: timestamp(input.timestamp),
    platform: input.platform === 'node' ? 'node' : input.platform === 'javascript' ? 'javascript' : 'other',
    level: (['fatal', 'error', 'warning', 'info', 'debug'].includes(String(input.level)) ? input.level : 'error') as TraceSpiderEvent['level'],
    message: log?.formatted ?? log?.message ?? (typeof input.message === 'string' ? input.message : undefined),
    logger: typeof input.logger === 'string' ? input.logger : undefined,
    release: input.release ? String(input.release) : undefined,
    environment: String(input.environment ?? 'production'),
    server_name: input.server_name ? String(input.server_name) : undefined,
    transaction: input.transaction ? String(input.transaction) : undefined,
    trace_id: traceId(input.contexts),
    sdk: input.sdk && typeof input.sdk === 'object' ? { name: String((input.sdk as { name?: unknown }).name ?? 'sentry'), version: String((input.sdk as { version?: unknown }).version ?? 'unknown') } : { name: 'sentry', version: 'unknown' },
    user: input.user as TraceSpiderEvent['user'],
    tags: Object.fromEntries(Object.entries(input.tags ?? {}).map(([key, value]) => [key, String(value)])),
    contexts: (input.contexts ?? {}) as TraceSpiderEvent['contexts'],
    extra: input.extra as TraceSpiderEvent['extra'],
    request: input.request as TraceSpiderEvent['request'],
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
    level: (['fatal', 'error', 'warning', 'info', 'debug'].includes(String(input.level)) ? input.level : 'info') as Breadcrumb['level'],
    message: String(input.message ?? ''), data: input.data as Breadcrumb['data'],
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
