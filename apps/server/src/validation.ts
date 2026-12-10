import { eventId, type Level, type TraceSpiderEvent } from '@tracespider/core';

const levels = new Set<Level>(['fatal', 'error', 'warning', 'info', 'debug']);

export function parseEvent(input: unknown): TraceSpiderEvent {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Event must be an object');
  const value = input as Partial<TraceSpiderEvent>;
  const timestamp = value.timestamp ? new Date(value.timestamp) : new Date();
  if (Number.isNaN(timestamp.getTime())) throw new Error('Invalid event timestamp');
  if (!value.exception && !value.message) throw new Error('Event requires exception or message');
  return {
    ...value,
    event_id: typeof value.event_id === 'string' && /^[a-f0-9]{32}$/.test(value.event_id) ? value.event_id : eventId(),
    timestamp: timestamp.toISOString(),
    platform: value.platform === 'node' || value.platform === 'other' ? value.platform : 'javascript',
    level: levels.has(value.level as Level) ? value.level as Level : 'error',
    environment: String(value.environment ?? 'production').slice(0, 128),
    release: value.release ? String(value.release).slice(0, 256) : undefined,
    sdk: value.sdk?.name ? { name: String(value.sdk.name).slice(0, 128), version: String(value.sdk.version).slice(0, 64) } : { name: 'unknown', version: 'unknown' },
    tags: object(value.tags),
    contexts: object(value.contexts),
    breadcrumbs: Array.isArray(value.breadcrumbs) ? value.breadcrumbs.slice(-100) : [],
    user: value.user,
    exception: value.exception,
    message: value.message ? String(value.message).slice(0, 4096) : undefined,
  } as TraceSpiderEvent;
}

function object(value: unknown): Record<string, never> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, never> : {};
}
