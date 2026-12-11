import { createHmac, randomUUID } from 'node:crypto';
import type { Issue, Level, Project, StoredEvent } from '@tracespider/core';
import { validEmail } from './auth/routes.js';
import type { Mailer } from './mailer.js';

export type EventTrigger = 'new' | 'regression' | 'spike';
export type RuleTrigger = EventTrigger | 'frequency';
export const CHANNEL_TYPES = ['webhook', 'slack', 'discord', 'teams', 'feishu', 'dingtalk', 'wecom', 'email'] as const;
export type ChannelType = typeof CHANNEL_TYPES[number];

/** A stored channel. `url` and `secret` are credentials and are encrypted at rest; the API only shows a masked target. */
/** Email channels send to `recipients` and to the active members of `teams` (team IDs) at the time of the alert. */
export interface AlertChannel { id: string; type: ChannelType; url?: string; secret?: string; recipients?: string[]; teams?: string[] }
export interface AlertRuleConfig {
  /** Issue events that fire the rule. */
  triggers: EventTrigger[];
  /** Fires when an issue receives at least `events` events within `minutes` (counted by arrival time). */
  frequency?: { events: number; minutes: number };
  /** Only issues with one of these levels; all levels when empty. */
  levels?: Level[];
  /** Only issues in one of these environments; all when empty. */
  environments?: string[];
  /** Each rule alerts at most once per issue and trigger within this period. */
  cooldownMinutes: number;
}
export interface AlertRule { id: string; project_id: string; name: string; enabled: boolean; config: AlertRuleConfig; channels: AlertChannel[]; created_at: string; updated_at: string }
export interface PublicChannel { id: string; type: ChannelType; target?: string; signed?: boolean; recipients?: string[]; teams?: string[] }

const LEVELS = new Set<Level>(['fatal', 'error', 'warning', 'info', 'debug']);
const EVENT_TRIGGERS = new Set<EventTrigger>(['new', 'regression', 'spike']);
/** Chat services only receive alerts on their own webhook hosts, so a rule cannot be used to reach internal addresses. */
const CHANNEL_HOSTS: Partial<Record<ChannelType, RegExp>> = {
  slack: /^hooks\.slack\.com$/,
  discord: /^(?:discord|discordapp)\.com$/,
  teams: /(?:\.webhook\.office\.com|\.logic\.azure\.com|\.powerplatform\.com|\.api\.powerplatform\.com)$/,
  feishu: /^open\.(?:feishu\.cn|larksuite\.com)$/,
  dingtalk: /^oapi\.dingtalk\.com$/,
  wecom: /^qyapi\.weixin\.qq\.com$/,
};

export function publicChannel(channel: AlertChannel): PublicChannel {
  if (channel.type === 'email') return { id: channel.id, type: channel.type, recipients: channel.recipients ?? [], teams: channel.teams ?? [] };
  let target = '';
  try { const url = new URL(channel.url ?? ''); target = `${url.host}/…${url.href.slice(-4)}`; } catch { /* leave empty */ }
  return { id: channel.id, type: channel.type, target, signed: Boolean(channel.secret) };
}

export function publicRule(rule: AlertRule) {
  return { id: rule.id, name: rule.name, enabled: rule.enabled, ...rule.config, channels: rule.channels.map(publicChannel), created_at: rule.created_at, updated_at: rule.updated_at };
}

/**
 * Validates a rule from the API. Channels that name the `id` of an existing channel keep its URL and secret unless
 * new ones are given, so a rule can be edited without re-entering credentials. `teamIds` are the teams email channels
 * may send to.
 */
