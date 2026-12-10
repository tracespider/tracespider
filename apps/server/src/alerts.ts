import { createHmac } from 'node:crypto';
import type { Issue, Project, StoredEvent } from '@tracespider/core';

export async function sendAlert(project: Project, issue: Issue, event: StoredEvent, trigger: 'new' | 'regression' | 'spike'): Promise<void> {
  const webhook = project.settings.alertWebhook;
  if (!webhook?.url || (webhook.triggers && !webhook.triggers.includes(trigger))) return;
  const body = JSON.stringify({ type: `issue.${trigger}`, project: { id: project.id, name: project.name }, issue, event: { id: event.event_id, timestamp: event.timestamp, release: event.release, environment: event.environment, url: event.request?.url } });
  const timestamp = Math.floor(Date.now() / 1000);
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-tracespider-timestamp': String(timestamp) };
  if (webhook.secret) headers['x-tracespider-signature'] = `sha256=${createHmac('sha256', webhook.secret).update(`${timestamp}.${body}`).digest('hex')}`;
  const response = await fetch(webhook.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Alert webhook returned ${response.status}`);
}
