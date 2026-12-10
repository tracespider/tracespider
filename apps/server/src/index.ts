#!/usr/bin/env node
import { AgentWorker } from '@tracespider/agent';
import { buildApp } from './app.js';

const port = Number(process.env.PORT ?? 3000);
const command = process.env.TRACESPIDER_AGENT_COMMAND;
const targetRepo = process.env.TRACESPIDER_TARGET_REPO;
const agentEnabled = process.env.TRACESPIDER_AGENT_ENABLED === 'true' || Boolean(command && targetRepo);
const app = await buildApp({
  databaseUrl: process.env.TRACESPIDER_DATABASE_URL,
  apiToken: process.env.TRACESPIDER_API_TOKEN,
  publicUrl: process.env.TRACESPIDER_PUBLIC_URL,
  logger: true,
  agentEnabled,
});
const worker = agentEnabled ? new AgentWorker(app.store, {
  command, targetRepo, baseBranch: process.env.TRACESPIDER_AGENT_BASE_BRANCH,
  verifyCommand: process.env.TRACESPIDER_VERIFY_COMMAND,
  mode: (process.env.TRACESPIDER_AGENT_MODE as 'draft' | 'pr' | 'branch' | undefined) ?? 'draft',
  timeoutMs: Number(process.env.TRACESPIDER_AGENT_TIMEOUT_MS ?? 600_000),
  passEnv: process.env.TRACESPIDER_AGENT_PASS_ENV?.split(',').map((name) => name.trim()).filter(Boolean),
}, (message) => app.log.info(message)) : undefined;
worker?.start();
const retentionDays = Number(process.env.TRACESPIDER_RETENTION_DAYS ?? 30);
const prune = () => app.store.prune(new Date(Date.now() - retentionDays * 86400_000).toISOString()).catch((error) => app.log.warn(error));
void prune();
const retention = setInterval(() => { void prune(); }, 3600_000);
retention.unref();

await app.listen({ port, host: process.env.HOST ?? '0.0.0.0' });
app.log.info(`TraceSpider ready at http://localhost:${port}`);
if (!process.env.TRACESPIDER_API_TOKEN) app.log.warn('Using development API token "tracespider-dev". Set TRACESPIDER_API_TOKEN before exposing the service.');
if (agentEnabled) app.log.info(`AI Agent enabled (${process.env.TRACESPIDER_AGENT_MODE ?? 'draft'} mode)`);

async function shutdown(): Promise<void> {
  worker?.stop();
  clearInterval(retention);
  await app.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
