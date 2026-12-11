import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { culprit, fingerprintEvent, issueTitle, legacyFingerprintEvent, summarizeReplay, uuidV7, type AgentRun, type AiContextExtras, type AiFixAttempt, type AiIntroducedContext, type AiReplayContext, type Issue, type IssueFilters, type Project, type ReplayEvent, type StoredEvent, type TraceSpiderEvent } from '@tracespider/core';
import type { AlertChannel, AlertRule, AlertRuleConfig } from './alert-rules.js';
import { migrate } from './migrations.js';
import type { ObjectStore } from './s3.js';
import { likePattern, parseIssueQuery } from './search.js';
import { eventTags } from './tags.js';

export interface DbAdapter {
  kind: 'sqlite' | 'postgres';
  init(): Promise<void>;
  close(): Promise<void>;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  transaction<T>(callback: () => Promise<T>): Promise<T>;
}
export interface IngestResult {
  eventId: string;
  issueId: string;
  isNew: boolean;
  isRegression: boolean;
  /** The issue after this batch was applied. Missing for events that were already stored (duplicate event IDs). */
  issue?: Issue;
  /** The issue's event count before this event. Only the first event of a batch for an issue carries the real value. */
  countBefore?: number;
  receivedAt: string;
  /** False when the event was only counted: busy issues keep a sample of their events (see Store.eventsPerIssueHour). */
  stored: boolean;
}

/** One stored event, as written to the event store. */
export interface EventRow {
  id: string; project_id: string; issue_id: string; timestamp: string; received_at: string; level: string;
  release: string | null; environment: string; trace_id: string | null; raw_json: string;
}
/** Raw events outside the SQL database (ClickHouse). Issues, counts, and alerts always stay in SQL. */
export interface EventStore {
  readonly kind: string;
  describe(): string;
  init(): Promise<void>;
  close(): Promise<void>;
  /** Queues events for writing; they are readable right away. */
  add(rows: EventRow[]): void;
  flush(): Promise<void>;
  /** Issue IDs of events that are already stored, by event ID. */
  existing(projectId: string, ids: string[]): Promise<Map<string, string>>;
  list(projectId: string, issueId: string, limit: number, before?: string): Promise<StoredEvent[]>;
  get(projectId: string, issueId: string, eventId: string): Promise<StoredEvent | null>;
  trace(projectId: string, traceId: string, excludeId: string, limit: number): Promise<StoredEvent[]>;
  prune(before: string): Promise<number>;
}

interface ProjectCacheEntry { value: Project | null; expires: number }
export interface SecretCodec { encrypt(value: string): string; decrypt(value: string): string }
type StoredWebhook = NonNullable<Project['settings']['alertWebhook']> & { secretEncrypted?: string };
type StoredGitHub = NonNullable<NonNullable<Project['settings']['agent']>['github']> & { tokenEncrypted?: string };

export class Store {
  private projectCache = new Map<string, ProjectCacheEntry>();
  /** Releases whose commit is stored. */
  private releaseCommits = new Set<string>();
  private codec?: SecretCodec;
  private pruning?: Promise<PruneResult>;
  private ruleCache = new Map<string, { value: AlertRule[]; expires: number }>();
  /**
   * Events of one issue stored in full per hour before sampling starts; 0 stores every event. Beyond the limit,
   * the k-th event of the hour is stored with probability limit/k, so storage grows with the logarithm of the volume
   * while recent samples keep arriving. Every event is still counted.
   */
  eventsPerIssueHour = 100;
  private events?: EventStore;
  /** Whether the SQL events table may still hold rows from before the event store was configured. */
  private legacyEvents = false;
  private objects?: ObjectStore;
  constructor(readonly db: DbAdapter) {}

  /** Keeps raw events in `events` (ClickHouse) instead of the SQL events table. Call before init(). */
  useEventStore(events: EventStore) { this.events = events; }
  /** Keeps replay segment content in `objects` (S3); the database keeps their metadata. */
  useObjectStore(objects: ObjectStore) { this.objects = objects; }

  /** Encrypts project secrets (alert webhook signing secrets, GitHub tokens) before they are written to the database. */
  useSecretCodec(codec: SecretCodec) { this.codec = codec; this.projectCache.clear(); }

  /** Re-writes plaintext secrets left by older versions; returns how many projects changed. */
  async encryptStoredSecrets(): Promise<number> {
    if (!this.codec) return 0;
    let changed = 0;
    for (const row of await this.db.query<Record<string, unknown>>('SELECT id,settings_json FROM projects')) {
      const settings = JSON.parse(text(row.settings_json)) as Project['settings'];
      if (!settings.alertWebhook?.secret && !settings.agent?.github?.token) continue;
      await this.db.query('UPDATE projects SET settings_json=? WHERE id=?', [this.encodeSettings(settings), text(row.id)]);
      changed++;
    }
    this.projectCache.clear();
    return changed;
  }

  private encodeSettings(settings: Project['settings']): string {
    if (!this.codec) return JSON.stringify(settings);
    const stored: Record<string, unknown> = { ...settings };
    const hook = settings.alertWebhook as StoredWebhook | undefined;
    if (hook?.secret) {
      const { secret, secretEncrypted: _previous, ...rest } = hook;
      stored.alertWebhook = { ...rest, secretEncrypted: this.codec.encrypt(secret) };
    }
    const github = settings.agent?.github as StoredGitHub | undefined;
    if (github?.token) {
      const { token, tokenEncrypted: _previous, ...rest } = github;
      stored.agent = { ...settings.agent, github: { ...rest, tokenEncrypted: this.codec.encrypt(token) } };
    }
    return JSON.stringify(stored);
  }

  private projectFrom(row: Record<string, unknown>): Project {
    const project = projectFrom(row);
    if (!this.codec) return project;
    const hook = project.settings.alertWebhook as StoredWebhook | undefined;
    if (hook?.secretEncrypted) {
      // On a key mismatch the encrypted value stays in place, and alert delivery refuses to send unsigned webhooks.
      try { const { secretEncrypted, ...rest } = hook; project.settings.alertWebhook = { ...rest, secret: this.codec.decrypt(secretEncrypted) }; } catch { /* keep secretEncrypted */ }
    }
    const github = project.settings.agent?.github as StoredGitHub | undefined;
    if (github?.tokenEncrypted) {
      // On a key mismatch the token is missing, and GitHub jobs fail with a message asking for a new token.
      try { const { tokenEncrypted, ...rest } = github; project.settings.agent = { ...project.settings.agent, github: { ...rest, token: this.codec.decrypt(tokenEncrypted) } }; } catch { /* keep tokenEncrypted */ }
    }
    return project;
  }
  async init() {
    await this.db.init();
    await migrate(this.db);
    if (this.events) {
      await this.events.init();
      this.legacyEvents = (await this.db.query('SELECT id FROM events LIMIT 1')).length > 0;
    }
  }
  async close() { await this.events?.close(); await this.db.close(); }

  async createProject(name: string, settings: Project['settings'] = {}): Promise<Project> {
    const project: Project = { id: uuidV7(), name, public_key: randomUUID().replaceAll('-', ''), created_at: new Date().toISOString(), settings };
    for (let attempt = 1; ; attempt++) {
      try {
        // The numeric ID is the next free number. Two instances can pick the same one at once; the unique index makes one retry.
        const rows = await this.db.query<{ ingest_id: number }>('INSERT INTO projects (id,name,public_key,created_at,settings_json,ingest_id) VALUES (?,?,?,?,?,(SELECT COALESCE(MAX(ingest_id),0)+1 FROM projects)) RETURNING ingest_id',
          [project.id, name, project.public_key, project.created_at, this.encodeSettings(settings)]);
        project.ingest_id = Number(rows[0].ingest_id);
        break;
      } catch (error) {
        if (attempt >= 5 || !/unique|duplicate/i.test((error as Error).message)) throw error;
      }
    }
    this.projectCache.set(project.id, { value: project, expires: Date.now() + 5000 });
    return project;
  }

  async updateProject(id: string, input: { name?: string; settings?: Project['settings'] }): Promise<Project | null> {
    const current = await this.getProject(id);
    if (!current) return null;
    const name = input.name ?? current.name;
    const settings = input.settings ? { ...current.settings, ...input.settings } : current.settings;
    const updated = { ...current, name, settings };
    await this.db.query('UPDATE projects SET name=?,settings_json=? WHERE id=?', [name, this.encodeSettings(settings), id]);
    this.projectCache.set(id, { value: updated, expires: Date.now() + 5000 });
    return updated;
  }

  async getProject(id: string): Promise<Project | null> {
    const cached = this.projectCache.get(id);
    if (cached && cached.expires > Date.now()) return cached.value;
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM projects WHERE id=?', [id]);
    const value = rows[0] ? this.projectFrom(rows[0]) : null;
    this.cacheProject(id, value);
    return value;
  }

  /** Ingest endpoints accept the project ID or its numeric ID, which Sentry SDK DSNs use. */
  async getProjectForIngest(id: string): Promise<Project | null> {
    if (!/^\d{1,15}$/.test(id)) return this.getProject(id);
    const key = `ingest:${id}`;
    const cached = this.projectCache.get(key);
    // The entry under the project ID holds the current settings, because updateProject refreshes it.
    if (cached && cached.expires > Date.now()) return cached.value && this.getProject(cached.value.id);
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM projects WHERE ingest_id=?', [Number(id)]);
    const value = rows[0] ? this.projectFrom(rows[0]) : null;
    this.cacheProject(key, value);
    if (value) this.cacheProject(value.id, value);
    return value;
  }

