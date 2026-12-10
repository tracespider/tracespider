import { createHash, randomUUID } from 'node:crypto';
import { culprit, fingerprintEvent, issueTitle, legacyFingerprintEvent, uuidV7, type AgentRun, type Issue, type IssueFilters, type Project, type StoredEvent, type TraceSpiderEvent } from '@tracespider/core';
import { migrate } from './migrations.js';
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

interface ProjectCacheEntry { value: Project | null; expires: number }
export interface SecretCodec { encrypt(value: string): string; decrypt(value: string): string }
type StoredWebhook = NonNullable<Project['settings']['alertWebhook']> & { secretEncrypted?: string };

export class Store {
  private projectCache = new Map<string, ProjectCacheEntry>();
  private codec?: SecretCodec;
  private pruning?: Promise<PruneResult>;
  /**
   * Events of one issue stored in full per hour before sampling starts; 0 stores every event. Beyond the limit,
   * the k-th event of the hour is stored with probability limit/k, so storage grows with the logarithm of the volume
   * while recent samples keep arriving. Every event is still counted.
   */
  eventsPerIssueHour = 100;
  constructor(readonly db: DbAdapter) {}

  /** Encrypts project secrets (alert webhook signing secrets) before they are written to the database. */
  useSecretCodec(codec: SecretCodec) { this.codec = codec; this.projectCache.clear(); }

  /** Re-writes plaintext webhook secrets left by older versions; returns how many projects changed. */
  async encryptStoredSecrets(): Promise<number> {
    if (!this.codec) return 0;
    let changed = 0;
    for (const row of await this.db.query<Record<string, unknown>>('SELECT id,settings_json FROM projects')) {
      const settings = JSON.parse(text(row.settings_json)) as Project['settings'];
      if (!settings.alertWebhook?.secret) continue;
      await this.db.query('UPDATE projects SET settings_json=? WHERE id=?', [this.encodeSettings(settings), text(row.id)]);
      changed++;
    }
    this.projectCache.clear();
    return changed;
  }

  private encodeSettings(settings: Project['settings']): string {
    const hook = settings.alertWebhook as StoredWebhook | undefined;
    if (!this.codec || !hook?.secret) return JSON.stringify(settings);
    const { secret, secretEncrypted: _previous, ...rest } = hook;
    return JSON.stringify({ ...settings, alertWebhook: { ...rest, secretEncrypted: this.codec.encrypt(secret) } });
  }

  private projectFrom(row: Record<string, unknown>): Project {
    const project = projectFrom(row);
    const hook = project.settings.alertWebhook as StoredWebhook | undefined;
    if (hook?.secretEncrypted && this.codec) {
      // On a key mismatch the encrypted value stays in place, and alert delivery refuses to send unsigned webhooks.
      try { const { secretEncrypted, ...rest } = hook; project.settings.alertWebhook = { ...rest, secret: this.codec.decrypt(secretEncrypted) }; } catch { /* keep secretEncrypted */ }
    }
    return project;
  }
  async init() { await this.db.init(); await migrate(this.db); }
  close() { return this.db.close(); }

