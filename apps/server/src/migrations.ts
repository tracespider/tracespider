import type { DbAdapter } from './store.js';

interface Migration { id: number; name: string; statements: string[] }

// Append-only. Never edit a migration that has shipped; add a new one instead.
const migrations: Migration[] = [
  {
    id: 1,
    name: 'accounts',
    statements: [
      `CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,email TEXT NOT NULL UNIQUE,name TEXT NOT NULL,password_hash TEXT,role TEXT NOT NULL,
        totp_secret TEXT,totp_pending_secret TEXT,totp_enabled_at TEXT,totp_last_step INTEGER,
        disabled_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS auth_sessions (
        id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,token_hash TEXT NOT NULL UNIQUE,
        mfa_pending INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,last_seen_at TEXT NOT NULL,expires_at TEXT NOT NULL,ip TEXT,user_agent TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions(user_id)',
      'CREATE INDEX IF NOT EXISTS auth_sessions_expires ON auth_sessions(expires_at)',
      `CREATE TABLE IF NOT EXISTS recovery_codes (
        id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,code_hash TEXT NOT NULL,used_at TEXT,created_at TEXT NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS recovery_codes_user ON recovery_codes(user_id)',
      `CREATE TABLE IF NOT EXISTS invites (
        id TEXT PRIMARY KEY,email TEXT NOT NULL,role TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE,created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,expires_at TEXT NOT NULL,accepted_at TEXT,revoked_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS api_tokens (
        id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,name TEXT NOT NULL,token_prefix TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,scopes TEXT NOT NULL,project_ids TEXT,created_at TEXT NOT NULL,expires_at TEXT,last_used_at TEXT,revoked_at TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS api_tokens_user ON api_tokens(user_id)',
      `CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,actor_user_id TEXT,actor TEXT NOT NULL,action TEXT NOT NULL,target TEXT,ip TEXT,created_at TEXT NOT NULL,metadata_json TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS audit_logs_created ON audit_logs(created_at)',
      'CREATE TABLE IF NOT EXISTS instance_settings (key TEXT PRIMARY KEY,value TEXT NOT NULL)',
    ],
  },
  {
    id: 2,
    name: 'password_resets',
    statements: [
      `CREATE TABLE IF NOT EXISTS password_resets (
        id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,expires_at TEXT NOT NULL,used_at TEXT,ip TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS password_resets_user ON password_resets(user_id)',
      // How the session was established (password, oidc, passkey); NULL rows predate this column and were password logins.
      'ALTER TABLE auth_sessions ADD COLUMN method TEXT',
    ],
  },
  {
    id: 3,
    name: 'user_identities',
    statements: [
      `CREATE TABLE IF NOT EXISTS user_identities (
        id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,issuer TEXT NOT NULL,subject TEXT NOT NULL,
        email TEXT,created_at TEXT NOT NULL,last_login_at TEXT,UNIQUE(issuer,subject)
      )`,
      'CREATE INDEX IF NOT EXISTS user_identities_user ON user_identities(user_id)',
    ],
  },
  {
    id: 4,
    name: 'passkeys',
    statements: [
      `CREATE TABLE IF NOT EXISTS passkeys (
        id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,public_key TEXT NOT NULL,counter INTEGER NOT NULL,
        transports TEXT,name TEXT NOT NULL,device_type TEXT,backed_up INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,last_used_at TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS passkeys_user ON passkeys(user_id)',
    ],
  },
  {
    id: 5,
    name: 'sessions_started_at',
    // Crash-free rates only look at recent sessions.
    statements: ['CREATE INDEX IF NOT EXISTS sessions_project_started ON sessions(project_id,started_at)'],
  },
  {
    id: 6,
    name: 'issue_tags',
    // Per-issue tag value counts for search and facets.
    statements: [
      `CREATE TABLE IF NOT EXISTS issue_tags (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        tag_key TEXT NOT NULL,tag_value TEXT NOT NULL,times_seen INTEGER NOT NULL,first_seen TEXT NOT NULL,last_seen TEXT NOT NULL,
        PRIMARY KEY(issue_id,tag_key,tag_value)
      )`,
      'CREATE INDEX IF NOT EXISTS issue_tags_lookup ON issue_tags(project_id,tag_key,tag_value)',
      'CREATE INDEX IF NOT EXISTS issue_tags_seen ON issue_tags(project_id,last_seen)',
    ],
  },
  {
    id: 7,
    name: 'issue_workflow',
    // Assignment, resolving in a release, and ignoring until a condition is reached.
    statements: [
      'ALTER TABLE issues ADD COLUMN assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL',
      'ALTER TABLE issues ADD COLUMN resolved_mode TEXT',
      'ALTER TABLE issues ADD COLUMN resolved_release TEXT',
      'ALTER TABLE issues ADD COLUMN ignore_until TEXT',
      'ALTER TABLE issues ADD COLUMN ignore_event_count INTEGER',
      'ALTER TABLE issues ADD COLUMN ignore_affected_users INTEGER',
      'CREATE INDEX IF NOT EXISTS issues_project_assignee ON issues(project_id,assignee_id)',
    ],
  },
  {
    id: 8,
    name: 'alert_rules',
    statements: [
      // Channel targets (webhook URLs act as credentials) are encrypted in channels_json.
      `CREATE TABLE IF NOT EXISTS alert_rules (
        id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,name TEXT NOT NULL,enabled INTEGER NOT NULL,
        config_json TEXT NOT NULL,channels_json TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS alert_rules_project ON alert_rules(project_id)',
      // Alert cooldowns shared by all instances.
      'CREATE TABLE IF NOT EXISTS alert_state (alert_key TEXT PRIMARY KEY,until TEXT NOT NULL)',
      'CREATE INDEX IF NOT EXISTS alert_state_until ON alert_state(until)',
      // Events per issue and minute of arrival, for "N events in M minutes" rules; kept for about a day.
      `CREATE TABLE IF NOT EXISTS issue_minute_stats (
        issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,minute_bucket TEXT NOT NULL,event_count INTEGER NOT NULL,
        PRIMARY KEY(issue_id,minute_bucket)
      )`,
      'CREATE INDEX IF NOT EXISTS issue_minute_stats_bucket ON issue_minute_stats(minute_bucket)',
    ],
  },
  {
    id: 9,
    name: 'project_ingest_id',
    // Sentry SDKs only accept DSNs that end in a number, so every project also gets a numeric ID, in creation order.
    statements: [
      'ALTER TABLE projects ADD COLUMN ingest_id INTEGER',
      `UPDATE projects SET ingest_id=(SELECT COUNT(*) FROM projects other WHERE other.created_at<projects.created_at
        OR (other.created_at=projects.created_at AND other.id<=projects.id))`,
      'CREATE UNIQUE INDEX IF NOT EXISTS projects_ingest_id ON projects(ingest_id)',
    ],
  },
  {
    id: 10,
    name: 'replays',
    // Segments are gzip-compressed JSON, stored as base64 text so SQLite and Postgres share one schema.
    statements: [
      `CREATE TABLE IF NOT EXISTS replays (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,id TEXT NOT NULL,started_at TEXT NOT NULL,ended_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,url TEXT,segments INTEGER NOT NULL DEFAULT 0,bytes INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(project_id,id)
      )`,
      `CREATE TABLE IF NOT EXISTS replay_segments (
        project_id TEXT NOT NULL,replay_id TEXT NOT NULL,segment INTEGER NOT NULL,created_at TEXT NOT NULL,bytes INTEGER NOT NULL,content TEXT NOT NULL,
        PRIMARY KEY(project_id,replay_id,segment),FOREIGN KEY(project_id,replay_id) REFERENCES replays(project_id,id) ON DELETE CASCADE
      )`,
      'CREATE INDEX IF NOT EXISTS replays_updated ON replays(updated_at)',
      'CREATE INDEX IF NOT EXISTS replay_segments_created ON replay_segments(created_at)',
    ],
  },
  {
    id: 11,
    name: 'agent_runners_and_pull_requests',
    statements: [
      "ALTER TABLE agent_runs ADD COLUMN runner TEXT NOT NULL DEFAULT 'local'",
      'ALTER TABLE agent_runs ADD COLUMN analysis TEXT',
      'ALTER TABLE agent_runs ADD COLUMN external_url TEXT',
      // Only a SHA-256 hash of the per-run token that a CI workflow uses to read context and report back.
      'ALTER TABLE agent_runs ADD COLUMN callback_token_hash TEXT',
      'ALTER TABLE agent_runs ADD COLUMN pr_state TEXT',
      'ALTER TABLE agent_runs ADD COLUMN pr_merged_at TEXT',
      'ALTER TABLE agent_runs ADD COLUMN pr_checked_at TEXT',
      'CREATE INDEX IF NOT EXISTS agent_runner_status ON agent_runs(runner,status,created_at)',
      'ALTER TABLE releases ADD COLUMN commit_sha TEXT',
    ],
  },
  {
    id: 12,
    name: 'teams',
    statements: [
      'CREATE TABLE IF NOT EXISTS teams (id TEXT PRIMARY KEY,slug TEXT NOT NULL UNIQUE,name TEXT NOT NULL,created_at TEXT NOT NULL)',
      `CREATE TABLE IF NOT EXISTS team_members (
        team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,PRIMARY KEY(team_id,user_id)
      )`,
      'CREATE INDEX IF NOT EXISTS team_members_user ON team_members(user_id)',
      // Teams grant their members access to these projects when project access is limited to teams.
      `CREATE TABLE IF NOT EXISTS project_teams (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,PRIMARY KEY(project_id,team_id)
      )`,
      'CREATE INDEX IF NOT EXISTS project_teams_team ON project_teams(team_id)',
      'ALTER TABLE issues ADD COLUMN assignee_team_id TEXT',
      'ALTER TABLE invites ADD COLUMN team_ids TEXT',
    ],
  },
  {
    id: 13,
    name: 'scim',
    // Identifiers that a SCIM identity provider uses for accounts and groups (teams).
    statements: [
      'ALTER TABLE users ADD COLUMN scim_external_id TEXT',
      'ALTER TABLE users ADD COLUMN scim_user_name TEXT',
      'ALTER TABLE teams ADD COLUMN scim_external_id TEXT',
    ],
  },
];

export async function migrate(db: DbAdapter): Promise<void> {
  await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at TEXT NOT NULL)');
  await db.transaction(async () => {
    // Serialize concurrent instances starting against the same Postgres database.
    if (db.kind === 'postgres') await db.query('SELECT pg_advisory_xact_lock(724501)');
    const applied = new Set((await db.query<{ id: number }>('SELECT id FROM schema_migrations')).map((row) => Number(row.id)));
    for (const migration of migrations) {
      if (applied.has(migration.id)) continue;
      for (const statement of migration.statements) await db.query(statement);
      await db.query('INSERT INTO schema_migrations (id,name,applied_at) VALUES (?,?,?)', [migration.id, migration.name, new Date().toISOString()]);
    }
  });
}
