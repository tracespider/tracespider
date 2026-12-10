import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { Store } from '../src/store.js';
import { parseEvent } from '../src/validation.js';
import { newApp, type App } from './helpers.js';

const random = Math.random;
afterEach(() => { Math.random = random; });

const DAY = 86400_000;
const event = (timestamp: Date, extra: Record<string, unknown> = {}) => parseEvent({
  timestamp: timestamp.toISOString(),
  exception: { values: [{ type: 'TypeError', value: 'boom', stacktrace: { frames: [{ filename: 'src/a.ts', abs_path: 'src/a.ts', function: 'run', lineno: 1, in_app: true }] } }] },
  ...extra,
});

async function setup(eventsPerIssueHour?: number) {
  const app = await newApp({ eventsPerIssueHour });
  const store = app.store as Store;
  const project = await store.createProject('web');
  const count = async (sql: string, params: unknown[] = []) => Number((await store.db.query<{ n: number }>(sql, params))[0].n);
  return { app, store, project, count };
}
async function withApp(app: App, run: () => Promise<void>) { try { await run(); } finally { await app.close(); } }
/** Timestamps inside the current hour, one millisecond apart, so they share one hourly bucket. */
const thisHour = (index: number) => new Date(Math.floor(Date.now() / 3600_000) * 3600_000 + index);

describe('event sampling', () => {
  it('stores the first events of an hour in full and only counts the rest', async () => {
    const { app, store, project, count } = await setup(5);
    await withApp(app, async () => {
      Math.random = () => 0.99;
      const results = await store.ingestBatch(project.id, Array.from({ length: 30 }, (_, index) => event(thisHour(index))));
      const more = await store.ingestBatch(project.id, Array.from({ length: 10 }, (_, index) => event(thisHour(100 + index))));
      const issue = (await store.getIssue(project.id, results[0].issueId))!;
      assert.equal(issue.event_count, 40);
      assert.equal(await count('SELECT COUNT(*) n FROM events'), 5);
      assert.deepEqual([...results, ...more].map((result) => result.stored).filter(Boolean).length, 5);
      assert.equal(await count('SELECT SUM(event_count) n FROM issue_hourly_stats'), 40);
      // The latest stored event stays the issue's "latest event", so links and AI context keep working.
      assert.equal(issue.last_event_id, results[4].eventId);
      assert.ok(await store.getEvent(project.id, issue.id, issue.last_event_id));
    });
  });

  it('keeps a shrinking random sample past the limit', async () => {
    const { app, store, project, count } = await setup(5);
    await withApp(app, async () => {
      // Event k of the hour is kept with probability 5/k: with random() = 0.3, events 6 through 16 pass.
      Math.random = () => 0.3;
      await store.ingestBatch(project.id, Array.from({ length: 40 }, (_, index) => event(thisHour(index))));
      assert.equal(await count('SELECT COUNT(*) n FROM events'), 16);
    });
  });

  it('always stores the event that reopens a resolved issue', async () => {
    const { app, store, project, count } = await setup(2);
    await withApp(app, async () => {
      Math.random = () => 0.99;
      const [first] = await store.ingestBatch(project.id, Array.from({ length: 5 }, (_, index) => event(thisHour(index))));
      await store.updateIssueStatus(project.id, first.issueId, 'resolved');
      const [regression] = await store.ingestBatch(project.id, [event(thisHour(10))]);
      assert.equal(regression.isRegression, true);
      assert.equal(regression.stored, true);
      assert.equal(await count('SELECT COUNT(*) n FROM events'), 3);
    });
  });

  it('stores every event when the limit is 0', async () => {
    const { app, store, project, count } = await setup(0);
    await withApp(app, async () => {
      await store.ingestBatch(project.id, Array.from({ length: 150 }, (_, index) => event(thisHour(index))));
      assert.equal(await count('SELECT COUNT(*) n FROM events'), 150);
    });
  });

  it('rejects an invalid limit at startup', async () => {
    await assert.rejects(newApp({ eventsPerIssueHour: -1 }), /TRACESPIDER_EVENTS_PER_ISSUE_HOUR/);
  });
});

describe('retention', () => {
  it('removes old events, sessions, hourly counts, and user fingerprints of stale issues', async () => {
    const { app, store, project, count } = await setup(0);
    await withApp(app, async () => {
      const now = Date.now();
      const old = (days: number, value: string) => event(new Date(now - days * DAY), { message: value, fingerprint: [value], user: { id: `user-${value}` } });
      await store.ingestBatch(project.id, [old(100, 'stale'), old(40, 'expired'), old(1, 'recent')]);
      await store.recordSession(project.id, { session_id: 'old', release: '1.0', environment: 'production', started_at: new Date(now - 40 * DAY).toISOString() });
      await store.recordSession(project.id, { session_id: 'new', release: '1.0', environment: 'production', started_at: new Date(now - DAY).toISOString() });

      const removed = await store.prune(new Date(now - 30 * DAY).toISOString(), new Date(now - 90 * DAY).toISOString());
      // The stale issue's tags (level and environment) go with its user fingerprints.
      assert.deepEqual(removed, { events: 2, sessions: 1, hourlyStats: 1, issueUsers: 1, issueTags: 2 });
      assert.equal(await count('SELECT COUNT(*) n FROM events'), 1);
      assert.equal(await count('SELECT COUNT(*) n FROM sessions'), 1);
      // Issues and their totals stay; only the hourly buckets older than the stats cutoff go.
      assert.equal(await count('SELECT COUNT(*) n FROM issues'), 3);
      assert.equal(await count('SELECT COUNT(*) n FROM issue_hourly_stats'), 2);
      assert.equal(await count('SELECT COUNT(*) n FROM issue_users'), 2);
    });
  });

  it('deletes large backlogs completely', async () => {
    const { app, store, project, count } = await setup(0);
    await withApp(app, async () => {
      const old = new Date(Date.now() - 40 * DAY);
      for (let batch = 0; batch < 5; batch++) await store.ingestBatch(project.id, Array.from({ length: 1000 }, () => event(old)));
      const removed = await store.prune(new Date(Date.now() - 30 * DAY).toISOString());
      assert.equal(removed.events, 5000);
      assert.equal(await count('SELECT COUNT(*) n FROM events'), 0);
    });
  });
});
