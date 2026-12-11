#!/usr/bin/env node
import { AgentWorker } from '@tracespider/agent';
import { buildApp } from './app.js';
import { runUserCommand } from './cli.js';

const [command, ...args] = process.argv.slice(2);
if (command === 'user') {
  process.exitCode = await runUserCommand(args);
} else if (command) {
  console.error(`Unknown command: ${command}\nUsage: tracespider [user <command>]`);
  process.exitCode = 1;
} else {
  await startServer();
}

async function startServer(): Promise<void> {
  const port = Number(process.env.PORT ?? 3000);
  const agentCommand = process.env.TRACESPIDER_AGENT_COMMAND;
  const targetRepo = process.env.TRACESPIDER_TARGET_REPO;
  const agentEnabled = process.env.TRACESPIDER_AGENT_ENABLED === 'true' || Boolean(agentCommand && targetRepo);
  const app = await buildApp({
    databaseUrl: process.env.TRACESPIDER_DATABASE_URL,
    apiToken: process.env.TRACESPIDER_API_TOKEN,
    publicUrl: process.env.TRACESPIDER_PUBLIC_URL,
    logger: true,
    agentEnabled,
  });
  const worker = agentEnabled ? new AgentWorker(app.store, {
    command: agentCommand, targetRepo, baseBranch: process.env.TRACESPIDER_AGENT_BASE_BRANCH,
    verifyCommand: process.env.TRACESPIDER_VERIFY_COMMAND,
    mode: (process.env.TRACESPIDER_AGENT_MODE as 'draft' | 'pr' | 'branch' | 'analysis' | undefined) ?? 'draft',
    timeoutMs: Number(process.env.TRACESPIDER_AGENT_TIMEOUT_MS ?? 600_000),
    passEnv: process.env.TRACESPIDER_AGENT_PASS_ENV?.split(',').map((name) => name.trim()).filter(Boolean),
  }, (message) => app.log.info(message)) : undefined;
  worker?.start();
  // Projects with the github runner dispatch fix jobs to GitHub Actions; this also follows fix pull requests.
  app.github.start();
  const retentionDays = Number(process.env.TRACESPIDER_RETENTION_DAYS ?? 30);
  const statsRetentionDays = Math.max(retentionDays, Number(process.env.TRACESPIDER_STATS_RETENTION_DAYS ?? 90));
  const daysAgo = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();
  const prune = () => app.store.prune(daysAgo(retentionDays), daysAgo(statsRetentionDays))
    .then((removed) => { if (Object.values(removed).some(Boolean)) app.log.info({ removed }, 'Retention cleanup finished'); })
    .catch((error) => app.log.warn(error));
  void prune();
  const retention = setInterval(() => { void prune(); }, 3600_000);
  retention.unref();

  await app.listen({ port, host: process.env.HOST ?? '0.0.0.0' });
  app.log.info(`TraceSpider ready at http://localhost:${port}`);
  if (agentEnabled) app.log.info(`AI Agent enabled (${process.env.TRACESPIDER_AGENT_MODE ?? 'draft'} mode)`);

  async function shutdown(): Promise<void> {
    worker?.stop();
    clearInterval(retention);
    await app.close();
    process.exit(0);
  }
  process.once('SIGINT', () => { void shutdown(); });
  process.once('SIGTERM', () => { void shutdown(); });
}
