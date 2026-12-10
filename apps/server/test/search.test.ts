import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseIssueQuery } from '../src/search.js';
import type { Store } from '../src/store.js';
import { enrichEvent, eventTags, parseUserAgent, routeUrl } from '../src/tags.js';
import { parseEvent } from '../src/validation.js';
import { Client, newApp, setupOwner } from './helpers.js';

const UA = {
  chromeMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  safariIphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  firefoxWindows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:127.0) Gecko/20100101 Firefox/127.0',
  edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.2592.68',
  samsung: 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36',
  ipad: 'Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
  wechat: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.47(0x18002f2c) NetType/WIFI Language/zh_CN',
  googlebot: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
};

describe('user agents and tags', () => {
  it('parses common browsers, systems, and device types', () => {
    const summary = (ua: string) => { const info = parseUserAgent(ua); return `${info.browser?.name ?? '-'} ${info.browser?.version?.split('.')[0] ?? ''}|${info.os?.name ?? '-'} ${info.os?.version ?? ''}|${info.device}`; };
    assert.equal(summary(UA.chromeMac), 'Chrome 126|macOS 10.15.7|desktop');
    assert.equal(summary(UA.safariIphone), 'Safari 17|iOS 17.4.1|mobile');
    assert.equal(summary(UA.firefoxWindows), 'Firefox 127|Windows 10|desktop');
    assert.equal(summary(UA.edge), 'Edge 126|Windows 10|desktop');
    assert.equal(summary(UA.samsung), 'Samsung Internet 25|Android 14|mobile');
    assert.equal(summary(UA.ipad), 'Safari 16|iOS 16.6|tablet');
    assert.equal(summary(UA.wechat), 'WeChat 8|iOS 17.0|mobile');
    assert.equal(parseUserAgent(UA.googlebot).device, 'bot');
  });

  it('groups URLs into routes', () => {
    assert.equal(routeUrl('https://shop.example.com/orders/12345/items/9f86d081884c7d65?tab=1#x'), 'https://shop.example.com/orders/:id/items/:id');
    assert.equal(routeUrl('/users/3fa85f64-5717-4562-b3fc-2c963f66afa6/profile'), '/users/:id/profile');
    assert.equal(routeUrl('/blog/how-to-write-a-good-error-message'), '/blog/how-to-write-a-good-error-message');
  });

  it('replaces raw user agents with parsed contexts and derives tags', () => {
    const event = parseEvent({ message: 'boom', level: 'warning', release: 'web@2.0', environment: 'staging', tags: { feature: 'checkout', level: 'spoofed', 'bad key!': 'x' }, contexts: { browser: { name: UA.chromeMac, language: 'en' }, page: { url: 'https://shop.example.com/cart/42?coupon=1' } }, exception: { values: [{ type: 'TypeError', value: 'x', mechanism: { type: 'onerror', handled: false } }] } });
    enrichEvent(event);
    assert.deepEqual(event.contexts.browser, { name: 'Chrome', version: '126.0.0.0', language: 'en', user_agent: UA.chromeMac });
    assert.deepEqual(event.contexts.os, { name: 'macOS', version: '10.15.7' });
    assert.deepEqual(Object.fromEntries(eventTags(event)), {
      feature: 'checkout', level: 'warning', environment: 'staging', release: 'web@2.0', 'browser.name': 'Chrome', browser: 'Chrome 126',
      'os.name': 'macOS', os: 'macOS 10.15', device: 'desktop', url: 'https://shop.example.com/cart/:id', handled: 'no', mechanism: 'onerror',
    });
  });

  it('keeps the server OS of Node.js events and records the client system separately', () => {
    const event = parseEvent({ message: 'boom', platform: 'node', request: { url: '/api/orders/77', headers: { 'User-Agent': UA.safariIphone } }, contexts: { os: { name: 'linux', release: '6.8.0' }, runtime: { name: 'node', version: 'v22.13.0' } } });
    enrichEvent(event);
    assert.deepEqual(event.contexts.client_os, { name: 'iOS', version: '17.4.1' });
    const tags = Object.fromEntries(eventTags(event));
    assert.equal(tags.os, 'Linux 6');
    assert.equal(tags.browser, 'Safari 17');
    assert.equal(tags.device, 'mobile');
    assert.equal(tags.runtime, 'node 22');
    assert.equal(tags.url, '/api/orders/:id');
  });
});

describe('search syntax', () => {
  it('parses filters, negation, quotes, numbers, and relative times', () => {
    const now = Date.parse('2026-01-02T00:00:00.000Z');
    const query = parseIssueQuery('is:resolved level:error env:production !browser.name:Safari release:"web 1.0" url:*checkout* events:>=100 users:<5 age:-24h lastSeen:+7d TypeError: "cannot read" https://x.test', now);
    assert.equal(query.status, 'resolved');
    assert.deepEqual(query.text, ['TypeError:', 'cannot read', 'https://x.test']);
    assert.deepEqual(query.conditions, [
      { kind: 'column', column: 'level', value: 'error', negate: false },
      { kind: 'column', column: 'environment', value: 'production', negate: false },
      { kind: 'tag', key: 'browser.name', value: 'Safari', negate: true },
      { kind: 'tag', key: 'release', value: 'web 1.0', negate: false },
      { kind: 'tag', key: 'url', value: '*checkout*', negate: false },
      { kind: 'number', column: 'event_count', op: '>=', value: 100 },
      { kind: 'number', column: 'affected_users', op: '<', value: 5 },
      { kind: 'time', column: 'first_seen', op: '>=', value: '2026-01-01T00:00:00.000Z' },
      { kind: 'time', column: 'last_seen', op: '<', value: '2025-12-26T00:00:00.000Z' },
    ]);
  });

  it('rejects filters it cannot apply', () => {
    assert.throws(() => parseIssueQuery('is:open'), /is: accepts/);
    assert.throws(() => parseIssueQuery('level:critical'), /level: accepts/);
    assert.throws(() => parseIssueQuery('events:many'), /events: takes a number/);
    assert.throws(() => parseIssueQuery('age:yesterday'), /age: takes a relative time/);
  });
});

