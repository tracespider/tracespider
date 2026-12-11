import { createHash, randomBytes } from 'node:crypto';
import type { AgentRun, Project } from '@tracespider/core';
import type { AuthStore } from './auth/store.js';
import type { Store } from './store.js';

export type GitHubSettings = NonNullable<NonNullable<Project['settings']['agent']>['github']>;

const DEFAULT_API = 'https://api.github.com';
const REPOSITORY = /^[A-Za-z\d](?:[A-Za-z\d-]{0,38})\/[A-Za-z\d._-]{1,100}$/;
const EVENT_TYPE = /^[A-Za-z\d._-]{1,100}$/;
/** Jobs whose workflow hasn't reported after this long fail, and their token stops working. */
export const GITHUB_RUN_TIMEOUT_MS = 3 * 3600_000;

export function githubSettingsProblem(github: unknown): string | null {
  if (github === undefined || github === null) return null;
  if (typeof github !== 'object' || Array.isArray(github)) return 'agent.github must be an object';
  const value = github as Record<string, unknown>;
  if (typeof value.repository !== 'string' || !REPOSITORY.test(value.repository)) return 'agent.github.repository must be owner/name';
  if (value.token !== undefined && (typeof value.token !== 'string' || !/^[\x21-\x7e]{20,255}$/.test(value.token))) return 'agent.github.token must be a GitHub token';
  if (value.eventType !== undefined && (typeof value.eventType !== 'string' || !EVENT_TYPE.test(value.eventType))) return 'agent.github.eventType may only contain letters, digits, dots, dashes, and underscores';
  if (value.apiUrl !== undefined) {
    let url: URL | undefined;
    try { url = new URL(String(value.apiUrl)); } catch { url = undefined; }
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return 'agent.github.apiUrl must be an https URL';
  }
  return null;
}

/** The web origin of the GitHub instance: github.com, or the host of a GitHub Enterprise Server API URL. */
export function webOrigin(github: Pick<GitHubSettings, 'apiUrl'>): string {
  return !github.apiUrl || github.apiUrl.replace(/\/+$/, '') === DEFAULT_API ? 'https://github.com' : new URL(github.apiUrl).origin;
}

/** The pull request number when `url` is a pull request of the configured repository. */
export function pullRequestNumber(github: Pick<GitHubSettings, 'repository' | 'apiUrl'>, url: string): number | null {
  const match = /^(https:\/\/[^/]+)\/([^/]+\/[^/]+)\/pull\/(\d{1,10})\/?$/.exec(url);
  if (!match || match[1] !== webOrigin(github) || match[2].toLowerCase() !== github.repository.toLowerCase()) return null;
  return Number(match[3]);
}

/** Whether `url` is a GitHub Actions run of the configured repository. */
export function isActionsRunUrl(github: Pick<GitHubSettings, 'repository' | 'apiUrl'>, url: string): boolean {
  const prefix = `${webOrigin(github)}/${github.repository}/actions/runs/`.toLowerCase();
  return url.toLowerCase().startsWith(prefix) && /^\d{1,20}(?:\/attempts\/\d{1,5})?(?:\/job\/\d{1,20})?\/?$/.test(url.slice(prefix.length));
}

export class GitHubError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

async function githubRequest(github: GitHubSettings, path: string, init: RequestInit, fetchImpl: typeof fetch): Promise<Response> {
  const base = (github.apiUrl ?? DEFAULT_API).replace(/\/+$/, '');
  try {
    return await fetchImpl(`${base}${path}`, {
      ...init,
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'TraceSpider', authorization: `Bearer ${github.token}`, ...init.headers },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new GitHubError(`GitHub request failed: ${(error as Error).message}`);
  }
}

async function failure(response: Response, action: string): Promise<GitHubError> {
  let detail = '';
  try { detail = String((await response.json() as { message?: unknown }).message ?? '').slice(0, 300); } catch { /* no JSON body */ }
  const hint = response.status === 404 ? ' Check the repository name and that the token can access it.' : response.status === 401 ? ' The token is invalid or expired.' : '';
  return new GitHubError(`GitHub rejected the ${action} (${response.status})${detail ? `: ${detail}` : ''}.${hint}`, response.status);
}

function repositoryPath(github: GitHubSettings): string {
  const [owner, name] = github.repository.split('/');
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

/** Starts the repository's workflow for `repository_dispatch` events of the configured type. */
export async function dispatchWorkflow(github: GitHubSettings, payload: Record<string, string>, fetchImpl: typeof fetch = fetch): Promise<void> {
  const response = await githubRequest(github, `${repositoryPath(github)}/dispatches`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event_type: github.eventType ?? 'tracespider-autofix', client_payload: payload }),
  }, fetchImpl);
  if (response.status !== 204) throw await failure(response, 'workflow dispatch');
}

export async function pullRequestState(github: GitHubSettings, number: number, fetchImpl: typeof fetch = fetch): Promise<{ state: NonNullable<AgentRun['pr_state']>; merged_at?: string }> {
  const response = await githubRequest(github, `${repositoryPath(github)}/pulls/${number}`, { method: 'GET' }, fetchImpl);
  if (!response.ok) throw await failure(response, 'pull request lookup');
  const body = await response.json() as { state?: string; merged?: boolean; merged_at?: string | null };
  if (body.merged || body.merged_at) return { state: 'merged', merged_at: body.merged_at ?? undefined };
  return { state: body.state === 'closed' ? 'closed' : 'open' };
}

