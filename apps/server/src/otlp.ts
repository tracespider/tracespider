import { eventId, parseStack, type ExceptionValue, type Level, type TraceSpiderEvent } from '@tracespider/core';

interface OtlpValue { stringValue?: string; intValue?: number | string; doubleValue?: number; boolValue?: boolean; arrayValue?: unknown; kvlistValue?: unknown }
interface OtlpAttribute { key: string; value?: OtlpValue }
interface OtlpLog { severityNumber?: number; severityText?: string; timeUnixNano?: string; observedTimeUnixNano?: string; traceId?: string; body?: OtlpValue; attributes?: OtlpAttribute[] }

const SEVERITY_TEXT: Record<string, Level> = {
  trace: 'debug', debug: 'debug', info: 'info', information: 'info', notice: 'info',
  warn: 'warning', warning: 'warning', error: 'error', err: 'error',
  fatal: 'fatal', critical: 'fatal', crit: 'fatal', alert: 'fatal', emergency: 'fatal', emerg: 'fatal',
};

/**
 * Converts OTLP/JSON log records into events. TraceSpider tracks errors, not general logs, so only records with an
 * `exception.*` attribute or a severity of ERROR or higher become events; the others are counted in `skipped`.
 */
export function parseOtlpLogs(input: unknown, publicKey: string): { events: TraceSpiderEvent[]; skipped: number } {
  const events: TraceSpiderEvent[] = [];
  let skipped = 0;
  for (const resource of (input as { resourceLogs?: Array<Record<string, unknown>> } | null)?.resourceLogs ?? []) {
    const resourceAttributes = attributes((resource.resource as { attributes?: OtlpAttribute[] } | undefined)?.attributes);
    for (const scope of (resource.scopeLogs as Array<Record<string, unknown>> | undefined) ?? []) {
      for (const record of (scope.logRecords as OtlpLog[] | undefined) ?? []) {
        const values = attributes(record.attributes);
        const hasException = Boolean(values['exception.type'] || values['exception.message'] || values['exception.stacktrace']);
        const level = severity(record);
        if (!hasException && level !== 'error' && level !== 'fatal') { skipped++; continue; }
        const message = values['exception.message'] ?? text(record.body) ?? 'OTel log';
        const rawStack = values['exception.stacktrace'];
        const exception: ExceptionValue | undefined = hasException
          ? { type: values['exception.type'] ?? 'Error', value: message, rawStack, stacktrace: rawStack ? { frames: parseStack(rawStack) } : undefined }
          : undefined;
        const nanos = record.timeUnixNano && record.timeUnixNano !== '0' ? record.timeUnixNano : record.observedTimeUnixNano;
        const traceId = /^[0-9a-f]{32}$/i.test(record.traceId ?? '') && !/^0+$/.test(record.traceId!) ? record.traceId!.toLowerCase() : values.trace_id;
        events.push({
          event_id: eventId(), timestamp: nanos ? new Date(Number(BigInt(nanos) / 1_000_000n)).toISOString() : new Date().toISOString(), platform: 'other',
          level: level ?? 'error',
          message: exception ? undefined : message, exception: exception ? { values: [exception] } : undefined,
          release: resourceAttributes['service.version'], commit: resourceAttributes['vcs.revision'],
          environment: resourceAttributes['deployment.environment.name'] ?? resourceAttributes['deployment.environment'] ?? 'production',
          server_name: resourceAttributes['service.name'], trace_id: traceId,
          sdk: { name: 'otlp', version: '1' }, tags: {}, contexts: { otel: { resource: resourceAttributes, scope: (scope.scope as { name?: string } | undefined)?.name, public_key_id: publicKey.slice(0, 8) } },
          breadcrumbs: [],
        });
      }
    }
  }
  return { events, skipped };
}

function severity(record: OtlpLog): Level | undefined {
  const number = Number(record.severityNumber);
  if (number >= 21) return 'fatal';
  if (number >= 17) return 'error';
  if (number >= 13) return 'warning';
  if (number >= 9) return 'info';
  if (number >= 1) return 'debug';
  return SEVERITY_TEXT[record.severityText?.trim().toLowerCase() ?? ''];
}

function text(value: OtlpValue | undefined): string | undefined {
  if (!value) return undefined;
  if (value.stringValue !== undefined) return value.stringValue;
  const scalar = value.intValue ?? value.doubleValue ?? value.boolValue;
  if (scalar !== undefined) return String(scalar);
  return value.arrayValue || value.kvlistValue ? JSON.stringify(value.arrayValue ?? value.kvlistValue).slice(0, 4096) : undefined;
}

function attributes(input: OtlpAttribute[] | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const attribute of input ?? []) {
    const value = text(attribute.value);
    if (typeof attribute.key === 'string' && value !== undefined) result[attribute.key] = value;
  }
  return result;
}
