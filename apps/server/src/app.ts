import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { formatAiContext, sanitizeEvent, type Issue, type Project } from '@tracespider/core';
import { sendAlert } from './alerts.js';
import { RateLimiter } from './rate-limit.js';
import { symbolicateEvent } from './source-maps.js';
import { createStore, type Store } from './storage.js';
import { parseEvent } from './validation.js';

export interface AppOptions {
  store?: Store;
  databaseUrl?: string;
  apiToken?: string;
  publicUrl?: string;
  logger?: boolean;
  agentEnabled?: boolean;
  ingestPerMinute?: number;
}

export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance & { store: Store }> {
  const app = fastify({ logger: options.logger ?? false, bodyLimit: 1024 * 1024, trustProxy: true }) as unknown as FastifyInstance & { store: Store };
  const store = options.store ?? createStore(options.databaseUrl);
  await store.init();
  app.store = store;
  const apiToken = options.apiToken ?? process.env.TRACESPIDER_API_TOKEN ?? 'tracespider-dev';
  const limiter = new RateLimiter(options.ingestPerMinute ?? Number(process.env.TRACESPIDER_INGEST_PER_MINUTE ?? 600));
  const auth = async (request: FastifyRequest, reply: FastifyReply) => {
    const token = request.headers.authorization?.replace(/^Bearer\s+/i, '') ?? '';
    if (!safeEqual(token, apiToken)) return reply.code(401).send({ error: 'Unauthorized: use Authorization: Bearer TRACESPIDER_API_TOKEN' });
  };
  const project = async (request: FastifyRequest, reply: FastifyReply): Promise<Project | undefined> => {
    const { projectId } = request.params as { projectId: string };
    const value = await store.getProject(projectId);
    if (!value) { await reply.code(404).send({ error: 'Project not found' }); return undefined; }
    return value;
  };

  app.addHook('onRequest', async (request, reply) => {
    if (request.url.includes('/events') && request.method !== 'GET') {
      reply.header('access-control-allow-origin', request.headers.origin ?? '*');
      reply.header('access-control-allow-headers', 'content-type,x-tracespider-key');
      reply.header('access-control-allow-methods', 'POST,OPTIONS');
      reply.header('vary', 'Origin');
    }
  });

  app.get('/api/health', async () => ({ ok: true, service: 'tracespider', version: '0.1.0', database: store.db.kind, agent: options.agentEnabled ?? false }));
  app.options('/api/v1/:projectId/events', async (_request, reply) => reply.code(204).send());

  app.post('/api/v1/:projectId/events', async (request, reply) => {
    const current = await project(request, reply);
    if (!current) return;
    const key = request.headers['x-tracespider-key'] ?? (request.query as { public_key?: string }).public_key;
    if (!safeEqual(String(key ?? ''), current.public_key)) return reply.code(401).send({ error: 'Invalid public key' });
    const origin = request.headers.origin;
    if (origin && current.settings.allowedOrigins?.length && !current.settings.allowedOrigins.includes('*') && !current.settings.allowedOrigins.includes(origin)) {
      return reply.code(403).send({ error: 'Origin is not allowed' });
    }
    const body = request.body as { events?: unknown[] } | unknown;
    const inputs = Array.isArray((body as { events?: unknown[] }).events) ? (body as { events: unknown[] }).events : [body];
    if (!inputs.length || inputs.length > 100) return reply.code(400).send({ error: 'A batch must contain 1–100 events' });
    if (!limiter.allow(current.id, inputs.length)) return reply.code(429).header('retry-after', '60').send({ error: 'Project ingest rate limit exceeded' });
    const results = [];
    for (const input of inputs) {
      try {
        if (Math.random() >= (current.settings.sampleRate ?? 1)) continue;
        const event = sanitizeEvent(parseEvent(input));
        await symbolicateEvent(event, current.id, store);
        const result = await store.ingest(current.id, event);
        results.push(result);
        const issue = await store.getIssue(current.id, result.issueId);
        const stored = await store.getEvent(current.id, result.issueId, result.eventId);
        if (issue && stored && (result.isNew || result.isRegression)) {
          void sendAlert(current, issue, stored, result.isRegression ? 'regression' : 'new').catch((error) => request.log.warn({ error }, 'Alert delivery failed'));
          if (options.agentEnabled && current.settings.autoAgent) await store.createAgentRun(current, issue, stored.event_id, 'auto');
        }
      } catch (error) {
        request.log.warn({ error }, 'Invalid event');
        return reply.code(400).send({ error: error instanceof Error ? error.message : 'Invalid event' });
      }
    }
    return reply.code(202).send({ accepted: results.length, results });
  });

  app.get('/api/v1/projects', { preHandler: auth }, async () => ({ projects: (await store.listProjects()).map(publicProject) }));
  app.post('/api/v1/projects', { preHandler: auth }, async (request, reply) => {
    const body = request.body as { name?: string; settings?: Project['settings'] };
    if (!body?.name?.trim()) return reply.code(400).send({ error: 'name is required' });
    const created = await store.createProject(body.name.trim().slice(0, 128), body.settings);
    return reply.code(201).send({ project: publicProject(created), dsn: dsn(request, created, options.publicUrl) });
  });
  app.patch('/api/v1/projects/:projectId', { preHandler: auth }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const body = request.body as { name?: string; settings?: Project['settings'] };
    const updated = await store.updateProject(current.id, body);
    return { project: publicProject(updated!) };
  });
  app.get('/api/v1/projects/:projectId/stats', { preHandler: auth }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    return store.stats(current.id);
  });
  app.get('/api/v1/projects/:projectId/issues', { preHandler: auth }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const query = request.query as { status?: Issue['status'] | 'all'; query?: string; release?: string; environment?: string; limit?: string; offset?: string };
    const issues = await store.listIssues(current.id, { ...query, limit: Number(query.limit ?? 50), offset: Number(query.offset ?? 0) });
    return { issues };
  });
  app.get('/api/v1/projects/:projectId/issues/:issueId', { preHandler: auth }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const { issueId } = request.params as { issueId: string };
    const issue = await store.getIssue(current.id, issueId);
    if (!issue) return reply.code(404).send({ error: 'Issue not found' });
    return { issue, events: await store.listEvents(current.id, issueId) };
  });
  app.patch('/api/v1/projects/:projectId/issues/:issueId', { preHandler: auth }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const { issueId } = request.params as { issueId: string };
    const { status } = request.body as { status?: Issue['status'] };
    if (!status || !['unresolved', 'resolved', 'ignored'].includes(status)) return reply.code(400).send({ error: 'Invalid status' });
    const issue = await store.updateIssueStatus(current.id, issueId, status);
    return issue ? { issue } : reply.code(404).send({ error: 'Issue not found' });
  });
  app.get('/api/v1/projects/:projectId/issues/:issueId/events/:eventId/ai', { preHandler: auth }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const { issueId, eventId } = request.params as { issueId: string; eventId: string };
    const [issue, event] = await Promise.all([store.getIssue(current.id, issueId), store.getEvent(current.id, issueId, eventId)]);
    if (!issue || !event) return reply.code(404).send({ error: 'Issue or event not found' });
    if ((request.query as { format?: string }).format === 'json') return { issue, event };
    return reply.type('text/markdown; charset=utf-8').send(formatAiContext(issue, event));
  });
  app.put('/api/v1/projects/:projectId/releases/:release/artifacts/*', { preHandler: auth, bodyLimit: 20 * 1024 * 1024 }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const { release, '*': name } = request.params as { release: string; '*': string };
    const body = request.body as { content?: string };
    if (typeof body?.content !== 'string' || !name.endsWith('.map')) return reply.code(400).send({ error: 'JSON body {content} and a .map artifact name are required' });
    try { JSON.parse(body.content); } catch { return reply.code(400).send({ error: 'Artifact content must be a valid source map JSON string' }); }
    await store.putArtifact(current.id, release, name, body.content);
    return reply.code(201).send({ ok: true, release, name });
  });
  app.post('/api/v1/projects/:projectId/issues/:issueId/agent-runs', { preHandler: auth }, async (request, reply) => {
    if (!options.agentEnabled) return reply.code(503).send({ error: 'Agent is disabled. Configure TRACESPIDER_AGENT_COMMAND and TRACESPIDER_TARGET_REPO.' });
    const current = await project(request, reply); if (!current) return;
    const { issueId } = request.params as { issueId: string };
    const issue = await store.getIssue(current.id, issueId);
    if (!issue) return reply.code(404).send({ error: 'Issue not found' });
    const run = await store.createAgentRun(current, issue, issue.last_event_id, 'manual');
    return reply.code(202).send({ run });
  });
  app.get('/api/v1/projects/:projectId/agent-runs', { preHandler: auth }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const { issueId } = request.query as { issueId?: string };
    return { runs: await store.listAgentRuns(current.id, issueId) };
  });

  await app.register(fastifyStatic, { root: fileURLToPath(new URL('../public', import.meta.url)), prefix: '/' });
  app.setNotFoundHandler((request, reply) => {
    if (request.method === 'GET' && !request.url.startsWith('/api/')) return reply.sendFile('index.html');
    return reply.code(404).send({ error: 'Not found' });
  });
  app.addHook('onClose', async () => { await store.close(); });
  return app;
}

function publicProject(project: Project): Omit<Project, 'settings'> & { settings: Omit<Project['settings'], 'alertWebhook'> & { alertWebhook?: Omit<NonNullable<Project['settings']['alertWebhook']>, 'secret'> } } {
  return { ...project, settings: { ...project.settings, alertWebhook: project.settings.alertWebhook ? { url: project.settings.alertWebhook.url, triggers: project.settings.alertWebhook.triggers } : undefined } };
}

function dsn(request: FastifyRequest, project: Project, publicUrl?: string): string {
  const base = publicUrl ?? `${request.protocol}://${request.host}`;
  return `${base.replace('://', `://${project.public_key}@`)}/api/v1/${project.id}`;
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left); const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
