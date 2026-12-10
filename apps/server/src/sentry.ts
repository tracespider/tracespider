import type { Breadcrumb, ExceptionValue, TraceSpiderEvent } from '@tracespider/core';

export function parseSentryEnvelope(body: string): TraceSpiderEvent[] {
  const lines = body.split('\n');
  const events: TraceSpiderEvent[] = [];
  for (let index = 1; index < lines.length; index++) {
    if (!lines[index].trim()) continue;
    let header: { type?: string; length?: number };
    try { header = JSON.parse(lines[index]); } catch { continue; }
    const payload = lines[++index];
    if (header.type !== 'event' || !payload) continue;
    events.push(sentryEvent(JSON.parse(payload)));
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
  };
}

function breadcrumb(input: Record<string, unknown>): Breadcrumb {
  return {
    timestamp: timestamp(input.timestamp), category: String(input.category ?? 'default'),
    type: (['navigation', 'http', 'user', 'console', 'error', 'default'].includes(String(input.type)) ? input.type : 'default') as Breadcrumb['type'],
    level: (['fatal', 'error', 'warning', 'info', 'debug'].includes(String(input.level)) ? input.level : 'info') as Breadcrumb['level'],
    message: String(input.message ?? ''), data: input.data as Breadcrumb['data'],
  };
}
function timestamp(value: unknown): string { return typeof value === 'number' ? new Date(value * 1000).toISOString() : new Date(String(value ?? Date.now())).toISOString(); }
function traceId(contexts: unknown): string | undefined {
  const trace = (contexts as { trace?: { trace_id?: unknown } } | undefined)?.trace?.trace_id;
  return trace ? String(trace) : undefined;
}