export function sha256(value: string): string { return createHash('sha256').update(value).digest('hex'); }

export interface GitHubRunnerOptions {
  store: Store;
  authStore: AuthStore;
  /** Public URL of TraceSpider, which the workflow calls back. */
  publicUrl?: string;
  fetch?: typeof fetch;
  log?: (message: string) => void;
}

/**
 * Runs agent jobs in GitHub Actions and follows their pull requests. Queued `github` jobs become `repository_dispatch`
 * events with a per-job token; the workflow reads the prompt and reports back with it. Open fix pull requests are
 * checked every few minutes, and a merged fix resolves its issue in the next release.
 */
export class GitHubAgentRunner {
  private timers: Array<ReturnType<typeof setInterval>> = [];
  private dispatching = false;
  private tracking = false;

  constructor(private options: GitHubRunnerOptions) {}

  start(): void {
    if (this.timers.length) return;
    const every = (ms: number, task: () => Promise<unknown>) => {
      const timer = setInterval(() => { void task().catch((error: unknown) => this.log(`GitHub agent task failed: ${(error as Error).message}`)); }, ms);
      timer.unref();
      this.timers.push(timer);
    };
    every(3000, () => this.dispatchOnce());
    every(60_000, () => this.trackOnce());
    every(10 * 60_000, () => this.options.store.recoverStaleAgentRuns(new Date(Date.now() - GITHUB_RUN_TIMEOUT_MS).toISOString(), 'github'));
  }

  stop(): void { this.timers.splice(0).forEach((timer) => clearInterval(timer)); }

  /** Dispatches every queued `github` job. Returns how many were claimed. */
  async dispatchOnce(): Promise<number> {
    if (this.dispatching) return 0;
    this.dispatching = true;
    let count = 0;
    try {
      for (let run = await this.options.store.claimAgentRun('github'); run; run = await this.options.store.claimAgentRun('github')) {
        count++;
        await this.dispatch(run);
      }
      return count;
    } finally { this.dispatching = false; }
  }

  private async dispatch(run: AgentRun): Promise<void> {
    const { store } = this.options;
    const fail = (error: string) => store.finishAgentRun(run.id, { status: 'failed', error });
    const project = await store.getProject(run.project_id);
    const github = project?.settings.agent?.github;
    if (!github?.repository || !github.token) return fail('The project needs agent.github.repository and agent.github.token for the github runner.');
    if (!this.options.publicUrl) return fail('Set TRACESPIDER_PUBLIC_URL so the GitHub Actions workflow can reach TraceSpider.');
    const token = `tsr_${randomBytes(32).toString('base64url')}`;
    await store.setAgentRunToken(run.id, sha256(token));
    try {
      await dispatchWorkflow(github, { run_id: run.id, issue_id: run.issue_id, tracespider_url: this.options.publicUrl.replace(/\/+$/, ''), token }, this.options.fetch);
      this.log(`Agent run ${run.id} dispatched to ${github.repository}`);
    } catch (error) {
      await fail((error as Error).message);
    }
  }

  /** Checks open fix pull requests that weren't checked in the last 5 minutes. */
  async trackOnce(): Promise<void> {
    if (this.tracking) return;
    this.tracking = true;
    try {
      for (const run of await this.options.store.claimPullRequestChecks(new Date(Date.now() - 5 * 60_000).toISOString())) {
        try { await this.track(run); } catch (error) { this.log(`Pull request check for agent run ${run.id} failed: ${(error as Error).message}`); }
      }
    } finally { this.tracking = false; }
  }

  private async track(run: AgentRun): Promise<void> {
    const { store } = this.options;
    const project = await store.getProject(run.project_id);
    const github = project?.settings.agent?.github;
    const number = github?.token && run.pr_url ? pullRequestNumber(github, run.pr_url) : null;
    if (!project || !github || !number) return;
    const pr = await pullRequestState(github, number, this.options.fetch);
    if (pr.state === 'open') {
      if (run.pr_state !== 'open') await store.setPullRequestState(run.id, 'open');
      return;
    }
    await store.setPullRequestState(run.id, pr.state, pr.merged_at);
    this.log(`Fix pull request ${run.pr_url} was ${pr.state}`);
    if (pr.state === 'merged' && project.settings.agent?.resolveOnMerge !== false) await this.resolve(project, run);
  }

  /** A merged fix ships with the next release, so events from the current release don't reopen the issue. */
  private async resolve(project: Project, run: AgentRun): Promise<void> {
    const { store, authStore } = this.options;
    const issue = await store.getIssue(project.id, run.issue_id);
    if (!issue || issue.status !== 'unresolved') return;
    await store.updateIssue(project.id, issue.id, { status: 'resolved', ...(issue.last_release ? { resolvedIn: { mode: 'next_release', release: issue.last_release } } : {}) });
    await authStore.audit({
      actorUserId: null, actor: 'github', action: 'issue.status_changed', target: issue.id,
      metadata: { projectId: project.id, status: 'resolved', resolveIn: issue.last_release ? 'next_release' : undefined, pullRequest: run.pr_url, via: 'pull_request_merged' },
    });
  }

  private log(message: string): void { this.options.log?.(message); }
}