export function parseRule(input: unknown, existing?: AlertRule, teamIds: ReadonlySet<string> = new Set()): { name: string; enabled: boolean; config: AlertRuleConfig; channels: AlertChannel[] } | { error: string } {
  if (!input || typeof input !== 'object') return { error: 'Body must be an alert rule object' };
  const body = input as Record<string, unknown>;
  const name = typeof body.name === 'string' ? body.name.trim() : existing?.name;
  if (!name || name.length > 100) return { error: 'name is required (up to 100 characters)' };
  const triggers = body.triggers ?? existing?.config.triggers ?? [];
  if (!Array.isArray(triggers) || triggers.some((item) => !EVENT_TRIGGERS.has(item))) return { error: 'triggers may only contain new, regression, and spike' };
  let frequency = body.frequency === undefined ? existing?.config.frequency : body.frequency ?? undefined;
  if (frequency !== undefined) {
    const { events, minutes } = frequency as { events?: unknown; minutes?: unknown };
    if (!Number.isInteger(events) || (events as number) < 1 || (events as number) > 1e9 || !Number.isInteger(minutes) || (minutes as number) < 1 || (minutes as number) > 1440) {
      return { error: 'frequency needs whole numbers: events of 1 or more and minutes from 1 to 1440' };
    }
    frequency = { events: events as number, minutes: minutes as number };
  }
  if (!triggers.length && !frequency) return { error: 'A rule needs at least one trigger or a frequency' };
  const levels = body.levels ?? existing?.config.levels ?? [];
  if (!Array.isArray(levels) || levels.some((item) => !LEVELS.has(item))) return { error: `levels may only contain ${[...LEVELS].join(', ')}` };
  const environments = body.environments ?? existing?.config.environments ?? [];
  if (!Array.isArray(environments) || environments.length > 20 || environments.some((item) => typeof item !== 'string' || !item.trim() || item.length > 128)) return { error: 'environments must be up to 20 names' };
  const cooldownMinutes = body.cooldownMinutes ?? existing?.config.cooldownMinutes ?? 30;
  if (!Number.isInteger(cooldownMinutes) || (cooldownMinutes as number) < 0 || (cooldownMinutes as number) > 10_080) return { error: 'cooldownMinutes must be a whole number from 0 to 10080' };
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : existing?.enabled ?? true;

  const channelInput = body.channels ?? existing?.channels.map((channel) => ({ id: channel.id, type: channel.type }));
  if (!Array.isArray(channelInput) || !channelInput.length || channelInput.length > 10) return { error: 'channels must list 1 to 10 destinations' };
  const channels: AlertChannel[] = [];
  for (const [index, raw] of channelInput.entries()) {
    const item = (raw ?? {}) as { id?: unknown; type?: unknown; url?: unknown; secret?: unknown; recipients?: unknown; teams?: unknown };
    const previous = typeof item.id === 'string' ? existing?.channels.find((channel) => channel.id === item.id) : undefined;
    const type = (item.type ?? previous?.type) as ChannelType;
    if (!CHANNEL_TYPES.includes(type)) return { error: `channels[${index}].type must be one of ${CHANNEL_TYPES.join(', ')}` };
    const channel: AlertChannel = { id: previous?.type === type ? previous.id : randomUUID(), type };
    if (type === 'email') {
      // Omitted fields keep their value; an empty list clears them.
      const recipients = item.recipients ?? previous?.recipients ?? [];
      const teams = item.teams ?? previous?.teams ?? [];
      if (!Array.isArray(recipients) || recipients.length > 20) return { error: `channels[${index}].recipients must list up to 20 email addresses` };
      if (!Array.isArray(teams) || teams.length > 20) return { error: `channels[${index}].teams must list up to 20 team IDs` };
      if (!recipients.length && !teams.length) return { error: `channels[${index}] needs recipients, teams, or both` };
      const normalized = [...new Set(recipients.map((value) => String(value).trim().toLowerCase()))];
      if (normalized.some((value) => !validEmail(value))) return { error: `channels[${index}].recipients contains an invalid email address` };
      const unknownTeam = teams.map(String).find((id) => !teamIds.has(id));
      if (unknownTeam !== undefined) return { error: `channels[${index}].teams contains an unknown team: ${unknownTeam}` };
      if (normalized.length) channel.recipients = normalized;
      if (teams.length) channel.teams = [...new Set(teams.map(String))];
    } else {
      const url = typeof item.url === 'string' && item.url ? item.url.trim() : previous?.type === type ? previous.url : undefined;
      const problem = channelUrlProblem(type, url);
      if (problem) return { error: `channels[${index}]: ${problem}` };
      channel.url = url;
      const secret = typeof item.secret === 'string' ? item.secret : previous?.type === type ? previous.secret : undefined;
      if (secret !== undefined && secret !== '') {
        if (!['webhook', 'feishu', 'dingtalk'].includes(type)) return { error: `channels[${index}]: only webhook, feishu, and dingtalk channels take a signing secret` };
        if (secret.length > 256) return { error: `channels[${index}].secret is too long` };
        channel.secret = secret;
      }
    }
    channels.push(channel);
  }
  const config: AlertRuleConfig = { triggers: [...new Set(triggers as EventTrigger[])], levels: levels as Level[], environments: (environments as string[]).map((item) => item.trim()), cooldownMinutes: cooldownMinutes as number };
  if (frequency) config.frequency = frequency as AlertRuleConfig['frequency'];
  return { name, enabled, config, channels };
}