  async createProject(name: string, settings: Project['settings'] = {}): Promise<Project> {
    const project: Project = { id: uuidV7(), name, public_key: randomUUID().replaceAll('-', ''), created_at: new Date().toISOString(), settings };
    await this.db.query('INSERT INTO projects (id,name,public_key,created_at,settings_json) VALUES (?,?,?,?,?)', [project.id, name, project.public_key, project.created_at, this.encodeSettings(settings)]);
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
    this.projectCache.set(id, { value, expires: Date.now() + 5000 });
    if (this.projectCache.size > 1000) this.projectCache.delete(this.projectCache.keys().next().value!);
    return value;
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

  async ingestBatch(projectId: string, events: TraceSpiderEvent[]): Promise<IngestResult[]> {
    if (!events.length) return [];
    const receivedAt = new Date().toISOString();
    return this.db.transaction(async () => {
      const results: IngestResult[] = new Array(events.length);
      const ids = events.map((event) => event.event_id);
      const duplicates = await this.db.query<{ id: string; issue_id: string }>(`SELECT id,issue_id FROM events WHERE project_id=? AND id IN (${ids.map(() => '?').join(',')})`, [projectId, ...ids]);
      const duplicateMap = new Map(duplicates.map((row) => [row.id, row.issue_id]));
      const groups = new Map<string, Array<{ event: TraceSpiderEvent; index: number }>>();
      events.forEach((event, index) => {
        const duplicateIssue = duplicateMap.get(event.event_id);
        if (duplicateIssue) { results[index] = { eventId: event.event_id, issueId: duplicateIssue, isNew: false, isRegression: false, receivedAt, stored: true }; return; }
        const fingerprint = fingerprintEvent(event);
        const group = groups.get(fingerprint) ?? [];
        group.push({ event, index });
        groups.set(fingerprint, group);
      });

      const tagCounts = new Map<string, TagCount>();
      // A fixed order keeps concurrent Postgres transactions from locking the same issues in opposite orders.
      for (const [fingerprint, group] of [...groups].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
        let existing = await this.db.query<Record<string, unknown>>('SELECT * FROM issues WHERE project_id=? AND fingerprint=?', [projectId, fingerprint]);
        if (!existing[0]) {
          // Issues created before the current grouping algorithm keep receiving their events: move them to the new fingerprint.
          const legacy = legacyFingerprintEvent(group[0].event);
          if (legacy !== fingerprint) existing = await this.db.query<Record<string, unknown>>('UPDATE issues SET fingerprint=? WHERE project_id=? AND fingerprint=? RETURNING *', [fingerprint, projectId, legacy]);
        }
        let previous = existing[0] ? issueFrom(existing[0]) : null;
        let issueId = previous?.id ?? uuidV7();
        let isNew = !previous;
        let isRegression = previous?.status === 'resolved';
        const latest = group.reduce((a, b) => a.event.timestamp > b.event.timestamp ? a : b).event;
        const earliest = group.reduce((a, b) => a.event.timestamp < b.event.timestamp ? a : b).event;
        if (!previous) {
          const inserted = await this.db.query<{ id: string }>(`INSERT INTO issues (id,project_id,fingerprint,title,culprit,level,status,first_seen,last_seen,event_count,affected_users,last_event_id,first_release,last_release,environment) VALUES (?,?,?,?,?,?, 'unresolved',?,?,0,0,?,?,?,?) ON CONFLICT(project_id,fingerprint) DO NOTHING RETURNING id`, [
            issueId, projectId, fingerprint, issueTitle(latest), culprit(latest), latest.level, earliest.timestamp, latest.timestamp,
            latest.event_id, latest.release ?? null, latest.release ?? null, latest.environment,
          ]);
          if (!inserted[0]) {
            const concurrent = await this.db.query<Record<string, unknown>>('SELECT * FROM issues WHERE project_id=? AND fingerprint=?', [projectId, fingerprint]);
            previous = issueFrom(concurrent[0]);
            issueId = previous.id;
            isNew = false;
            isRegression = previous.status === 'resolved';
          }
        }
        for (const release of new Set(group.map(({ event }) => event.release).filter(Boolean))) {
          await this.db.query('INSERT INTO releases (project_id,name,first_seen) VALUES (?,?,?) ON CONFLICT(project_id,name) DO NOTHING', [projectId, release, earliest.timestamp]);
        }
        const userHashes = new Set<string>();
        for (const { event } of group) {
          const userKey = event.user?.id ?? event.user?.email ?? event.session_id;
          if (userKey) userHashes.add(createHash('sha256').update(String(userKey)).digest('hex'));
        }
        let newUsers = 0;
        for (const userHash of userHashes) {
          const inserted = await this.db.query<{ issue_id: string }>('INSERT INTO issue_users (issue_id,user_hash) VALUES (?,?) ON CONFLICT(issue_id,user_hash) DO NOTHING RETURNING issue_id', [issueId, userHash]);
          if (inserted.length) newUsers++;
        }
        const keep = await this.sampleEvents(projectId, issueId, group.map(({ event }) => event), isNew || isRegression);
        const latestStored = group.filter((_, position) => keep[position]).reduce<TraceSpiderEvent | undefined>((a, { event }) => !a || event.timestamp > a.timestamp ? event : a, undefined);
        const updatedRows = await this.db.query<Record<string, unknown>>(`UPDATE issues SET title=?,culprit=?,level=?,first_seen=CASE WHEN ?<first_seen THEN ? ELSE first_seen END,last_seen=CASE WHEN ?>last_seen THEN ? ELSE last_seen END,event_count=event_count+?,affected_users=affected_users+?,last_event_id=COALESCE(?,last_event_id),last_release=COALESCE(?,last_release),environment=?,status=CASE WHEN status='resolved' THEN 'unresolved' ELSE status END WHERE id=? RETURNING *`, [
          issueTitle(latest), culprit(latest), latest.level, earliest.timestamp, earliest.timestamp, latest.timestamp, latest.timestamp,
          group.length, newUsers, latestStored?.event_id ?? null, latest.release ?? null, latest.environment, issueId,
        ]);
        const issue = issueFrom(updatedRows[0]);
        let countBefore = issue.event_count - group.length;
        const hourly = new Map<string, number>();
        for (const [position, { event, index }] of group.entries()) {
          if (keep[position]) {
            await this.db.query('INSERT INTO events (id,project_id,issue_id,timestamp,received_at,level,release,environment,trace_id,raw_json) VALUES (?,?,?,?,?,?,?,?,?,?)', [
              event.event_id, projectId, issueId, event.timestamp, receivedAt, event.level, event.release ?? null, event.environment, event.trace_id ?? null, JSON.stringify(event),
            ]);
          }
          if (event.level === 'fatal' && event.session_id && event.release) {
            await this.db.query(`INSERT INTO sessions (project_id,session_id,release,environment,started_at,status) VALUES (?,?,?,?,?, 'crashed') ON CONFLICT(project_id,session_id) DO UPDATE SET status='crashed'`, [projectId, event.session_id, event.release, event.environment, event.timestamp]);
          }
          const bucket = event.timestamp.slice(0, 13);
          hourly.set(bucket, (hourly.get(bucket) ?? 0) + 1);
          results[index] = { eventId: event.event_id, issueId, isNew, isRegression, issue, countBefore, receivedAt, stored: keep[position] };
          isNew = false;
          isRegression = false;
          countBefore = issue.event_count;
        }
        for (const [bucket, count] of hourly) {
          await this.db.query(`INSERT INTO issue_hourly_stats (project_id,issue_id,hour_bucket,event_count) VALUES (?,?,?,?) ON CONFLICT(project_id,issue_id,hour_bucket) DO UPDATE SET event_count=issue_hourly_stats.event_count+excluded.event_count`, [projectId, issueId, bucket, count]);
        }
        collectTags(tagCounts, issueId, group.map(({ event }) => event));
      }
      await this.writeTags(projectId, tagCounts);
      return results;
    });
  }

  async getIssue(projectId: string, id: string): Promise<Issue | null> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM issues WHERE project_id=? AND id=?', [projectId, id]);
    return rows[0] ? issueFrom(rows[0]) : null;
  }

