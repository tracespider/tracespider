import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { brotliCompressSync } from 'node:zlib';
import { fingerprintEvent, legacyFingerprintEvent } from '@tracespider/core';
import type { ArtifactStore } from '../src/artifacts.js';
import { IngestQueue, QueueFullError } from '../src/ingest-queue.js';
import type { Store } from '../src/store.js';
import { parseEvent } from '../src/validation.js';
import { newApp, type App } from './helpers.js';

const error = (value: string, filename = 'src/checkout.ts') => ({
  exception: { values: [{ type: 'TypeError', value, stacktrace: { frames: [{ filename, abs_path: filename, function: 'submitOrder', lineno: 3, colno: 7, in_app: true }] } }] },
});

async function setup(options: Parameters<typeof newApp>[0] = {}, settings = {}) {
  const app = await newApp(options);
  const store = app.store as Store;
  const project = await store.createProject('web', settings);
  const post = (path: string, payload: unknown, headers: Record<string, string> = {}) => app.inject({
    method: 'POST', url: path, payload: typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload),
    headers: { 'content-type': 'application/json', 'x-tracespider-key': project.public_key, ...headers },
  });
  return { app, store, project, post, events: `/api/v1/${project.id}/events` };
}

class MemoryArtifacts implements ArtifactStore {
  private items = new Map<string, string>();
  async put(projectId: string, release: string, name: string, content: string, debugId?: string) {
    this.items.set(`${projectId}|${release}|${name}`, content);
    if (debugId) this.items.set(`${projectId}|debug|${debugId}`, content);
  }
  async get(projectId: string, release: string, name: string) { return this.items.get(`${projectId}|${release}|${name}`) ?? null; }
  async getByDebugId(projectId: string, debugId: string) { return this.items.get(`${projectId}|debug|${debugId}`) ?? null; }
}

async function withApp(app: App, run: () => Promise<void>) { try { await run(); } finally { await app.close(); } }

describe('event ingest', () => {
  it('accepts JSON sent by navigator.sendBeacon as text/plain', async () => {
    const { app, project, post, events } = await setup();
    await withApp(app, async () => {
      // sendBeacon cannot set headers: the key travels in the query string and the body is text/plain.
      const beacon = await app.inject({ method: 'POST', url: `${events}?public_key=${project.public_key}`, headers: { 'content-type': 'text/plain;charset=UTF-8' }, payload: JSON.stringify({ events: [{ message: 'sent on pagehide' }] }) });
      assert.equal(beacon.statusCode, 202);
      assert.equal(beacon.json().accepted, 1);
      const invalid = await post(events, 'not json', { 'content-type': 'text/plain' });
      assert.equal(invalid.statusCode, 400);
    });
  });

  it('writes all events of one request in a single store batch', async () => {
    const { app, store, post, events } = await setup();
    await withApp(app, async () => {
      const original = store.ingestBatch.bind(store);
      const batches: number[] = [];
      store.ingestBatch = async (projectId, items) => { batches.push(items.length); return original(projectId, items); };
      const response = await post(events, { events: Array.from({ length: 20 }, (_, index) => error(`failure ${'abcdefghijklmnopqrst'[index]}`)) });
      assert.equal(response.json().accepted, 20);
      assert.deepEqual(batches, [20]);
    });
  });

  it('answers 503 so SDKs retry when events cannot be stored', async () => {
    const { app, store, post, events } = await setup();
    await withApp(app, async () => {
      store.ingestBatch = async () => { throw new Error('disk I/O error'); };
      const response = await post(events, { events: [error('lost?')] });
      assert.equal(response.statusCode, 503);
      assert.equal(response.headers['retry-after'], '5');
    });
  });

  it('rejects a whole request when the ingest queue cannot hold it', async () => {
    const queue = new IngestQueue(async (_projectId, items) => items.map(() => ({ eventId: '', issueId: '', isNew: false, isRegression: false, receivedAt: '' })), { flushMs: 1000, maxPending: 3 });
    await assert.rejects(queue.enqueueMany('p', [1, 2, 3, 4].map(() => parseEvent({ message: 'x' }))), QueueFullError);
    assert.equal(queue.pending, 0);
  });

  it('keeps issues created by the previous grouping algorithm', async () => {
    const { app, store, project, post, events } = await setup();
    await withApp(app, async () => {
      const input = error('Order failed', 'https://cdn.test/assets/index-BXyGz1aQ.js');
      const parsed = parseEvent(input);
      const legacy = legacyFingerprintEvent(parsed);
      assert.notEqual(legacy, fingerprintEvent(parsed));
      await store.db.query(`INSERT INTO issues (id,project_id,fingerprint,title,culprit,level,status,first_seen,last_seen,event_count,affected_users,last_event_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        ['legacy-issue', project.id, legacy, 'TypeError: Order failed', 'submitOrder', 'error', 'unresolved', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', 7, 0, 'old']);
      const response = await post(events, input);
      assert.equal(response.json().results[0].issueId, 'legacy-issue');
      const issue = await store.getIssue(project.id, 'legacy-issue');
      assert.equal(issue?.fingerprint, fingerprintEvent(parsed));
      assert.equal(issue?.event_count, 8);
    });
  });

  it('resolves each frame with the source map of its own file', async () => {
    const artifacts = new MemoryArtifacts();
    const { app, store, project, post, events } = await setup({ artifactStore: artifacts });
    await withApp(app, async () => {
      for (const name of ['a', 'b']) {
        await artifacts.put(project.id, 'unused', `${name}.js.map`, JSON.stringify({ version: 3, sources: [`src/${name}.ts`], names: [], mappings: 'AAAA', sourcesContent: [`export const ${name} = 1;`] }), `debug-${name}`);
      }
      const frames = ['a', 'b'].map((name) => ({ filename: `https://cdn.test/${name}.js`, abs_path: `https://cdn.test/${name}.js`, function: 'x', lineno: 1, colno: 1, in_app: true }));
      const response = await post(events, {
        exception: { values: [{ type: 'Error', value: 'two chunks', stacktrace: { frames } }] },
        debug_meta: { images: ['a', 'b'].map((name) => ({ type: 'sourcemap', code_file: `https://cdn.test/${name}.js`, debug_id: `debug-${name}` })) },
      });
      const { eventId, issueId } = response.json().results[0];
      const stored = await store.getEvent(project.id, issueId, eventId);
      assert.deepEqual(stored?.exception?.values[0].stacktrace?.frames.map((frame) => [frame.filename, frame.context_line]), [['src/a.ts', 'export const a = 1;'], ['src/b.ts', 'export const b = 1;']]);
    });
  });
});

describe('Sentry envelope ingest', () => {
  it('authenticates browser SDKs with ?sentry_key= and honors item lengths', async () => {
    const { app, project } = await setup();
    await withApp(app, async () => {
      const attachment = 'line one\n{"type":"event"}\nline three';
      const envelope = [
        JSON.stringify({ event_id: 'b'.repeat(32) }),
        JSON.stringify({ type: 'attachment', length: Buffer.byteLength(attachment), filename: 'log.txt' }), attachment,
        JSON.stringify({ type: 'event' }), JSON.stringify({ event_id: 'b'.repeat(32), platform: 'javascript', exception: { values: [{ type: 'Error', value: 'from sentry' }] } }),
        '',
      ].join('\n');
      const response = await app.inject({ method: 'POST', url: `/api/${project.id}/envelope/?sentry_key=${project.public_key}&sentry_version=7`, headers: { 'content-type': 'text/plain;charset=UTF-8' }, payload: envelope });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { id: 'b'.repeat(32), accepted: 1 });
    });
  });

  it('accepts brotli-compressed envelopes from server SDKs', async () => {
    const { app, project } = await setup();
    await withApp(app, async () => {
      const envelope = `{}\n{"type":"event"}\n${JSON.stringify({ message: 'compressed' })}\n`;
      const response = await app.inject({
        method: 'POST', url: `/api/${project.id}/envelope/`, payload: brotliCompressSync(envelope),
        headers: { 'content-type': 'application/x-sentry-envelope', 'content-encoding': 'br', 'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${project.public_key}` },
      });
      assert.equal(response.json().accepted, 1);
    });
  });
});

describe('OTLP logs', () => {
  it('ingests only error records or records with an exception, with OTLP severities and trace IDs', async () => {
    const { app, store, post } = await setup();
    await withApp(app, async () => {
      const record = (severityText: string, severityNumber: number, extra: Record<string, unknown> = {}) => ({ severityText, severityNumber, body: { stringValue: `${severityText} log` }, ...extra });
      const response = await post('/v1/logs', {
        resourceLogs: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'api' } }] }, scopeLogs: [{ logRecords: [
          record('INFO', 9),
          record('ERROR', 17, { traceId: 'ABCDEF0123456789ABCDEF0123456789' }),
          record('WARN', 13, { attributes: [{ key: 'exception.type', value: { stringValue: 'RetryError' } }] }),
        ] }] }],
      });
      assert.deepEqual(response.json(), { partialSuccess: {}, accepted: 2, filtered: 1 });
      const rows = await store.db.query<{ level: string; trace_id: string | null }>('SELECT level,trace_id FROM events ORDER BY level');
      assert.deepEqual(rows.map((row) => [row.level, row.trace_id]), [['error', 'abcdef0123456789abcdef0123456789'], ['warning', null]]);
    });
  });
});

