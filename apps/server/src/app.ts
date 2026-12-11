import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { agentPrompt } from '@tracespider/agent';
import { formatAiContext, REPLAY_EVENT_KINDS, sanitizeEvent, sanitizeUrl, type AgentRun, type Issue, type IssueSort, type Project, type ReplayEvent, type StoredEvent, type TraceSpiderEvent } from '@tracespider/core';
import { aiContext } from './ai.js';
import { deliver, parseRule, publicRule, ruleMatches, type AlertMessage, type AlertRule, type RuleTrigger } from './alert-rules.js';
import { sendAlert, sendEmailAlert } from './alerts.js';
import { DatabaseArtifactStore, FallbackArtifactStore, LocalArtifactStore, ObjectArtifactStore, type ArtifactStore } from './artifacts.js';
import { SecretBox } from './auth/crypto.js';
import { oidcConfigFromEnv, registerOidc, type OidcConfig } from './auth/oidc.js';
import { registerPasskeys } from './auth/passkeys.js';
import { registerScim } from './auth/scim.js';
import { bootstrapAdmin, registerAuth, validEmail } from './auth/routes.js';
import { AuthStore } from './auth/store.js';
import { registerTeams } from './auth/teams.js';
import { assertLegacyToken, parseTrustProxy, resolveSecretKey, type TrustProxy } from './config.js';
import { isInboundNoise, isLikelyExternalError } from './filters.js';
import { IngestQueue, QueueFullError } from './ingest-queue.js';
import { GITHUB_RUN_TIMEOUT_MS, GitHubAgentRunner, githubSettingsProblem, isActionsRunUrl, pullRequestNumber, sha256 } from './github.js';
import { createMailerFromEnv, type Mailer } from './mailer.js';
import { registerMcp } from './mcp.js';
import { parseOtlpLogs } from './otlp.js';
import { RateLimiter } from './rate-limit.js';
import type { ObjectStore } from './s3.js';
import { SearchError } from './search.js';
import { fromSentryEvent, parseSentryEnvelope } from './sentry.js';
import { SourceMapSymbolicator } from './source-maps.js';
import { createStore, eventStoreFromEnv, objectStoreFromEnv, type IngestResult, type Store } from './storage.js';
import { REPLAY_LIMITS, type EventStore, type IssueChange } from './store.js';
import { enrichEvent } from './tags.js';
import { parseEvent } from './validation.js';

export interface AppOptions {
  store?: Store;
  databaseUrl?: string;
  /** Deprecated full-access Bearer token (TRACESPIDER_API_TOKEN). Prefer accounts and scoped API tokens. */
  apiToken?: string;
  /** Key for encrypting 2FA secrets; resolved from TRACESPIDER_SECRET_KEY or a generated key file when omitted. */
  secretKey?: string;
  /** Fastify trustProxy setting; defaults to TRACESPIDER_TRUST_PROXY (off). */
  trustProxy?: TrustProxy;
  /** First owner created when no account exists; defaults to TRACESPIDER_ADMIN_EMAIL / TRACESPIDER_ADMIN_PASSWORD. */
  bootstrapAdmin?: { email?: string; password?: string; name?: string };
  publicUrl?: string;
  /** Outgoing email; defaults to TRACESPIDER_SMTP_* settings. Pass null to disable. */
  mailer?: Mailer | null;
  /** OIDC single sign-on; defaults to TRACESPIDER_OIDC_* settings. Pass null to disable. */
  oidc?: OidcConfig | null;
  /** Allow email + password sign-in; defaults to TRACESPIDER_AUTH_PASSWORD_ENABLED (true). */
  passwordLogin?: boolean;
  logger?: boolean;
  agentEnabled?: boolean;
  /** fetch used for GitHub API calls of the github agent runner; tests pass a fake. */
  githubFetch?: typeof fetch;
  ingestPerMinute?: number;
  /** Release Health sessions accepted per project per minute; defaults to TRACESPIDER_SESSIONS_PER_MINUTE (6000). */
  sessionsPerMinute?: number;
  /** Replay segments accepted per project per minute; defaults to TRACESPIDER_REPLAY_SEGMENTS_PER_MINUTE (600). */
  replaySegmentsPerMinute?: number;
  artifactStore?: ArtifactStore;
  /** Object storage for source maps and replay segments; defaults to TRACESPIDER_S3_* settings. Pass null to disable. */
  objectStore?: ObjectStore | null;
  /** Raw event storage outside the SQL database; defaults to TRACESPIDER_CLICKHOUSE_URL. Pass null to disable. */
  eventStore?: EventStore | null;
  ingestFlushMs?: number;
  ingestBatchSize?: number;
  /** Ingest batches written in parallel; defaults to TRACESPIDER_INGEST_CONCURRENCY, or 4 with Postgres and 1 with SQLite. */
  ingestConcurrency?: number;
  /** Events per issue and hour stored in full before sampling; 0 stores every event. Defaults to TRACESPIDER_EVENTS_PER_ISSUE_HOUR (100). */
  eventsPerIssueHour?: number;
}

export type TraceSpiderApp = FastifyInstance & { store: Store; github: GitHubAgentRunner };

