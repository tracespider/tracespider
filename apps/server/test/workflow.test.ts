import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Store } from '../src/store.js';
import { newApp, setupOwner, type App } from './helpers.js';

const error = (release?: string, extra: Record<string, unknown> = {}) => ({ release, exception: { values: [{ type: 'TypeError', value: 'checkout failed' }] }, ...extra });

async function setup() {
  const app = await newApp();
  const owner = await setupOwner(app);
  const store = app.store as Store;
  const project = await store.createProject('web');
  const send = async (...events: unknown[]) => {
    const response = await app.inject({ method: 'POST', url: `/api/v1/${project.id}/events`, headers: { 'content-type': 'application/json', 'x-tracespider-key': project.public_key }, payload: JSON.stringify({ events }) });
    assert.equal(response.statusCode, 202);
    return response.json().results as Array<{ eventId: string; issueId: string; isNew: boolean; isRegression: boolean }>;
  };
  const issuePath = (id: string) => `/api/v1/projects/${project.id}/issues/${id}`;
  const patch = (id: string, body: unknown) => owner.request('PATCH', issuePath(id), body);
  const status = async (id: string) => (await store.getIssue(project.id, id))!.status;
  return { app, owner, store, project, send, patch, status, issuePath };
}
async function withApp(app: App, run: () => Promise<void>) { try { await run(); } finally { await app.close(); } }

describe('resolving in a release', () => {
  it('keeps an issue resolved in the next release while the current release still reports it', async () => {
    const { app, send, patch, status } = await setup();
    await withApp(app, async () => {
      const [first] = await send(error('web@1.0'));
      const resolved = await patch(first.issueId, { status: 'resolved', resolveIn: 'next_release' });
      assert.equal(resolved.status, 200);
      assert.deepEqual(resolved.body.issue.resolved_in, { mode: 'next_release', release: 'web@1.0' });

      const [old] = await send(error('web@1.0'));
      assert.equal(old.isRegression, false);
      assert.equal(await status(first.issueId), 'resolved');

      const [, regression] = await send(error('web@1.0'), error('web@1.1'));
      assert.equal(regression.isRegression, true);
      assert.equal(await status(first.issueId), 'unresolved');
      const issue = (await patch(first.issueId, { assignee: null })).body.issue;
      assert.equal(issue.resolved_in, undefined);
      assert.equal(issue.event_count, 4);
    });
  });

  it('reopens an issue resolved in a named release only from that release on', async () => {
    const { app, send, patch, status } = await setup();
    await withApp(app, async () => {
      const [first] = await send(error('web@1.0'));
      await send(error('web@1.1'));
      assert.equal((await patch(first.issueId, { status: 'resolved', resolveIn: { release: 'web@2.0' } })).status, 200);
      assert.equal((await send(error('web@1.1')))[0].isRegression, false);
      // A release first seen after the resolution, but not the fixing release: still resolved.
      assert.equal((await send(error('web@1.5')))[0].isRegression, false);
      assert.equal(await status(first.issueId), 'resolved');
      assert.equal((await send(error('web@2.0')))[0].isRegression, true);
      assert.equal(await status(first.issueId), 'unresolved');
    });
  });

  it('reopens on events without a release, which cannot be placed before the fix', async () => {
    const { app, send, patch, status } = await setup();
    await withApp(app, async () => {
      const [first] = await send(error('web@1.0'));
      await patch(first.issueId, { status: 'resolved', resolveIn: 'next_release' });
      assert.equal((await send(error()))[0].isRegression, true);
      assert.equal(await status(first.issueId), 'unresolved');
    });
  });
});

