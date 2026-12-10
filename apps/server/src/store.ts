import { randomUUID } from 'node:crypto';
import { culprit, fingerprintEvent, issueTitle, type AgentRun, type Issue, type IssueFilters, type Project, type StoredEvent, type TraceSpiderEvent } from '@tracespider/core';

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
}

export class Store {
  constructor(readonly db: DbAdapter) {}

  init() { return this.db.init(); }
  close() { return this.db.close(); }

  async createProject(name: string, settings: Project['settings'] = {}): Promise<Project> {
    const project: Project = {
      id: randomUUID(), name, public_key: randomUUID().replaceAll('-', ''),
      created_at: new Date().toISOString(), settings,
    };
    await this.db.query(
      'INSERT INTO projects (id,name,public_key,created_at,settings_json) VALUES (?,?,?,?,?)',
      [project.id, name, project.public_key, project.created_at, JSON.stringify(settings)],
    );
    return project;
  }

  async updateProject(id: string, input: { name?: string; settings?: Project['settings'] }): Promise<Project | null> {
    const current = await this.getProject(id);
    if (!current) return null;
    const name = input.name ?? current.name;
    const settings = input.settings ? { ...current.settings, ...input.settings } : current.settings;
    await this.db.query('UPDATE projects SET name=?,settings_json=? WHERE id=?', [name, JSON.stringify(settings), id]);
    return { ...current, name, settings };
  }