export async function buildApp(options: AppOptions = {}): Promise<TraceSpiderApp> {
  const legacyToken = options.apiToken ?? process.env.TRACESPIDER_API_TOKEN;
  assertLegacyToken(legacyToken);
  const secret = options.secretKey ? { key: options.secretKey, source: 'option' as const } : resolveSecretKey(options.databaseUrl);
  const trustProxy = options.trustProxy ?? parseTrustProxy(process.env.TRACESPIDER_TRUST_PROXY);
  const app = fastify({ logger: options.logger ?? false, bodyLimit: 1024 * 1024, trustProxy }) as unknown as TraceSpiderApp;
  const store = options.store ?? createStore(options.databaseUrl);
  store.eventsPerIssueHour = nonNegative('TRACESPIDER_EVENTS_PER_ISSUE_HOUR', options.eventsPerIssueHour ?? process.env.TRACESPIDER_EVENTS_PER_ISSUE_HOUR, 100);
  const secrets = new SecretBox(secret.key);
  store.useSecretCodec(secrets);
  const objectStore = options.objectStore === undefined ? objectStoreFromEnv() : options.objectStore ?? undefined;
  if (objectStore) store.useObjectStore(objectStore);
  const eventStore = options.eventStore === undefined ? eventStoreFromEnv(app.log) : options.eventStore ?? undefined;
  if (eventStore) store.useEventStore(eventStore);
  await store.init();
  if (objectStore) app.log.info(`Storing source maps and replays in ${objectStore.describe?.() ?? 'the object store'}`);
  if (eventStore) app.log.info(`Storing raw events in ${eventStore.kind} (${eventStore.describe()})`);
  const encrypted = await store.encryptStoredSecrets();
  if (encrypted) app.log.info(`Encrypted stored secrets of ${encrypted} project(s) at rest`);
  app.store = store;
  const authStore = new AuthStore(store.db);
  if ('path' in secret && secret.path) app.log.info(`Using secret key file ${secret.path}. Back it up with the database; two-factor secrets cannot be decrypted without it.`);
  if (legacyToken) app.log.warn('TRACESPIDER_API_TOKEN is deprecated and grants full access. Migrate to scoped API tokens.');
  const admin = options.bootstrapAdmin ?? { email: process.env.TRACESPIDER_ADMIN_EMAIL, password: process.env.TRACESPIDER_ADMIN_PASSWORD, name: process.env.TRACESPIDER_ADMIN_NAME };
  if (await bootstrapAdmin(authStore, admin)) app.log.info(`Created owner account ${admin.email}`);
  if (!await authStore.countUsers()) {
    app.log.warn(`No accounts exist yet. Open TraceSpider in a browser and complete setup with this code: ${secrets.setupCode()}${legacyToken ? ' (the existing TRACESPIDER_API_TOKEN is also accepted)' : ''}`);
  }
  const publicUrl = options.publicUrl ?? process.env.TRACESPIDER_PUBLIC_URL;
  if (publicUrl?.startsWith('http://') && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(publicUrl)) {
    app.log.warn('TRACESPIDER_PUBLIC_URL uses plain HTTP. Serve TraceSpider over HTTPS so session cookies are marked Secure.');
  }
  const mailer = options.mailer === undefined ? createMailerFromEnv() : options.mailer ?? undefined;
  if (mailer && !publicUrl) app.log.warn('SMTP is configured but TRACESPIDER_PUBLIC_URL is not. Password reset and invite emails are disabled because their links need a trusted public address.');
  const oidc = options.oidc === undefined ? oidcConfigFromEnv() : options.oidc ?? undefined;
  if (oidc && !publicUrl) throw new Error('TRACESPIDER_PUBLIC_URL is required for single sign-on; it determines the OIDC redirect URI.');
  const passwordLogin = options.passwordLogin ?? process.env.TRACESPIDER_AUTH_PASSWORD_ENABLED !== 'false';
  if (!passwordLogin && !oidc) throw new Error('TRACESPIDER_AUTH_PASSWORD_ENABLED=false requires OIDC single sign-on to be configured.');
  const auth = registerAuth(app, { store, authStore, secrets, legacyToken, publicUrl, mailer, passwordLogin });
  registerPasskeys(app, { authStore, internals: auth.internals, secrets, publicUrl });
  registerTeams(app, { auth, authStore, store });
  if (oidc) {
    registerOidc(app, { config: oidc, authStore, internals: auth.internals, secrets, publicUrl: publicUrl! });
    app.log.info(`OIDC single sign-on enabled (${oidc.issuer}); redirect URI: ${publicUrl!.replace(/\/$/, '')}/api/v1/auth/oidc/callback`);
  }
  const authPrune = setInterval(() => { void authStore.prune().catch((error) => app.log.warn(error)); }, 3600_000);
  authPrune.unref();
  const limiter = new RateLimiter(options.ingestPerMinute ?? Number(process.env.TRACESPIDER_INGEST_PER_MINUTE ?? 600));
  // Separate bucket: one session per page view would otherwise use up the error quota.
  const sessionLimiter = new RateLimiter(options.sessionsPerMinute ?? Number(process.env.TRACESPIDER_SESSIONS_PER_MINUTE ?? 6000));
  const replayLimiter = new RateLimiter(options.replaySegmentsPerMinute ?? Number(process.env.TRACESPIDER_REPLAY_SEGMENTS_PER_MINUTE ?? 600));
  const builtinArtifacts = store.db.kind === 'sqlite'
    ? new LocalArtifactStore(process.env.TRACESPIDER_ARTIFACT_DIR ?? '.tracespider/artifacts')
    : new DatabaseArtifactStore(store);
  // Artifacts uploaded before object storage was configured stay readable from the built-in store.
  const artifacts = options.artifactStore ?? (objectStore ? new FallbackArtifactStore(new ObjectArtifactStore(objectStore), builtinArtifacts) : builtinArtifacts);
  const symbolicator = new SourceMapSymbolicator(artifacts, store);
  const hasFrequencyRules = async (projectId: string) => (await store.listAlertRules(projectId)).some((rule) => rule.enabled && rule.config.frequency);
  const ingestConcurrency = store.db.kind === 'sqlite' ? 1 : Math.max(1, nonNegative('TRACESPIDER_INGEST_CONCURRENCY', options.ingestConcurrency ?? process.env.TRACESPIDER_INGEST_CONCURRENCY, 4));
  const ingestQueue = new IngestQueue(async (projectId, events) => store.ingestBatch(projectId, events, { minuteCounts: await hasFrequencyRules(projectId) }), {
    flushMs: options.ingestFlushMs ?? 25, batchSize: options.ingestBatchSize ?? 200, concurrency: ingestConcurrency,
  });
  /**
   * Cooldowns are claimed in the database so several instances send each alert once. This bounded local copy of
   * known claims saves the database write for hot issues that are already in cooldown.
   */
  const knownCooldowns = new Map<string, number>();
  const alertAllowed = async (key: string, cooldownMs: number): Promise<boolean> => {
    const now = Date.now();
    if ((knownCooldowns.get(key) ?? 0) > now) return false;
    const allowed = await store.claimAlert(key, cooldownMs);
    if (knownCooldowns.size >= 10_000) for (const [item, until] of knownCooldowns) if (until <= now) knownCooldowns.delete(item);
    if (knownCooldowns.size >= 10_000) knownCooldowns.delete(knownCooldowns.keys().next().value!);
    // A lost claim means another instance holds it; check again after at most a minute.
    knownCooldowns.set(key, now + (allowed ? cooldownMs : Math.min(cooldownMs, 60_000)));
    return allowed;
  };
  const issueLink = (projectId: string, issueId: string) => publicUrl ? `${publicUrl.replace(/\/$/, '')}/projects/${encodeURIComponent(projectId)}/issues/${encodeURIComponent(issueId)}` : undefined;
  const teamEmails = (teamIds: string[]) => authStore.teamMemberEmails(teamIds);
  const teamIdSet = async () => new Set((await authStore.listTeams()).map((team) => team.id));
  const sendToRule = (rule: AlertRule, message: AlertMessage, request: FastifyRequest) => {
    for (const channel of rule.channels) {
      void deliver(channel, { ...message, rule: { id: rule.id, name: rule.name } }, { mailer, teamEmails }).catch((error) => request.log.warn({ error, rule: rule.id, channel: channel.type }, 'Alert rule delivery failed'));
    }
  };
  const touchesAgent = (settings: Project['settings'] | undefined) => Boolean(settings && ('agent' in settings || 'autoAgent' in settings));
  /** Whether fix jobs of the project can run: the github runner needs a repository and token, the local runner a worker or command. */
  const agentAvailable = (current: Project) => current.settings.agent?.runner === 'github'
    ? Boolean(current.settings.agent.github?.repository && current.settings.agent.github.token)
    : Boolean(options.agentEnabled || current.settings.agent?.command);
  const agentProblem = (agent: unknown): string | null => {
    if (agent === undefined || agent === null) return null;
    if (typeof agent !== 'object' || Array.isArray(agent)) return 'agent must be an object';
    const value = agent as Record<string, unknown>;
    if (value.runner !== undefined && value.runner !== 'local' && value.runner !== 'github') return 'agent.runner must be local or github';
    if (value.mode !== undefined && !['draft', 'pr', 'branch', 'analysis'].includes(value.mode as string)) return 'agent.mode must be draft, pr, branch, or analysis';
    if (value.resolveOnMerge !== undefined && typeof value.resolveOnMerge !== 'boolean') return 'agent.resolveOnMerge must be true or false';
    if (value.runner === 'github' && !value.github) return 'agent.github is required for the github runner';
    return githubSettingsProblem(value.github);
  };
  /**
   * Keeps only known GitHub fields. The token is write-only, so an update without one keeps the stored token,
   * unless the repository or API URL changed: a token is never sent to a host it wasn't entered for.
   */
  const normalizeGitHub = (settings: Project['settings'] | undefined, current?: Project) => {
    const github = settings?.agent?.github;
    if (!settings?.agent || !github) return;
    const previous = current?.settings.agent?.github;
    const sameTarget = previous && previous.repository.toLowerCase() === github.repository.toLowerCase() && (previous.apiUrl ?? '') === (github.apiUrl ?? '');
    const token = github.token ?? (sameTarget ? previous.token : undefined);
    settings.agent.github = { repository: github.repository, ...(token ? { token } : {}), ...(github.eventType ? { eventType: github.eventType } : {}), ...(github.apiUrl ? { apiUrl: github.apiUrl } : {}) };
  };
  const settingsProblem = (settings: Project['settings'] | undefined): string | null => {
    const agent = agentProblem(settings?.agent);
    if (agent) return agent;
    const email = settings?.emailAlerts;
    if (email === undefined || email === null) return null;
    if (typeof email !== 'object' || !Array.isArray(email.recipients)) return 'emailAlerts.recipients must be an array of email addresses';
    if (email.recipients.length > 20) return 'emailAlerts supports at most 20 recipients';
    if (email.recipients.some((item) => typeof item !== 'string' || !validEmail(item.trim().toLowerCase()))) return 'emailAlerts.recipients contains an invalid email address';
    if (email.triggers !== undefined && (!Array.isArray(email.triggers) || email.triggers.some((item) => !['new', 'regression', 'spike'].includes(item)))) return 'emailAlerts.triggers may only contain new, regression and spike';
    email.recipients = [...new Set(email.recipients.map((item) => item.trim().toLowerCase()))];
    return null;
  };
  const project = async (request: FastifyRequest, reply: FastifyReply): Promise<Project | undefined> => {
    const { projectId } = request.params as { projectId: string };
    const value = await store.getProject(projectId);
    if (!value) { await reply.code(404).send({ error: 'Project not found' }); return undefined; }
    return value;
  };
  /** Ingest endpoints also accept the numeric project ID that Sentry SDK DSNs end with. */
  const ingestProject = async (request: FastifyRequest, reply: FastifyReply): Promise<Project | undefined> => {
    const { projectId } = request.params as { projectId: string };
    const value = await store.getProjectForIngest(projectId);
    if (!value) { await reply.code(404).send({ error: 'Project not found' }); return undefined; }
    return value;
  };

  const afterIngest = async (current: Project, event: TraceSpiderEvent, result: IngestResult, request: FastifyRequest, frequencyChecked: Set<string>) => {
    const issue = result.issue;
    if (!issue) return;
    const stored: StoredEvent = { ...event, project_id: current.id, issue_id: issue.id, received_at: result.receivedAt };
    const before = result.countBefore ?? issue.event_count;
    const isSpike = SPIKE_THRESHOLDS.some((threshold) => before < threshold && issue.event_count >= threshold)
      && Date.parse(issue.last_seen) - Date.parse(issue.first_seen) <= 5 * 60_000;
    const trigger = result.isRegression ? 'regression' : result.isNew ? 'new' : isSpike ? 'spike' : undefined;
    const settings = current.settings;
    const legacyTarget = settings.alertWebhook?.url || (mailer && settings.emailAlerts?.recipients?.length);
    if (trigger && legacyTarget && await alertAllowed(`project:${issue.id}:${trigger}`, (settings.alertCooldownMinutes ?? 5) * 60_000)) {
      void sendAlert(current, issue, stored, trigger).catch((error) => request.log.warn({ error }, 'Alert delivery failed'));
      if (mailer) void sendEmailAlert(mailer, current, issue, stored, trigger, publicUrl).catch((error) => request.log.warn({ error }, 'Alert email failed'));
    }
    const message: AlertMessage = { project: current, issue, event: stored, trigger: trigger ?? 'frequency', link: issueLink(current.id, issue.id) };
    for (const rule of (await store.listAlertRules(current.id)).filter((item) => ruleMatches(item, issue))) {
      const cooldown = rule.config.cooldownMinutes * 60_000;
      if (trigger && rule.config.triggers.includes(trigger) && await alertAllowed(`rule:${rule.id}:${issue.id}:${trigger}`, cooldown)) sendToRule(rule, { ...message, trigger }, request);
      const frequency = rule.config.frequency;
      const checkKey = `${rule.id}:${issue.id}`;
      if (!frequency || frequencyChecked.has(checkKey)) continue;
      frequencyChecked.add(checkKey);
      const key = `rule:${rule.id}:${issue.id}:frequency`;
      if ((knownCooldowns.get(key) ?? 0) > Date.now()) continue;
      const count = await store.recentEventCount(issue.id, new Date(Date.now() - (frequency.minutes - 1) * 60_000).toISOString());
      if (count >= frequency.events && await alertAllowed(key, cooldown)) sendToRule(rule, { ...message, trigger: 'frequency' as RuleTrigger, count, frequency }, request);
    }
    if (!(result.isNew || result.isRegression) || !current.settings.autoAgent || !agentAvailable(current)) return;
    const minEvents = current.settings.agent?.minEvents ?? 1;
    const maxPerHour = current.settings.agent?.maxPerHour ?? 5;
    if (issue.event_count < minEvents || isLikelyExternalError(stored)) return;
    if (await store.countRecentAutoAgentRuns(current.id, new Date(Date.now() - 3600_000).toISOString()) >= maxPerHour) return;
    await store.createAgentRun(current, issue, stored.event_id, 'auto');
  };

  /** Symbolicates and stores the events of one request in a single queue batch, then evaluates alerts. */
  const ingestEvents = async (current: Project, events: TraceSpiderEvent[], request: FastifyRequest): Promise<IngestResult[]> => {
    if (!events.length) return [];
    for (const event of events) enrichEvent(event);
    await Promise.all(events.map((event) => symbolicator.symbolicate(event, current.id)));
    const results = await ingestQueue.enqueueMany(current.id, events);
    const frequencyChecked = new Set<string>();
    for (const [index, result] of results.entries()) {
      // Alerting problems must not turn stored events into a failed request that the SDK would retry.
      try { await afterIngest(current, events[index], result, request, frequencyChecked); } catch (error) { request.log.warn({ error }, 'Alert evaluation failed'); }
    }
    return results;
  };

  /** Storage problems are temporary for the client: answer 503 so SDKs retry instead of dropping the events. */
  const ingestUnavailable = (error: unknown, request: FastifyRequest, reply: FastifyReply) => {
    if (error instanceof QueueFullError) return reply.code(503).header('retry-after', '1').send({ error: 'Ingest queue is full' });
    request.log.error({ error }, 'Failed to store events');
    return reply.code(503).header('retry-after', '5').send({ error: 'Events could not be stored. Retry later.' });
  };
  const keepEvent = (current: Project, event: TraceSpiderEvent) => current.settings.inboundFilters === false || !isInboundNoise(event);
  const originAllowed = (current: Project, request: FastifyRequest) => {
    const origin = request.headers.origin;
    const allowed = current.settings.allowedOrigins;
    return !origin || !allowed?.length || allowed.includes('*') || allowed.includes(origin);
  };

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'same-origin');
    reply.header('cross-origin-opener-policy', 'same-origin');
    if (request.url.split('?')[0] === '/replay-frame.html') {
      // The replay player rebuilds recorded pages here. They may load their own styles, fonts, and images, but never run script.
      reply.header('x-frame-options', 'SAMEORIGIN');
      reply.header('content-security-policy', "default-src 'none'; script-src 'none'; style-src 'unsafe-inline' http: https:; img-src http: https: data:; font-src http: https: data:; media-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri http: https:; frame-ancestors 'self'");
    } else {
      reply.header('x-frame-options', 'DENY');
      reply.header('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    }
    if (request.protocol === 'https') reply.header('strict-transport-security', 'max-age=31536000');
    if (request.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
    return payload;
  });

  app.addHook('onRequest', async (request, reply) => {
    if (INGEST_PATH.test(request.url) && request.method !== 'GET') {
      reply.header('access-control-allow-origin', request.headers.origin ?? '*');
      reply.header('access-control-allow-headers', 'content-type,content-encoding,x-tracespider-key,x-sentry-auth');
      reply.header('access-control-allow-methods', 'POST,OPTIONS');
      reply.header('vary', 'Origin');
    }
  });

  app.get('/api/health', async () => ({ ok: true, service: 'tracespider', version: '0.1.0', database: store.db.kind, agent: options.agentEnabled ?? false, ingestPending: ingestQueue.pending }));
  // Ingest bodies are decoded here; JSON routes parse them, the Sentry route reads the raw envelope bytes.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    try { done(null, JSON.parse(decodeBody(body, request.headers['content-encoding'], 5 * 1024 * 1024).toString('utf8'))); } catch (error) { done(error as Error); }
  });
  // navigator.sendBeacon and Sentry browser SDKs send text/plain to avoid CORS preflights.
  app.addContentTypeParser('text/plain', { parseAs: 'buffer' }, (request, body, done) => {
    try { done(null, decodeBody(body, request.headers['content-encoding'], 5 * 1024 * 1024)); } catch (error) { done(error as Error); }
  });
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 20 * 1024 * 1024 }, (request, body, done) => {
    try { done(null, decodeBody(body, request.headers['content-encoding'], 20 * 1024 * 1024).toString('utf8')); } catch (error) { done(error as Error); }
  });
  app.addContentTypeParser('application/x-sentry-envelope', { parseAs: 'buffer' }, (request, body, done) => {
    try { done(null, decodeBody(body, request.headers['content-encoding'], 5 * 1024 * 1024)); } catch (error) { done(error as Error); }
  });
  app.options('/api/v1/:projectId/events', async (_request, reply) => reply.code(204).send());
  app.options('/api/v1/:projectId/sessions', async (_request, reply) => reply.code(204).send());
  app.options('/api/v1/:projectId/envelope', async (_request, reply) => reply.code(204).send());
  app.options('/api/:projectId/envelope/', async (_request, reply) => reply.code(204).send());
  app.post('/api/v1/:projectId/sessions', async (request, reply) => {
    const current = await ingestProject(request, reply); if (!current) return;
    const key = request.headers['x-tracespider-key'] ?? (request.query as { public_key?: string }).public_key;
    if (!safeEqual(String(key ?? ''), current.public_key)) return reply.code(401).send({ error: 'Invalid public key' });
    if (!originAllowed(current, request)) return reply.code(403).send({ error: 'Origin is not allowed' });
    const body = jsonBody(request.body) as { session_id?: string; release?: string; environment?: string; started_at?: string } | undefined;
    if (!body?.session_id || !body.release) return reply.code(400).send({ error: 'session_id and release are required' });
    if (!sessionLimiter.allow(current.id, 1)) return reply.code(429).header('retry-after', '60').send({ error: 'Project session rate limit exceeded' });
    const startedAt = new Date(body.started_at ?? Date.now());
    await store.recordSession(current.id, { session_id: String(body.session_id).slice(0, 128), release: String(body.release).slice(0, 256), environment: String(body.environment ?? 'production').slice(0, 128), started_at: Number.isNaN(startedAt.getTime()) ? new Date().toISOString() : startedAt.toISOString() });
    return reply.code(202).send({ accepted: true });
  });

  app.post('/api/v1/:projectId/events', async (request, reply) => {
    const current = await ingestProject(request, reply);
    if (!current) return;
    const key = request.headers['x-tracespider-key'] ?? (request.query as { public_key?: string }).public_key;
    if (!safeEqual(String(key ?? ''), current.public_key)) return reply.code(401).send({ error: 'Invalid public key' });
    if (!originAllowed(current, request)) return reply.code(403).send({ error: 'Origin is not allowed' });
    const body = jsonBody(request.body);
    if (body === undefined) return reply.code(400).send({ error: 'Body must be a JSON event or {events:[...]}' });
    const inputs = Array.isArray((body as { events?: unknown[] }).events) ? (body as { events: unknown[] }).events : [body];
    if (!inputs.length || inputs.length > 100) return reply.code(400).send({ error: 'A batch must contain 1–100 events' });
    if (!limiter.allow(current.id, inputs.length)) return reply.code(429).header('retry-after', '60').send({ error: 'Project ingest rate limit exceeded' });
    const events: TraceSpiderEvent[] = [];
    const rejected: Array<{ index: number; error: string }> = [];
    let filtered = 0;
    for (const [index, input] of inputs.entries()) {
      if (Math.random() >= (current.settings.sampleRate ?? 1)) { filtered++; continue; }
      try {
        const event = sanitizeEvent(parseEvent(input));
        if (keepEvent(current, event)) events.push(event); else filtered++;
      } catch (error) {
        rejected.push({ index, error: error instanceof Error ? error.message : 'Invalid event' });
      }
    }
    let results: IngestResult[];
    try { results = await ingestEvents(current, events, request); } catch (error) { return ingestUnavailable(error, request, reply); }
    return reply.code(202).send({ accepted: results.length, filtered, rejected, results: results.map(({ eventId, issueId, isNew, isRegression }) => ({ eventId, issueId, isNew, isRegression })) });
  });

  app.post('/v1/logs', async (request, reply) => {
    if (request.headers['content-type']?.includes('protobuf')) return reply.code(415).send({ error: 'Use OTLP/JSON; protobuf is not supported' });
    const key = String(request.headers['x-tracespider-key'] ?? (request.query as { public_key?: string }).public_key ?? '');
    const current = await store.getProjectByKey(key);
    if (!current) return reply.code(401).send({ error: 'Invalid public key' });
    if (!originAllowed(current, request)) return reply.code(403).send({ error: 'Origin is not allowed' });
    const parsed = parseOtlpLogs(jsonBody(request.body), key);
    if (parsed.events.length > 100) return reply.code(400).send({ error: 'A batch must contain at most 100 error log records' });
    if (parsed.events.length && !limiter.allow(current.id, parsed.events.length)) return reply.code(429).header('retry-after', '60').send({ error: 'Project ingest rate limit exceeded' });
    const events = parsed.events.map((event) => sanitizeEvent(parseEvent(event))).filter((event) => keepEvent(current, event));
    let results: IngestResult[];
    try { results = await ingestEvents(current, events, request); } catch (error) { return ingestUnavailable(error, request, reply); }
    return { partialSuccess: {}, accepted: results.length, filtered: parsed.skipped + parsed.events.length - events.length };
  });

  const sentryKey = (request: FastifyRequest) => {
    const query = request.query as { public_key?: string; sentry_key?: string };
    const sentryAuth = String(request.headers['x-sentry-auth'] ?? request.headers.authorization ?? '');
    return /sentry_key=([^,\s]+)/.exec(sentryAuth)?.[1] ?? request.headers['x-tracespider-key'] ?? query.sentry_key ?? query.public_key;
  };
  const storeSentryEvents = async (current: Project, inputs: TraceSpiderEvent[], request: FastifyRequest, reply: FastifyReply) => {
    if (inputs.length && !limiter.allow(current.id, inputs.length)) {
      reply.code(429).header('retry-after', '60').header('x-sentry-rate-limits', '60::project');
      return { error: 'Project ingest rate limit exceeded' };
    }
    const events: TraceSpiderEvent[] = [];
    for (const input of inputs) {
      try { const event = sanitizeEvent(parseEvent(input)); if (keepEvent(current, event)) events.push(event); } catch { /* Skip invalid events like the native endpoint does. */ }
    }
    try { return await ingestEvents(current, events, request); } catch (error) { ingestUnavailable(error, request, reply); return undefined; }
  };
  const sentryIngest = async (request: FastifyRequest, reply: FastifyReply) => {
    const current = await ingestProject(request, reply); if (!current) return;
    if (!safeEqual(String(sentryKey(request) ?? ''), current.public_key)) return reply.code(401).send({ error: 'Invalid public key' });
    if (!Buffer.isBuffer(request.body) && typeof request.body !== 'string') return reply.code(400).send({ error: 'Envelope body is required' });
    if (!originAllowed(current, request)) return reply.code(403).send({ error: 'Origin is not allowed' });
    const { events: parsed, sessions } = parseSentryEnvelope(request.body);
    if (parsed.length > 100 || sessions.length > 100) return reply.code(400).send({ error: 'Envelope must contain at most 100 events and 100 sessions' });
    // Transactions, attachments, client reports, and other item types are accepted and ignored.
    if (sessions.length && sessionLimiter.allow(current.id, sessions.length)) {
      try { await store.recordSessions(current.id, sessions); } catch (error) { return ingestUnavailable(error, request, reply); }
    }
    const results = await storeSentryEvents(current, parsed, request, reply);
    if (!Array.isArray(results)) return results === undefined ? reply : reply.send(results);
    return { id: results[0]?.eventId ?? envelopeEventId(request.body), accepted: results.length };
  };
  // Older Sentry SDKs post single JSON events here instead of envelopes.
  app.options('/api/:projectId/store/', async (_request, reply) => reply.code(204).send());
  app.post('/api/:projectId/store/', async (request, reply) => {
    const current = await ingestProject(request, reply); if (!current) return;
    if (!safeEqual(String(sentryKey(request) ?? ''), current.public_key)) return reply.code(401).send({ error: 'Invalid public key' });
    if (!originAllowed(current, request)) return reply.code(403).send({ error: 'Origin is not allowed' });
    const body = jsonBody(request.body);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return reply.code(400).send({ error: 'Body must be a Sentry event' });
    const results = await storeSentryEvents(current, [fromSentryEvent(body as Record<string, unknown>)], request, reply);
    if (!Array.isArray(results)) return results === undefined ? reply : reply.send(results);
    return { id: results[0]?.eventId ?? (body as { event_id?: string }).event_id ?? null };
  });
  app.options('/api/v1/:projectId/replays/:replayId/segments/:segment', async (_request, reply) => reply.code(204).send());
  app.post('/api/v1/:projectId/replays/:replayId/segments/:segment', { bodyLimit: 5 * 1024 * 1024 }, async (request, reply) => {
    const current = await ingestProject(request, reply); if (!current) return;
    const key = request.headers['x-tracespider-key'] ?? (request.query as { public_key?: string }).public_key;
    if (!safeEqual(String(key ?? ''), current.public_key)) return reply.code(401).send({ error: 'Invalid public key' });
    if (!originAllowed(current, request)) return reply.code(403).send({ error: 'Origin is not allowed' });
    const { replayId, segment } = request.params as { replayId: string; segment: string };
    if (!/^[\da-f]{32}$/.test(replayId)) return reply.code(400).send({ error: 'Replay ID must be 32 hexadecimal characters' });
    const index = Number(segment);
    if (!/^\d{1,3}$/.test(segment) || index >= REPLAY_LIMITS.segments) return reply.code(400).send({ error: `Segment must be a number from 0 to ${REPLAY_LIMITS.segments - 1}` });
    const events = parseReplayEvents(jsonBody(request.body));
    if (!events) return reply.code(400).send({ error: 'Body must be {"events":[...]} with replay events' });
    if (!replayLimiter.allow(current.id, 1)) return reply.code(429).header('retry-after', '60').send({ error: 'Project replay rate limit exceeded' });
    let result: Awaited<ReturnType<Store['putReplaySegment']>>;
    try { result = await store.putReplaySegment(current.id, replayId, index, events); } catch (error) { return ingestUnavailable(error, request, reply); }
    if (result === 'full') return reply.code(413).send({ error: 'The replay reached its size limit' });
    return { stored: result === 'stored' };
  });
  app.post('/api/v1/:projectId/envelope', sentryIngest);
  app.post('/api/:projectId/envelope/', sentryIngest);

  app.get('/api/v1/projects', { preHandler: auth.require('project:read') }, async (request) => ({
    projects: (await store.listProjects()).filter((item) => auth.canAccessProject(request.principal!, item.id)).map(publicProject),
  }));
  app.post('/api/v1/projects', { preHandler: auth.require('project:write') }, async (request, reply) => {
    const body = request.body as { name?: string; settings?: Project['settings']; teamIds?: unknown };
    if (request.principal!.projectIds) return reply.code(403).send({ error: 'Project-restricted tokens cannot create projects', code: 'forbidden' });
    if (body?.teamIds !== undefined && (!Array.isArray(body.teamIds) || body.teamIds.length > 20)) return reply.code(400).send({ error: 'teamIds must be a list of team IDs' });
    const teamIds = [...new Set((body?.teamIds as unknown[] | undefined ?? []).map(String))];
    const knownTeams = teamIds.length ? await teamIdSet() : new Set<string>();
    const unknownTeam = teamIds.find((id) => !knownTeams.has(id));
    if (unknownTeam) return reply.code(400).send({ error: `Unknown team: ${unknownTeam}` });
    if (touchesAgent(body?.settings) && !request.principal!.permissions.has('agent:configure')) return reply.code(403).send({ error: 'Missing permission: agent:configure', code: 'forbidden' });
    if (!body?.name?.trim()) return reply.code(400).send({ error: 'name is required' });
    const problem = settingsProblem(body.settings);
    if (problem) return reply.code(400).send({ error: problem });
    normalizeGitHub(body.settings);
    const created = await store.createProject(body.name.trim().slice(0, 128), body.settings);
    for (const teamId of teamIds) await authStore.addTeamProject(teamId, created.id);
    await auth.audit(request, 'project.created', created.id, { name: created.name, teamIds: teamIds.length ? teamIds : undefined });
    return reply.code(201).send({ project: publicProject(created), dsn: dsn(request, created, publicUrl), sentryDsn: sentryDsn(request, created, publicUrl) });
  });
  app.patch('/api/v1/projects/:projectId', { preHandler: auth.require('project:write') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const body = request.body as { name?: string; settings?: Project['settings'] };
    if (touchesAgent(body?.settings) && !request.principal!.permissions.has('agent:configure')) return reply.code(403).send({ error: 'Missing permission: agent:configure', code: 'forbidden' });
    const problem = settingsProblem(body?.settings);
    if (problem) return reply.code(400).send({ error: problem });
    normalizeGitHub(body?.settings, current);
    const updated = await store.updateProject(current.id, body);
    await auth.audit(request, 'project.updated', current.id, { name: body?.name, settings: body?.settings ? Object.keys(body.settings) : undefined });
    return { project: publicProject(updated!) };
  });
  app.get('/api/v1/projects/:projectId/stats', { preHandler: auth.require('issue:read') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    return store.stats(current.id);
  });
  app.get('/api/v1/projects/:projectId/issues', { preHandler: auth.require('issue:read') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const query = request.query as { status?: Issue['status'] | 'all'; query?: string; release?: string; environment?: string; sort?: IssueSort; limit?: string; offset?: string };
    if (query.sort && !ISSUE_SORTS.includes(query.sort)) return reply.code(400).send({ error: `sort must be one of ${ISSUE_SORTS.join(', ')}` });
    try {
      return { issues: await store.listIssues(current.id, { ...query, limit: Number(query.limit ?? 50), offset: Number(query.offset ?? 0) }, { userId: request.principal!.user?.id }) };
    } catch (error) {
      if (error instanceof SearchError) return reply.code(400).send({ error: error.message, code: 'invalid_search' });
      throw error;
    }
  });
  app.get('/api/v1/projects/:projectId/issues/:issueId', { preHandler: auth.require('issue:read') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const { issueId } = request.params as { issueId: string };
    const issue = await store.getIssue(current.id, issueId);
    if (!issue) return reply.code(404).send({ error: 'Issue not found' });
    return { issue, events: await store.listEvents(current.id, issueId) };
  });
  app.get('/api/v1/projects/:projectId/issues/:issueId/tags', { preHandler: auth.require('issue:read') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const { issueId } = request.params as { issueId: string };
    if (!await store.getIssue(current.id, issueId)) return reply.code(404).send({ error: 'Issue not found' });
    return { tags: await store.issueTags(current.id, issueId) };
  });
  app.get('/api/v1/projects/:projectId/issues/:issueId/stats', { preHandler: auth.require('issue:read') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const { issueId } = request.params as { issueId: string };
    const hours = Math.max(1, Math.min(Number((request.query as { hours?: string }).hours) || 168, 24 * 90));
    if (!await store.getIssue(current.id, issueId)) return reply.code(404).send({ error: 'Issue not found' });
    return { series: await store.issueSeries(current.id, issueId, new Date(Date.now() - hours * 3600_000).toISOString()) };
  });
  app.get('/api/v1/projects/:projectId/issues/:issueId/events', { preHandler: auth.require('issue:read') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const { issueId } = request.params as { issueId: string };
    const query = request.query as { before?: string; limit?: string };
    if (query.before && Number.isNaN(Date.parse(query.before))) return reply.code(400).send({ error: 'before must be an ISO timestamp' });
    if (!await store.getIssue(current.id, issueId)) return reply.code(404).send({ error: 'Issue not found' });
    return { events: await store.listEvents(current.id, issueId, Number(query.limit) || 20, query.before) };
  });
  // Active accounts that issues can be assigned to.
  /** Active accounts and teams that issues can be assigned to; with `projectId`, only those that can open that project. */
  app.get('/api/v1/assignees', { preHandler: auth.require('issue:read') }, async (request, reply) => {
    const { projectId } = request.query as { projectId?: string };
    if (projectId !== undefined && !auth.canAccessProject(request.principal!, projectId)) return reply.code(403).send({ error: 'You cannot access this project', code: 'forbidden' });
    const [users, teams] = await Promise.all([authStore.listUsers(), authStore.listTeams()]);
    const active = users.filter((user) => !user.disabled_at);
    const userAllowed = await Promise.all(active.map((user) => projectId === undefined || auth.userCanAccessProject(user, projectId)));
    const limited = projectId !== undefined && await auth.projectAccess() === 'teams';
    return {
      assignees: active.filter((_, index) => userAllowed[index]).map((user) => ({ id: user.id, name: user.name, email: user.email })),
      teams: teams.filter((team) => !limited || team.project_ids.includes(projectId!)).map((team) => ({ id: team.id, slug: team.slug, name: team.name })),
    };
  });
  app.patch('/api/v1/projects/:projectId/issues/:issueId', { preHandler: auth.require('issue:write') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const { issueId } = request.params as { issueId: string };
    const body = (request.body ?? {}) as { status?: unknown; assignee?: unknown; resolveIn?: unknown; ignoreUntil?: unknown };
    const issue = await store.getIssue(current.id, issueId);
    if (!issue) return reply.code(404).send({ error: 'Issue not found' });
    const change = await issueChange(current, issue, body);
    if ('error' in change) return reply.code(400).send({ error: change.error });
    const updated = await store.updateIssue(current.id, issueId, change);
    if (!updated) return reply.code(404).send({ error: 'Issue not found' });
    if (change.status) await auth.audit(request, 'issue.status_changed', issue.id, { projectId: current.id, status: change.status, resolvedIn: change.resolvedIn, ignoreUntil: change.ignoreUntil });
    if (change.assigneeId !== undefined || change.assigneeTeamId !== undefined) await auth.audit(request, 'issue.assigned', issue.id, { projectId: current.id, assigneeId: change.assigneeId ?? null, assigneeTeamId: change.assigneeTeamId ?? undefined });
    return { issue: updated };
  });

  /** Validates a PATCH body and turns relative ignore conditions ("100 more events") into absolute thresholds. */
  const issueChange = async (current: Project, issue: Issue, body: { status?: unknown; assignee?: unknown; resolveIn?: unknown; ignoreUntil?: unknown }): Promise<IssueChange | { error: string }> => {
    const change: IssueChange = {};
    if (body.status !== undefined) {
      if (typeof body.status !== 'string' || !['unresolved', 'resolved', 'ignored'].includes(body.status)) return { error: 'status must be unresolved, resolved, or ignored' };
      change.status = body.status as Issue['status'];
    }
    if (body.resolveIn !== undefined && body.resolveIn !== null) {
      if (change.status !== 'resolved') return { error: 'resolveIn requires status "resolved"' };
      if (body.resolveIn === 'next_release') {
        if (!issue.last_release) return { error: 'This issue has no release yet. Resolve it without a release, or name the release that fixes it.' };
        change.resolvedIn = { mode: 'next_release', release: issue.last_release };
      } else {
        const release = (body.resolveIn as { release?: unknown }).release;
        if (typeof release !== 'string' || !release.trim() || release.length > 256) return { error: 'resolveIn must be "next_release" or {"release": "<name>"}' };
        change.resolvedIn = { mode: 'release', release: release.trim() };
      }
    }
    if (body.ignoreUntil !== undefined && body.ignoreUntil !== null) {
      if (change.status !== 'ignored') return { error: 'ignoreUntil requires status "ignored"' };
      const { minutes, events, users } = body.ignoreUntil as { minutes?: unknown; events?: unknown; users?: unknown };
      const count = (value: unknown, max: number) => value === undefined || (Number.isInteger(value) && (value as number) >= 1 && (value as number) <= max);
      if (!count(minutes, 525_600) || !count(events, 1e9) || !count(users, 1e9) || (minutes === undefined && events === undefined && users === undefined)) {
        return { error: 'ignoreUntil takes at least one of minutes (up to 525600), events, and users, each a whole number of 1 or more' };
      }
      change.ignoreUntil = {
        time: minutes === undefined ? undefined : new Date(Date.now() + (minutes as number) * 60_000).toISOString(),
        event_count: events === undefined ? undefined : issue.event_count + (events as number),
        affected_users: users === undefined ? undefined : issue.affected_users + (users as number),
      };
    }
    if (body.assignee !== undefined) {
      if (body.assignee === null) change.assigneeId = null;
      else if (typeof body.assignee === 'string' && body.assignee.startsWith('team:')) {
        const team = await authStore.getTeam(body.assignee.slice(5));
        if (!team) return { error: 'assignee "team:<id>" must name an existing team' };
        // With access limited to teams, an issue can only go to a team that can see its project.
        if (await auth.projectAccess() === 'teams' && !team.project_ids.includes(current.id)) return { error: `Team ${team.slug} has no access to this project` };
        change.assigneeTeamId = team.id;
      } else {
        const user = typeof body.assignee === 'string' ? await authStore.getUser(body.assignee) : null;
        if (!user || user.disabled_at) return { error: 'assignee must be the ID of an active account, "team:<team id>", or null' };
        if (!await auth.userCanAccessProject(user, current.id)) return { error: `${user.email} cannot access this project` };
        change.assigneeId = user.id;
      }
    }
    if (!change.status && change.assigneeId === undefined && change.assigneeTeamId === undefined) return { error: 'Provide status, assignee, or both' };
    return change;
  };
  app.get('/api/v1/projects/:projectId/replays/:replayId', { preHandler: auth.require('issue:read') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const { replayId } = request.params as { replayId: string };
    const replay = /^[\da-f]{32}$/.test(replayId) ? await store.getReplay(current.id, replayId) : null;
    if (!replay) return reply.code(404).send({ error: 'Replay not found. It was not uploaded or has expired.' });
    return replay;
  });
  app.get('/api/v1/projects/:projectId/issues/:issueId/events/:eventId/ai', { preHandler: auth.require('issue:read') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const { issueId, eventId } = request.params as { issueId: string; eventId: string };
    const [issue, event] = await Promise.all([store.getIssue(current.id, issueId), store.getEvent(current.id, issueId, eventId)]);
    if (!issue || !event) return reply.code(404).send({ error: 'Issue or event not found' });
    if ((request.query as { format?: string }).format === 'json') return { issue, event };
    return reply.type('text/markdown; charset=utf-8').send(await aiContext(store, current.id, issue, event));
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
    try {
      await artifacts.put(current.id, release, name, content, debugId);
    } catch (error) {
      request.log.error(error);
      return reply.code(503).header('retry-after', '10').send({ error: 'Artifact storage is unavailable. Try the upload again.' });
    }
    return reply.code(201).send({ ok: true, release, name, debugId });
  };
  const artifactGuard = auth.require('artifact:write');
  app.put('/api/v1/artifacts/:projectId/:release/:name', { preHandler: artifactGuard, bodyLimit: 20 * 1024 * 1024 }, uploadArtifact);
  app.put('/api/v1/artifacts/:projectId/:release/*', { preHandler: artifactGuard, bodyLimit: 20 * 1024 * 1024 }, uploadArtifact);
  app.get('/api/v1/projects/:projectId/alert-rules', { preHandler: auth.require('project:read') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    return { rules: (await store.listAlertRules(current.id)).map(publicRule) };
  });
  app.post('/api/v1/projects/:projectId/alert-rules', { preHandler: auth.require('project:write') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    if ((await store.listAlertRules(current.id)).length >= 50) return reply.code(400).send({ error: 'A project can have at most 50 alert rules' });
    const parsed = parseRule(request.body, undefined, await teamIdSet());
    if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
    const rule = await store.saveAlertRule(current.id, parsed);
    await auth.audit(request, 'alert_rule.created', rule.id, { projectId: current.id, name: rule.name });
    return reply.code(201).send({ rule: publicRule(rule) });
  });
  app.patch('/api/v1/projects/:projectId/alert-rules/:ruleId', { preHandler: auth.require('project:write') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const existing = await store.getAlertRule(current.id, (request.params as { ruleId: string }).ruleId);
    if (!existing) return reply.code(404).send({ error: 'Alert rule not found' });
    const parsed = parseRule(request.body, existing, await teamIdSet());
    if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
    const rule = await store.saveAlertRule(current.id, { ...parsed, id: existing.id });
    await auth.audit(request, 'alert_rule.updated', rule.id, { projectId: current.id, name: rule.name });
    return { rule: publicRule(rule) };
  });
  app.delete('/api/v1/projects/:projectId/alert-rules/:ruleId', { preHandler: auth.require('project:write') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const { ruleId } = request.params as { ruleId: string };
    if (!await store.deleteAlertRule(current.id, ruleId)) return reply.code(404).send({ error: 'Alert rule not found' });
    await auth.audit(request, 'alert_rule.deleted', ruleId, { projectId: current.id });
    return reply.code(204).send();
  });
  // Sends a sample alert to each channel of the rule and reports what each one answered.
  app.post('/api/v1/projects/:projectId/alert-rules/:ruleId/test', { preHandler: auth.require('project:write') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const rule = await store.getAlertRule(current.id, (request.params as { ruleId: string }).ruleId);
    if (!rule) return reply.code(404).send({ error: 'Alert rule not found' });
    const now = new Date().toISOString();
    const issue: Issue = { id: 'test', project_id: current.id, fingerprint: 'test', title: 'TypeError: This is a test alert from TraceSpider', culprit: 'testAlert (src/alerts.ts)', level: 'error', status: 'unresolved', first_seen: now, last_seen: now, event_count: 1, affected_users: 1, last_event_id: 'test', environment: 'production' };
    const event = { event_id: 'test', timestamp: now, platform: 'javascript', level: 'error', environment: 'production', sdk: { name: 'tracespider.test', version: '0' }, tags: {}, contexts: {}, breadcrumbs: [], project_id: current.id, issue_id: 'test', received_at: now } as StoredEvent;
    const results = await Promise.all(rule.channels.map(async (channel) => {
      try { await deliver(channel, { project: current, issue, event, trigger: 'new', rule: { id: rule.id, name: rule.name } }, { mailer, teamEmails }); return { channel: channel.id, type: channel.type, ok: true }; }
      catch (error) { return { channel: channel.id, type: channel.type, ok: false, error: error instanceof Error ? error.message : String(error) }; }
    }));
    return { results };
  });
  app.post('/api/v1/projects/:projectId/issues/:issueId/agent-runs', { preHandler: auth.require('agent:run') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    if (!agentAvailable(current)) {
      return reply.code(503).send({ error: current.settings.agent?.runner === 'github'
        ? 'The github runner needs agent.github.repository and agent.github.token.'
        : 'Agent is disabled. Configure a project-level agent or TRACESPIDER_AGENT_ENABLED=true.' });
    }
    const { issueId } = request.params as { issueId: string };
    const issue = await store.getIssue(current.id, issueId);
    if (!issue) return reply.code(404).send({ error: 'Issue not found' });
    const run = await store.createAgentRun(current, issue, issue.last_event_id, 'manual');
    await auth.audit(request, 'agent.triggered', issue.id, { projectId: current.id, runId: run.id });
    return reply.code(202).send({ run });
  });
  app.get('/api/v1/projects/:projectId/agent-runs', { preHandler: auth.require('issue:read') }, async (request, reply) => {
    const current = await project(request, reply); if (!current) return;
    const { issueId } = request.query as { issueId?: string };
    return { runs: await store.listAgentRuns(current.id, issueId) };
  });


  // Callbacks of the GitHub Actions workflow. The per-job token from the repository_dispatch payload is the only credential.
  const github = new GitHubAgentRunner({ store, authStore, publicUrl, fetch: options.githubFetch, log: (message) => app.log.info(message) });
  app.github = github;
  const runForToken = async (request: FastifyRequest, reply: FastifyReply): Promise<{ run: AgentRun; tokenHash: string } | undefined> => {
    const { runId } = request.params as { runId: string };
    const token = /^Bearer (tsr_[\w-]{43})$/.exec(request.headers.authorization ?? '')?.[1];
    const tokenHash = token ? sha256(token) : '';
    const run = token ? await store.agentRunForToken(runId, tokenHash) : null;
    if (!run || !run.started_at || Date.parse(run.started_at) < Date.now() - GITHUB_RUN_TIMEOUT_MS) {
      await reply.code(401).send({ error: 'The run token is invalid, expired, or already used', code: 'unauthorized' });
      return undefined;
    }
    return { run, tokenHash };
  };
  app.get('/api/v1/agent-runs/:runId', async (request, reply) => {
    const found = await runForToken(request, reply); if (!found) return;
    const { run } = found;
    const [current, issue, event] = await Promise.all([store.getProject(run.project_id), store.getIssue(run.project_id, run.issue_id), store.getEvent(run.project_id, run.issue_id, run.event_id)]);
    if (!current || !issue || !event) return reply.code(410).send({ error: 'The project, issue, or event no longer exists' });
    const mode = current.settings.agent?.mode ?? 'draft';
    return {
      run_id: run.id, issue_id: issue.id, event_id: event.event_id, issue_title: issue.title, mode,
      branch: `tracespider/${issue.id.slice(0, 8)}-${run.id.slice(-8)}`, base_branch: current.settings.agent?.baseBranch ?? null,
      prompt: agentPrompt(issue, await aiContext(store, current.id, issue, event), mode),
    };
  });
  app.post('/api/v1/agent-runs/:runId/result', async (request, reply) => {
    const found = await runForToken(request, reply); if (!found) return;
    const { run, tokenHash } = found;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const settings = (await store.getProject(run.project_id))?.settings.agent?.github;
    const optionalText = (key: string, max: number): string | undefined | null => {
      const value = body[key];
      if (value === undefined || value === null || value === '') return undefined;
      return typeof value === 'string' && value.length <= max ? value : null;
    };
    const status = body.status;
    if (status !== 'running' && status !== 'succeeded' && status !== 'failed') return reply.code(400).send({ error: 'status must be running, succeeded, or failed' });
    const externalUrl = optionalText('external_url', 500);
    if (externalUrl === null || (externalUrl && !(settings && isActionsRunUrl(settings, externalUrl)))) return reply.code(400).send({ error: 'external_url must be a GitHub Actions run of the configured repository' });
    if (status === 'running') {
      if (externalUrl) await store.setAgentRunLink(run.id, tokenHash, externalUrl);
      return { ok: true };
    }
    const prUrl = optionalText('pr_url', 500);
    if (prUrl === null || (prUrl && !(settings && pullRequestNumber(settings, prUrl)))) return reply.code(400).send({ error: 'pr_url must be a pull request of the configured repository' });
    const branch = optionalText('branch', 200);
    if (branch === null || (branch && !/^[\w./-]{1,200}$/.test(branch))) return reply.code(400).send({ error: 'branch is not a valid branch name' });
    const analysis = optionalText('analysis', 20_000);
    const output = optionalText('output', 64_000);
    const error = optionalText('error', 16_000);
    if (analysis === null || output === null || error === null) return reply.code(400).send({ error: 'analysis, output, and error must be strings of at most 20,000, 64,000, and 16,000 characters' });
    const finished = await store.completeAgentRunWithToken(run.id, tokenHash, {
      status, branch, pr_url: prUrl, analysis, output, external_url: externalUrl,
      error: status === 'failed' ? error ?? 'The GitHub Actions workflow reported a failure without details.' : undefined,
    });
    if (!finished) return reply.code(401).send({ error: 'The run token is invalid, expired, or already used', code: 'unauthorized' });
    request.log.info(`Agent run ${run.id} ${status}${prUrl ? `: ${prUrl}` : ''}`);
    return { ok: true, run: finished };
  });

  registerScim(app, { auth, authStore, publicUrl });
  registerMcp(app, store, auth, agentAvailable);
  await app.register(fastifyStatic, { root: fileURLToPath(new URL('../public', import.meta.url)), prefix: '/' });
  app.setNotFoundHandler(async (request, reply) => {
    const legacyArtifact = request.method === 'PUT'
      ? /^\/api\/v1\/projects\/([^/]+)\/releases\/([^/]+)\/artifacts\/(.+)$/.exec(request.raw.url ?? '')
      : null;
    if (legacyArtifact) {
      request.params = { projectId: legacyArtifact[1], release: legacyArtifact[2], '*': legacyArtifact[3] };
      await artifactGuard(request, reply);
      if (reply.sent) return;
      return uploadArtifact(request, reply);
    }
    if (request.method === 'GET' && !request.url.startsWith('/api/')) return reply.sendFile('index.html');
    return reply.code(404).send({ error: 'Not found' });
  });
  app.addHook('onClose', async () => { clearInterval(authPrune); github.stop(); await ingestQueue.close(); await store.close(); });
  return app;
}

