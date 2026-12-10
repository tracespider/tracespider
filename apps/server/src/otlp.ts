import { eventId, parseStack, type ExceptionValue, type TraceSpiderEvent } from '@tracespider/core';

interface OtlpAttribute { key: string; value: { stringValue?: string; intValue?: number; doubleValue?: number; boolValue?: boolean } }
interface OtlpLog { severityText?: string; timeUnixNano?: string; body?: { stringValue?: string }; attributes?: OtlpAttribute[] }

export function parseOtlpLogs(input: unknown, publicKey: string): TraceSpiderEvent[] {
  const events: TraceSpiderEvent[] = [];
  for (const resource of (input as { resourceLogs?: Array<Record<string, unknown>> }).resourceLogs ?? []) {
    const resourceAttributes = attributes((resource.resource as { attributes?: OtlpAttribute[] } | undefined)?.attributes);
    for (const scope of (resource.scopeLogs as Array<Record<string, unknown>> | undefined) ?? []) {
      for (const record of (scope.logRecords as OtlpLog[] | undefined) ?? []) {
        const values = attributes(record.attributes);
        const type = values['exception.type'] ?? 'Error';
        const message = values['exception.message'] ?? record.body?.stringValue ?? 'OTel log';
        const rawStack = values['exception.stacktrace'];
        const exception: ExceptionValue = { type, value: message, rawStack, stacktrace: rawStack ? { frames: parseStack(rawStack) } : undefined };
        const time = record.timeUnixNano ? new Date(Number(BigInt(record.timeUnixNano) / 1_000_000n)).toISOString() : new Date().toISOString();
        events.push({
          event_id: eventId(), timestamp: time, platform: 'other',
          level: (['fatal', 'error', 'warning', 'info', 'debug'].includes(record.severityText?.toLowerCase() ?? '') ? record.severityText!.toLowerCase() : 'error') as TraceSpiderEvent['level'],
          message: rawStack ? undefined : message, exception: rawStack ? { values: [exception] } : undefined,
          release: resourceAttributes['service.version'], commit: resourceAttributes['vcs.revision'],
          environment: resourceAttributes['deployment.environment.name'] ?? 'production',
          server_name: resourceAttributes['service.name'], trace_id: values['trace_id'],
          sdk: { name: 'otlp', version: '1' }, tags: {}, contexts: { otel: { resource: resourceAttributes, scope: (scope.scope as { name?: string } | undefined)?.name, public_key_id: publicKey.slice(0, 8) } },
          breadcrumbs: [],
        });
      }
    }
  }
  return events;
}

function attributes(input: OtlpAttribute[] | undefined): Record<string, string> {
  return Object.fromEntries((input ?? []).map((attribute) => [attribute.key, String(attribute.value.stringValue ?? attribute.value.intValue ?? attribute.value.doubleValue ?? attribute.value.boolValue ?? '')]));
}
