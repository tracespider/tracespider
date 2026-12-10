import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import {
  addBreadcrumb, captureException, captureMessage, captureSession, Client, createStackParser, createTransport, endSession,
  eventFromMessage, eventFromUnknownInput, flush, getCurrentScope, initAndBind, setTag, setUser, startSession,
  type BaseTransportOptions, type ClientOptions, type Event, type EventHint, type ParameterizedString, type SeverityLevel, type StackParser,
} from '@sentry/core';
import type { Store } from '../src/store.js';
import { newApp, setupOwner, type App } from './helpers.js';

/** Parses V8 stack lines such as `at run (/app/src/checkout.ts:12:5)`. */
const stackParser: StackParser = createStackParser([90, (line) => {
  const match = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line);
  if (!match) return undefined;
  return { function: match[1] ?? '?', filename: match[2], abs_path: match[2], lineno: Number(match[3]), colno: Number(match[4]), in_app: !match[2].includes('node_modules') };
}]);

/** The smallest Sentry client: the event builders every Sentry SDK uses, and a fetch transport. */
class TestClient extends Client<ClientOptions> {
  eventFromException(exception: unknown, hint?: EventHint): PromiseLike<Event> {
    return Promise.resolve(eventFromUnknownInput(this, this.getOptions().stackParser, exception, hint));
  }
  eventFromMessage(message: ParameterizedString, level: SeverityLevel = 'info', hint?: EventHint): PromiseLike<Event> {
    return Promise.resolve(eventFromMessage(this.getOptions().stackParser, message, level, hint, this.getOptions().attachStacktrace));
  }
}

const requests: Array<{ url: string; status: number }> = [];
function fetchTransport(options: BaseTransportOptions) {
  return createTransport(options, async (request) => {
    const response = await fetch(options.url, { method: 'POST', body: request.body as BodyInit, headers: { 'content-type': 'text/plain;charset=UTF-8' } });
    requests.push({ url: options.url, status: response.status });
    return { statusCode: response.status, headers: { 'retry-after': response.headers.get('retry-after'), 'x-sentry-rate-limits': response.headers.get('x-sentry-rate-limits') } };
  });
}