  private cacheProject(key: string, value: Project | null) {
    this.projectCache.set(key, { value, expires: Date.now() + 5000 });
    if (this.projectCache.size > 1000) this.projectCache.delete(this.projectCache.keys().next().value!);
  }

  async getProjectByKey(publicKey: string): Promise<Project | null> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM projects WHERE public_key=?', [publicKey]);
    return rows[0] ? this.projectFrom(rows[0]) : null;
  }

  async listProjects(): Promise<Project[]> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM projects ORDER BY created_at DESC');
    return rows.map((row) => this.projectFrom(row));
  }

  ingest(projectId: string, event: TraceSpiderEvent): Promise<IngestResult> { return this.ingestBatch(projectId, [event]).then((results) => results[0]); }

  /** `minuteCounts` records arrivals per issue and minute, which frequency alert rules need. */
  /**
   * Stores a batch of events in one transaction with a fixed number of multi-row statements, however many issues the
   * batch touches. `minuteCounts` records arrivals per issue and minute, which frequency alert rules need.
   */
  async ingestBatch(projectId: string, events: TraceSpiderEvent[], options: { minuteCounts?: boolean } = {}): Promise<IngestResult[]> {
    if (!events.length) return [];
    const receivedAt = new Date().toISOString();
    // Postgres: lock issue rows when reading them, so the reopen decision sees the status that the update changes.
    const forUpdate = this.db.kind === 'postgres' ? ' FOR UPDATE' : '';
    const eventIds = [...new Set(events.map((event) => event.event_id))];
    // The event store is asked outside the transaction, so no database lock is held during the network round trip.
    const known = this.events ? await this.events.existing(projectId, eventIds) : undefined;
    const stored: EventRow[] = [];
    const results = await this.db.transaction(async () => {
      const results: IngestResult[] = new Array(events.length);
      stored.length = 0;
      const duplicates = new Map<string, string>();
      if (known) {
        // Events whose issue no longer exists, after the SQL database was restored from an older backup for example, count as new.
        const issueIds = [...new Set(known.values())];
        const live = new Set<string>();
        for (const chunk of chunks(issueIds, 500)) {
          for (const row of await this.db.query<{ id: string }>(`SELECT id FROM issues WHERE id IN (${marks(chunk.length)})`, chunk)) live.add(text(row.id));
        }
        for (const [id, issueId] of known) if (live.has(issueId)) duplicates.set(id, issueId);
      }
      if (this.legacyEvents || !this.events) {
        for (const chunk of chunks(eventIds, 500)) {
          const rows = await this.db.query<{ id: string; issue_id: string }>(`SELECT id,issue_id FROM events WHERE project_id=? AND id IN (${marks(chunk.length)})`, [projectId, ...chunk]);
          for (const row of rows) duplicates.set(row.id, row.issue_id);
        }
      }
      const groupMap = new Map<string, IngestGroup>();
      // An event ID sent twice in one batch (a beacon and a retry, for example) is stored once.
      const firstIndex = new Map<string, number>();
      const repeats: Array<{ index: number; first: number }> = [];
      events.forEach((event, index) => {
        const storedIssue = duplicates.get(event.event_id);
        if (storedIssue) { results[index] = { eventId: event.event_id, issueId: storedIssue, isNew: false, isRegression: false, receivedAt, stored: true }; return; }
        const first = firstIndex.get(event.event_id);
        if (first !== undefined) { repeats.push({ index, first }); return; }
        firstIndex.set(event.event_id, index);
        const fingerprint = fingerprintEvent(event);
        let group = groupMap.get(fingerprint);
        if (!group) {
          group = { fingerprint, items: [], latest: event, earliest: event, previous: null, issueId: '', isNew: false, newUsers: 0, reopenAt: -1, keep: [] };
          groupMap.set(fingerprint, group);
        }
        group.items.push({ event, index });
        if (event.timestamp >= group.latest.timestamp) group.latest = event;
        if (event.timestamp <= group.earliest.timestamp) group.earliest = event;
      });
      // A fixed order keeps concurrent Postgres transactions from locking the same rows in opposite orders.
      const groups = [...groupMap.values()].sort((a, b) => compare(a.fingerprint, b.fingerprint));

      const existing = new Map<string, Issue>();
      for (const chunk of chunks(groups, 500)) {
        const rows = await this.db.query<Record<string, unknown>>(`SELECT * FROM issues WHERE project_id=? AND fingerprint IN (${marks(chunk.length)}) ORDER BY fingerprint${forUpdate}`, [projectId, ...chunk.map((group) => group.fingerprint)]);
        for (const row of rows) existing.set(text(row.fingerprint), issueFrom(row));
      }
      await this.adoptLegacyIssues(projectId, groups, existing, forUpdate);
      for (const group of groups) {
        const previous = existing.get(group.fingerprint);
        if (previous) { group.previous = previous; group.issueId = previous.id; }
      }
      await this.createIssues(projectId, groups.filter((group) => !group.previous), forUpdate);

      const releases = new Map<string, { seen: string; commit: string | null }>();
      for (const group of groups) {
        for (const { event } of group.items) {
          if (!event.release) continue;
          const release = releases.get(event.release);
          const commit = typeof event.commit === 'string' && event.commit ? event.commit.slice(0, 64) : null;
          if (!release) releases.set(event.release, { seen: event.timestamp, commit });
          else {
            if (event.timestamp < release.seen) release.seen = event.timestamp;
            release.commit ??= commit;
          }
        }
      }
      const sortedReleases = [...releases].sort(([a], [b]) => compare(a, b));
      for (const chunk of chunks(sortedReleases, 300)) {
        await this.db.query(`INSERT INTO releases (project_id,name,first_seen,commit_sha) VALUES ${rowMarks(chunk.length, 4)} ON CONFLICT(project_id,name) DO NOTHING`, chunk.flatMap(([name, release]) => [projectId, name, release.seen, release.commit]));
      }
      // Releases first seen without a commit get one later. Known commits are cached so busy releases aren't updated per batch.
      for (const [name, release] of sortedReleases) {
        const key = `${projectId}\u0000${name}`;
        if (!release.commit || this.releaseCommits.has(key)) continue;
        await this.db.query('UPDATE releases SET commit_sha=? WHERE project_id=? AND name=? AND commit_sha IS NULL', [release.commit, projectId, name]);
        if (this.releaseCommits.size >= 10_000) this.releaseCommits.clear();
        this.releaseCommits.add(key);
      }

      const byIssue = new Map(groups.map((group) => [group.issueId, group]));
      const users: Array<[string, string]> = [];
      for (const group of groups) {
        const hashes = new Set<string>();
        for (const { event } of group.items) {
          const userKey = event.user?.id ?? event.user?.email ?? event.session_id;
          if (userKey) hashes.add(createHash('sha256').update(String(userKey)).digest('hex'));
        }
        for (const hash of hashes) users.push([group.issueId, hash]);
      }
      users.sort(([a, x], [b, y]) => compare(a, b) || compare(x, y));
      for (const chunk of chunks(users, 500)) {
        const inserted = await this.db.query<{ issue_id: string }>(`INSERT INTO issue_users (issue_id,user_hash) VALUES ${rowMarks(chunk.length, 2)} ON CONFLICT(issue_id,user_hash) DO NOTHING RETURNING issue_id`, chunk.flat());
        for (const row of inserted) byIssue.get(row.issue_id)!.newUsers++;
      }

      const firstSeen = await this.releaseFirstSeen(projectId, groups);
      const hourlyBefore = await this.hourlyCounts(projectId, groups.filter((group) => !group.isNew));
      const limit = this.eventsPerIssueHour;
      for (const group of groups) {
        const groupEvents = group.items.map(({ event }) => event);
        group.reopenAt = group.previous ? reopenPosition(group.previous, groupEvents, group.newUsers, receivedAt, firstSeen) : -1;
        group.keep = samplePositions(group.issueId, groupEvents, limit, hourlyBefore, group.isNew ? 0 : group.reopenAt);
      }

      const updated = new Map<string, Issue>();
      const returning = this.db.kind === 'postgres' ? 'issues.*' : '*';
      for (const chunk of chunks(groups, 150)) {
        const params = chunk.flatMap((group) => {
          const { previous, latest } = group;
          const latestStored = group.items.filter((_, position) => group.keep[position])
            .reduce<TraceSpiderEvent | undefined>((a, { event }) => !a || event.timestamp > a.timestamp ? event : a, undefined);
          // Late batches (offline clients, retries) are counted, but don't replace the title, release, or latest event with
          // older ones. The issue row is locked (Postgres) or the database is (SQLite), so `previous` is current.
          const isLatest = !previous || latest.timestamp >= previous.last_seen;
          const lastEventId = latestStored && (group.isNew || !previous || latestStored.timestamp >= previous.last_seen) ? latestStored.event_id : null;
          return [
            group.issueId, isLatest ? 1 : 0, issueTitle(latest), culprit(latest), latest.level, latest.environment, latest.release ?? null, lastEventId,
            group.earliest.timestamp, latest.timestamp, group.items.length, group.newUsers, group.reopenAt >= 0 ? 1 : 0,
          ];
        });
        const rows = await this.db.query<Record<string, unknown>>(`WITH batch(b_id,b_latest,b_title,b_culprit,b_level,b_environment,b_release,b_event,b_first,b_last,b_count,b_users,b_reopen) AS (
            VALUES ${chunk.map(() => '(?,CAST(? AS INTEGER),?,?,?,?,?,?,?,?,CAST(? AS INTEGER),CAST(? AS INTEGER),CAST(? AS INTEGER))').join(',')})
          UPDATE issues SET title=CASE WHEN b_latest=1 THEN b_title ELSE title END,culprit=CASE WHEN b_latest=1 THEN b_culprit ELSE culprit END,
            level=CASE WHEN b_latest=1 THEN b_level ELSE level END,environment=CASE WHEN b_latest=1 THEN b_environment ELSE environment END,
            last_release=CASE WHEN b_latest=1 THEN COALESCE(b_release,last_release) ELSE last_release END,last_event_id=COALESCE(b_event,last_event_id),
            first_seen=CASE WHEN b_first<first_seen THEN b_first ELSE first_seen END,last_seen=CASE WHEN b_last>last_seen THEN b_last ELSE last_seen END,
            event_count=event_count+b_count,affected_users=affected_users+b_users,status=CASE WHEN b_reopen=1 THEN 'unresolved' ELSE status END,
            ${CLEARED_FIELDS.map((field) => `${field}=CASE WHEN b_reopen=1 THEN NULL ELSE ${field} END`).join(',')}
          FROM batch WHERE issues.id=b_id RETURNING ${returning}`, params);
        for (const row of rows) updated.set(text(row.id), issueFrom(row));
      }

      const sessions = new Map<string, TraceSpiderEvent>();
      const hourly = new Map<string, { issueId: string; bucket: string; count: number }>();
      const tagCounts = new Map<string, TagCount>();
      for (const group of groups) {
        const issue = updated.get(group.issueId)!;
        let countBefore = issue.event_count - group.items.length;
        for (const [position, { event, index }] of group.items.entries()) {
          if (group.keep[position]) {
            stored.push({ id: event.event_id, project_id: projectId, issue_id: group.issueId, timestamp: event.timestamp, received_at: receivedAt, level: event.level, release: event.release ?? null, environment: event.environment, trace_id: event.trace_id ?? null, raw_json: JSON.stringify(event) });
          }
          if (event.level === 'fatal' && event.session_id && event.release && !sessions.has(event.session_id)) sessions.set(event.session_id, event);
          const bucket = event.timestamp.slice(0, 13);
          const key = `${group.issueId}\u0000${bucket}`;
          const entry = hourly.get(key);
          if (entry) entry.count++;
          else hourly.set(key, { issueId: group.issueId, bucket, count: 1 });
          results[index] = { eventId: event.event_id, issueId: group.issueId, isNew: group.isNew && position === 0, isRegression: position === group.reopenAt, issue, countBefore, receivedAt, stored: group.keep[position] };
          countBefore = issue.event_count;
        }
        collectTags(tagCounts, group.issueId, group.items.map(({ event }) => event));
      }
      if (!this.events) {
        for (const chunk of chunks(stored, 100)) {
          await this.db.query(`INSERT INTO events (id,project_id,issue_id,timestamp,received_at,level,release,environment,trace_id,raw_json) VALUES ${rowMarks(chunk.length, 10)}`,
            chunk.flatMap((row) => [row.id, row.project_id, row.issue_id, row.timestamp, row.received_at, row.level, row.release, row.environment, row.trace_id, row.raw_json]));
        }
      }
      for (const chunk of chunks([...sessions.values()].sort((a, b) => compare(a.session_id!, b.session_id!)), 300)) {
        await this.db.query(`INSERT INTO sessions (project_id,session_id,release,environment,started_at,status) VALUES ${chunk.map(() => "(?,?,?,?,?,'crashed')").join(',')} ON CONFLICT(project_id,session_id) DO UPDATE SET status='crashed'`,
          chunk.flatMap((event) => [projectId, event.session_id, event.release, event.environment, event.timestamp]));
      }
      for (const chunk of chunks([...hourly].sort(([a], [b]) => compare(a, b)).map(([, row]) => row), 300)) {
        await this.db.query(`INSERT INTO issue_hourly_stats (project_id,issue_id,hour_bucket,event_count) VALUES ${rowMarks(chunk.length, 4)} ON CONFLICT(project_id,issue_id,hour_bucket) DO UPDATE SET event_count=issue_hourly_stats.event_count+excluded.event_count`,
          chunk.flatMap((row) => [projectId, row.issueId, row.bucket, row.count]));
      }
      if (options.minuteCounts) {
        const minute = receivedAt.slice(0, 16);
        for (const chunk of chunks([...groups].sort((a, b) => compare(a.issueId, b.issueId)), 300)) {
          await this.db.query(`INSERT INTO issue_minute_stats (issue_id,minute_bucket,event_count) VALUES ${rowMarks(chunk.length, 3)} ON CONFLICT(issue_id,minute_bucket) DO UPDATE SET event_count=issue_minute_stats.event_count+excluded.event_count`,
            chunk.flatMap((group) => [group.issueId, minute, group.items.length]));
        }
      }
      await this.writeTags(projectId, tagCounts);
      for (const { index, first } of repeats) {
        results[index] = { eventId: events[index].event_id, issueId: results[first].issueId, isNew: false, isRegression: false, receivedAt, stored: true };
      }
      return results;
    });
    // Only committed batches reach the event store, so it never holds events of issues that were rolled back.
    if (this.events && stored.length) this.events.add(stored);
    return results;
  }

  /** Issues created before the current grouping algorithm keep receiving their events: move them to the new fingerprint. */
  private async adoptLegacyIssues(projectId: string, groups: IngestGroup[], existing: Map<string, Issue>, forUpdate: string): Promise<void> {
    const legacyOf = new Map<IngestGroup, string>();
    for (const group of groups) {
      if (existing.has(group.fingerprint)) continue;
      const legacy = legacyFingerprintEvent(group.items[0].event);
      if (legacy !== group.fingerprint && !existing.has(legacy)) legacyOf.set(group, legacy);
    }
    if (!legacyOf.size) return;
    const rows = new Map<string, Record<string, unknown>>();
    for (const chunk of chunks([...new Set(legacyOf.values())].sort(compare), 500)) {
      for (const row of await this.db.query<Record<string, unknown>>(`SELECT * FROM issues WHERE project_id=? AND fingerprint IN (${marks(chunk.length)}) ORDER BY fingerprint${forUpdate}`, [projectId, ...chunk])) {
        rows.set(text(row.fingerprint), row);
      }
    }
    // Groups are in fingerprint order; when two new fingerprints share a legacy one, the first takes the issue.
    for (const [group, legacy] of legacyOf) {
      const row = rows.get(legacy);
      if (!row) continue;
      rows.delete(legacy);
      const moved = await this.db.query<Record<string, unknown>>('UPDATE issues SET fingerprint=? WHERE id=? RETURNING *', [group.fingerprint, row.id]);
      existing.set(group.fingerprint, issueFrom(moved[0]));
    }
  }

  /** Inserts the issues of new fingerprints. An issue another instance created first is locked and used instead. */
  private async createIssues(projectId: string, groups: IngestGroup[], forUpdate: string): Promise<void> {
    for (const chunk of chunks(groups, 100)) {
      for (const group of chunk) group.issueId = uuidV7();
      const inserted = await this.db.query<{ id: string }>(`INSERT INTO issues (id,project_id,fingerprint,title,culprit,level,status,first_seen,last_seen,event_count,affected_users,last_event_id,first_release,last_release,environment) VALUES ${chunk.map(() => "(?,?,?,?,?,?,'unresolved',?,?,0,0,?,?,?,?)").join(',')} ON CONFLICT(project_id,fingerprint) DO NOTHING RETURNING id`,
        chunk.flatMap(({ issueId, fingerprint, latest, earliest }) => [
          issueId, projectId, fingerprint, issueTitle(latest), culprit(latest), latest.level, earliest.timestamp, latest.timestamp,
          latest.event_id, latest.release ?? null, latest.release ?? null, latest.environment,
        ]));
      const created = new Set(inserted.map((row) => row.id));
      const lost = chunk.filter((group) => !created.has(group.issueId));
      for (const group of chunk) group.isNew = created.has(group.issueId);
      if (!lost.length) continue;
      const rows = await this.db.query<Record<string, unknown>>(`SELECT * FROM issues WHERE project_id=? AND fingerprint IN (${marks(lost.length)}) ORDER BY fingerprint${forUpdate}`, [projectId, ...lost.map((group) => group.fingerprint)]);
      for (const row of rows) {
        const group = lost.find((item) => item.fingerprint === row.fingerprint)!;
        group.previous = issueFrom(row);
        group.issueId = group.previous.id;
      }
    }
  }

  /** First-seen times of the releases that decide whether resolved-in-release issues reopen. */
  private async releaseFirstSeen(projectId: string, groups: IngestGroup[]): Promise<Map<string, string>> {
    const names = new Set<string>();
    for (const group of groups) {
      const resolvedIn = group.previous?.status === 'resolved' ? group.previous.resolved_in : undefined;
      if (!resolvedIn) continue;
      names.add(resolvedIn.release);
      for (const { event } of group.items) if (event.release) names.add(event.release);
    }
    const firstSeen = new Map<string, string>();
    for (const chunk of chunks([...names], 500)) {
      const rows = await this.db.query<{ name: string; first_seen: string }>(`SELECT name,first_seen FROM releases WHERE project_id=? AND name IN (${marks(chunk.length)})`, [projectId, ...chunk]);
      for (const row of rows) firstSeen.set(row.name, row.first_seen);
    }
    return firstSeen;
  }

  /** Events already counted per issue and hour, keyed by issue ID and hour bucket, for sampling. */
  private async hourlyCounts(projectId: string, groups: IngestGroup[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (!(this.eventsPerIssueHour > 0) || !groups.length) return counts;
    const buckets = [...new Set(groups.flatMap((group) => group.items.map(({ event }) => event.timestamp.slice(0, 13))))];
    for (const chunk of chunks(groups, 300)) {
      const rows = await this.db.query<{ issue_id: string; hour_bucket: string; event_count: number }>(`SELECT issue_id,hour_bucket,event_count FROM issue_hourly_stats WHERE project_id=? AND issue_id IN (${marks(chunk.length)}) AND hour_bucket IN (${marks(buckets.length)})`,
        [projectId, ...chunk.map((group) => group.issueId), ...buckets]);
      for (const row of rows) counts.set(`${row.issue_id}\u0000${row.hour_bucket}`, Number(row.event_count));
    }
    return counts;
  }


  async getIssue(projectId: string, id: string): Promise<Issue | null> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM issues WHERE project_id=? AND id=?', [projectId, id]);
    return rows[0] ? issueFrom(rows[0]) : null;
  }

  updateIssueStatus(projectId: string, id: string, status: Issue['status']): Promise<Issue | null> {
    return this.updateIssue(projectId, id, { status });
  }

  /**
   * Changes the status and assignee. A status change replaces the release resolution and ignore conditions with
   * the given ones, or clears them.
   */
  async updateIssue(projectId: string, id: string, change: IssueChange): Promise<Issue | null> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (change.status) {
      sets.push('status=?', 'resolved_mode=?', 'resolved_release=?', 'ignore_until=?', 'ignore_event_count=?', 'ignore_affected_users=?');
      const resolved = change.status === 'resolved' ? change.resolvedIn : undefined;
      const ignored = change.status === 'ignored' ? change.ignoreUntil : undefined;
      params.push(change.status, resolved?.mode ?? null, resolved?.release ?? null, ignored?.time ?? null, ignored?.event_count ?? null, ignored?.affected_users ?? null);
    }
    // Assigning an account clears the team, and the other way around.
    if (change.assigneeId !== undefined || change.assigneeTeamId !== undefined) { sets.push('assignee_id=?', 'assignee_team_id=?'); params.push(change.assigneeId ?? null, change.assigneeTeamId ?? null); }
    if (!sets.length) return this.getIssue(projectId, id);
    const rows = await this.db.query<Record<string, unknown>>(`UPDATE issues SET ${sets.join(',')} WHERE project_id=? AND id=? RETURNING *`, [...params, projectId, id]);
    return rows[0] ? issueFrom(rows[0]) : null;
  }

  /**
   * Position of the event that reopens a resolved or ignored issue, or -1. Plain resolutions reopen on any event;
   * release resolutions only on events from that release or newer (or newer than it, for "next release"), ordered
   * by when each release was first seen; events without a release always reopen. Ignored issues reopen when an
   * ignore condition is reached.
   */


  /** Lists issues matching the filters; `filters.query` uses the search syntax of parseIssueQuery. Throws SearchError for invalid searches. */
  async listIssues(projectId: string, filters: IssueFilters = {}, viewer: { userId?: string } = {}): Promise<Issue[]> {
    const parsed = parseIssueQuery(filters.query ?? '');
    const where = ['project_id=?'];
    const params: unknown[] = [projectId];
    const status = parsed.status ?? filters.status;
    if (status && status !== 'all') { where.push('status=?'); params.push(status); }
    if (filters.release) { where.push('last_release=?'); params.push(filters.release); }
    if (filters.environment) { where.push('environment=?'); params.push(filters.environment); }
    for (const text of parsed.text) {
      where.push(`(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(culprit) LIKE ? ESCAPE '\\')`);
      const pattern = `%${likePattern(text.toLowerCase())}%`;
      params.push(pattern, pattern);
    }
    for (const condition of parsed.conditions) {
      if (condition.kind === 'column') { where.push(`${condition.negate ? 'NOT ' : ''}COALESCE(${condition.column},'')=?`); params.push(condition.value); }
      else if (condition.kind === 'number') { where.push(`${condition.column}${condition.op}?`); params.push(condition.value); }
      else if (condition.kind === 'time') { where.push(`${condition.column}${condition.op}?`); params.push(condition.value); }
      else if (condition.kind === 'assignee') {
        const not = condition.negate ? 'NOT ' : '';
        if (condition.value === 'none') where.push(`${not}(assignee_id IS NULL AND assignee_team_id IS NULL)`);
        else if (condition.value === 'any') where.push(`${not}(assignee_id IS NOT NULL OR assignee_team_id IS NOT NULL)`);
        else if (condition.value === 'me') { where.push(viewer.userId ? `${not}COALESCE(assignee_id,'')=?` : '1=0'); if (viewer.userId) params.push(viewer.userId); }
        else if (condition.value === 'my_teams') {
          where.push(viewer.userId ? `${not}COALESCE(assignee_team_id,'') IN (SELECT team_id FROM team_members WHERE user_id=?)` : '1=0');
          if (viewer.userId) params.push(viewer.userId);
        }
        else if (condition.value.startsWith('#')) { where.push(`${not}COALESCE(assignee_team_id,'') IN (SELECT id FROM teams WHERE slug=?)`); params.push(condition.value.slice(1).toLowerCase()); }
        else { where.push(`${not}COALESCE(assignee_id,'') IN (SELECT id FROM users WHERE email=?)`); params.push(condition.value.toLowerCase()); }
      }
      else {
        const wildcard = condition.value.includes('*');
        where.push(`${condition.negate ? 'NOT ' : ''}EXISTS (SELECT 1 FROM issue_tags t WHERE t.issue_id=issues.id AND t.tag_key=? AND t.tag_value ${wildcard ? `LIKE ? ESCAPE '\\'` : '=?'})`);
        params.push(condition.key, wildcard ? likePattern(condition.value) : condition.value);
      }
    }
    const order = ISSUE_ORDER[filters.sort ?? 'last_seen'] ?? ISSUE_ORDER.last_seen;
    params.push(Math.max(1, Math.min(filters.limit || 50, 200)), Math.max(0, filters.offset || 0));
    const rows = await this.db.query<Record<string, unknown>>(`SELECT * FROM issues WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`, params);
    return rows.map(issueFrom);
  }

  /** Tag value counts of one issue: the most common values of each key, with each key's total. */
  async issueTags(projectId: string, issueId: string, valuesPerKey = 10): Promise<IssueTag[]> {
    const rows = await this.db.query<{ tag_key: string; tag_value: string; times_seen: number; first_seen: string; last_seen: string }>('SELECT tag_key,tag_value,times_seen,first_seen,last_seen FROM issue_tags WHERE project_id=? AND issue_id=? ORDER BY tag_key,times_seen DESC,tag_value', [projectId, issueId]);
    const tags = new Map<string, IssueTag>();
    for (const row of rows) {
      const tag = tags.get(row.tag_key) ?? { key: row.tag_key, total: 0, distinct: 0, values: [] };
      tag.total += Number(row.times_seen);
      tag.distinct++;
      if (tag.values.length < valuesPerKey) tag.values.push({ value: row.tag_value, count: Number(row.times_seen), first_seen: row.first_seen, last_seen: row.last_seen });
      tags.set(row.tag_key, tag);
    }
    return [...tags.values()].sort((a, b) => (TAG_ORDER.get(a.key) ?? 99) - (TAG_ORDER.get(b.key) ?? 99) || a.key.localeCompare(b.key));
  }

  /** Events per hour of one issue since `since` (an ISO time). */
  async issueSeries(projectId: string, issueId: string, since: string): Promise<Array<{ bucket: string; count: number }>> {
    const rows = await this.db.query<{ bucket: string; count: number }>('SELECT hour_bucket bucket,event_count count FROM issue_hourly_stats WHERE project_id=? AND issue_id=? AND hour_bucket>=? ORDER BY hour_bucket', [projectId, issueId, since.slice(0, 13)]);
    return rows.map((row) => ({ bucket: row.bucket, count: Number(row.count) }));
  }

  /** Adds one batch's tag values to the issues' counts in a few multi-row upserts. */
  private async writeTags(projectId: string, counts: Map<string, TagCount>): Promise<void> {
    const rows = [...counts.values()].sort((a, b) => a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0);
    for (let start = 0; start < rows.length; start += 200) {
      const chunk = rows.slice(start, start + 200);
      await this.db.query(`INSERT INTO issue_tags (project_id,issue_id,tag_key,tag_value,times_seen,first_seen,last_seen) VALUES ${chunk.map(() => '(?,?,?,?,?,?,?)').join(',')}
        ON CONFLICT(issue_id,tag_key,tag_value) DO UPDATE SET times_seen=issue_tags.times_seen+excluded.times_seen,
        first_seen=CASE WHEN excluded.first_seen<issue_tags.first_seen THEN excluded.first_seen ELSE issue_tags.first_seen END,
        last_seen=CASE WHEN excluded.last_seen>issue_tags.last_seen THEN excluded.last_seen ELSE issue_tags.last_seen END`,
      chunk.flatMap((row) => [projectId, row.issueId, row.key, row.value, row.count, row.first, row.last]));
    }
  }

  /** Stored events of an issue, newest first; `before` (an ISO time) pages back. */
  async listEvents(projectId: string, issueId: string, limit = 20, before?: string): Promise<StoredEvent[]> {
    limit = Math.max(1, Math.min(limit, 128));
    before = before ? new Date(before).toISOString() : undefined;
    if (!this.events) return this.listSqlEvents(projectId, issueId, limit, before);
    const [recent, legacy] = await Promise.all([this.events.list(projectId, issueId, limit, before), this.legacyEvents ? this.listSqlEvents(projectId, issueId, limit, before) : []]);
    return legacy.length ? newestEvents([...recent, ...legacy], limit) : recent;
  }

  private async listSqlEvents(projectId: string, issueId: string, limit: number, before?: string): Promise<StoredEvent[]> {
    const rows = before
      ? await this.db.query<Record<string, unknown>>('SELECT * FROM events WHERE project_id=? AND issue_id=? AND timestamp<? ORDER BY timestamp DESC LIMIT ?', [projectId, issueId, before, limit])
      : await this.db.query<Record<string, unknown>>('SELECT * FROM events WHERE project_id=? AND issue_id=? ORDER BY timestamp DESC LIMIT ?', [projectId, issueId, limit]);
    return rows.map(eventFrom);
  }

  async getEvent(projectId: string, issueId: string, eventId: string): Promise<StoredEvent | null> {
    if (this.events) {
      const event = await this.events.get(projectId, issueId, eventId);
      if (event || !this.legacyEvents) return event;
    }
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM events WHERE project_id=? AND issue_id=? AND id=?', [projectId, issueId, eventId]);
    return rows[0] ? eventFrom(rows[0]) : null;
  }

  async getTraceEvents(projectId: string, traceId: string, excludeId?: string): Promise<StoredEvent[]> {
    if (this.events) {
      const events = await this.events.trace(projectId, traceId, excludeId ?? '', 10);
      if (!this.legacyEvents) return events;
      const legacy = await this.getSqlTraceEvents(projectId, traceId, excludeId);
      const seen = new Set(events.map((event) => event.event_id));
      return [...events, ...legacy.filter((event) => !seen.has(event.event_id))].sort((a, b) => compare(a.timestamp, b.timestamp)).slice(0, 10);
    }
    return this.getSqlTraceEvents(projectId, traceId, excludeId);
  }

  private async getSqlTraceEvents(projectId: string, traceId: string, excludeId?: string): Promise<StoredEvent[]> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM events WHERE project_id=? AND trace_id=? AND id!=? ORDER BY timestamp LIMIT 10', [projectId, traceId, excludeId ?? '']);
    return rows.map(eventFrom);
  }

  async recordSession(projectId: string, input: { session_id: string; release: string; environment: string; started_at: string }): Promise<void> {
    await this.db.query(`INSERT INTO sessions (project_id,session_id,release,environment,started_at,status) VALUES (?,?,?,?,?, 'ok') ON CONFLICT(project_id,session_id) DO NOTHING`, [projectId, input.session_id, input.release, input.environment, input.started_at]);
  }
  /** Records Sentry SDK sessions. A crashed update marks the session crashed; later updates never undo that. */
  async recordSessions(projectId: string, sessions: Array<{ session_id: string; release: string; environment: string; started_at: string; status: 'ok' | 'crashed' }>): Promise<void> {
    const unique = new Map<string, (typeof sessions)[number]>();
    for (const session of sessions) {
      const seen = unique.get(session.session_id);
      if (!seen || session.status === 'crashed') unique.set(session.session_id, seen ? { ...seen, status: 'crashed' } : session);
    }
    const rows = [...unique.values()].sort((a, b) => compare(a.session_id, b.session_id));
    for (const chunk of chunks(rows, 300)) {
      await this.db.query(`INSERT INTO sessions (project_id,session_id,release,environment,started_at,status) VALUES ${rowMarks(chunk.length, 6)}
        ON CONFLICT(project_id,session_id) DO UPDATE SET status=CASE WHEN excluded.status='crashed' THEN 'crashed' ELSE sessions.status END`,
      chunk.flatMap((session) => [projectId, session.session_id, session.release, session.environment, session.started_at, session.status]));
    }
  }

  /**
   * Stores one segment of a session replay. Segments that were already stored are ignored, so uploads can be
   * retried. Returns `full` when the replay would exceed `REPLAY_LIMITS`.
   */
  async putReplaySegment(projectId: string, replayId: string, segment: number, events: ReplayEvent[]): Promise<'stored' | 'duplicate' | 'full'> {
    const json = JSON.stringify(events);
    const compressed = gzipSync(json);
    // With an object store, the row's content stays empty and the segment goes to the object store once the row exists.
    const content = this.objects ? '' : compressed.toString('base64');
    const bytes = Buffer.byteLength(json);
    let start = Infinity; let end = -Infinity; let url: string | null = null;
    for (const event of events) {
      start = Math.min(start, event.t); end = Math.max(end, event.t);
      if (!url && event.k === 'full') url = event.url;
    }
    const now = new Date().toISOString();
    const startedAt = new Date(Number.isFinite(start) ? start : Date.now()).toISOString();
    const endedAt = new Date(Number.isFinite(end) ? end : Date.now()).toISOString();
    let result: 'stored' | 'duplicate' | 'full';
    try {
      result = await this.db.transaction(async () => {
        await this.db.query('INSERT INTO replays (project_id,id,started_at,ended_at,updated_at,url,segments,bytes) VALUES (?,?,?,?,?,?,0,0) ON CONFLICT(project_id,id) DO NOTHING',
          [projectId, replayId, startedAt, endedAt, now, url]);
        const inserted = await this.db.query('INSERT INTO replay_segments (project_id,replay_id,segment,created_at,bytes,content) VALUES (?,?,?,?,?,?) ON CONFLICT(project_id,replay_id,segment) DO NOTHING RETURNING segment',
          [projectId, replayId, segment, now, bytes, content]);
        if (!inserted.length) return 'duplicate' as const;
        const updated = await this.db.query(`UPDATE replays SET segments=segments+1,bytes=bytes+?,started_at=CASE WHEN ?<started_at THEN ? ELSE started_at END,
          ended_at=CASE WHEN ?>ended_at THEN ? ELSE ended_at END,updated_at=?,url=COALESCE(url,?)
          WHERE project_id=? AND id=? AND segments<? AND bytes+?<=? RETURNING segments`,
        [bytes, startedAt, startedAt, endedAt, endedAt, now, url, projectId, replayId, REPLAY_LIMITS.segments, bytes, REPLAY_LIMITS.bytes]);
        if (!updated.length) throw new ReplayFullError();
        return 'stored' as const;
      });
    } catch (error) {
      if (error instanceof ReplayFullError) return 'full';
      throw error;
    }
    if (result === 'stored' && this.objects) {
      try {
        await this.objects.put(replaySegmentKey(projectId, replayId, segment), compressed, 'application/gzip');
      } catch (error) {
        // Undo the row so the client's retry stores the segment again.
        await this.db.transaction(async () => {
          const removed = await this.db.query('DELETE FROM replay_segments WHERE project_id=? AND replay_id=? AND segment=? RETURNING bytes', [projectId, replayId, segment]);
          if (removed.length) await this.db.query('UPDATE replays SET segments=segments-1,bytes=bytes-? WHERE project_id=? AND id=?', [bytes, projectId, replayId]);
        });
        throw error;
      }
    }
    return result;
  }

  async getReplay(projectId: string, replayId: string): Promise<{ replay: ReplayInfo; events: ReplayEvent[] } | null> {
    const [rows, segments] = await Promise.all([
      this.db.query<Record<string, unknown>>('SELECT id,started_at,ended_at,url,segments,bytes FROM replays WHERE project_id=? AND id=?', [projectId, replayId]),
      this.db.query<{ segment: number; content: string }>('SELECT segment,content FROM replay_segments WHERE project_id=? AND replay_id=? ORDER BY segment', [projectId, replayId]),
    ]);
    const row = rows[0];
    if (!row) return null;
    const bodies: Array<Buffer | null> = segments.map((item) => item.content ? Buffer.from(item.content, 'base64') : null);
    const objects = this.objects;
    if (objects) {
      const missing = segments.flatMap((item, index) => item.content ? [] : [index]);
      for (let start = 0; start < missing.length; start += 8) {
        await Promise.all(missing.slice(start, start + 8).map(async (index) => { bodies[index] = await objects.get(replaySegmentKey(projectId, replayId, Number(segments[index].segment))); }));
      }
    }
    // A segment whose object is missing (its upload is still in progress, or was lost) is skipped.
    const events = bodies.flatMap((body) => body ? JSON.parse(gunzipSync(body).toString('utf8')) as ReplayEvent[] : []);
    events.sort((a, b) => a.t - b.t);
    return {
      replay: { id: text(row.id), started_at: text(row.started_at), ended_at: text(row.ended_at), url: row.url == null ? null : text(row.url), segments: Number(row.segments), bytes: Number(row.bytes) },
      events,
    };
  }

  /** The user's actions in the replay of an event, for the AI reproduction log. */
  async getReplayContext(projectId: string, event: StoredEvent): Promise<AiReplayContext | undefined> {
    const replayId = event.contexts?.replay?.replay_id;
    if (typeof replayId !== 'string' || !/^[\da-f]{32}$/.test(replayId)) return undefined;
    const replay = await this.getReplay(projectId, replayId);
    if (!replay) return undefined;
    return { replay_id: replayId, actions: summarizeReplay(replay.events, Date.parse(event.timestamp)) };
  }

  async stats(projectId: string): Promise<{ events: number; issues: number; unresolved: number; affectedUsers: number; crashFreeSessions: number | null; series: Array<{ bucket: string; count: number }> }> {
    const [totals, series, sessions] = await Promise.all([
      this.db.query<{ count: number; unresolved: number; users: number; events: number }>(`SELECT COUNT(*) count,COALESCE(SUM(CASE WHEN status='unresolved' THEN 1 ELSE 0 END),0) unresolved,COALESCE(SUM(affected_users),0) users,COALESCE(SUM(event_count),0) events FROM issues WHERE project_id=?`, [projectId]),
      this.db.query<{ bucket: string; count: number }>(`SELECT hour_bucket bucket,SUM(event_count) count FROM issue_hourly_stats WHERE project_id=? AND hour_bucket>=? GROUP BY hour_bucket ORDER BY hour_bucket`, [projectId, new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 13)]),
      this.db.query<{ total: number; crashed: number }>(`SELECT COUNT(*) total,COALESCE(SUM(CASE WHEN status='crashed' THEN 1 ELSE 0 END),0) crashed FROM sessions WHERE project_id=? AND started_at>=?`, [projectId, new Date(Date.now() - 7 * 86400_000).toISOString()]),
    ]);
    return {
      events: Number(totals[0]?.events ?? 0), issues: Number(totals[0]?.count ?? 0), unresolved: Number(totals[0]?.unresolved ?? 0), affectedUsers: Number(totals[0]?.users ?? 0),
      crashFreeSessions: Number(sessions[0]?.total ?? 0) ? Math.round((1 - Number(sessions[0]?.crashed ?? 0) / Number(sessions[0].total)) * 10000) / 100 : null,
      series: series.map((row) => ({ bucket: row.bucket, count: Number(row.count) })),
    };
  }

  async putArtifact(projectId: string, release: string, name: string, content: string): Promise<void> {
    await this.db.query(`INSERT INTO artifacts (project_id,release,name,content,created_at) VALUES (?,?,?,?,?) ON CONFLICT(project_id,release,name) DO UPDATE SET content=excluded.content,created_at=excluded.created_at`, [projectId, release, name, content, new Date().toISOString()]);
  }

  async getArtifact(projectId: string, release: string, name: string): Promise<string | null> {
    const rows = await this.db.query<{ content: string }>('SELECT content FROM artifacts WHERE project_id=? AND release=? AND name=?', [projectId, release, name]);
    return rows[0]?.content ?? null;
  }

  /**
   * Queues a fix job, or returns the issue's job that is still queued or running, or whose pull request is still open.
   * A merged fix for an issue that came back, or a closed pull request, allows a new attempt.
   */
  async createAgentRun(project: Project, issue: Issue, eventId: string, trigger: AgentRun['trigger']): Promise<AgentRun> {
    const active = await this.db.query<Record<string, unknown>>(`SELECT * FROM agent_runs WHERE issue_id=? AND (status IN ('queued','running')
      OR (status='succeeded' AND pr_url IS NOT NULL AND (pr_state IS NULL OR pr_state='open'))) ORDER BY created_at DESC LIMIT 1`, [issue.id]);
    if (active[0]) return agentFrom(active[0]);
    const runner = project.settings.agent?.runner === 'github' ? 'github' : 'local';
    const run: AgentRun = { id: uuidV7(), project_id: project.id, issue_id: issue.id, event_id: eventId, status: 'queued', trigger, runner, created_at: new Date().toISOString() };
    await this.db.query('INSERT INTO agent_runs (id,project_id,issue_id,event_id,status,trigger,runner,created_at) VALUES (?,?,?,?,?,?,?,?)', [run.id, project.id, issue.id, eventId, run.status, trigger, runner, run.created_at]);
    return run;
  }

  /** Claims the oldest queued job for a runner. Instances that share Postgres never claim the same job. */
  async claimAgentRun(runner: NonNullable<AgentRun['runner']> = 'local'): Promise<AgentRun | null> {
    return this.db.transaction(async () => {
      if (this.db.kind === 'postgres') {
        const rows = await this.db.query<Record<string, unknown>>(`UPDATE agent_runs SET status='running',started_at=? WHERE id=(SELECT id FROM agent_runs WHERE runner=? AND status='queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`, [new Date().toISOString(), runner]);
        return rows[0] ? agentFrom(rows[0]) : null;
      }
      const rows = await this.db.query<Record<string, unknown>>(`SELECT * FROM agent_runs WHERE runner=? AND status='queued' ORDER BY created_at LIMIT 1`, [runner]);
      if (!rows[0]) return null;
      const updated = await this.db.query(`UPDATE agent_runs SET status='running',started_at=? WHERE id=? AND status='queued' RETURNING *`, [new Date().toISOString(), text(rows[0].id)]);
      return updated[0] ? agentFrom(updated[0]) : null;
    });
  }

  async finishAgentRun(id: string, result: AgentRunResult): Promise<void> {
    await this.db.query('UPDATE agent_runs SET status=?,finished_at=?,branch=?,pr_url=?,pr_state=?,error=?,output=?,analysis=?,external_url=COALESCE(?,external_url),callback_token_hash=NULL WHERE id=?',
      [result.status, new Date().toISOString(), result.branch ?? null, result.pr_url ?? null, result.pr_url ? 'open' : null, result.error ?? null, result.output ?? null, result.analysis ?? null, result.external_url ?? null, id]);
  }

  /** Gives a running job the hash of the token its CI workflow uses. */
  async setAgentRunToken(id: string, tokenHash: string): Promise<void> {
    await this.db.query(`UPDATE agent_runs SET callback_token_hash=? WHERE id=? AND status='running'`, [tokenHash, id]);
  }

  /** The running job that the token belongs to. */
  async agentRunForToken(id: string, tokenHash: string): Promise<AgentRun | null> {
    const rows = await this.db.query<Record<string, unknown>>(`SELECT * FROM agent_runs WHERE id=? AND callback_token_hash=? AND status='running'`, [id, tokenHash]);
    return rows[0] ? agentFrom(rows[0]) : null;
  }

  async setAgentRunLink(id: string, tokenHash: string, externalUrl: string): Promise<void> {
    await this.db.query(`UPDATE agent_runs SET external_url=? WHERE id=? AND callback_token_hash=? AND status='running'`, [externalUrl, id, tokenHash]);
  }

  /** Records a CI workflow's result. The token stops working, so a result is recorded once. */
  async completeAgentRunWithToken(id: string, tokenHash: string, result: AgentRunResult): Promise<AgentRun | null> {
    const rows = await this.db.query<Record<string, unknown>>(`UPDATE agent_runs SET status=?,finished_at=?,branch=?,pr_url=?,pr_state=?,error=?,output=?,analysis=?,external_url=COALESCE(?,external_url),callback_token_hash=NULL
      WHERE id=? AND callback_token_hash=? AND status='running' RETURNING *`,
    [result.status, new Date().toISOString(), result.branch ?? null, result.pr_url ?? null, result.pr_url ? 'open' : null, result.error ?? null, result.output ?? null, result.analysis ?? null, result.external_url ?? null, id, tokenHash]);
    return rows[0] ? agentFrom(rows[0]) : null;
  }

  /** Claims fix pull requests that are open or unknown and weren't checked since `before`. */
  async claimPullRequestChecks(before: string, limit = 20): Promise<AgentRun[]> {
    const lock = this.db.kind === 'postgres' ? ' FOR UPDATE SKIP LOCKED' : '';
    return this.db.transaction(async () => {
      const rows = await this.db.query<Record<string, unknown>>(`UPDATE agent_runs SET pr_checked_at=? WHERE id IN (SELECT id FROM agent_runs WHERE status='succeeded' AND pr_url IS NOT NULL
        AND (pr_state IS NULL OR pr_state='open') AND (pr_checked_at IS NULL OR pr_checked_at<?) ORDER BY pr_checked_at LIMIT ?${lock}) RETURNING *`, [new Date().toISOString(), before, limit]);
      return rows.map(agentFrom);
    });
  }

  async setPullRequestState(id: string, state: NonNullable<AgentRun['pr_state']>, mergedAt?: string): Promise<void> {
    await this.db.query('UPDATE agent_runs SET pr_state=?,pr_merged_at=? WHERE id=?', [state, mergedAt ?? null, id]);
  }

  /** Evidence for the AI reproduction log beyond the events: the replay, where the issue started, and earlier fixes. */
  async aiContextExtras(projectId: string, issue: Issue, event: StoredEvent): Promise<AiContextExtras> {
    const [replay, introduced, runs] = await Promise.all([this.getReplayContext(projectId, event), this.introducedContext(projectId, issue), this.listAgentRuns(projectId, issue.id)]);
    const attempts: AiFixAttempt[] = runs.filter((run) => run.status === 'succeeded' || run.status === 'failed').map((run) => ({
      created_at: run.created_at, status: run.status, pr_url: run.pr_url, pr_state: run.pr_state, pr_merged_at: run.pr_merged_at, analysis: run.analysis, error: run.error,
    }));
    return { ...(replay ? { replay } : {}), ...(introduced ? { introduced } : {}), ...(attempts.length ? { attempts } : {}) };
  }

  private async introducedContext(projectId: string, issue: Issue): Promise<AiIntroducedContext | undefined> {
    if (!issue.first_release) return undefined;
    const [first] = await this.db.query<{ first_seen: string; commit_sha: string | null }>('SELECT first_seen,commit_sha FROM releases WHERE project_id=? AND name=?', [projectId, issue.first_release]);
    if (!first) return { release: issue.first_release };
    const [previous] = await this.db.query<{ name: string; commit_sha: string | null }>('SELECT name,commit_sha FROM releases WHERE project_id=? AND first_seen<? ORDER BY first_seen DESC LIMIT 1', [projectId, text(first.first_seen)]);
    return {
      release: issue.first_release, ...(first.commit_sha ? { commit: text(first.commit_sha) } : {}),
      ...(previous ? { previous_release: text(previous.name), ...(previous.commit_sha ? { previous_commit: text(previous.commit_sha) } : {}) } : {}),
    };
  }

  async listAgentRuns(projectId: string, issueId?: string): Promise<AgentRun[]> {
    const rows = issueId
      ? await this.db.query<Record<string, unknown>>('SELECT * FROM agent_runs WHERE project_id=? AND issue_id=? ORDER BY created_at DESC LIMIT 50', [projectId, issueId])
      : await this.db.query<Record<string, unknown>>('SELECT * FROM agent_runs WHERE project_id=? ORDER BY created_at DESC LIMIT 50', [projectId]);
    return rows.map(agentFrom);
  }

  async countRecentAutoAgentRuns(projectId: string, since: string): Promise<number> {
    const rows = await this.db.query<{ count: number }>(`SELECT COUNT(*) count FROM agent_runs WHERE project_id=? AND trigger='auto' AND created_at>=?`, [projectId, since]);
    return Number(rows[0]?.count ?? 0);
  }

  /** Fails jobs of one runner that started before `before` and never finished. */
  async recoverStaleAgentRuns(before: string, runner: NonNullable<AgentRun['runner']> = 'local'): Promise<void> {
    const error = runner === 'github' ? 'The GitHub Actions workflow did not report a result in time.' : 'Worker stopped or timed out before completion.';
    await this.db.query(`UPDATE agent_runs SET status='failed',finished_at=?,error=?,callback_token_hash=NULL WHERE runner=? AND status='running' AND started_at<?`, [new Date().toISOString(), error, runner, before]);
  }

  async listAlertRules(projectId: string): Promise<AlertRule[]> {
    const cached = this.ruleCache.get(projectId);
    if (cached && cached.expires > Date.now()) return cached.value;
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM alert_rules WHERE project_id=? ORDER BY created_at', [projectId]);
    const value = rows.map((row) => this.ruleFrom(row));
    if (this.ruleCache.size >= 1000) this.ruleCache.delete(this.ruleCache.keys().next().value!);
    this.ruleCache.set(projectId, { value, expires: Date.now() + 5000 });
    return value;
  }

  async getAlertRule(projectId: string, id: string): Promise<AlertRule | null> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM alert_rules WHERE project_id=? AND id=?', [projectId, id]);
    return rows[0] ? this.ruleFrom(rows[0]) : null;
  }

  async saveAlertRule(projectId: string, input: { id?: string; name: string; enabled: boolean; config: AlertRuleConfig; channels: AlertChannel[] }): Promise<AlertRule> {
    const now = new Date().toISOString();
    const channels = this.codec ? this.codec.encrypt(JSON.stringify(input.channels)) : JSON.stringify(input.channels);
    let rows: Record<string, unknown>[];
    if (input.id) {
      rows = await this.db.query('UPDATE alert_rules SET name=?,enabled=?,config_json=?,channels_json=?,updated_at=? WHERE project_id=? AND id=? RETURNING *', [input.name, input.enabled ? 1 : 0, JSON.stringify(input.config), channels, now, projectId, input.id]);
    } else {
      rows = await this.db.query('INSERT INTO alert_rules (id,project_id,name,enabled,config_json,channels_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?) RETURNING *', [uuidV7(), projectId, input.name, input.enabled ? 1 : 0, JSON.stringify(input.config), channels, now, now]);
    }
    this.ruleCache.delete(projectId);
    return this.ruleFrom(rows[0]);
  }

  async deleteAlertRule(projectId: string, id: string): Promise<boolean> {
    const rows = await this.db.query('DELETE FROM alert_rules WHERE project_id=? AND id=? RETURNING id', [projectId, id]);
    this.ruleCache.delete(projectId);
    return rows.length > 0;
  }

  private ruleFrom(row: Record<string, unknown>): AlertRule {
    const raw = text(row.channels_json);
    let channels: AlertChannel[] = [];
    // A rule whose channels cannot be decrypted (wrong TRACESPIDER_SECRET_KEY) keeps no channels and sends nothing.
    try { channels = JSON.parse(raw.startsWith('[') ? raw : this.codec ? this.codec.decrypt(raw) : '[]'); } catch { channels = []; }
    return {
      id: text(row.id), project_id: text(row.project_id), name: text(row.name), enabled: Number(row.enabled) === 1 || row.enabled === true,
      config: JSON.parse(text(row.config_json)), channels, created_at: text(row.created_at), updated_at: text(row.updated_at),
    };
  }

  /**
   * Claims an alert cooldown for all instances sharing the database. Returns true when no unexpired claim existed,
   * which means this caller should send the alert.
   */
  async claimAlert(key: string, cooldownMs: number): Promise<boolean> {
    const now = new Date();
    const rows = await this.db.query('INSERT INTO alert_state (alert_key,until) VALUES (?,?) ON CONFLICT(alert_key) DO UPDATE SET until=excluded.until WHERE alert_state.until<=? RETURNING alert_key', [key.slice(0, 300), new Date(now.getTime() + cooldownMs).toISOString(), now.toISOString()]);
    return rows.length > 0;
  }

  /** Events an issue received since `since` (an ISO time), counted per minute of arrival. */
  async recentEventCount(issueId: string, since: string): Promise<number> {
    const rows = await this.db.query<{ n: number }>('SELECT COALESCE(SUM(event_count),0) n FROM issue_minute_stats WHERE issue_id=? AND minute_bucket>=?', [issueId, since.slice(0, 16)]);
    return Number(rows[0]?.n ?? 0);
  }



  /**
   * Deletes raw events and sessions older than `eventsBefore`, and hourly counts older than `statsBefore`. User
   * fingerprints of issues last seen before `statsBefore` go too; a user who hits such an issue again counts as new.
   * Works in small batches so ingest keeps running, and never overlaps with a prune that is still in progress.
   */
  prune(eventsBefore: string, statsBefore: string = eventsBefore): Promise<PruneResult> {
    this.pruning ??= this.pruneAll(eventsBefore, statsBefore).finally(() => { this.pruning = undefined; });
    return this.pruning;
  }

  private async pruneAll(eventsBefore: string, statsBefore: string): Promise<PruneResult> {
    const result: PruneResult = { events: 0, sessions: 0, hourlyStats: 0, issueUsers: 0, issueTags: 0, replays: 0 };
    // Minute counts only serve frequency rules (up to 24 hours) and cooldowns only matter until they expire.
    await this.deleteInBatches('DELETE FROM issue_minute_stats WHERE (issue_id,minute_bucket) IN (SELECT issue_id,minute_bucket FROM issue_minute_stats WHERE minute_bucket<? LIMIT 2000) RETURNING issue_id', [new Date(Date.now() - 25 * 3600_000).toISOString().slice(0, 16)]);
    await this.deleteInBatches('DELETE FROM alert_state WHERE alert_key IN (SELECT alert_key FROM alert_state WHERE until<? LIMIT 2000) RETURNING alert_key', [new Date().toISOString()]);
    result.events = await this.deleteInBatches('DELETE FROM events WHERE id IN (SELECT id FROM events WHERE timestamp<? ORDER BY timestamp LIMIT 2000) RETURNING id', [eventsBefore]);
    // An unreachable event or object store doesn't stop the rest of the cleanup; the error is reported at the end.
    let failure: unknown;
    if (this.events) {
      try {
        result.events += await this.events.prune(eventsBefore);
        if (this.legacyEvents) this.legacyEvents = (await this.db.query('SELECT id FROM events LIMIT 1')).length > 0;
      } catch (error) { failure ??= error; }
    }
    // Replays follow event retention. Segments go first, in small batches, so no single statement deletes much data.
    // Objects are deleted before their rows: a failure leaves rows that the next run retries, never unreferenced objects.
    let objectsDeleted = true;
    if (this.objects) {
      try {
        for (;;) {
          const rows = await this.db.query<{ project_id: string; replay_id: string; segment: number }>("SELECT project_id,replay_id,segment FROM replay_segments WHERE created_at<? AND content='' LIMIT 1000", [eventsBefore]);
          if (!rows.length) break;
          await this.objects.delete(rows.map((row) => replaySegmentKey(text(row.project_id), text(row.replay_id), Number(row.segment))));
          await this.db.query(`DELETE FROM replay_segments WHERE (project_id,replay_id,segment) IN (VALUES ${rows.map(() => '(?,?,CAST(? AS INTEGER))').join(',')})`, rows.flatMap((row) => [row.project_id, row.replay_id, Number(row.segment)]));
          if (rows.length < 1000) break;
        }
      } catch (error) { failure ??= error; objectsDeleted = false; }
    }
    if (objectsDeleted) {
      await this.deleteInBatches('DELETE FROM replay_segments WHERE (project_id,replay_id,segment) IN (SELECT project_id,replay_id,segment FROM replay_segments WHERE created_at<? LIMIT 2000) RETURNING segment', [eventsBefore]);
      result.replays = await this.deleteInBatches('DELETE FROM replays WHERE (project_id,id) IN (SELECT project_id,id FROM replays WHERE updated_at<? LIMIT 2000) RETURNING id', [eventsBefore]);
    }
    for (const { id } of await this.db.query<{ id: string }>('SELECT id FROM projects')) {
      result.sessions += await this.deleteInBatches('DELETE FROM sessions WHERE project_id=? AND session_id IN (SELECT session_id FROM sessions WHERE project_id=? AND started_at<? LIMIT 2000) RETURNING session_id', [id, id, eventsBefore]);
      result.hourlyStats += await this.deleteInBatches('DELETE FROM issue_hourly_stats WHERE project_id=? AND (issue_id,hour_bucket) IN (SELECT issue_id,hour_bucket FROM issue_hourly_stats WHERE project_id=? AND hour_bucket<? LIMIT 2000) RETURNING hour_bucket', [id, id, statsBefore.slice(0, 13)]);
      result.issueTags += await this.deleteInBatches('DELETE FROM issue_tags WHERE (issue_id,tag_key,tag_value) IN (SELECT issue_id,tag_key,tag_value FROM issue_tags WHERE project_id=? AND last_seen<? LIMIT 2000) RETURNING tag_key', [id, statsBefore]);
      result.issueUsers += await this.deleteInBatches('DELETE FROM issue_users WHERE (issue_id,user_hash) IN (SELECT issue_id,user_hash FROM issue_users WHERE issue_id IN (SELECT id FROM issues WHERE project_id=? AND last_seen<?) LIMIT 2000) RETURNING user_hash', [id, statsBefore]);
    }
    if (failure) throw new Error(`Retention cleanup finished without some raw events or replay recordings: ${failure instanceof Error ? failure.message : String(failure)}`);
    return result;
  }

  private async deleteInBatches(sql: string, params: unknown[]): Promise<number> {
    let total = 0;
    for (;;) {
      const rows = await this.db.query(sql, params);
      total += rows.length;
      if (rows.length < 2000) return total;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

export interface IssueChange {
  status?: Issue['status'];
  /** Only applies with `status: 'resolved'`. */
  resolvedIn?: Issue['resolved_in'];
  /** Only applies with `status: 'ignored'`; absolute thresholds. */
  ignoreUntil?: Issue['ignore_until'];
  /** null unassigns. */
  assigneeId?: string | null;
  /** Assigns a team instead of an account; null unassigns. */
  assigneeTeamId?: string | null;
}
/** Resets release resolutions and ignore conditions when an issue reopens. */
const CLEARED_FIELDS = ['resolved_mode', 'resolved_release', 'ignore_until', 'ignore_event_count', 'ignore_affected_users'];
const CLEARED_STATE = CLEARED_FIELDS.map((field) => `${field}=NULL`).join(',');

/** The events of one batch that share a fingerprint, and what ingest learns about their issue. */
interface IngestGroup {
  fingerprint: string;
  items: Array<{ event: TraceSpiderEvent; index: number }>;
  latest: TraceSpiderEvent;
  earliest: TraceSpiderEvent;
  previous: Issue | null;
  issueId: string;
  isNew: boolean;
  newUsers: number;
  /** The position of the event that reopens the issue, or -1. */
  reopenAt: number;
  /** Which events are stored in full. */
  keep: boolean[];
}

/**
 * The position of the first event that reopens a resolved or ignored issue, or -1. `firstSeen` holds the first-seen
 * times of the resolved-in release and of the events' releases.
 */
function reopenPosition(issue: Issue, events: TraceSpiderEvent[], newUsers: number, now: string, firstSeen: Map<string, string>): number {
  if (issue.status === 'ignored') {
    const until = issue.ignore_until;
    if (!until) return -1;
    const positions: number[] = [];
    if (until.time && now >= until.time) positions.push(0);
    if (until.affected_users !== undefined && issue.affected_users + newUsers >= until.affected_users) positions.push(0);
    if (until.event_count !== undefined && issue.event_count + events.length >= until.event_count) positions.push(Math.max(0, until.event_count - issue.event_count - 1));
    return positions.length ? Math.min(...positions) : -1;
  }
  if (issue.status !== 'resolved') return -1;
  if (!issue.resolved_in) return 0;
  const { mode, release } = issue.resolved_in;
  const base = firstSeen.get(release);
  return events.findIndex((event) => {
    if (!event.release) return true;
    const seen = firstSeen.get(event.release);
    if (mode === 'release') return event.release === release || (base !== undefined && seen !== undefined && seen >= base);
    return event.release !== release && (base === undefined || (seen !== undefined && seen >= base));
  });
}

/**
 * Decides which events of one issue are stored in full (see Store.eventsPerIssueHour). `counted` holds the events
 * already counted per issue and hour. The event at `forced` (one that creates or reopens the issue) always is.
 */
function samplePositions(issueId: string, events: TraceSpiderEvent[], limit: number, counted: Map<string, number>, forced: number): boolean[] {
  if (!(limit > 0)) return events.map(() => true);
  const seen = new Map<string, number>();
  return events.map((event, position) => {
    const bucket = event.timestamp.slice(0, 13);
    const k = (seen.get(bucket) ?? counted.get(`${issueId}\u0000${bucket}`) ?? 0) + 1;
    seen.set(bucket, k);
    return position === forced || k <= limit || Math.random() < limit / k;
  });
}

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < items.length; start += size) result.push(items.slice(start, start + size));
  return result;
}
function marks(count: number): string { return Array.from({ length: count }, () => '?').join(','); }
function rowMarks(rows: number, columns: number): string {
  const row = `(${marks(columns)})`;
  return Array.from({ length: rows }, () => row).join(',');
}
function compare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

