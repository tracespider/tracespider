import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import type { Issue, Project, StoredEvent } from '@tracespider/core';
import { channelRequest, parseRule, type AlertChannel, type AlertMessage } from '../src/alert-rules.js';
import type { Store } from '../src/store.js';
import { MemoryMailer, newApp, setupOwner } from './helpers.js';

const SLACK = 'https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXX';
const now = '2026-01-01T00:00:00.000Z';
const issue = { id: 'i1', project_id: 'p1', fingerprint: 'f', title: 'TypeError: <!channel> @here *boom*', culprit: 'pay (src/pay.ts)', level: 'error', status: 'unresolved', first_seen: now, last_seen: now, event_count: 12, affected_users: 3, last_event_id: 'e1', environment: 'production' } as Issue;
const message: AlertMessage = {
  project: { id: 'p1', name: 'shop', public_key: 'k', created_at: now, settings: {} } as Project, issue, trigger: 'new', link: 'https://errors.example.com/projects/p1/issues/i1',
  event: { event_id: 'e1', timestamp: now, platform: 'javascript', level: 'error', environment: 'production', release: 'web@1.0', sdk: { name: 't', version: '1' }, tags: {}, contexts: {}, breadcrumbs: [], project_id: 'p1', issue_id: 'i1', received_at: now } as StoredEvent,
};

describe('alert rule validation', () => {
  const valid = { name: 'Errors to Slack', triggers: ['new'], channels: [{ type: 'slack', url: SLACK }] };
  it('accepts a rule and fills defaults', () => {
    const parsed = parseRule(valid);
    assert.ok(!('error' in parsed));
    assert.deepEqual(parsed.config, { triggers: ['new'], levels: [], environments: [], cooldownMinutes: 30 });
    assert.equal(parsed.enabled, true);
  });
  it('rejects unusable rules and chat URLs on other hosts', () => {
    const problems = [
      { ...valid, name: '' },
      { ...valid, triggers: [] },
      { ...valid, triggers: ['sometimes'] },
      { ...valid, frequency: { events: 0, minutes: 5 } },
      { ...valid, frequency: { events: 10, minutes: 2000 } },
      { ...valid, levels: ['critical'] },
      { ...valid, cooldownMinutes: -1 },
      { ...valid, channels: [] },
      { ...valid, channels: [{ type: 'slack', url: 'https://127.0.0.1/hook' }] },
      { ...valid, channels: [{ type: 'slack', url: 'http://hooks.slack.com/services/x' }] },
      { ...valid, channels: [{ type: 'discord', url: 'https://discord.com.evil.test/api/webhooks/1/x' }] },
      { ...valid, channels: [{ type: 'webhook', url: 'ftp://example.com/x' }] },
      { ...valid, channels: [{ type: 'slack', url: SLACK, secret: 'x' }] },
      { ...valid, channels: [{ type: 'email', recipients: ['not-an-email'] }] },
      { ...valid, channels: [{ type: 'pager', url: SLACK }] },
    ].map((input) => parseRule(input));
    for (const [index, problem] of problems.entries()) assert.ok('error' in problem, `case ${index} should fail`);
  });
  it('keeps stored URLs and secrets when an edit only names the channel', () => {
    const first = parseRule({ name: 'Hook', triggers: ['new'], channels: [{ type: 'webhook', url: 'https://example.com/hook', secret: 's3cret' }] });
    assert.ok(!('error' in first));
    const existing = { id: 'r1', project_id: 'p1', name: first.name, enabled: true, config: first.config, channels: first.channels, created_at: now, updated_at: now };
    const edited = parseRule({ name: 'Renamed', channels: [{ id: first.channels[0].id }] }, existing);
    assert.ok(!('error' in edited));
    assert.deepEqual(edited.channels, first.channels);
    assert.deepEqual(edited.config.triggers, ['new']);
  });
});