/** Project settings without write-only secrets: the webhook signing secret and the GitHub token. */
function publicProject(project: Project): Project {
  const { alertWebhook, agent, ...settings } = project.settings;
  const github = agent?.github;
  return {
    ...project,
    settings: {
      ...settings,
      ...(alertWebhook ? { alertWebhook: { url: alertWebhook.url, triggers: alertWebhook.triggers } } : {}),
      ...(agent ? { agent: { ...agent, github: github ? { repository: github.repository, eventType: github.eventType, apiUrl: github.apiUrl, tokenSet: Boolean(github.token) } : undefined } } : {}),
    },
  };
}

function dsn(request: FastifyRequest, project: Project, publicUrl?: string): string {
  const base = publicUrl ?? `${request.protocol}://${request.host}`;
  return `${base.replace('://', `://${project.public_key}@`)}/api/v1/${project.id}`;
}

/** The DSN for Sentry SDKs, which require a numeric project ID and post to `<base>/api/<id>/envelope/`. */
function sentryDsn(request: FastifyRequest, project: Project, publicUrl?: string): string | undefined {
  if (project.ingest_id === undefined) return undefined;
  const base = (publicUrl ?? `${request.protocol}://${request.host}`).replace(/\/+$/, '');
  return `${base.replace('://', `://${project.public_key}@`)}/${project.ingest_id}`;
}