function channelUrlProblem(type: ChannelType, value: string | undefined): string | null {
  if (!value) return 'url is required';
  let url: URL;
  try { url = new URL(value); } catch { return 'url must be an absolute URL'; }
  if (value.length > 2048) return 'url is too long';
  if (type === 'webhook') return url.protocol === 'https:' || url.protocol === 'http:' ? null : 'url must use https or http';
  if (url.protocol !== 'https:') return 'url must use https';
  const host = CHANNEL_HOSTS[type];
  return host && !host.test(url.hostname) ? `url is not a ${type} webhook address` : null;
}

/** Whether a rule applies to an issue at all, before any trigger is checked. */
export function ruleMatches(rule: AlertRule, issue: Issue): boolean {
  const { levels, environments } = rule.config;
  if (!rule.enabled) return false;
  if (levels?.length && !levels.includes(issue.level)) return false;
  if (environments?.length && !environments.includes(issue.environment ?? '')) return false;
  return true;
}

export interface AlertMessage {
  project: Project;
  issue: Issue;
  event: StoredEvent;
  trigger: RuleTrigger;
  rule?: { id: string; name: string };
  /** For frequency alerts: how many events arrived in the window. */
  count?: number;
  frequency?: AlertRuleConfig['frequency'];
  link?: string;
}

const LABELS: Record<RuleTrigger, string> = { new: 'New issue', regression: 'Regression', spike: 'Spike', frequency: 'Frequent errors' };

function headline(message: AlertMessage): string {
  if (message.trigger === 'frequency' && message.frequency) return `${message.count?.toLocaleString('en-US') ?? message.frequency.events} events in ${message.frequency.minutes} min`;
  return LABELS[message.trigger];
}

function facts(message: AlertMessage): Array<[string, string]> {
  const { issue, event } = message;
  const rows: Array<[string, string]> = [
    ['Level', issue.level], ['Environment', event.environment], ['Release', event.release ?? '—'],
    ['Events', issue.event_count.toLocaleString('en-US')], ['Users', issue.affected_users.toLocaleString('en-US')],
  ];
  if (event.request?.url) rows.push(['URL', String(event.request.url).slice(0, 300)]);
  return rows;
}

/** Plain text used by email and by chat services that render plain text (Feishu, DingTalk, WeCom). */
export function alertText(message: AlertMessage): string {
  const lines = [
    `[TraceSpider] ${headline(message)} in ${message.project.name}`,
    message.issue.title,
    message.issue.culprit ? `at ${message.issue.culprit}` : '',
    '',
    ...facts(message).map(([key, value]) => `${key}: ${value}`),
    message.rule ? `Rule: ${message.rule.name}` : '',
    message.link ? `\nOpen in TraceSpider: ${message.link}` : '',
  ];
  return lines.filter((line, index, all) => line !== '' || all[index - 1] !== '').join('\n').trim();
}

