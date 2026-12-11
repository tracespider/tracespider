import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { after, before, describe, it } from 'node:test';
import type { StoredEvent } from '@tracespider/core';
import { ClickHouseClient, ClickHouseEventStore, clickHouseConfigFromEnv } from '../src/clickhouse.js';
import { createStore } from '../src/storage.js';
import type { EventRow, EventStore, Store } from '../src/store.js';
import { parseEvent } from '../src/validation.js';
import { newApp, setupOwner, testDatabaseUrl, type App, type Client } from './helpers.js';

/** The event store contract in memory, so the integration runs without ClickHouse. */
class MemoryEvents implements EventStore {
  readonly kind = 'memory';
  rows: EventRow[] = [];
  describe() { return 'memory'; }
  async init() {}
  async close() {}
  async flush() {}
  add(rows: EventRow[]) { this.rows.push(...rows); }
  async existing(projectId: string, ids: string[]) { return new Map(this.rows.filter((row) => row.project_id === projectId && ids.includes(row.id)).map((row) => [row.id, row.issue_id])); }
  async list(projectId: string, issueId: string, limit: number, before?: string) {
    return this.rows.filter((row) => row.project_id === projectId && row.issue_id === issueId && (!before || row.timestamp < before))
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, limit).map(stored);
  }
  async get(projectId: string, issueId: string, eventId: string) {
    const row = this.rows.find((item) => item.project_id === projectId && item.issue_id === issueId && item.id === eventId);
    return row ? stored(row) : null;
  }
  async trace(projectId: string, traceId: string, excludeId: string, limit: number) {
    return this.rows.filter((row) => row.project_id === projectId && row.trace_id === traceId && row.id !== excludeId).slice(0, limit).map(stored);
  }
  async prune(before: string) {
    const day = before.slice(0, 10);
    const kept = this.rows.filter((row) => row.received_at.slice(0, 10) >= day);
    const removed = this.rows.length - kept.length;
    this.rows = kept;
    return removed;
  }
}
function stored(row: EventRow): StoredEvent { return { ...JSON.parse(row.raw_json), project_id: row.project_id, issue_id: row.issue_id, received_at: row.received_at }; }