interface TagCount { issueId: string; key: string; value: string; count: number; first: string; last: string; sortKey: string }

function collectTags(counts: Map<string, TagCount>, issueId: string, events: TraceSpiderEvent[]): void {
  for (const event of events) {
    for (const [key, value] of eventTags(event)) {
      const sortKey = `${issueId}\u0000${key}\u0000${value}`;
      const entry = counts.get(sortKey);
      if (!entry) { counts.set(sortKey, { issueId, key, value, count: 1, first: event.timestamp, last: event.timestamp, sortKey }); continue; }
      entry.count++;
      if (event.timestamp < entry.first) entry.first = event.timestamp;
      if (event.timestamp > entry.last) entry.last = event.timestamp;
    }
  }
}

export type AgentRunResult = Pick<AgentRun, 'status' | 'branch' | 'pr_url' | 'error' | 'output' | 'analysis' | 'external_url'>;
export interface PruneResult { events: number; sessions: number; hourlyStats: number; issueUsers: number; issueTags: number; replays: number }
export interface ReplayInfo { id: string; started_at: string; ended_at: string; url: string | null; segments: number; bytes: number }
/** Per replay: at most this many segments and uncompressed bytes. A 5-minute recording uploads about 60 segments. */
export const REPLAY_LIMITS = { segments: 100, bytes: 30 * 1024 * 1024 };
class ReplayFullError extends Error {}
export interface IssueTag { key: string; total: number; distinct: number; values: Array<{ value: string; count: number; first_seen: string; last_seen: string }> }

