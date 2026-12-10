import { formatAiContext } from '@tracespider/core';

export { runAgent, type AgentConfig, type AgentResult } from './runner.js';
import { runAgent, type AgentConfig } from './runner.js';

export interface AgentStore {
  claimAgentRun(): Promise<import('@tracespider/core').AgentRun | null>;
  getProject(id: string): Promise<import('@tracespider/core').Project | null>;
  getIssue(projectId: string, id: string): Promise<import('@tracespider/core').Issue | null>;
  getEvent(projectId: string, issueId: string, eventId: string): Promise<import('@tracespider/core').StoredEvent | null>;
  finishAgentRun(id: string, result: { status: 'succeeded' | 'failed'; branch?: string; pr_url?: string; error?: string; output?: string }): Promise<void>;
}

export class AgentWorker {
  private timer?: ReturnType<typeof setInterval>;
  private active = false;
  constructor(private store: AgentStore, private config: AgentConfig, private log: (message: string) => void = () => {}) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.runOnce(); }, 1000);
    this.timer.unref();
    void this.runOnce();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  async runOnce(): Promise<void> {
    if (this.active) return;
    this.active = true;
    try {
      const run = await this.store.claimAgentRun();
      if (!run) return;
      const [issue, event] = await Promise.all([
        this.store.getIssue(run.project_id, run.issue_id),
        this.store.getEvent(run.project_id, run.issue_id, run.event_id),
      ]);
      if (!issue || !event) {
        await this.store.finishAgentRun(run.id, { status: 'failed', error: 'Issue or event no longer exists.' });
        return;
      }
      try {
        const result = await runAgent(run, issue, formatAiContext(issue, event), this.config);
        await this.store.finishAgentRun(run.id, { status: 'succeeded', branch: result.branch, pr_url: result.prUrl, output: result.output });
        this.log(`Agent run ${run.id} succeeded${result.prUrl ? `: ${result.prUrl}` : ''}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.store.finishAgentRun(run.id, { status: 'failed', error: message.slice(-16_000) });
        this.log(`Agent run ${run.id} failed: ${message}`);
      }
    } finally { this.active = false; }
  }
}
