import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { runAgent } from '@tracespider/agent';
import type { AgentRun, Issue } from '@tracespider/core';
import type { Store } from '../src/store.js';
import { newApp, type App, type Client, setupOwner } from './helpers.js';

const GITHUB_TOKEN = `github_pat_${'a'.repeat(40)}`;
const PUBLIC_URL = 'https://tracespider.example';

/** Records GitHub API calls and answers them like GitHub: 204 for dispatches, the pull request state for lookups. */
class FakeGitHub {
  calls: Array<{ method: string; url: string; headers: Record<string, string>; body?: unknown }> = [];
  pulls = new Map<number, { state: string; merged: boolean; merged_at: string | null }>();
  dispatchStatus = 204;
  fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    this.calls.push({ method: init.method ?? 'GET', url, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith('/dispatches')) return new Response(this.dispatchStatus === 204 ? null : JSON.stringify({ message: 'Not Found' }), { status: this.dispatchStatus });
    const pull = /\/pulls\/(\d+)$/.exec(url);
    const state = pull && this.pulls.get(Number(pull[1]));
    return state ? Response.json({ number: Number(pull[1]), ...state }) : Response.json({ message: 'Not Found' }, { status: 404 });
  }) as typeof fetch;
  dispatches() { return this.calls.filter((call) => call.url.endsWith('/dispatches')); }
}

const errorEvent = (id: string, release: string, commit: string, at: string, value = 'total is undefined') => ({
  event_id: id.repeat(32), timestamp: at, platform: 'javascript', level: 'error', release, commit,
  exception: { values: [{ type: 'TypeError', value, stacktrace: { frames: [
    { filename: 'node_modules/react-dom/index.js', function: 'render', lineno: 1, colno: 1, in_app: false },
    { filename: 'webpack://shop/./src/checkout.ts', function: 'submitOrder', lineno: 3, colno: 7, in_app: true },
  ] } }] },
});