/** Paths of the ingest endpoints, which browsers call cross-origin. */
const INGEST_PATH = /^\/api\/(?:v1\/)?[^/?]+\/(?:events|sessions|envelope|store|replays\/[^/?]+\/segments\/[^/?]+)\/?(?:\?|$)/;

/** Validates a replay upload. The player treats the content as untrusted; this only checks its shape. */
function parseReplayEvents(body: unknown): ReplayEvent[] | undefined {
  const events = (body as { events?: unknown } | undefined)?.events;
  if (!Array.isArray(events) || !events.length || events.length > 200_000) return undefined;
  for (const event of events as ReplayEvent[]) {
    if (!event || typeof event !== 'object' || typeof event.t !== 'number' || !Number.isFinite(event.t) || !REPLAY_EVENT_KINDS.includes(event.k)) return undefined;
    if (event.k === 'full' && (!event.node || typeof event.node !== 'object')) return undefined;
    if (event.k === 'full' || event.k === 'nav') {
      if (typeof event.url !== 'string') return undefined;
      event.url = sanitizeUrl(event.url.slice(0, 4096));
    }
  }
  return events as ReplayEvent[];
}

/** The event ID from an envelope header, which Sentry SDKs expect back even when the event was filtered. */
function envelopeEventId(body: Buffer | string): string | null {
  const text = typeof body === 'string' ? body : body.subarray(0, Math.min(body.length, 1024)).toString('utf8');
  try { return String((JSON.parse(text.split('\n')[0]) as { event_id?: unknown }).event_id ?? '') || null; } catch { return null; }
}