describe('alert channel payloads', () => {
  const channel = (type: AlertChannel['type'], url: string, secret?: string): AlertChannel => ({ id: 'c', type, url, secret });
  it('escapes Slack mentions and Discord markdown from error data', () => {
    const slack = channelRequest(channel('slack', SLACK), message).body as { text: string; blocks: Array<{ text?: { text: string } }> };
    assert.ok(!slack.text.includes('<!channel>'));
    assert.match(slack.blocks[0].text!.text, /&lt;!channel&gt;/);
    assert.match(slack.blocks[0].text!.text, /<https:\/\/errors\.example\.com\/projects\/p1\/issues\/i1\|/);
    const discord = channelRequest(channel('discord', 'https://discord.com/api/webhooks/1/x'), message).body as { allowed_mentions: unknown; embeds: Array<{ description: string }> };
    assert.deepEqual(discord.allowed_mentions, { parse: [] });
    assert.match(discord.embeds[0].description, /pay \\\(src\/pay\.ts\\\)/);
  });
  it('signs Feishu, DingTalk, and generic webhook requests', () => {
    const at = Date.parse(now);
    const feishu = channelRequest(channel('feishu', 'https://open.feishu.cn/open-apis/bot/v2/hook/x', 'fs'), message, at).body as { timestamp: string; sign: string; msg_type: string };
    assert.equal(feishu.msg_type, 'text');
    assert.equal(feishu.sign, createHmac('sha256', `${feishu.timestamp}\nfs`).update('').digest('base64'));
    const ding = new URL(channelRequest(channel('dingtalk', 'https://oapi.dingtalk.com/robot/send?access_token=t', 'dt'), message, at).url);
    assert.equal(ding.searchParams.get('access_token'), 't');
    assert.equal(ding.searchParams.get('sign'), createHmac('sha256', 'dt').update(`${at}\ndt`).digest('base64'));
    const hook = channelRequest(channel('webhook', 'https://example.com/hook', 'wh'), message, at);
    const timestamp = hook.headers['x-tracespider-timestamp'];
    assert.equal(hook.headers['x-tracespider-signature'], `sha256=${createHmac('sha256', 'wh').update(`${timestamp}.${JSON.stringify(hook.body)}`).digest('hex')}`);
    assert.equal((hook.body as { type: string }).type, 'issue.new');
  });
});

