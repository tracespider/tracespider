import { createHmac } from 'node:crypto';
import type { Issue, Project, StoredEvent } from '@tracespider/core';
import type { Mailer } from './mailer.js';

export type AlertTrigger = 'new' | 'regression' | 'spike';

export async function sendAlert(project: Project, issue: Issue, event: StoredEvent, trigger: AlertTrigger): Promise<void> {
  const webhook = project.settings.alertWebhook;
  if (!webhook?.url || (webhook.triggers && !webhook.triggers.includes(trigger))) return;
  if ('secretEncrypted' in webhook) throw new Error('Webhook secret cannot be decrypted with the current TRACESPIDER_SECRET_KEY; not sending an unsigned alert');
  const body = JSON.stringify({ type: `issue.${trigger}`, project: { id: project.id, name: project.name }, issue, event: { id: event.event_id, timestamp: event.timestamp, release: event.release, environment: event.environment, url: event.request?.url } });
  const timestamp = Math.floor(Date.now() / 1000);
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-tracespider-timestamp': String(timestamp) };
  if (webhook.secret) headers['x-tracespider-signature'] = `sha256=${createHmac('sha256', webhook.secret).update(`${timestamp}.${body}`).digest('hex')}`;
  const response = await fetch(webhook.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Alert webhook returned ${response.status}`);
}

const TRIGGER_LABELS: Record<AlertTrigger, string> = { new: 'New issue', regression: 'Regression', spike: 'Spike' };

/** Plain-text email alert; error data is untrusted, so it is never rendered as HTML. */
export async function sendEmailAlert(mailer: Mailer, project: Project, issue: Issue, event: StoredEvent, trigger: AlertTrigger, publicUrl?: string): Promise<void> {
  const config = project.settings.emailAlerts;
  if (!config?.recipients?.length || (config.triggers && !config.triggers.includes(trigger))) return;
  const link = publicUrl ? `${publicUrl.replace(/\/$/, '')}/projects/${encodeURIComponent(project.id)}/issues/${encodeURIComponent(issue.id)}` : undefined;
  const lines = [
    `${TRIGGER_LABELS[trigger]} in ${project.name}`,
    '',
    issue.title,
    issue.culprit ? `at ${issue.culprit}` : '',
    '',
    `Level:        ${issue.level}`,
    `Environment:  ${event.environment}`,
    `Release:      ${event.release ?? '—'}`,
    `Events:       ${issue.event_count}`,
    `Users:        ${issue.affected_users}`,
    `First seen:   ${issue.first_seen}`,
    `Last seen:    ${issue.last_seen}`,
    event.request?.url ? `URL:          ${event.request.url}` : '',
    '',
    link ? `Open in TraceSpider: ${link}` : 'Set TRACESPIDER_PUBLIC_URL to include a link to the issue.',
    '',
    `You receive this because your address is listed in the email alerts of project "${project.name}".`,
  ];
  await mailer.send({ to: config.recipients, subject: `[TraceSpider] ${TRIGGER_LABELS[trigger]}: ${issue.title}`, text: lines.filter((line, index, all) => line !== '' || all[index - 1] !== '').join('\n') });
}