  async updateIssueStatus(projectId: string, id: string, status: Issue['status']): Promise<Issue | null> {
    await this.db.query('UPDATE issues SET status=? WHERE project_id=? AND id=?', [status, projectId, id]);
    return this.getIssue(projectId, id);
  }

  /** Lists issues matching the filters; `filters.query` uses the search syntax of parseIssueQuery. Throws SearchError for invalid searches. */
  async listIssues(projectId: string, filters: IssueFilters = {}): Promise<Issue[]> {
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

  async listEvents(projectId: string, issueId: string, limit = 20): Promise<StoredEvent[]> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM events WHERE project_id=? AND issue_id=? ORDER BY timestamp DESC LIMIT ?', [projectId, issueId, Math.min(limit, 128)]);
    return rows.map(eventFrom);
  }

  async getEvent(projectId: string, issueId: string, eventId: string): Promise<StoredEvent | null> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM events WHERE project_id=? AND issue_id=? AND id=?', [projectId, issueId, eventId]);
    return rows[0] ? eventFrom(rows[0]) : null;
  }

  async getTraceEvents(projectId: string, traceId: string, excludeId?: string): Promise<StoredEvent[]> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM events WHERE project_id=? AND trace_id=? AND id!=? ORDER BY timestamp LIMIT 10', [projectId, traceId, excludeId ?? '']);
    return rows.map(eventFrom);
  }

  async recordSession(projectId: string, input: { session_id: string; release: string; environment: string; started_at: string }): Promise<void> {
    await this.db.query(`INSERT INTO sessions (project_id,session_id,release,environment,started_at,status) VALUES (?,?,?,?,?, 'ok') ON CONFLICT(project_id,session_id) DO NOTHING`, [projectId, input.session_id, input.release, input.environment, input.started_at]);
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

  async createAgentRun(project: Project, issue: Issue, eventId: string, trigger: AgentRun['trigger']): Promise<AgentRun> {
    const active = await this.db.query<Record<string, unknown>>(`SELECT * FROM agent_runs WHERE issue_id=? AND (status IN ('queued','running') OR (status='succeeded' AND pr_url IS NOT NULL)) ORDER BY created_at DESC LIMIT 1`, [issue.id]);
    if (active[0]) return agentFrom(active[0]);
    const run: AgentRun = { id: uuidV7(), project_id: project.id, issue_id: issue.id, event_id: eventId, status: 'queued', trigger, created_at: new Date().toISOString() };
    await this.db.query('INSERT INTO agent_runs (id,project_id,issue_id,event_id,status,trigger,created_at) VALUES (?,?,?,?,?,?,?)', [run.id, project.id, issue.id, eventId, run.status, trigger, run.created_at]);
    return run;
  }

  async claimAgentRun(): Promise<AgentRun | null> {
    return this.db.transaction(async () => {
      if (this.db.kind === 'postgres') {
        const rows = await this.db.query<Record<string, unknown>>(`UPDATE agent_runs SET status='running',started_at=? WHERE id=(SELECT id FROM agent_runs WHERE status='queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`, [new Date().toISOString()]);
        return rows[0] ? agentFrom(rows[0]) : null;
      }
      const rows = await this.db.query<Record<string, unknown>>(`SELECT * FROM agent_runs WHERE status='queued' ORDER BY created_at LIMIT 1`);
      if (!rows[0]) return null;
      const updated = await this.db.query(`UPDATE agent_runs SET status='running',started_at=? WHERE id=? AND status='queued' RETURNING *`, [new Date().toISOString(), text(rows[0].id)]);
      return updated[0] ? agentFrom(updated[0]) : null;
    });
  }

  async finishAgentRun(id: string, result: Pick<AgentRun, 'status' | 'branch' | 'pr_url' | 'error' | 'output'>): Promise<void> {
    await this.db.query('UPDATE agent_runs SET status=?,finished_at=?,branch=?,pr_url=?,error=?,output=? WHERE id=?', [result.status, new Date().toISOString(), result.branch ?? null, result.pr_url ?? null, result.error ?? null, result.output ?? null, id]);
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

  async recoverStaleAgentRuns(before: string): Promise<void> {
    await this.db.query(`UPDATE agent_runs SET status='failed',finished_at=?,error='Worker stopped or timed out before completion.' WHERE status='running' AND started_at<?`, [new Date().toISOString(), before]);
  }

  /** Decides which events of one issue batch are stored in full. The first event of a new or regressed issue always is. */
  private async sampleEvents(projectId: string, issueId: string, events: TraceSpiderEvent[], keepFirst: boolean): Promise<boolean[]> {
    const limit = this.eventsPerIssueHour;
    if (!(limit > 0)) return events.map(() => true);
    const buckets = [...new Set(events.map((event) => event.timestamp.slice(0, 13)))];
    const seen = new Map<string, number>();
    const rows = await this.db.query<{ hour_bucket: string; event_count: number }>(`SELECT hour_bucket,event_count FROM issue_hourly_stats WHERE project_id=? AND issue_id=? AND hour_bucket IN (${buckets.map(() => '?').join(',')})`, [projectId, issueId, ...buckets]);
    for (const row of rows) seen.set(row.hour_bucket, Number(row.event_count));
    return events.map((event, position) => {
      const bucket = event.timestamp.slice(0, 13);
      const k = (seen.get(bucket) ?? 0) + 1;
      seen.set(bucket, k);
      return (keepFirst && position === 0) || k <= limit || Math.random() < limit / k;
    });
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
    const result: PruneResult = { events: 0, sessions: 0, hourlyStats: 0, issueUsers: 0, issueTags: 0 };
    result.events = await this.deleteInBatches('DELETE FROM events WHERE id IN (SELECT id FROM events WHERE timestamp<? ORDER BY timestamp LIMIT 2000) RETURNING id', [eventsBefore]);
    for (const { id } of await this.db.query<{ id: string }>('SELECT id FROM projects')) {
      result.sessions += await this.deleteInBatches('DELETE FROM sessions WHERE project_id=? AND session_id IN (SELECT session_id FROM sessions WHERE project_id=? AND started_at<? LIMIT 2000) RETURNING session_id', [id, id, eventsBefore]);
      result.hourlyStats += await this.deleteInBatches('DELETE FROM issue_hourly_stats WHERE project_id=? AND (issue_id,hour_bucket) IN (SELECT issue_id,hour_bucket FROM issue_hourly_stats WHERE project_id=? AND hour_bucket<? LIMIT 2000) RETURNING hour_bucket', [id, id, statsBefore.slice(0, 13)]);
      result.issueTags += await this.deleteInBatches('DELETE FROM issue_tags WHERE (issue_id,tag_key,tag_value) IN (SELECT issue_id,tag_key,tag_value FROM issue_tags WHERE project_id=? AND last_seen<? LIMIT 2000) RETURNING tag_key', [id, statsBefore]);
      result.issueUsers += await this.deleteInBatches('DELETE FROM issue_users WHERE (issue_id,user_hash) IN (SELECT issue_id,user_hash FROM issue_users WHERE issue_id IN (SELECT id FROM issues WHERE project_id=? AND last_seen<?) LIMIT 2000) RETURNING user_hash', [id, statsBefore]);
    }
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

export interface PruneResult { events: number; sessions: number; hourlyStats: number; issueUsers: number; issueTags: number }
export interface IssueTag { key: string; total: number; distinct: number; values: Array<{ value: string; count: number; first_seen: string; last_seen: string }> }

const ISSUE_ORDER: Record<string, string> = {
  last_seen: 'last_seen DESC,id DESC', first_seen: 'first_seen DESC,id DESC', events: 'event_count DESC,id DESC', users: 'affected_users DESC,id DESC',
};
/** Facets are listed in this order, then custom tags alphabetically. */
const TAG_ORDER = new Map(['browser', 'browser.name', 'os', 'os.name', 'device', 'url', 'transaction', 'release', 'environment', 'level', 'handled', 'mechanism', 'runtime', 'server_name'].map((key, index) => [key, index]));

function projectFrom(row: Record<string, unknown>): Project {
  return { id: text(row.id), name: text(row.name), public_key: text(row.public_key), created_at: text(row.created_at), settings: JSON.parse(text(row.settings_json)) };
}
function issueFrom(row: Record<string, unknown>): Issue {
  return {
    id: text(row.id), project_id: text(row.project_id), fingerprint: text(row.fingerprint), title: text(row.title), culprit: text(row.culprit),
    level: row.level as Issue['level'], status: row.status as Issue['status'], first_seen: text(row.first_seen), last_seen: text(row.last_seen),
    event_count: Number(row.event_count), affected_users: Number(row.affected_users), last_event_id: text(row.last_event_id),
    first_release: optional(row.first_release), last_release: optional(row.last_release), environment: optional(row.environment),
  };
}
function eventFrom(row: Record<string, unknown>): StoredEvent {
  return { ...JSON.parse(text(row.raw_json)), project_id: text(row.project_id), issue_id: text(row.issue_id), received_at: text(row.received_at) };
}
function agentFrom(row: Record<string, unknown>): AgentRun {
  return {
    id: text(row.id), project_id: text(row.project_id), issue_id: text(row.issue_id), event_id: text(row.event_id), status: row.status as AgentRun['status'],
    trigger: row.trigger as AgentRun['trigger'], created_at: text(row.created_at), started_at: optional(row.started_at), finished_at: optional(row.finished_at),
    branch: optional(row.branch), pr_url: optional(row.pr_url), error: optional(row.error), output: optional(row.output),
  };
}
function text(value: unknown): string { return String(value); }
function optional(value: unknown): string | undefined { return value == null ? undefined : String(value); }