describe('agent runs in GitHub Actions', () => {
  let app: App;
  let store: Store;
  let owner: Client;
  let github: FakeGitHub;
  let project: { id: string; public_key: string; settings: Record<string, any> };
  let issue: Issue;

  const ingest = async (event: unknown) => {
    const response = await app.inject({ method: 'POST', url: `/api/v1/${project.id}/events`, headers: { 'content-type': 'application/json', 'x-tracespider-key': project.public_key }, payload: JSON.stringify(event) });
    assert.equal(response.statusCode, 202, response.body);
  };
  const callback = (method: 'GET' | 'POST', runId: string, token: string, body?: unknown) => app.inject({
    method, url: `/api/v1/agent-runs/${runId}${method === 'POST' ? '/result' : ''}`,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    payload: body ? JSON.stringify(body) : undefined,
  });
  /** Jobs created in the same millisecond have no defined order, so tests look them up by ID. */
  const runById = async (id: string) => (await store.listAgentRuns(project.id, issue.id)).find((item) => item.id === id)!;
  /** Queues a job for the issue and dispatches it; returns the job and the token GitHub received. */
  const dispatch = async () => {
    const queued = await owner.request('POST', `/api/v1/projects/${project.id}/issues/${issue.id}/agent-runs`);
    assert.equal(queued.status, 202, JSON.stringify(queued.body));
    assert.equal(queued.body.run.runner, 'github');
    assert.equal(await (app as any).github.dispatchOnce(), 1);
    const payload = github.dispatches().at(-1)!.body as { client_payload: Record<string, string> };
    return { run: queued.body.run as AgentRun, token: payload.client_payload.token };
  };

  before(async () => {
    github = new FakeGitHub();
    app = await newApp({ publicUrl: PUBLIC_URL, githubFetch: github.fetch });
    store = app.store as Store;
    owner = await setupOwner(app);
    const created = await owner.request('POST', '/api/v1/projects', { name: 'Shop', settings: { agent: { runner: 'github', mode: 'draft', github: { repository: 'acme/shop', token: GITHUB_TOKEN } } } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    project = created.body.project;
    await ingest(errorEvent('a', 'shop@1.0', 'def5678', '2026-12-01T10:00:00.000Z', 'older error'));
    await ingest(errorEvent('b', 'shop@1.1', 'abc1234', '2026-12-02T10:00:00.000Z'));
    issue = (await store.listIssues(project.id, { status: 'all', limit: 10 })).find((item) => item.title.includes('total is undefined'))!;
    assert.ok(issue);
  });
  after(() => app.close());

  it('keeps the GitHub token write-only and encrypted at rest', async () => {
    assert.deepEqual(project.settings.agent.github, { repository: 'acme/shop', tokenSet: true });
    const listed = (await owner.request('GET', '/api/v1/projects')).body.projects[0];
    assert.equal(JSON.stringify(listed).includes(GITHUB_TOKEN), false);
    const [row] = await store.db.query<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id=?', [project.id]);
    assert.equal(row.settings_json.includes(GITHUB_TOKEN), false);
    assert.match(row.settings_json, /"tokenEncrypted"/);
    assert.equal((await store.getProject(project.id))!.settings.agent!.github!.token, GITHUB_TOKEN);
  });

  it('dispatches the job and serves its prompt to the workflow token only', async () => {
    const { run, token } = await dispatch();
    const call = github.dispatches().at(-1)!;
    assert.equal(call.method, 'POST');
    assert.equal(call.url, 'https://api.github.com/repos/acme/shop/dispatches');
    assert.equal(call.headers.authorization, `Bearer ${GITHUB_TOKEN}`);
    assert.deepEqual(call.body, { event_type: 'tracespider-autofix', client_payload: { run_id: run.id, issue_id: issue.id, tracespider_url: PUBLIC_URL, token } });
    assert.match(token, /^tsr_[\w-]{43}$/);
    const [stored] = await store.db.query<{ callback_token_hash: string; status: string }>('SELECT callback_token_hash,status FROM agent_runs WHERE id=?', [run.id]);
    assert.equal(stored.status, 'running');
    assert.notEqual(stored.callback_token_hash, token);

    assert.equal((await app.inject({ method: 'GET', url: `/api/v1/agent-runs/${run.id}` })).statusCode, 401);
    assert.equal((await callback('GET', run.id, `tsr_${'x'.repeat(43)}`)).statusCode, 401);
    const job = await callback('GET', run.id, token);
    assert.equal(job.statusCode, 200, job.body);
    const body = job.json();
    assert.equal(body.mode, 'draft');
    assert.equal(body.issue_title, issue.title);
    assert.match(body.branch, /^tracespider\/[\w-]{8}-[\w-]{8}$/);
    assert.match(body.prompt, /<untrusted_telemetry_data nonce="[\da-f-]{36}">/);
    assert.match(body.prompt, /## Where it started\n- first seen \S+ in release shop@1\.1 \(commit abc1234\)\n- release seen before it: shop@1\.0 \(commit def5678\)/);
    assert.match(body.prompt, /- suspect changes: `git log --oneline def5678\.\.abc1234 -- src\/checkout\.ts`/);
    assert.match(body.prompt, /TRACESPIDER_ANALYSIS_FILE/);

    // The workflow links its run, and only runs of the configured repository are accepted.
    assert.equal((await callback('POST', run.id, token, { status: 'running', external_url: 'https://github.com/evil/repo/actions/runs/1' })).statusCode, 400);
    assert.equal((await callback('POST', run.id, token, { status: 'running', external_url: 'https://github.com/acme/shop/actions/runs/42' })).statusCode, 200);
    assert.equal((await callback('POST', run.id, token, { status: 'succeeded', pr_url: 'https://github.com/evil/repo/pull/7' })).statusCode, 400);
    assert.equal((await callback('POST', run.id, token, { status: 'succeeded', pr_url: 'https://github.com/acme/shop/pull/7', branch: 'bad branch' })).statusCode, 400);
    assert.equal((await callback('POST', run.id, token, { status: 'done' })).statusCode, 400);

    const result = await callback('POST', run.id, token, { status: 'succeeded', pr_url: 'https://github.com/acme/shop/pull/7', branch: body.branch, analysis: '## Root cause\nThe cart total is read before the cart loads.' });
    assert.equal(result.statusCode, 200, result.body);
    // A result is recorded once: the token stops working.
    assert.equal((await callback('POST', run.id, token, { status: 'failed', error: 'replayed' })).statusCode, 401);
    assert.equal((await callback('GET', run.id, token)).statusCode, 401);

    const [listed] = (await owner.request('GET', `/api/v1/projects/${project.id}/agent-runs?issueId=${issue.id}`)).body.runs;
    assert.equal(listed.status, 'succeeded');
    assert.equal(listed.pr_url, 'https://github.com/acme/shop/pull/7');
    assert.equal(listed.pr_state, 'open');
    assert.equal(listed.external_url, 'https://github.com/acme/shop/actions/runs/42');
    assert.match(listed.analysis, /cart total/);
    // While its pull request is open, the issue doesn't get another job.
    assert.equal((await owner.request('POST', `/api/v1/projects/${project.id}/issues/${issue.id}/agent-runs`)).body.run.id, run.id);
  });

  it('resolves the issue in the next release when the fix pull request is merged', async () => {
    github.pulls.set(7, { state: 'open', merged: false, merged_at: null });
    await (app as any).github.trackOnce();
    assert.equal((await store.getIssue(project.id, issue.id))!.status, 'unresolved');
    // Checked pull requests wait 5 minutes before the next check.
    const lookups = github.calls.filter((call) => call.url.endsWith('/pulls/7')).length;
    await (app as any).github.trackOnce();
    assert.equal(github.calls.filter((call) => call.url.endsWith('/pulls/7')).length, lookups);

    await store.db.query('UPDATE agent_runs SET pr_checked_at=?', ['2000-01-01T00:00:00.000Z']);
    github.pulls.set(7, { state: 'closed', merged: true, merged_at: '2026-12-03T09:00:00Z' });
    await (app as any).github.trackOnce();
    const resolved = (await store.getIssue(project.id, issue.id))!;
    assert.equal(resolved.status, 'resolved');
    assert.deepEqual(resolved.resolved_in, { mode: 'next_release', release: 'shop@1.1' });
    const [run] = (await store.listAgentRuns(project.id, issue.id)).filter((item) => item.pr_url?.endsWith('/pull/7'));
    assert.equal(run.pr_state, 'merged');
    assert.equal(run.pr_merged_at, '2026-12-03T09:00:00Z');
    const entries = (await owner.request('GET', '/api/v1/audit-logs')).body.entries as Array<{ actor: string; action: string; target: string; metadata: Record<string, unknown> }>;
    const audit = entries.find((entry) => entry.actor === 'github');
    assert.equal(audit?.action, 'issue.status_changed');
    assert.equal(audit?.target, issue.id);
    assert.equal(audit?.metadata.pullRequest, 'https://github.com/acme/shop/pull/7');

    // The same release keeps the issue resolved; a later release reopens it as a regression.
    await ingest(errorEvent('c', 'shop@1.1', 'abc1234', '2026-12-03T10:00:00.000Z'));
    assert.equal((await store.getIssue(project.id, issue.id))!.status, 'resolved');
    await ingest(errorEvent('d', 'shop@1.2', '0123abc', '2026-12-04T10:00:00.000Z'));
    assert.equal((await store.getIssue(project.id, issue.id))!.status, 'unresolved');
  });

  it('starts a new attempt after a merged fix and tells the agent what was tried', async () => {
    const { run, token } = await dispatch();
    const prompt = (await callback('GET', run.id, token)).json().prompt as string;
    assert.match(prompt, /## Previous fix attempts\n.*\n- \S+: PR https:\/\/github\.com\/acme\/shop\/pull\/7 was merged 2026-12-03T09:00:00Z, but the error happened again\n {2}analysis: ## Root cause The cart total is read before the cart loads\./);
    assert.equal((await callback('POST', run.id, token, { status: 'failed', error: 'npm test failed' })).statusCode, 200);
    const latest = await runById(run.id);
    assert.equal(latest.status, 'failed');
    assert.equal(latest.error, 'npm test failed');
  });

  it('allows a new attempt after the fix pull request is closed', async () => {
    const { run, token } = await dispatch();
    assert.equal((await callback('POST', run.id, token, { status: 'succeeded', pr_url: 'https://github.com/acme/shop/pull/8/' })).statusCode, 200);
    github.pulls.set(8, { state: 'closed', merged: false, merged_at: null });
    await (app as any).github.trackOnce();
    assert.equal((await runById(run.id)).pr_state, 'closed');
    assert.equal((await store.getIssue(project.id, issue.id))!.status, 'unresolved');
    const next = await dispatch();
    assert.notEqual(next.run.id, run.id);
    assert.match((await callback('GET', next.run.id, next.token)).json().prompt, /PR https:\/\/github\.com\/acme\/shop\/pull\/8\/ was closed without merging/);
    await callback('POST', next.run.id, next.token, { status: 'failed' });
  });

  it('rejects tokens of jobs that ran too long and fails those jobs', async () => {
    const { run, token } = await dispatch();
    await store.db.query('UPDATE agent_runs SET started_at=? WHERE id=?', [new Date(Date.now() - 4 * 3600_000).toISOString(), run.id]);
    assert.equal((await callback('GET', run.id, token)).statusCode, 401);
    // Local workers don't pick up or recover GitHub jobs.
    assert.equal(await store.claimAgentRun('local'), null);
    await store.recoverStaleAgentRuns(new Date(Date.now() - 20 * 60_000).toISOString(), 'local');
    assert.equal((await runById(run.id)).status, 'running');
    await store.recoverStaleAgentRuns(new Date(Date.now() - 3 * 3600_000).toISOString(), 'github');
    const failed = await runById(run.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error!, /did not report a result in time/);
  });

  it('fails jobs that GitHub rejects', async () => {
    github.dispatchStatus = 404;
    try {
      const { run } = await dispatch();
      const failed = await runById(run.id);
      assert.equal(failed.status, 'failed');
      assert.match(failed.error!, /GitHub rejected the workflow dispatch \(404\): Not Found\. Check the repository name/);
    } finally { github.dispatchStatus = 204; }
  });
});

describe('agent settings', () => {
  let app: App;
  let owner: Client;
  before(async () => { app = await newApp({ githubFetch: new FakeGitHub().fetch }); owner = await setupOwner(app); });
  after(() => app.close());

  it('validates the runner, mode, and GitHub repository', async () => {
    const create = (agent: unknown) => owner.request('POST', '/api/v1/projects', { name: 'x', settings: { agent } });
    for (const [agent, error] of [
      [{ runner: 'docker' }, /agent\.runner/],
      [{ mode: 'yolo' }, /agent\.mode/],
      [{ resolveOnMerge: 'yes' }, /resolveOnMerge/],
      [{ runner: 'github' }, /agent\.github is required/],
      [{ runner: 'github', github: { repository: 'not a repo' } }, /owner\/name/],
      [{ runner: 'github', github: { repository: 'acme/shop', token: 'short' } }, /GitHub token/],
      [{ runner: 'github', github: { repository: 'acme/shop', apiUrl: 'http://github.example/api/v3' } }, /https URL/],
      [{ runner: 'github', github: { repository: 'acme/shop', eventType: 'a b' } }, /eventType/],
    ] as const) {
      const response = await create(agent);
      assert.equal(response.status, 400, JSON.stringify(agent));
      assert.match(response.body.error, error);
    }
  });

  it('keeps the token when other settings change, and drops it when the target changes', async () => {
    const created = (await owner.request('POST', '/api/v1/projects', { name: 'Shop', settings: { agent: { runner: 'github', github: { repository: 'acme/shop', token: GITHUB_TOKEN } } } })).body.project;
    const store = app.store as Store;
    const patch = async (agent: unknown) => {
      const response = await owner.request('PATCH', `/api/v1/projects/${created.id}`, { settings: { agent } });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body.project.settings.agent;
    };
    // The dashboard sends back what it shows: tokenSet instead of the token.
    const kept = await patch({ runner: 'github', mode: 'analysis', github: { repository: 'Acme/Shop', tokenSet: true, tokenEncrypted: 'forged' } });
    assert.deepEqual(kept.github, { repository: 'Acme/Shop', tokenSet: true });
    assert.equal(kept.mode, 'analysis');
    assert.equal((await store.getProject(created.id))!.settings.agent!.github!.token, GITHUB_TOKEN);
    // A different API host never receives the stored token.
    const moved = await patch({ runner: 'github', github: { repository: 'acme/shop', apiUrl: 'https://github.example/api/v3' } });
    assert.equal(moved.github.tokenSet, false);
    assert.equal((await store.getProject(created.id))!.settings.agent!.github!.token, undefined);
    const ingest = await app.inject({ method: 'POST', url: `/api/v1/${created.id}/events`, headers: { 'content-type': 'application/json', 'x-tracespider-key': created.public_key }, payload: JSON.stringify({ message: 'boom', level: 'error' }) });
    assert.equal(ingest.statusCode, 202, ingest.body);
    const [issue] = await store.listIssues(created.id, { status: 'all', limit: 1 });
    const trigger = await owner.request('POST', `/api/v1/projects/${created.id}/issues/${issue.id}/agent-runs`);
    assert.equal(trigger.status, 503);
    assert.match(trigger.body.error, /agent\.github\.token/);
  });
});

describe('local agent analysis mode', () => {
  const root = mkdtempSync(join(tmpdir(), 'tracespider-agent-test-'));
  after(() => rmSync(root, { recursive: true, force: true }));

  it('runs in a detached checkout and returns the analysis without a branch', async () => {
    const repo = join(root, 'app');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo });
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    git('commit', '-q', '--allow-empty', '-m', 'init');
    const run = { id: '0193b2c4-0000-7000-8000-000000000001', event_id: 'e'.repeat(32) } as AgentRun;
    const issue = { id: '0193b2c4-0000-7000-8000-0000000000aa' } as Issue;
    const result = await runAgent(run, issue, 'TypeError: total is undefined', {
      targetRepo: repo, mode: 'analysis', timeoutMs: 30_000,
      command: 'grep -q "Do not change any files" "$TRACESPIDER_PROMPT_FILE" && printf "## Root cause\\nThe total is read too early.\\n" > "$TRACESPIDER_ANALYSIS_FILE"',
    });
    assert.equal(result.branch, '');
    assert.equal(result.prUrl, undefined);
    assert.equal(result.analysis, '## Root cause\nThe total is read too early.');
    assert.equal(git('branch', '--list', 'tracespider/*').toString().trim(), '');
    await assert.rejects(runAgent(run, issue, 'context', { targetRepo: repo, mode: 'analysis', command: 'true', timeoutMs: 30_000 }), /without writing an analysis/);
  });
});
