import type { Issue, StoredEvent } from './types.js';

function json(value: unknown): string {
  return JSON.stringify(value ?? {}, null, 2);
}

function curl(event: StoredEvent): string {
  if (!event.request?.url || !event.request.method) return 'Not available: the SDK did not report an HTTP request.';
  const headers = Object.entries(event.request.headers ?? {})
    .filter(([name]) => !['cookie', 'authorization'].includes(name.toLowerCase()))
    .map(([name, value]) => `  -H ${shell(`${name}: ${value}`)} \\\n`).join('');
  const data = event.request.data == null || event.request.method === 'GET' ? '' : `  --data ${shell(JSON.stringify(event.request.data))} \\\n`;
  return `curl -X ${shell(event.request.method)} \\\n${headers}${data}  ${shell(event.request.url)}`;
}

function shell(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function formatAiContext(issue: Issue, event: StoredEvent): string {
  const exception = event.exception?.values.at(-1);
  const frames = exception?.stacktrace?.frames ?? [];
  const lines = [
    `# TraceSpider reproduction: ${issue.title}`,
    '',
    '> Deterministic diagnostic context. Facts and hypotheses are separate; do not infer actions that are not listed.',
    '',
    '## Identity and occurrence',
    `- event_id: ${event.event_id}`,
    `- issue_id: ${issue.id}`,
    `- fingerprint: ${issue.fingerprint}`,
    `- occurred_at: ${event.timestamp}`,
    `- received_at: ${event.received_at}`,
    `- occurrences: ${issue.event_count}; affected_users: ${issue.affected_users}`,
    `- release: ${event.release ?? 'not reported'}; environment: ${event.environment}`,
    `- platform: ${event.platform}; SDK: ${event.sdk.name}@${event.sdk.version}`,
    `- transaction/route: ${event.transaction ?? 'not reported'}`,
    `- session_id: ${event.session_id ?? 'not reported'}; trace_id: ${event.trace_id ?? 'not reported'}`,
    '',
    '## Exception chain (root cause first)',
  ];
  for (const [index, error] of (event.exception?.values ?? []).entries()) {
    lines.push(`### ${index + 1}. ${error.type}: ${error.value}`, `- mechanism: ${error.mechanism?.type ?? 'manual'}; handled: ${error.mechanism?.handled ?? true}`);
  }
  if (!exception) lines.push(event.message ?? 'No exception was attached.');
  lines.push('', '## Application stack (oldest call to throw site)');
  if (frames.length) {
    for (const frame of frames) {
      lines.push(`- ${frame.in_app === false ? '[dependency]' : '[app]'} ${frame.function ?? '<anonymous>'} — ${frame.filename ?? frame.abs_path ?? 'unknown'}:${frame.lineno ?? '?'}:${frame.colno ?? '?'}`);
      if (frame.context_line) lines.push(`  code: ${frame.context_line.trim()}`);
    }
  } else lines.push('No parsable stack. Raw stack follows if present.', '', '```text', exception?.rawStack ?? 'not reported', '```');
  lines.push('', '## Reproduction timeline', 'Replay these captured steps in order. Missing steps were not recorded.');
  if (event.breadcrumbs.length) {
    for (const crumb of event.breadcrumbs) {
      lines.push(`1. ${crumb.timestamp} [${crumb.category}/${crumb.type ?? 'default'}] ${crumb.message}${crumb.data ? `\n   data: ${JSON.stringify(crumb.data)}` : ''}`);
    }
  } else lines.push('No breadcrumbs were captured. Enable SDK auto instrumentation or call addBreadcrumb.');
  lines.push('', '## Last HTTP request', '```bash', curl(event), '```', '', '### Request metadata', '```json', json(event.request), '```');
  lines.push('', '## Runtime and device', '```json', json(event.contexts), '```', '', '## Actor (redacted; do not expose in fixes or PRs)', '```json', json(event.user), '```');
  lines.push('', '## Tags', '```json', json(event.tags), '```', '', '## Extra context', '```json', json(event.extra), '```');
  lines.push('', '## Agent contract', '- Reproduce before editing when a test harness is available.', '- Preserve public behavior except for the reported defect.', '- Add a focused regression test and run the project verification command.', '- Never include credentials, user identifiers, session identifiers, or raw event payloads in code, commits, or PRs.', '- In the PR, explain root cause, the evidence used, the fix, and the exact verification result. Mark unresolved uncertainty explicitly.', '');
  return lines.join('\n');
}