describe('Sentry SDK compatibility', () => {
  let app: App;
  let store: Store;
  let project: { id: string; ingest_id: number; public_key: string };
  let sentryDsn: string;

  before(async () => {
    app = await newApp();
    store = app.store as Store;
    const owner = await setupOwner(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const created = await owner.request('POST', '/api/v1/projects', { name: 'Shop' });
    assert.equal(created.status, 201);
    project = created.body.project;
    assert.equal(created.body.sentryDsn, `http://${project.public_key}@tracespider.test/${project.ingest_id}`);
    sentryDsn = `http://${project.public_key}@127.0.0.1:${(app.server.address() as AddressInfo).port}/${project.ingest_id}`;
  });
  after(async () => {
    await getCurrentScope().getClient()?.close(1000);
    await app.close();
  });

  it('gives each project a numeric ID and a DSN that Sentry SDKs accept', async () => {
    assert.equal(typeof project.ingest_id, 'number');
    const second = await store.createProject('Second');
    assert.equal(second.ingest_id, project.ingest_id + 1);
    assert.equal((await store.getProjectForIngest(String(second.ingest_id)))?.id, second.id);
    await store.updateProject(second.id, { settings: { allowedOrigins: ['https://shop.example'] } });
    assert.deepEqual((await store.getProjectForIngest(String(second.ingest_id)))?.settings.allowedOrigins, ['https://shop.example'], 'settings changes apply to the numeric ID at once');
    assert.equal(await store.getProjectForIngest('424242'), null);
  });

  it('stores exceptions, messages, context, and sessions sent by a Sentry client', async () => {
    initAndBind(TestClient, {
      dsn: sentryDsn, release: 'shop@2.0.0', environment: 'staging', transport: fetchTransport, stackParser,
      integrations: [], sendClientReports: false, attachStacktrace: false, autoSessionTracking: false,
    } as ClientOptions);
    setUser({ id: 'user-7', email: 'buyer@example.com', ip_address: '{{auto}}' });
    setTag('checkout', 'v2');
    addBreadcrumb({ category: 'ui.click', message: 'Pay button', level: 'info' });

    const session = startSession({ release: 'shop@2.0.0', environment: 'staging' });
    captureSession();
    captureException(new TypeError('Cannot read properties of undefined (reading \'total\')'), { mechanism: { type: 'onerror', handled: false } });
    captureMessage('Payment provider timed out', 'warning');
    // The SDK marks the session crashed while it processes the unhandled error, before the session ends.
    assert.ok(await flush(2000));
    endSession();
    assert.ok(await flush(2000));
    assert.ok(requests.length >= 3);
    assert.ok(requests.every((request) => request.status === 200), JSON.stringify(requests));
    assert.match(requests[0].url, new RegExp(`/api/${project.ingest_id}/envelope/\\?sentry_version=7&sentry_key=${project.public_key}`));

    const issues = await store.listIssues(project.id, { status: 'all', limit: 10 });
    const crash = issues.find((issue) => issue.title.startsWith('TypeError'));
    assert.ok(crash, JSON.stringify(issues.map((issue) => issue.title)));
    const [event] = await store.listEvents(project.id, crash.id, 1);
    assert.equal(event.release, 'shop@2.0.0');
    assert.equal(event.environment, 'staging');
    assert.equal(event.tags.checkout, 'v2');
    assert.deepEqual(event.user, { id: 'user-7', email: 'buyer@example.com' }, 'the {{auto}} IP placeholder is not stored');
    assert.equal(event.breadcrumbs.at(-1)?.message, 'Pay button');
    assert.equal(event.exception?.values.at(-1)?.mechanism?.handled, false);
    const frames = event.exception?.values.at(-1)?.stacktrace?.frames ?? [];
    assert.ok(frames.at(-1)?.filename?.endsWith('sentry-sdk.test.ts'), 'the throwing frame comes last, as in Sentry');
    assert.ok(issues.some((issue) => issue.title.includes('Payment provider timed out') && issue.level === 'warning'));

    const sessions = await store.db.query<{ session_id: string; status: string; release: string }>('SELECT session_id,status,release FROM sessions WHERE project_id=?', [project.id]);
    assert.deepEqual(sessions.map((row) => ({ ...row })), [{ session_id: session.sid, status: 'crashed', release: 'shop@2.0.0' }], 'the unhandled error marked the session crashed');
  });

  it('accepts the legacy store endpoint and the project ID in place of the numeric ID', async () => {
    const auth = `Sentry sentry_version=7, sentry_client=raven-js/3.27.0, sentry_key=${project.public_key}`;
    const legacy = await app.inject({
      method: 'POST', url: `/api/${project.ingest_id}/store/`, headers: { 'content-type': 'application/json', 'x-sentry-auth': auth },
      payload: JSON.stringify({ event_id: 'c'.repeat(32), platform: 'javascript', message: { formatted: 'Legacy SDK message' }, level: 'log', tags: [['legacy', 'yes']] }),
    });
    assert.equal(legacy.statusCode, 200, legacy.body);
    assert.deepEqual(legacy.json(), { id: 'c'.repeat(32) });
    const issues = await store.listIssues(project.id, { status: 'all', query: 'legacy:yes', limit: 10 });
    assert.equal(issues[0]?.title, 'Legacy SDK message');
    assert.equal(issues[0]?.level, 'info');

    const byUuid = await app.inject({
      method: 'POST', url: `/api/${project.id}/envelope/?sentry_key=${project.public_key}`, headers: { 'content-type': 'text/plain;charset=UTF-8' },
      payload: `${JSON.stringify({ event_id: 'd'.repeat(32) })}\n${JSON.stringify({ type: 'event' })}\n${JSON.stringify({ message: 'by uuid' })}\n`,
    });
    assert.equal(byUuid.statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: `/api/999999/store/?sentry_key=${project.public_key}`, payload: '{}', headers: { 'content-type': 'application/json' } })).statusCode, 404);
    const wrongKey = await app.inject({ method: 'POST', url: `/api/${project.ingest_id}/store/?sentry_key=nope`, payload: '{"message":"x"}', headers: { 'content-type': 'application/json' } });
    assert.equal(wrongKey.statusCode, 401);
  });

  it('numbers existing projects when upgrading', async () => {
    const fresh = await newApp();
    try {
      const freshStore = fresh.store as Store;
      const first = await freshStore.createProject('a');
      const second = await freshStore.createProject('b');
      // Simulate projects created before numeric IDs existed, then rerun the backfill statement of the migration.
      await freshStore.db.query('UPDATE projects SET ingest_id=NULL');
      await freshStore.db.query('UPDATE projects SET created_at=? WHERE id=?', ['2026-01-01T00:00:00.000Z', first.id]);
      await freshStore.db.query('UPDATE projects SET created_at=? WHERE id=?', ['2026-02-01T00:00:00.000Z', second.id]);
      await freshStore.db.query(`UPDATE projects SET ingest_id=(SELECT COUNT(*) FROM projects other WHERE other.created_at<projects.created_at
        OR (other.created_at=projects.created_at AND other.id<=projects.id))`);
      const rows = await freshStore.db.query<{ id: string; ingest_id: number }>('SELECT id,ingest_id FROM projects ORDER BY ingest_id');
      assert.deepEqual(rows.map((row) => [row.id, Number(row.ingest_id)]), [[first.id, 1], [second.id, 2]]);
    } finally {
      await fresh.close();
    }
  });
});