describe('ignoring until a condition', () => {
  it('reopens after the given number of further events, at the event that reaches it', async () => {
    const { app, send, patch, status } = await setup();
    await withApp(app, async () => {
      const [first] = await send(error());
      const ignored = await patch(first.issueId, { status: 'ignored', ignoreUntil: { events: 3 } });
      assert.deepEqual(ignored.body.issue.ignore_until, { event_count: 4 });
      assert.deepEqual((await send(error(), error())).map((result) => result.isRegression), [false, false]);
      assert.equal(await status(first.issueId), 'ignored');
      assert.deepEqual((await send(error(), error())).map((result) => result.isRegression), [true, false]);
      assert.equal(await status(first.issueId), 'unresolved');
    });
  });

  it('reopens once the time passes or enough new users are affected', async () => {
    const { app, store, send, patch, status } = await setup();
    await withApp(app, async () => {
      const [timed] = await send(error());
      await patch(timed.issueId, { status: 'ignored', ignoreUntil: { minutes: 60 } });
      assert.equal((await send(error()))[0].isRegression, false);
      await store.db.query('UPDATE issues SET ignore_until=? WHERE id=?', [new Date(Date.now() - 1000).toISOString(), timed.issueId]);
      assert.equal((await send(error()))[0].isRegression, true);
      assert.equal(await status(timed.issueId), 'unresolved');

      const [byUsers] = await send({ message: 'users', user: { id: 'a' } });
      await patch(byUsers.issueId, { status: 'ignored', ignoreUntil: { users: 2 } });
      await send({ message: 'users', user: { id: 'a' } }, { message: 'users', user: { id: 'b' } });
      assert.equal(await status(byUsers.issueId), 'ignored');
      assert.equal((await send({ message: 'users', user: { id: 'c' } }))[0].isRegression, true);
    });
  });

  it('keeps a plain ignore forever, and a status change clears earlier conditions', async () => {
    const { app, send, patch, status } = await setup();
    await withApp(app, async () => {
      const [first] = await send(error());
      await patch(first.issueId, { status: 'ignored', ignoreUntil: { events: 1 } });
      const plain = await patch(first.issueId, { status: 'ignored' });
      assert.equal(plain.body.issue.ignore_until, undefined);
      await send(error(), error(), error());
      assert.equal(await status(first.issueId), 'ignored');
    });
  });

  it('validates status changes', async () => {
    const { app, send, patch } = await setup();
    await withApp(app, async () => {
      const [first] = await send(error());
      const problems = await Promise.all([
        patch(first.issueId, { status: 'closed' }),
        patch(first.issueId, { status: 'unresolved', resolveIn: 'next_release' }),
        patch(first.issueId, { status: 'resolved', resolveIn: 'next_release' }),
        patch(first.issueId, { status: 'resolved', resolveIn: { release: '' } }),
        patch(first.issueId, { status: 'ignored', ignoreUntil: { events: 0 } }),
        patch(first.issueId, { status: 'ignored', ignoreUntil: {} }),
        patch(first.issueId, {}),
      ]);
      assert.deepEqual(problems.map((response) => response.status), [400, 400, 400, 400, 400, 400, 400]);
      assert.match(problems[2].body.error, /no release yet/);
    });
  });
});

describe('assignment and event history', () => {
  it('assigns issues to accounts and finds them by assignee', async () => {
    const { app, owner, project, send, patch } = await setup();
    await withApp(app, async () => {
      const [mine] = await send(error());
      await send({ message: 'other' });
      const assignees = (await owner.request('GET', '/api/v1/assignees')).body.assignees;
      assert.deepEqual(assignees.map((user: { email: string }) => user.email), ['owner@example.com']);
      const assigned = await patch(mine.issueId, { assignee: assignees[0].id });
      assert.equal(assigned.body.issue.assignee_id, assignees[0].id);
      assert.equal(assigned.body.issue.status, 'unresolved');
      const titles = async (query: string) => (await owner.request('GET', `/api/v1/projects/${project.id}/issues?query=${encodeURIComponent(query)}`)).body.issues.map((issue: { title: string }) => issue.title);
      assert.deepEqual(await titles('assigned:me'), ['TypeError: checkout failed']);
      assert.deepEqual(await titles('assigned:OWNER@example.com'), ['TypeError: checkout failed']);
      assert.deepEqual(await titles('is:unassigned'), ['other']);
      assert.deepEqual(await titles('!assigned:me'), ['other']);
      assert.equal((await patch(mine.issueId, { assignee: 'nobody' })).status, 400);
      assert.equal((await patch(mine.issueId, { assignee: null })).body.issue.assignee_id, undefined);
      assert.deepEqual(await titles('is:assigned'), []);
    });
  });

  it('counts late events without making them the latest event or release', async () => {
    const { app, store, project, send } = await setup();
    await withApp(app, async () => {
      const [current] = await send(error('web@2.0', { timestamp: new Date(Date.now() - 60_000).toISOString() }));
      await send(error('web@1.0', { timestamp: new Date(Date.now() - 3 * 3600_000).toISOString() }));
      const issue = (await store.getIssue(project.id, current.issueId))!;
      assert.equal(issue.event_count, 2);
      assert.equal(issue.last_release, 'web@2.0');
      assert.equal(issue.last_event_id, current.eventId);
      assert.equal(issue.first_release, 'web@2.0');
    });
  });

  it('pages back through stored events', async () => {
    const { app, owner, send, issuePath } = await setup();
    await withApp(app, async () => {
      const base = Date.now() - 60_000;
      const results = await send(...Array.from({ length: 5 }, (_, index) => error(undefined, { timestamp: new Date(base + index * 1000).toISOString() })));
      const page = await owner.request('GET', `${issuePath(results[0].issueId)}/events?limit=2`);
      assert.deepEqual(page.body.events.map((event: { event_id: string }) => event.event_id), [results[4].eventId, results[3].eventId]);
      const older = await owner.request('GET', `${issuePath(results[0].issueId)}/events?limit=2&before=${encodeURIComponent(page.body.events[1].timestamp)}`);
      assert.deepEqual(older.body.events.map((event: { event_id: string }) => event.event_id), [results[2].eventId, results[1].eventId]);
      assert.equal((await owner.request('GET', `${issuePath(results[0].issueId)}/events?before=yesterday`)).status, 400);
    });
  });
});