describe('ClickHouse settings', () => {
  it('reads the address, credentials, and database from TRACESPIDER_CLICKHOUSE_URL', () => {
    assert.equal(clickHouseConfigFromEnv({}), null);
    assert.deepEqual(clickHouseConfigFromEnv({ TRACESPIDER_CLICKHOUSE_URL: 'https://writer:p%40ss@ch.internal:8443/traces' }), { url: 'https://ch.internal:8443', database: 'traces', username: 'writer', password: 'p@ss' });
    assert.deepEqual(clickHouseConfigFromEnv({ TRACESPIDER_CLICKHOUSE_URL: 'http://localhost:8123' }), { url: 'http://localhost:8123', database: 'default', username: 'default', password: '' });
    assert.throws(() => clickHouseConfigFromEnv({ TRACESPIDER_CLICKHOUSE_URL: 'tcp://localhost:9000' }), /http:\/\/ or https:\/\//);
    assert.throws(() => clickHouseConfigFromEnv({ TRACESPIDER_CLICKHOUSE_URL: 'http://localhost:8123/bad-name;DROP' }), /letters, digits, and underscores/);
  });
});

describe('ClickHouse client', () => {
  const config = { url: 'http://ch.internal:8123', database: 'traces', username: 'writer', password: 'secret' };

  it('sends values as query parameters and credentials as headers', async () => {
    const requests: Array<{ url: URL; headers: Record<string, string>; body: string }> = [];
    const fakeFetch = (async (url: URL, init: RequestInit) => {
      requests.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
      return new Response('{"id":"a","issue_id":"i"}\n', { status: 200 });
    }) as unknown as typeof fetch;
    const events = new ClickHouseEventStore(new ClickHouseClient(config, fakeFetch));
    const hostile = "x') OR 1=1 --";
    assert.deepEqual([...await events.existing('project', [hostile])], [['a', 'i']]);
    const [request] = requests;
    assert.doesNotMatch(request.body, /OR 1=1/, 'no value is spliced into the SQL');
    assert.equal(request.url.searchParams.get('param_project'), 'project');
    assert.equal(request.url.searchParams.get('param_ids'), "['x\\') OR 1=1 --']");
    assert.equal(request.url.searchParams.get('database'), 'traces');
    assert.equal(request.headers['x-clickhouse-user'], 'writer');
    assert.equal(request.headers['x-clickhouse-key'], 'secret');
    assert.doesNotMatch(request.url.toString(), /secret/);
  });

  it('keeps events readable while ClickHouse is down, writes them once it is back, and bounds the buffer', async () => {
    let down = true;
    const inserted: string[] = [];
    const errors: string[] = [];
    const fakeFetch = (async (url: URL, init: RequestInit) => {
      if (down) return new Response('Code: 210. DB::Exception: Connection refused', { status: 500 });
      if (url.searchParams.get('query')?.startsWith('INSERT')) inserted.push(...gunzipSync(Buffer.from(init.body as Uint8Array)).toString().split('\n'));
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    const warnings: string[] = [];
    const events = new ClickHouseEventStore(new ClickHouseClient(config, fakeFetch), { flushMs: 60_000, maxPendingBytes: 300, log: { warn: (message) => warnings.push(message), error: (message) => errors.push(message) } });
    const row = (id: string): EventRow => ({ id, project_id: 'p', issue_id: 'i', timestamp: `2026-12-01T10:00:0${id}.000Z`, received_at: new Date().toISOString(), level: 'error', release: null, environment: 'production', trace_id: null, raw_json: JSON.stringify({ event_id: id, timestamp: `2026-12-01T10:00:0${id}.000Z`, message: 'x'.repeat(60) }) });
    events.add([row('1'), row('2')]);
    await events.flush();
    assert.match(errors[0], /Writing events to ClickHouse failed \(2 buffered, retrying\): ClickHouse returned HTTP 500/);
    assert.deepEqual([...await events.existing('p', ['1', '9'])], [['1', 'i']], 'the duplicate check falls back to buffered events, so ingest keeps working');
    assert.match(warnings[0], /using buffered events only/);
    assert.deepEqual((await events.list('p', 'i', 10)).map((event) => event.event_id), ['2', '1'], 'reads answer with buffered events during the outage');
    events.add([row('3'), row('4'), row('5')]);
    down = false;
    await events.flush();
    // Each row holds about 110 bytes of JSON, so a 300-byte buffer keeps the newest two.
    assert.deepEqual(inserted.map((line) => JSON.parse(line).id), ['4', '5']);
    assert.match(errors.at(-1)!, /3 buffered events were dropped/);
    await events.close();
  });
});

/** The integration against memory, and against a real server when TRACESPIDER_TEST_CLICKHOUSE_URL is set. */
const liveUrl = process.env.TRACESPIDER_TEST_CLICKHOUSE_URL;
const backends: Array<{ name: string; create: () => Promise<{ events: EventStore; cleanup(): Promise<void> }>; skip?: string }> = [
  { name: 'memory', create: async () => ({ events: new MemoryEvents(), async cleanup() {} }) },
  {
    name: 'ClickHouse', skip: liveUrl ? undefined : 'set TRACESPIDER_TEST_CLICKHOUSE_URL to run against a real server',
    async create() {
      const base = clickHouseConfigFromEnv({ TRACESPIDER_CLICKHOUSE_URL: liveUrl })!;
      const client = new ClickHouseClient({ ...base, database: `tracespider_test_${randomUUID().replaceAll('-', '')}` });
      return { events: new ClickHouseEventStore(client, { flushMs: 10 }), cleanup: () => client.command(`DROP DATABASE IF EXISTS ${client.config.database}`, {}, false) };
    },
  },
];

for (const backend of backends) {
  describe(`event store (${backend.name})`, { skip: backend.skip }, () => {
    let app: App;
    let owner: Client;
    let store: Store;
    let events: EventStore;
    let cleanup: () => Promise<void>;
    let project: { id: string; public_key: string };
    const post = (payload: unknown) => app.inject({ method: 'POST', url: `/api/v1/${project.id}/events`, headers: { 'content-type': 'application/json', 'x-tracespider-key': project.public_key }, payload: JSON.stringify(payload) });
    const sqlEvents = async () => Number((await store.db.query<{ count: number }>('SELECT COUNT(*) AS count FROM events'))[0].count);

    before(async () => {
      ({ events, cleanup } = await backend.create());
      app = await newApp({ eventStore: events });
      store = app.store as Store;
      owner = await setupOwner(app);
      project = (await owner.request('POST', '/api/v1/projects', { name: 'Shop' })).body.project;
    });
    after(async () => { await app.close(); await cleanup(); });

    it('keeps raw events out of the SQL database and serves them to the API', async () => {
      const first = await post({ event_id: 'a'.repeat(32), timestamp: '2026-12-01T10:00:00.000Z', trace_id: 'f'.repeat(32), message: 'Checkout failed' });
      const second = await post({ event_id: 'b'.repeat(32), timestamp: '2026-12-01T10:05:00.000Z', trace_id: 'f'.repeat(32), message: 'Checkout failed' });
      const { issueId } = first.json().results[0];
      assert.equal(second.json().results[0].issueId, issueId);
      assert.equal(await sqlEvents(), 0);
      const list = await owner.request('GET', `/api/v1/projects/${project.id}/issues/${issueId}/events`);
      assert.deepEqual(list.body.events.map((event: StoredEvent) => event.event_id), ['b'.repeat(32), 'a'.repeat(32)]);
      const older = await owner.request('GET', `/api/v1/projects/${project.id}/issues/${issueId}/events?before=2026-12-01T10:05:00.000Z`);
      assert.deepEqual(older.body.events.map((event: StoredEvent) => event.event_id), ['a'.repeat(32)]);
      await events.flush();
      const context = await owner.request('GET', `/api/v1/projects/${project.id}/issues/${issueId}/events/${'b'.repeat(32)}/ai`);
      assert.equal(context.status, 200);
      assert.match(context.body, /Checkout failed/);
      assert.match(context.body, new RegExp('a'.repeat(32)), 'the other event of the trace is listed');
    });

    it('recognizes an event that was already stored', async () => {
      await events.flush();
      const retry = await post({ event_id: 'a'.repeat(32), timestamp: '2026-12-01T10:00:00.000Z', message: 'Checkout failed' });
      const issue = await store.getIssue(project.id, retry.json().results[0].issueId);
      assert.equal(issue?.event_count, 2, 'the retried event is not counted again');
    });

    it('drops events past retention', async () => {
      const removed = await store.prune(new Date(Date.now() + 2 * 86_400_000).toISOString());
      assert.equal(removed.events, 2);
      const [issue] = await store.listIssues(project.id);
      assert.deepEqual(await store.listEvents(project.id, issue.id), []);
    });
  });
}

describe('events stored before the event store was enabled', () => {
  it('stay readable and recognized until retention removes them', async () => {
    const store = createStore(await testDatabaseUrl());
    try {
      await store.init();
      const project = await store.createProject('web');
      const [old] = await store.ingestBatch(project.id, [parseEvent({ event_id: 'c'.repeat(32), timestamp: '2026-12-01T09:00:00.000Z', message: 'Legacy error' })]);
      const events = new MemoryEvents();
      store.useEventStore(events);
      await store.init();
      const [retry, fresh] = await store.ingestBatch(project.id, [
        parseEvent({ event_id: 'c'.repeat(32), timestamp: '2026-12-01T09:00:00.000Z', message: 'Legacy error' }),
        parseEvent({ event_id: 'd'.repeat(32), timestamp: '2026-12-01T11:00:00.000Z', message: 'Legacy error' }),
      ]);
      assert.equal(retry.issueId, old.issueId);
      assert.equal(fresh.issue?.event_count, 2, 'the event already in the SQL database is not counted again');
      assert.deepEqual(events.rows.map((row) => row.id), ['d'.repeat(32)]);
      assert.deepEqual((await store.listEvents(project.id, old.issueId)).map((event) => event.event_id), ['d'.repeat(32), 'c'.repeat(32)]);
      assert.equal((await store.getEvent(project.id, old.issueId, 'c'.repeat(32)))?.message, 'Legacy error');
    } finally { await store.close(); }
  });
});
