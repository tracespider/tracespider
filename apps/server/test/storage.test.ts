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
      assert.deepEqual(removed, { events: 2, sessions: 1, hourlyStats: 1, issueUsers: 1, issueTags: 2, replays: 0 });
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

describe('batch writes', () => {
  const failure = (type: string, extra: Record<string, unknown> = {}) => parseEvent({
    exception: { values: [{ type, value: 'boom', stacktrace: { frames: [{ filename: 'src/a.ts', abs_path: 'src/a.ts', function: 'run', lineno: 1, in_app: true }] } }] },
    ...extra,
  });

  it('applies a batch that spans new, existing, and resolved issues', async () => {
    const { app, store, project, count } = await setup(0);
    await withApp(app, async () => {
      const [existing] = await store.ingestBatch(project.id, [failure('KnownError', { user: { id: 'u1' }, release: 'web@1' })]);
      const [resolved] = await store.ingestBatch(project.id, [failure('FixedError', { release: 'web@1' })]);
      await store.updateIssue(project.id, resolved.issueId, { status: 'resolved' });

      const types = Array.from({ length: 30 }, (_, index) => `NewError${index % 10}`);
      const repeated = failure('KnownError', { user: { id: 'u2' }, release: 'web@2' });
      const batch = [
        ...types.map((type, index) => failure(type, { user: { id: `u${index % 3}` }, release: 'web@2', tags: { shard: String(index % 2) } })),
        failure('KnownError', { user: { id: 'u1' }, release: 'web@2' }), repeated, { ...repeated },
        failure('FixedError', { release: 'web@2' }), failure('FixedError', { release: 'web@2' }),
      ];
      const results = await store.ingestBatch(project.id, batch);

      assert.equal(results.length, batch.length);
      assert.equal(results.filter((result) => result.isNew).length, 10, 'one new result per new issue');
      assert.equal(results.filter((result) => result.isRegression).length, 1, 'the resolved issue reopens once');
      assert.equal(results.at(-2)?.isRegression, true);
      const repeat = results[batch.length - 3];
      assert.equal(repeat.issueId, existing.issueId);
      assert.equal(repeat.issue, undefined, 'an event ID repeated in the batch is stored once and not alerted on');

      const known = await store.getIssue(project.id, existing.issueId);
      assert.equal(known?.event_count, 3);
      assert.equal(known?.affected_users, 2);
      assert.equal(known?.last_release, 'web@2');
      assert.equal((await store.getIssue(project.id, resolved.issueId))?.status, 'unresolved');
      const newIssue = await store.getIssue(project.id, results[0].issueId);
      assert.equal(newIssue?.event_count, 3);
      assert.equal(newIssue?.affected_users, 3);
      assert.equal(await count('SELECT COUNT(*) n FROM issues WHERE project_id=?', [project.id]), 12);
      assert.equal(await count('SELECT COUNT(*) n FROM events WHERE project_id=?', [project.id]), 2 + batch.length - 1);
      assert.equal(await count('SELECT COALESCE(SUM(event_count),0) n FROM issue_hourly_stats WHERE project_id=?', [project.id]), 2 + batch.length - 1);
      assert.equal(await count("SELECT COALESCE(SUM(times_seen),0) n FROM issue_tags WHERE project_id=? AND tag_key='shard'", [project.id]), 30);
      assert.equal(await count('SELECT COUNT(*) n FROM releases WHERE project_id=?', [project.id]), 2);
    });
  });

  it('keeps counts exact when parallel batches create and update the same issues', async () => {
    const { app, store, project } = await setup(0);
    await withApp(app, async () => {
      const batches = Array.from({ length: 6 }, (_, batch) => Array.from({ length: 40 }, (_, index) => failure(`RaceError${(index + batch) % 8}`, { user: { id: `u${index}` } })));
      const results = (await Promise.all(batches.map((events) => store.ingestBatch(project.id, events)))).flat();
      const issues = await store.listIssues(project.id, { status: 'all', limit: 50 });
      assert.equal(issues.length, 8);
      assert.equal(issues.reduce((total, issue) => total + issue.event_count, 0), 240);
      assert.equal(results.filter((result) => result.isNew).length, 8);
      const users = new Map<string, Set<string>>();
      for (const event of batches.flat()) {
        const type = event.exception!.values[0].type;
        users.set(type, (users.get(type) ?? new Set()).add(event.user!.id!));
      }
      for (const issue of issues) {
        assert.equal(issue.event_count, 30);
        assert.equal(issue.affected_users, users.get(issue.title.split(':')[0])!.size, issue.title);
      }
    });
  });
});

describe('ingest queue', () => {
  it('writes up to `concurrency` batches at once and flushes every event', async () => {
    const { IngestQueue } = await import('../src/ingest-queue.js');
    let active = 0;
    let peak = 0;
    const sizes: number[] = [];
    const queue = new IngestQueue(async (_projectId, items) => {
      active++;
      peak = Math.max(peak, active);
      sizes.push(items.length);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      return items.map((item) => ({ eventId: item.event_id, issueId: 'i', isNew: false, isRegression: false, receivedAt: '', stored: true }));
    }, { flushMs: 1000, batchSize: 4, concurrency: 2 });
    const requests = Array.from({ length: 5 }, () => queue.enqueueMany('p', Array.from({ length: 4 }, () => parseEvent({ message: 'x' }))));
    assert.equal(queue.pending, 20);
    await queue.flush();
    const results = await Promise.all(requests);
    assert.equal(results.flat().length, 20);
    assert.equal(peak, 2);
    assert.deepEqual(sizes, [4, 4, 4, 4, 4]);
    assert.equal(queue.pending, 0);
  });
});