  async getProject(id: string): Promise<Project | null> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM projects WHERE id=?', [id]);
    return rows[0] ? projectFrom(rows[0]) : null;
  }

  async listProjects(): Promise<Project[]> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM projects ORDER BY created_at DESC');
    return rows.map(projectFrom);
  }

  async ingest(projectId: string, event: TraceSpiderEvent): Promise<IngestResult> {
    const fingerprint = fingerprintEvent(event);
    const receivedAt = new Date().toISOString();
    return this.db.transaction(async () => {
      const duplicate = await this.db.query<{ issue_id: string }>('SELECT issue_id FROM events WHERE project_id=? AND id=?', [projectId, event.event_id]);
      if (duplicate[0]) return { eventId: event.event_id, issueId: duplicate[0].issue_id, isNew: false, isRegression: false };
      const existing = await this.db.query<Record<string, unknown>>(
        'SELECT * FROM issues WHERE project_id=? AND fingerprint=?', [projectId, fingerprint],
      );
      let previous = existing[0] ? issueFrom(existing[0]) : null;
      let isNew = !previous;
      let isRegression = previous?.status === 'resolved';
      let issueId = previous?.id ?? randomUUID();
      if (event.release) {
        await this.db.query('INSERT INTO releases (project_id,name,first_seen) VALUES (?,?,?) ON CONFLICT(project_id,name) DO NOTHING', [projectId, event.release, event.timestamp]);
      }
      if (!previous) {
        const inserted = await this.db.query<{ id: string }>(`INSERT INTO issues (id,project_id,fingerprint,title,culprit,level,status,first_seen,last_seen,event_count,affected_users,last_event_id,first_release,last_release,environment) VALUES (?,?,?,?,?,?, 'unresolved',?,?,1,0,?,?,?,?) ON CONFLICT(project_id,fingerprint) DO NOTHING RETURNING id`, [
          issueId, projectId, fingerprint, issueTitle(event), culprit(event), event.level, event.timestamp, event.timestamp,
          event.event_id, event.release ?? null, event.release ?? null, event.environment,
        ]);
        if (!inserted[0]) {
          const concurrent = await this.db.query<Record<string, unknown>>('SELECT * FROM issues WHERE project_id=? AND fingerprint=?', [projectId, fingerprint]);
          previous = issueFrom(concurrent[0]);
          issueId = previous.id;
          isNew = false;
          isRegression = previous.status === 'resolved';
        }
      }
      if (previous) {
        await this.db.query(`UPDATE issues SET title=?,culprit=?,level=?,last_seen=?,event_count=event_count+1,last_event_id=?,last_release=COALESCE(?,last_release),environment=?,status=CASE WHEN status='resolved' THEN 'unresolved' ELSE status END WHERE id=?`, [
          issueTitle(event), culprit(event), event.level, event.timestamp, event.event_id, event.release ?? null, event.environment, issueId,
        ]);
      }
      const userKey = event.user?.id ?? event.user?.email ?? event.session_id;
      if (userKey) {
        const { createHash } = await import('node:crypto');
        const userHash = createHash('sha256').update(String(userKey)).digest('hex');
        await this.db.query('INSERT INTO issue_users (issue_id,user_hash) VALUES (?,?) ON CONFLICT(issue_id,user_hash) DO NOTHING', [issueId, userHash]);
        await this.db.query('UPDATE issues SET affected_users=(SELECT COUNT(*) FROM issue_users WHERE issue_id=?) WHERE id=?', [issueId, issueId]);
      }
      await this.db.query(`INSERT INTO events (id,project_id,issue_id,timestamp,received_at,level,release,environment,raw_json) VALUES (?,?,?,?,?,?,?,?,?)`, [
        event.event_id, projectId, issueId, event.timestamp, receivedAt, event.level, event.release ?? null, event.environment, JSON.stringify(event),
      ]);
      return { eventId: event.event_id, issueId, isNew, isRegression };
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

  async listIssues(projectId: string, filters: IssueFilters = {}): Promise<Issue[]> {
    const where = ['project_id=?'];
    const params: unknown[] = [projectId];
    if (filters.status && filters.status !== 'all') { where.push('status=?'); params.push(filters.status); }
    if (filters.release) { where.push('last_release=?'); params.push(filters.release); }
    if (filters.environment) { where.push('environment=?'); params.push(filters.environment); }
    if (filters.query) { where.push('(LOWER(title) LIKE ? OR LOWER(culprit) LIKE ?)'); const query = `%${filters.query.toLowerCase()}%`; params.push(query, query); }
    params.push(Math.min(filters.limit ?? 50, 200), filters.offset ?? 0);
    const rows = await this.db.query<Record<string, unknown>>(`SELECT * FROM issues WHERE ${where.join(' AND ')} ORDER BY last_seen DESC LIMIT ? OFFSET ?`, params);
    return rows.map(issueFrom);
  }

  async listEvents(projectId: string, issueId: string, limit = 20): Promise<StoredEvent[]> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM events WHERE project_id=? AND issue_id=? ORDER BY timestamp DESC LIMIT ?', [projectId, issueId, Math.min(limit, 100)]);
    return rows.map(eventFrom);
  }

  async getEvent(projectId: string, issueId: string, eventId: string): Promise<StoredEvent | null> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM events WHERE project_id=? AND issue_id=? AND id=?', [projectId, issueId, eventId]);
    return rows[0] ? eventFrom(rows[0]) : null;
  }

  async stats(projectId: string): Promise<{ events: number; issues: number; unresolved: number; affectedUsers: number; series: Array<{ bucket: string; count: number }> }> {
    const [events, issues, series] = await Promise.all([
      this.db.query<{ count: number }>('SELECT COUNT(*) count FROM events WHERE project_id=?', [projectId]),
      this.db.query<{ count: number; unresolved: number; users: number }>(`SELECT COUNT(*) count,COALESCE(SUM(CASE WHEN status='unresolved' THEN 1 ELSE 0 END),0) unresolved,COALESCE(SUM(affected_users),0) users FROM issues WHERE project_id=?`, [projectId]),
      this.db.query<{ bucket: string; count: number }>(`SELECT substr(timestamp,1,13) bucket,COUNT(*) count FROM events WHERE project_id=? AND timestamp>=? GROUP BY bucket ORDER BY bucket`, [projectId, new Date(Date.now() - 7 * 86400_000).toISOString()]),
    ]);
    return {
      events: Number(events[0]?.count ?? 0), issues: Number(issues[0]?.count ?? 0),
      unresolved: Number(issues[0]?.unresolved ?? 0), affectedUsers: Number(issues[0]?.users ?? 0),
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
    const run: AgentRun = { id: randomUUID(), project_id: project.id, issue_id: issue.id, event_id: eventId, status: 'queued', trigger, created_at: new Date().toISOString() };
    await this.db.query('INSERT INTO agent_runs (id,project_id,issue_id,event_id,status,trigger,created_at) VALUES (?,?,?,?,?,?,?)', [run.id, project.id, issue.id, eventId, run.status, trigger, run.created_at]);
    return run;
  }

  async claimAgentRun(): Promise<AgentRun | null> {
    return this.db.transaction(async () => {
      const rows = await this.db.query<Record<string, unknown>>(`SELECT * FROM agent_runs WHERE status='queued' ORDER BY created_at LIMIT 1`);
      if (!rows[0]) return null;
      const run = agentFrom(rows[0]);
      const updated = await this.db.query(`UPDATE agent_runs SET status='running',started_at=? WHERE id=? AND status='queued' RETURNING *`, [new Date().toISOString(), run.id]);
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

  async prune(before: string): Promise<number> {
    const rows = await this.db.query<{ id: string }>('SELECT id FROM events WHERE timestamp<? LIMIT 10000', [before]);
    if (!rows.length) return 0;
    await this.db.query(`DELETE FROM events WHERE id IN (${rows.map(() => '?').join(',')})`, rows.map((row) => row.id));
    return rows.length;
  }
}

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
