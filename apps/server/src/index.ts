#!/usr/bin/env node
import { AgentWorker } from '@watchlight/agent';
import { buildApp } from './app.js';

const port = Number(process.env.PORT ?? 3000);
const command = process.env.WATCHLIGHT_AGENT_COMMAND;
const targetRepo = process.env.WATCHLIGHT_TARGET_REPO;
const agentEnabled = Boolean(command && targetRepo);
const app = await buildApp({
  databaseUrl: process.env.WATCHLIGHT_DATABASE_URL,
  apiToken: process.env.WATCHLIGHT_API_TOKEN,
  publicUrl: process.env.WATCHLIGHT_PUBLIC_URL,
  logger: true,
  agentEnabled,
});
const worker = agentEnabled ? new AgentWorker(app.store, {
  command: command!, targetRepo: targetRepo!, baseBranch: process.env.WATCHLIGHT_AGENT_BASE_BRANCH,
  verifyCommand: process.env.WATCHLIGHT_VERIFY_COMMAND,
  mode: (process.env.WATCHLIGHT_AGENT_MODE as 'draft' | 'pr' | 'branch' | undefined) ?? 'draft',
  timeoutMs: Number(process.env.WATCHLIGHT_AGENT_TIMEOUT_MS ?? 600_000),
}, (message) => app.log.info(message)) : undefined;
worker?.start();
const retentionDays = Number(process.env.WATCHLIGHT_RETENTION_DAYS ?? 30);
const retention = setInterval(() => {
  void app.store.prune(new Date(Date.now() - retentionDays * 86400_000).toISOString()).catch((error) => app.log.warn(error));
}, 6 * 3600_000);
retention.unref();

await app.listen({ port, host: process.env.HOST ?? '0.0.0.0' });
app.log.info(`Watchlight ready at http://localhost:${port}`);
if (!process.env.WATCHLIGHT_API_TOKEN) app.log.warn('Using development API token "watchlight-dev". Set WATCHLIGHT_API_TOKEN before exposing the service.');
if (agentEnabled) app.log.info(`AI Agent enabled (${process.env.WATCHLIGHT_AGENT_MODE ?? 'draft'} mode)`);

async function shutdown(): Promise<void> {
  worker?.stop();
  clearInterval(retention);
  await app.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