describe('Release Health sessions', () => {
  it('rate-limits sessions separately from errors', async () => {
    const { app, post, project } = await setup({ sessionsPerMinute: 2 });
    await withApp(app, async () => {
      const send = (id: string) => post(`/api/v1/${project.id}/sessions`, { session_id: id, release: 'web@1' });
      assert.equal((await send('s1')).statusCode, 202);
      assert.equal((await send('s2')).statusCode, 202);
      assert.equal((await send('s3')).statusCode, 429);
      assert.equal((await post(`/api/v1/${project.id}/events`, error('still accepted'))).statusCode, 202);
    });
  });

  it('computes the crash-free rate from the last 7 days only', async () => {
    const { app, store, project } = await setup();
    await withApp(app, async () => {
      await store.db.query(`INSERT INTO sessions (project_id,session_id,release,environment,started_at,status) VALUES (?,?,?,?,?,?)`, [project.id, 'old', 'web@1', 'production', new Date(Date.now() - 30 * 86400_000).toISOString(), 'crashed']);
      await store.recordSession(project.id, { session_id: 'recent', release: 'web@1', environment: 'production', started_at: new Date().toISOString() });
      assert.equal((await store.stats(project.id)).crashFreeSessions, 100);
    });
  });
});

describe('spike alerts', () => {
  it('fires when a batch moves the event count past a threshold', async () => {
    const received: string[] = [];
    const receiver = createServer(async (request, response) => { let body = ''; for await (const chunk of request) body += chunk; received.push(JSON.parse(body).type); response.end('ok'); });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
    const { app, post, events } = await setup({}, { alertWebhook: { url, triggers: ['spike'] } });
    try {
      const batch = (count: number) => post(events, { events: Array.from({ length: count }, () => error('checkout exploded')) });
      await batch(5);
      await batch(7);
      for (let attempt = 0; attempt < 100 && !received.length; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(received, ['issue.spike']);
    } finally { await app.close(); receiver.close(); }
  });
});
