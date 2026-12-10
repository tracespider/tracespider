import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { formatAiContext, sanitizeEvent, type Issue, type Project } from '@tracespider/core';
import { sendAlert } from './alerts.js';
import { DatabaseArtifactStore, LocalArtifactStore, type ArtifactStore } from './artifacts.js';
import { isInboundNoise, isLikelyExternalError } from './filters.js';
import { IngestQueue } from './ingest-queue.js';
import { registerMcp } from './mcp.js';
import { parseOtlpLogs } from './otlp.js';
import { RateLimiter } from './rate-limit.js';
import { parseSentryEnvelope } from './sentry.js';
import { SourceMapSymbolicator } from './source-maps.js';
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
  artifactStore?: ArtifactStore;
  ingestFlushMs?: number;
  ingestBatchSize?: number;
}

export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance & { store: Store }> {
  const app = fastify({ logger: options.logger ?? false, bodyLimit: 1024 * 1024, trustProxy: true }) as unknown as FastifyInstance & { store: Store };
  const store = options.store ?? createStore(options.databaseUrl);
  await store.init();
  app.store = store;
  const apiToken = options.apiToken ?? process.env.TRACESPIDER_API_TOKEN ?? 'tracespider-dev';
  const limiter = new RateLimiter(options.ingestPerMinute ?? Number(process.env.TRACESPIDER_INGEST_PER_MINUTE ?? 600));
  const artifacts = options.artifactStore ?? (store.db.kind === 'sqlite'
    ? new LocalArtifactStore(process.env.TRACESPIDER_ARTIFACT_DIR ?? '.tracespider/artifacts')
    : new DatabaseArtifactStore(store));
  const symbolicator = new SourceMapSymbolicator(artifacts, store);
  const ingestQueue = new IngestQueue((projectId, events) => store.ingestBatch(projectId, events), options.ingestFlushMs ?? 25, options.ingestBatchSize ?? 200);
  const alertTimes = new Map<string, number>();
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

  const ingestEvent = async (current: Project, event: ReturnType<typeof parseEvent>, request: FastifyRequest) => {
    await symbolicator.symbolicate(event, current.id);
    const result = await ingestQueue.enqueue(current.id, event);
    const issue = await store.getIssue(current.id, result.issueId);
    const stored = await store.getEvent(current.id, result.issueId, result.eventId);
    if (issue && stored) {
      const isSpike = [10, 50, 100, 500, 1000].includes(issue.event_count) && Date.parse(issue.last_seen) - Date.parse(issue.first_seen) <= 5 * 60_000;
      const trigger = result.isRegression ? 'regression' : result.isNew ? 'new' : isSpike ? 'spike' : undefined;
      const alertKey = `${issue.id}:${trigger}`;
      const cooldown = (current.settings.alertCooldownMinutes ?? 5) * 60_000;
      if (trigger && Date.now() - (alertTimes.get(alertKey) ?? 0) >= cooldown) {
        alertTimes.set(alertKey, Date.now());
        void sendAlert(current, issue, stored, trigger).catch((error) => request.log.warn({ error }, 'Alert delivery failed'));
      }
      const minEvents = current.settings.agent?.minEvents ?? 1;
      const maxPerHour = current.settings.agent?.maxPerHour ?? 5;
      const recentRuns = current.settings.autoAgent && (result.isNew || result.isRegression) ? await store.countRecentAutoAgentRuns(current.id, new Date(Date.now() - 3600_000).toISOString()) : 0;
      if ((result.isNew || result.isRegression) && (options.agentEnabled || current.settings.agent?.command) && current.settings.autoAgent && issue.event_count >= minEvents && recentRuns < maxPerHour && !isLikelyExternalError(stored)) {
        await store.createAgentRun(current, issue, stored.event_id, 'auto');
      }
    }
    return result;
  };

  app.addHook('onRequest', async (request, reply) => {
    if (/(?:events|envelope|sessions)/.test(request.url) && request.method !== 'GET') {
      reply.header('access-control-allow-origin', request.headers.origin ?? '*');
      reply.header('access-control-allow-headers', 'content-type,content-encoding,x-tracespider-key,x-sentry-auth');
      reply.header('access-control-allow-methods', 'POST,OPTIONS');
      reply.header('vary', 'Origin');
    }
  });

  app.get('/api/health', async () => ({ ok: true, service: 'tracespider', version: '0.1.0', database: store.db.kind, agent: options.agentEnabled ?? false, ingestPending: ingestQueue.pending }));
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    try {
      const encoding = request.headers['content-encoding'];
      if (encoding && encoding !== 'identity' && encoding !== 'gzip') {
        const error = new Error('Unsupported content encoding') as Error & { statusCode?: number };
        error.statusCode = 415;
        done(error); return;
      }
      const input = encoding === 'gzip' ? gunzipSync(body, { maxOutputLength: 5 * 1024 * 1024 }) : body;
      done(null, JSON.parse(input.toString('utf8')));
    } catch (error) { done(error as Error); }
  });
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 20 * 1024 * 1024 }, (request, body, done) => {
    try { done(null, decodeBody(body, request.headers['content-encoding'], 20 * 1024 * 1024)); } catch (error) { done(error as Error); }
  });
  app.addContentTypeParser('application/x-sentry-envelope', { parseAs: 'buffer' }, (request, body, done) => {
    try { done(null, decodeBody(body, request.headers['content-encoding'], 5 * 1024 * 1024)); } catch (error) { done(error as Error); }
  });
  app.options('/api/v1/:projectId/events', async (_request, reply) => reply.code(204).send());
  app.options('/api/v1/:projectId/sessions', async (_request, reply) => reply.code(204).send());
  app.options('/api/v1/:projectId/envelope', async (_request, reply) => reply.code(204).send());
  app.options('/api/:projectId/envelope/', async (_request, reply) => reply.code(204).send());
  app.post('/api/v1/:projectId/sessions', async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const key = request.headers['x-tracespider-key'] ?? (request.query as { public_key?: string }).public_key;
    if (!safeEqual(String(key ?? ''), current.public_key)) return reply.code(401).send({ error: 'Invalid public key' });
    const origin = request.headers.origin;
    if (origin && current.settings.allowedOrigins?.length && !current.settings.allowedOrigins.includes('*') && !current.settings.allowedOrigins.includes(origin)) return reply.code(403).send({ error: 'Origin is not allowed' });
    const body = request.body as { session_id?: string; release?: string; environment?: string; started_at?: string };
    if (!body?.session_id || !body.release) return reply.code(400).send({ error: 'session_id and release are required' });
    await store.recordSession(current.id, { session_id: body.session_id.slice(0, 128), release: body.release.slice(0, 256), environment: String(body.environment ?? 'production').slice(0, 128), started_at: body.started_at ?? new Date().toISOString() });
    return reply.code(202).send({ accepted: true });
  });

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
    const rejected: Array<{ index: number; error: string }> = [];
    let filtered = 0;
    for (const [index, input] of inputs.entries()) {
      try {
        if (Math.random() >= (current.settings.sampleRate ?? 1)) { filtered++; continue; }
        const event = sanitizeEvent(parseEvent(input));
        if (current.settings.inboundFilters !== false && isInboundNoise(event)) { filtered++; continue; }
        results.push(await ingestEvent(current, event, request));
      } catch (error) {
        if (error instanceof Error && error.message === 'Ingest queue is full') return reply.code(503).header('retry-after', '1').send({ error: 'Ingest queue is full' });
        rejected.push({ index, error: error instanceof Error ? error.message : 'Invalid event' });
      }
    }
    return reply.code(202).send({ accepted: results.length, filtered, rejected, results });
  });

  app.post('/v1/logs', async (request, reply) => {
    if (request.headers['content-type']?.includes('protobuf')) return reply.code(415).send({ error: 'Use OTLP/JSON; protobuf is not supported' });
    const key = String(request.headers['x-tracespider-key'] ?? (request.query as { public_key?: string }).public_key ?? '');
    const current = await store.getProjectByKey(key);
    if (!current) return reply.code(401).send({ error: 'Invalid public key' });
    const origin = request.headers.origin;
    if (origin && current.settings.allowedOrigins?.length && !current.settings.allowedOrigins.includes('*') && !current.settings.allowedOrigins.includes(origin)) return reply.code(403).send({ error: 'Origin is not allowed' });
    const events = parseOtlpLogs(request.body, key).map((event) => sanitizeEvent(parseEvent(event)));
    if (events.length > 100) return reply.code(400).send({ error: 'A batch must contain at most 100 log records' });
    if (!limiter.allow(current.id, Math.max(events.length, 1))) return reply.code(429).header('retry-after', '60').send({ error: 'Project ingest rate limit exceeded' });
    const results = [];
    for (const event of events) {
      if (current.settings.inboundFilters !== false && isInboundNoise(event)) continue;
      results.push(await ingestEvent(current, event, request));
    }
    return { partialSuccess: {}, accepted: results.length };
  });

  const sentryIngest = async (request: FastifyRequest, reply: FastifyReply) => {
    const current = await project(request, reply); if (!current) return;
    const sentryAuth = String(request.headers['x-sentry-auth'] ?? '');
    const key = /sentry_key=([^,\s]+)/.exec(sentryAuth)?.[1] ?? request.headers['x-tracespider-key'] ?? (request.query as { public_key?: string }).public_key;
    if (!safeEqual(String(key ?? ''), current.public_key)) return reply.code(401).send({ error: 'Invalid public key' });
    if (typeof request.body !== 'string') return reply.code(400).send({ error: 'Envelope body is required' });
    const origin = request.headers.origin;
    if (origin && current.settings.allowedOrigins?.length && !current.settings.allowedOrigins.includes('*') && !current.settings.allowedOrigins.includes(origin)) return reply.code(403).send({ error: 'Origin is not allowed' });
    const events = parseSentryEnvelope(request.body).map((event) => sanitizeEvent(parseEvent(event)));
    if (!events.length || events.length > 100) return reply.code(400).send({ error: 'Envelope must contain 1–100 events' });
    if (!limiter.allow(current.id, events.length)) return reply.code(429).header('retry-after', '60').send({ error: 'Project ingest rate limit exceeded' });
    const results = [];
    for (const event of events) {
      if (current.settings.inboundFilters !== false && isInboundNoise(event)) continue;
      results.push(await ingestEvent(current, event, request));
    }
    return { id: results[0]?.eventId, accepted: results.length };
  };
  app.post('/api/v1/:projectId/envelope', sentryIngest);
  app.post('/api/:projectId/envelope/', sentryIngest);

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
    const [recent, related] = await Promise.all([
      store.listEvents(current.id, issueId, 128),
      event.trace_id ? store.getTraceEvents(current.id, event.trace_id, event.event_id) : Promise.resolve([]),
    ]);
    return reply.type('text/markdown; charset=utf-8').send(formatAiContext(issue, event, recent, related));
  });
  const uploadArtifact = async (request: FastifyRequest, reply: FastifyReply) => {
    const current = await project(request, reply); if (!current) return;
    const { release, '*': wildcard, name: singleName } = request.params as { release: string; '*'?: string; name?: string };
    const name = singleName ?? wildcard ?? '';
    const body = request.body as { content?: string } | string;
    const content = typeof body === 'string' ? body : body?.content;
    if (typeof content !== 'string' || !name.endsWith('.map')) return reply.code(400).send({ error: 'Raw source map body or JSON {content} and a .map artifact name are required' });
    let parsed: { debug_id?: string; debugId?: string };
    try { parsed = JSON.parse(content); } catch { return reply.code(400).send({ error: 'Artifact content must be a valid source map JSON string' }); }
    const debugId = parsed.debug_id ?? parsed.debugId;
    await artifacts.put(current.id, release, name, content, debugId);
    return reply.code(201).send({ ok: true, release, name, debugId });
  };
  app.put('/api/v1/artifacts/:projectId/:release/:name', { preHandler: auth, bodyLimit: 20 * 1024 * 1024 }, uploadArtifact);
  app.put('/api/v1/artifacts/:projectId/:release/*', { preHandler: auth, bodyLimit: 20 * 1024 * 1024 }, uploadArtifact);
  app.post('/api/v1/projects/:projectId/issues/:issueId/agent-runs', { preHandler: auth }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    if (!options.agentEnabled && !current.settings.agent?.command) return reply.code(503).send({ error: 'Agent is disabled. Configure a project-level agent or TRACESPIDER_AGENT_ENABLED=true.' });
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

  registerMcp(app, store, auth, options.agentEnabled ?? false);
  await app.register(fastifyStatic, { root: fileURLToPath(new URL('../public', import.meta.url)), prefix: '/' });
  app.setNotFoundHandler(async (request, reply) => {
    const legacyArtifact = request.method === 'PUT'
      ? /^\/api\/v1\/projects\/([^/]+)\/releases\/([^/]+)\/artifacts\/(.+)$/.exec(request.raw.url ?? '')
      : null;
    if (legacyArtifact) {
      await auth(request, reply);
      if (reply.sent) return;
      request.params = { projectId: legacyArtifact[1], release: legacyArtifact[2], '*': legacyArtifact[3] };
      return uploadArtifact(request, reply);
    }
    if (request.method === 'GET' && !request.url.startsWith('/api/')) return reply.sendFile('index.html');
    return reply.code(404).send({ error: 'Not found' });
  });
  app.addHook('onClose', async () => { await ingestQueue.close(); await store.close(); });
  return app;
}

function publicProject(project: Project): Omit<Project, 'settings'> & { settings: Omit<Project['settings'], 'alertWebhook'> & { alertWebhook?: Omit<NonNullable<Project['settings']['alertWebhook']>, 'secret'> } } {
  return { ...project, settings: { ...project.settings, alertWebhook: project.settings.alertWebhook ? { url: project.settings.alertWebhook.url, triggers: project.settings.alertWebhook.triggers } : undefined } };
}

function dsn(request: FastifyRequest, project: Project, publicUrl?: string): string {
  const base = publicUrl ?? `${request.protocol}://${request.host}`;
  return `${base.replace('://', `://${project.public_key}@`)}/api/v1/${project.id}`;
}

function decodeBody(body: string | Buffer, encoding: string | undefined, maxOutputLength: number): string {
  if (encoding && encoding !== 'identity' && encoding !== 'gzip') {
    const error = new Error('Unsupported content encoding') as Error & { statusCode?: number };
    error.statusCode = 415;
    throw error;
  }
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const input = encoding === 'gzip' ? gunzipSync(buffer, { maxOutputLength }) : buffer;
  return input.toString('utf8');
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left); const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