describe('alert rules', () => {
  const received: Array<{ body: Record<string, unknown>; headers: IncomingMessage['headers'] }> = [];
  const server = createServer((request, response) => {
    let data = ''; request.on('data', (chunk) => { data += chunk; });
    request.on('end', () => { received.push({ body: JSON.parse(data), headers: request.headers }); response.end('ok'); });
  });
  const listening = new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`)));
  after(() => server.close());
  const waitFor = async (count: number) => { for (let i = 0; i < 200 && received.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 10)); return received; };

  async function setup() {
    const mailer = new MemoryMailer();
    const app = await newApp({ mailer, publicUrl: 'https://errors.example.com' });
    const owner = await setupOwner(app);
    const store = app.store as Store;
    const project = await store.createProject('web');
    const send = (...events: unknown[]) => app.inject({ method: 'POST', url: `/api/v1/${project.id}/events`, headers: { 'content-type': 'application/json', 'x-tracespider-key': project.public_key }, payload: JSON.stringify({ events }) });
    const rules = `/api/v1/projects/${project.id}/alert-rules`;
    return { app, owner, store, project, send, rules, mailer };
  }

  it('alerts on new issues and on N events within M minutes, once per cooldown', async () => {
    received.length = 0;
    const url = await listening;
    const { app, owner, send, rules, mailer } = await setup();
    try {
      const created = await owner.request('POST', rules, { name: 'Frequent checkout errors', triggers: ['new'], frequency: { events: 3, minutes: 5 }, levels: ['error'], environments: ['production'], cooldownMinutes: 60, channels: [{ type: 'webhook', url, secret: 'whsec' }, { type: 'email', recipients: ['Oncall@Example.com'] }] });
      assert.equal(created.status, 201);
      assert.equal(created.body.rule.channels[0].url, undefined);
      assert.equal(created.body.rule.channels[0].signed, true);
      assert.match(created.body.rule.channels[0].target, /^127\.0\.0\.1:\d+\/…/);

      await send({ message: 'checkout failed' }, { message: 'checkout failed' });
      await send({ message: 'staging only', environment: 'staging' }, { message: 'just a warning', level: 'warning' });
      await waitFor(1);
      assert.deepEqual(received.map((item) => item.body.type), ['issue.new']);
      assert.equal((received[0].body.rule as { name: string }).name, 'Frequent checkout errors');
      assert.equal(received[0].body.link, `https://errors.example.com/projects/${(received[0].body.issue as { project_id: string }).project_id}/issues/${(received[0].body.issue as { id: string }).id}`);
      assert.match(String(received[0].headers['x-tracespider-signature']), /^sha256=/);

      await send({ message: 'checkout failed' });
      await send({ message: 'checkout failed' }, { message: 'checkout failed' });
      await waitFor(2);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(received.map((item) => item.body.type), ['issue.new', 'issue.frequency']);
      assert.deepEqual(received[1].body.frequency, { events: 3, minutes: 5, count: 3 });
      const emails = await mailer.waitFor(2);
      assert.deepEqual(emails.map((mail) => mail.to), [['oncall@example.com'], ['oncall@example.com']]);
      assert.match(emails[1].subject, /3 events in 5 min/);
    } finally { await app.close(); }
  });

  it('formats Slack alerts and reports channel test results', async () => {
    const { app, owner, send, rules } = await setup();
    const original = globalThis.fetch;
    const calls: Array<{ url: string; body: { text: string } }> = [];
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response(String(input).includes('B999') ? 'no_service' : 'ok', { status: String(input).includes('B999') ? 404 : 200 });
    }) as typeof fetch;
    try {
      const created = await owner.request('POST', rules, { name: 'Slack', triggers: ['new', 'regression'], channels: [{ type: 'slack', url: SLACK }, { type: 'slack', url: SLACK.replace('B000', 'B999') }] });
      await send({ message: 'Payment failed' });
      for (let i = 0; i < 100 && calls.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(calls.length, 2);
      assert.equal(new URL(calls[0].url).host, 'hooks.slack.com');
      assert.match(calls[0].body.text, /New issue in web: Payment failed/);

      const tested = await owner.request('POST', `${rules}/${created.body.rule.id}/test`);
      assert.deepEqual(tested.body.results.map((result: { ok: boolean; error?: string }) => [result.ok, result.error]), [[true, undefined], [false, 'slack channel returned 404']]);
    } finally { globalThis.fetch = original; await app.close(); }
  });

  it('edits, lists, and deletes rules without exposing or losing channel URLs', async () => {
    const { app, owner, store, project, rules } = await setup();
    try {
      const created = (await owner.request('POST', rules, { name: 'Hook', triggers: ['spike'], channels: [{ type: 'slack', url: SLACK }] })).body.rule;
      const stored = await store.db.query<{ channels_json: string }>('SELECT channels_json FROM alert_rules');
      assert.ok(!stored[0].channels_json.includes('hooks.slack.com'), 'channel URLs are encrypted at rest');
      const edited = await owner.request('PATCH', `${rules}/${created.id}`, { name: 'Renamed', enabled: false, channels: [{ id: created.channels[0].id }] });
      assert.equal(edited.status, 200);
      assert.equal(edited.body.rule.name, 'Renamed');
      assert.equal(edited.body.rule.enabled, false);
      assert.equal((await store.getAlertRule(project.id, created.id))!.channels[0].url, SLACK);
      assert.equal((await owner.request('GET', rules)).body.rules.length, 1);
      assert.equal((await owner.request('PATCH', `${rules}/${created.id}`, { cooldownMinutes: 99999 })).status, 400);
      assert.equal((await owner.request('DELETE', `${rules}/${created.id}`)).status, 204);
      assert.equal((await owner.request('DELETE', `${rules}/${created.id}`)).status, 404);
    } finally { await app.close(); }
  });

  it('shares cooldowns through the database', async () => {
    const { app, store } = await setup();
    try {
      assert.equal(await store.claimAlert('rule:x:issue:new', 60_000), true);
      assert.equal(await store.claimAlert('rule:x:issue:new', 60_000), false);
      await store.db.query('UPDATE alert_state SET until=?', [new Date(Date.now() - 1000).toISOString()]);
      assert.equal(await store.claimAlert('rule:x:issue:new', 60_000), true);
    } finally { await app.close(); }
  });
});