const SPIKE_THRESHOLDS = [10, 50, 100, 500, 1000];
const ISSUE_SORTS: IssueSort[] = ['last_seen', 'first_seen', 'events', 'users'];

/** Decompresses a request body. gzip, br (used by some Sentry SDKs), and deflate are supported. */
function decodeBody(body: string | Buffer, encoding: string | undefined, maxOutputLength: number): Buffer {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const name = encoding?.trim().toLowerCase();
  if (!name || name === 'identity') return buffer;
  if (name === 'gzip' || name === 'x-gzip') return gunzipSync(buffer, { maxOutputLength });
  if (name === 'br') return brotliDecompressSync(buffer, { maxOutputLength });
  if (name === 'deflate') return inflateSync(buffer, { maxOutputLength });
  const error = new Error('Unsupported content encoding') as Error & { statusCode?: number };
  error.statusCode = 415;
  throw error;
}

/** Parses JSON sent as text/plain (sendBeacon); already-parsed bodies pass through. Returns undefined for invalid JSON. */
function jsonBody(body: unknown): unknown {
  if (!Buffer.isBuffer(body) && typeof body !== 'string') return body;
  try { return JSON.parse(body.toString()); } catch { return undefined; }
}

function nonNegative(name: string, value: number | string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`${name} must be a number of 0 or more`);
  return Math.floor(number);
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left); const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