// Error data comes from public DSNs, so it must not be able to add mentions or disguised links to chat messages.
const slackText = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const markdownText = (value: string) => value.replace(/[\\`*_~|>#[\]()<@!-]/g, '\\$&');
const clip = (value: string, length: number) => value.length > length ? `${value.slice(0, length - 1)}…` : value;

/** The HTTP request a channel needs: URL, JSON body, and headers. Exported for tests. */
export function channelRequest(channel: AlertChannel, message: AlertMessage, now = Date.now()): { url: string; body: unknown; headers: Record<string, string> } {
  const { project, issue } = message;
  const title = clip(issue.title, 240);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const url = channel.url!;
  switch (channel.type) {
    case 'slack':
      return { url, headers, body: {
        text: slackText(`${headline(message)} in ${project.name}: ${title}`),
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: `*${slackText(headline(message))}* in ${slackText(project.name)}\n${message.link ? `<${message.link}|${slackText(title)}>` : `*${slackText(title)}*`}${issue.culprit ? `\n${slackText(clip(issue.culprit, 300))}` : ''}` } },
          { type: 'context', elements: [{ type: 'mrkdwn', text: slackText(facts(message).map(([key, value]) => `${key}: ${value}`).join(' · ')) }] },
        ],
      } };
    case 'discord':
      return { url, headers, body: {
        username: 'TraceSpider', allowed_mentions: { parse: [] },
        embeds: [{ title: clip(`${headline(message)}: ${issue.title}`, 256), url: message.link, color: message.trigger === 'new' ? 0xffc76b : 0xff7a7a,
          description: markdownText(clip(`${project.name}${issue.culprit ? ` · ${issue.culprit}` : ''}`, 2000)),
          fields: facts(message).map(([name, value]) => ({ name, value: markdownText(clip(value, 1000)), inline: name !== 'URL' })) }],
      } };
    case 'teams':
      return { url, headers, body: {
        type: 'message',
        attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
          body: [
            { type: 'TextBlock', text: markdownText(`${headline(message)} in ${project.name}`), weight: 'Bolder', wrap: true },
            { type: 'TextBlock', text: markdownText(title), size: 'Medium', wrap: true },
            { type: 'FactSet', facts: facts(message).map(([key, value]) => ({ title: key, value: markdownText(value) })) },
          ],
          actions: message.link ? [{ type: 'Action.OpenUrl', title: 'Open in TraceSpider', url: message.link }] : [],
        } }],
      } };
    case 'feishu': {
      const body: Record<string, unknown> = { msg_type: 'text', content: { text: alertText(message) } };
      if (channel.secret) {
        const timestamp = String(Math.floor(now / 1000));
        body.timestamp = timestamp;
        body.sign = createHmac('sha256', `${timestamp}\n${channel.secret}`).update('').digest('base64');
      }
      return { url, headers, body };
    }
    case 'dingtalk': {
      let target = url;
      if (channel.secret) {
        const timestamp = String(now);
        const sign = createHmac('sha256', channel.secret).update(`${timestamp}\n${channel.secret}`).digest('base64');
        const signed = new URL(url);
        signed.searchParams.set('timestamp', timestamp);
        signed.searchParams.set('sign', sign);
        target = signed.toString();
      }
      return { url: target, headers, body: { msgtype: 'text', text: { content: alertText(message) } } };
    }
    case 'wecom':
      return { url, headers, body: { msgtype: 'text', text: { content: alertText(message) } } };
    default: {
      const { event } = message;
      const body = {
        type: `issue.${message.trigger}`, project: { id: project.id, name: project.name }, issue,
        event: { id: event.event_id, timestamp: event.timestamp, release: event.release, environment: event.environment, url: event.request?.url },
        rule: message.rule, frequency: message.frequency ? { ...message.frequency, count: message.count } : undefined, link: message.link,
      };
      const text = JSON.stringify(body);
      const timestamp = Math.floor(now / 1000);
      headers['x-tracespider-timestamp'] = String(timestamp);
      if (channel.secret) headers['x-tracespider-signature'] = `sha256=${createHmac('sha256', channel.secret).update(`${timestamp}.${text}`).digest('hex')}`;
      return { url, headers, body };
    }
  }
}

/** Sends one alert to one channel. Rejects on delivery errors and on chat services that answer with an error code. */
export async function deliver(channel: AlertChannel, message: AlertMessage, options: { mailer?: Mailer; fetch?: typeof fetch; teamEmails?: (teamIds: string[]) => Promise<string[]> }): Promise<void> {
  if (channel.type === 'email') {
    if (!options.mailer) throw new Error('Email channel skipped: SMTP is not configured');
    const teamRecipients = channel.teams?.length && options.teamEmails ? await options.teamEmails(channel.teams) : [];
    const to = [...new Set([...channel.recipients ?? [], ...teamRecipients])];
    if (!to.length) throw new Error('Email channel skipped: its teams have no active members');
    await options.mailer.send({ to, subject: `[TraceSpider] ${headline(message)}: ${message.issue.title}`.slice(0, 250), text: alertText(message) });
    return;
  }
  const request = channelRequest(channel, message);
  const response = await (options.fetch ?? fetch)(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify(request.body), signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!response.ok) throw new Error(`${channel.type} channel returned ${response.status}`);
  // Feishu, DingTalk, and WeCom answer 200 with an error code in the body.
  if (['feishu', 'dingtalk', 'wecom'].includes(channel.type)) {
    const result = await response.json().catch(() => ({})) as { code?: number; errcode?: number; msg?: string; errmsg?: string };
    const code = result.code ?? result.errcode ?? 0;
    if (code !== 0) throw new Error(`${channel.type} channel rejected the alert: ${result.msg ?? result.errmsg ?? code}`);
  }
}