const ISSUE_ORDER: Record<string, string> = {
  last_seen: 'last_seen DESC,id DESC', first_seen: 'first_seen DESC,id DESC', events: 'event_count DESC,id DESC', users: 'affected_users DESC,id DESC',
};
/** Facets are listed in this order, then custom tags alphabetically. */
const TAG_ORDER = new Map(['browser', 'browser.name', 'os', 'os.name', 'device', 'url', 'transaction', 'release', 'environment', 'level', 'handled', 'mechanism', 'runtime', 'server_name'].map((key, index) => [key, index]));

function projectFrom(row: Record<string, unknown>): Project {
  const project: Project = { id: text(row.id), name: text(row.name), public_key: text(row.public_key), created_at: text(row.created_at), settings: JSON.parse(text(row.settings_json)) };
  if (row.ingest_id != null) project.ingest_id = Number(row.ingest_id);
  return project;
}
function issueFrom(row: Record<string, unknown>): Issue {
  const issue: Issue = {
    id: text(row.id), project_id: text(row.project_id), fingerprint: text(row.fingerprint), title: text(row.title), culprit: text(row.culprit),
    level: row.level as Issue['level'], status: row.status as Issue['status'], first_seen: text(row.first_seen), last_seen: text(row.last_seen),
    event_count: Number(row.event_count), affected_users: Number(row.affected_users), last_event_id: text(row.last_event_id),
    first_release: optional(row.first_release), last_release: optional(row.last_release), environment: optional(row.environment),
    assignee_id: optional(row.assignee_id), assignee_team_id: optional(row.assignee_team_id),
  };
  if (row.resolved_mode != null && row.resolved_release != null) issue.resolved_in = { mode: row.resolved_mode as 'release' | 'next_release', release: text(row.resolved_release) };
  if (row.ignore_until != null || row.ignore_event_count != null || row.ignore_affected_users != null) {
    issue.ignore_until = {};
    if (row.ignore_until != null) issue.ignore_until.time = text(row.ignore_until);
    if (row.ignore_event_count != null) issue.ignore_until.event_count = Number(row.ignore_event_count);
    if (row.ignore_affected_users != null) issue.ignore_until.affected_users = Number(row.ignore_affected_users);
  }
  return issue;
}
function eventFrom(row: Record<string, unknown>): StoredEvent {
  return { ...JSON.parse(text(row.raw_json)), project_id: text(row.project_id), issue_id: text(row.issue_id), received_at: text(row.received_at) };
}
function agentFrom(row: Record<string, unknown>): AgentRun {
  return {
    id: text(row.id), project_id: text(row.project_id), issue_id: text(row.issue_id), event_id: text(row.event_id), status: row.status as AgentRun['status'],
    trigger: row.trigger as AgentRun['trigger'], created_at: text(row.created_at), started_at: optional(row.started_at), finished_at: optional(row.finished_at),
    branch: optional(row.branch), pr_url: optional(row.pr_url), error: optional(row.error), output: optional(row.output),
    runner: row.runner === 'github' ? 'github' : 'local', analysis: optional(row.analysis), external_url: optional(row.external_url),
    pr_state: optional(row.pr_state) as AgentRun['pr_state'], pr_merged_at: optional(row.pr_merged_at),
  };
}
function text(value: unknown): string { return String(value); }
function replaySegmentKey(projectId: string, replayId: string, segment: number): string { return `replays/${projectId}/${replayId}/${segment}.json.gz`; }
function newestEvents(events: StoredEvent[], limit: number): StoredEvent[] {
  const seen = new Set<string>();
  return events.filter((event) => !seen.has(event.event_id) && Boolean(seen.add(event.event_id))).sort((a, b) => compare(b.timestamp, a.timestamp)).slice(0, limit);
}
function optional(value: unknown): string | undefined { return value == null ? undefined : String(value); }