describe('issue search and facets', () => {
  async function setup() {
    const app = await newApp();
    const owner = await setupOwner(app);
    const store = app.store as Store;
    const project = await store.createProject('web');
    const send = (events: unknown[]) => app.inject({ method: 'POST', url: `/api/v1/${project.id}/events`, headers: { 'content-type': 'application/json', 'x-tracespider-key': project.public_key }, payload: JSON.stringify({ events }) });
    const search = async (query: string, extra = '') => {
      const response = await owner.request('GET', `/api/v1/projects/${project.id}/issues?status=all&query=${encodeURIComponent(query)}${extra}`);
      return response.status === 200 ? response.body.issues.map((issue: { title: string }) => issue.title).sort() : response;
    };
    return { app, owner, project, send, search };
  }
  const error = (value: string, ua: string, url: string, extra: Record<string, unknown> = {}) => ({ exception: { values: [{ type: 'TypeError', value }] }, contexts: { browser: { name: ua }, page: { url } }, ...extra });

  it('filters issues by tags, counts, and text, and sorts them', async () => {
    const { app, owner, project, send, search } = await setup();
    try {
      assert.equal((await send([
        error('checkout failed', UA.safariIphone, 'https://shop.test/checkout/1'),
        error('checkout failed', UA.safariIphone, 'https://shop.test/checkout/2'),
        error('checkout failed', UA.chromeMac, 'https://shop.test/checkout/3'),
        error('profile broken', UA.chromeMac, 'https://shop.test/profile', { tags: { team: 'accounts' } }),
        error('admin 50% off', UA.firefoxWindows, 'https://shop.test/admin', { release: 'web@1.4' }),
      ])).statusCode, 202);
      assert.deepEqual(await search('browser.name:Safari'), ['TypeError: checkout failed']);
      assert.deepEqual(await search('!browser.name:Safari'), ['TypeError: admin 50% off', 'TypeError: profile broken']);
      assert.deepEqual(await search('browser:Chrome*'), ['TypeError: checkout failed', 'TypeError: profile broken']);
      assert.deepEqual(await search('url:*/checkout/*'), ['TypeError: checkout failed']);
      assert.deepEqual(await search('team:accounts'), ['TypeError: profile broken']);
      assert.deepEqual(await search('release:web@1.4 device:desktop'), ['TypeError: admin 50% off']);
      assert.deepEqual(await search('events:>1'), ['TypeError: checkout failed']);
      assert.deepEqual(await search('age:-1h users:<1'), ['TypeError: admin 50% off', 'TypeError: checkout failed', 'TypeError: profile broken']);
      assert.deepEqual(await search('age:+1h'), []);
      // % and _ in free text are literal characters, not LIKE wildcards.
      assert.deepEqual(await search('50%'), ['TypeError: admin 50% off']);
      assert.deepEqual(await search('5_%'), []);
      assert.deepEqual(await search('is:ignored'), []);
      const sorted = await owner.request('GET', `/api/v1/projects/${project.id}/issues?sort=events`);
      assert.equal(sorted.body.issues[0].title, 'TypeError: checkout failed');
      assert.equal((await owner.request('GET', `/api/v1/projects/${project.id}/issues?sort=oldest`)).status, 400);
      const invalid = await search('level:critical');
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.code, 'invalid_search');
    } finally { await app.close(); }
  });

  it('lists the most common tag values and the hourly trend of an issue', async () => {
    const { app, owner, project, send } = await setup();
    try {
      const response = await send([
        error('checkout failed', UA.safariIphone, 'https://shop.test/checkout/1'),
        error('checkout failed', UA.safariIphone, 'https://shop.test/checkout/2'),
        error('checkout failed', UA.chromeMac, 'https://shop.test/checkout/3'),
      ]);
      const issueId = response.json().results[0].issueId;
      const tags = (await owner.request('GET', `/api/v1/projects/${project.id}/issues/${issueId}/tags`)).body.tags as Array<{ key: string; total: number; distinct: number; values: Array<{ value: string; count: number }> }>;
      assert.deepEqual(tags.slice(0, 5).map((tag) => tag.key), ['browser', 'browser.name', 'os', 'os.name', 'device']);
      const browser = tags.find((tag) => tag.key === 'browser')!;
      assert.deepEqual({ total: browser.total, distinct: browser.distinct, values: browser.values.map(({ value, count }) => [value, count]) }, { total: 3, distinct: 2, values: [['Safari 17', 2], ['Chrome 126', 1]] });
      assert.deepEqual(tags.find((tag) => tag.key === 'url')!.values.map(({ value, count }) => [value, count]), [['https://shop.test/checkout/:id', 3]]);
      const stats = await owner.request('GET', `/api/v1/projects/${project.id}/issues/${issueId}/stats?hours=24`);
      assert.equal(stats.body.series.reduce((sum: number, row: { count: number }) => sum + row.count, 0), 3);
      const viewer = new Client(app);
      assert.equal((await viewer.request('GET', `/api/v1/projects/${project.id}/issues/${issueId}/tags`)).status, 401);
    } finally { await app.close(); }
  });
});
