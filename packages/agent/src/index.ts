import { formatAiContext } from '@tracespider/core';

export { agentPrompt, runAgent, type AgentConfig, type AgentResult } from './runner.js';
import { runAgent, type AgentConfig } from './runner.js';

export interface AgentStore {
  claimAgentRun(): Promise<import('@tracespider/core').AgentRun | null>;
  getProject(id: string): Promise<import('@tracespider/core').Project | null>;
  getIssue(projectId: string, id: string): Promise<import('@tracespider/core').Issue | null>;
  getEvent(projectId: string, issueId: string, eventId: string): Promise<import('@tracespider/core').StoredEvent | null>;
  getTraceEvents(projectId: string, traceId: string, excludeId?: string): Promise<import('@tracespider/core').StoredEvent[]>;
  listEvents(projectId: string, issueId: string, limit?: number): Promise<import('@tracespider/core').StoredEvent[]>;
  /** Replay, release, and earlier fix evidence for the reproduction log, when the store has it. */
  aiContextExtras?(projectId: string, issue: import('@tracespider/core').Issue, event: import('@tracespider/core').StoredEvent): Promise<import('@tracespider/core').AiContextExtras>;
  finishAgentRun(id: string, result: { status: 'succeeded' | 'failed'; branch?: string; pr_url?: string; error?: string; output?: string; analysis?: string }): Promise<void>;
  recoverStaleAgentRuns(before: string): Promise<void>;
}

export class AgentWorker {
  private timer?: ReturnType<typeof setInterval>;
  private recoveryTimer?: ReturnType<typeof setInterval>;
  private active = false;
  constructor(private store: AgentStore, private config: Partial<AgentConfig>, private log: (message: string) => void = () => {}) {}

  start(): void {
    if (this.timer) return;
    void this.store.recoverStaleAgentRuns(new Date(Date.now() - 20 * 60_000).toISOString());
    this.timer = setInterval(() => { void this.runOnce(); }, 1000);
    this.timer.unref();
    this.recoveryTimer = setInterval(() => { void this.store.recoverStaleAgentRuns(new Date(Date.now() - 20 * 60_000).toISOString()); }, 60_000);
    this.recoveryTimer.unref();
    void this.runOnce();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
    this.timer = undefined;
    this.recoveryTimer = undefined;
  }

  async runOnce(): Promise<void> {
    if (this.active) return;
    this.active = true;
    try {
      const run = await this.store.claimAgentRun();
      if (!run) return;
      const [project, issue, event] = await Promise.all([
        this.store.getProject(run.project_id),
        this.store.getIssue(run.project_id, run.issue_id),
        this.store.getEvent(run.project_id, run.issue_id, run.event_id),
      ]);
      if (!project || !issue || !event) {
        await this.store.finishAgentRun(run.id, { status: 'failed', error: 'Project, issue or event no longer exists.' });
        return;
      }
      const config = { ...this.config, ...project.settings.agent };
      if (!config.targetRepo || !config.command) {
        await this.store.finishAgentRun(run.id, { status: 'failed', error: 'Project agent targetRepo and command are required.' });
        return;
      }
      const agentConfig: AgentConfig = { ...config, targetRepo: config.targetRepo, command: config.command };
      try {
        const [events, related, extras] = await Promise.all([
          this.store.listEvents(run.project_id, run.issue_id, 128),
          event.trace_id ? this.store.getTraceEvents(run.project_id, event.trace_id, event.event_id) : Promise.resolve([]),
          this.store.aiContextExtras?.(run.project_id, issue, event),
        ]);
        const result = await runAgent(run, issue, formatAiContext(issue, event, events, related, extras), agentConfig);
        await this.store.finishAgentRun(run.id, { status: 'succeeded', branch: result.branch || undefined, pr_url: result.prUrl, output: result.output, analysis: result.analysis });
        this.log(`Agent run ${run.id} succeeded${result.prUrl ? `: ${result.prUrl}` : ''}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.store.finishAgentRun(run.id, { status: 'failed', error: message.slice(-16_000) });
        this.log(`Agent run ${run.id} failed: ${message}`);
      }
    } finally { this.active = false; }
  }
}
