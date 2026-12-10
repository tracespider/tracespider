export const schema = [
  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,name TEXT NOT NULL,public_key TEXT UNIQUE NOT NULL,created_at TEXT NOT NULL,settings_json TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS issues (
    id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,fingerprint TEXT NOT NULL,
    title TEXT NOT NULL,culprit TEXT NOT NULL,level TEXT NOT NULL,status TEXT NOT NULL,first_seen TEXT NOT NULL,last_seen TEXT NOT NULL,
    event_count INTEGER NOT NULL DEFAULT 0,affected_users INTEGER NOT NULL DEFAULT 0,last_event_id TEXT NOT NULL,
    first_release TEXT,last_release TEXT,environment TEXT,UNIQUE(project_id,fingerprint)
  )`,
  `CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
    timestamp TEXT NOT NULL,received_at TEXT NOT NULL,level TEXT NOT NULL,release TEXT,environment TEXT NOT NULL,trace_id TEXT,raw_json TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS releases (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,name TEXT NOT NULL,first_seen TEXT NOT NULL,PRIMARY KEY(project_id,name)
  )`,
  `CREATE TABLE IF NOT EXISTS issue_users (issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,user_hash TEXT NOT NULL,PRIMARY KEY(issue_id,user_hash))`,
  `CREATE TABLE IF NOT EXISTS sessions (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,session_id TEXT NOT NULL,release TEXT NOT NULL,environment TEXT NOT NULL,
    started_at TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(project_id,session_id)
  )`,
  `CREATE TABLE IF NOT EXISTS issue_hourly_stats (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
    hour_bucket TEXT NOT NULL,event_count INTEGER NOT NULL,PRIMARY KEY(project_id,issue_id,hour_bucket)
  )`,
  `CREATE TABLE IF NOT EXISTS artifacts (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,release TEXT NOT NULL,name TEXT NOT NULL,content TEXT NOT NULL,created_at TEXT NOT NULL,
    PRIMARY KEY(project_id,release,name)
  )`,
  `CREATE TABLE IF NOT EXISTS agent_runs (
    id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,status TEXT NOT NULL,trigger TEXT NOT NULL,created_at TEXT NOT NULL,started_at TEXT,finished_at TEXT,
    branch TEXT,pr_url TEXT,error TEXT,output TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS issues_project_status_seen ON issues(project_id,status,last_seen DESC)',
  'CREATE INDEX IF NOT EXISTS events_issue_time ON events(project_id,issue_id,timestamp DESC)',
  'CREATE INDEX IF NOT EXISTS events_project_time ON events(project_id,timestamp DESC)',
  'CREATE INDEX IF NOT EXISTS events_retention_time ON events(timestamp)',
  'CREATE INDEX IF NOT EXISTS hourly_project_bucket ON issue_hourly_stats(project_id,hour_bucket)',
  'CREATE INDEX IF NOT EXISTS sessions_release ON sessions(project_id,release,environment)',
  'CREATE INDEX IF NOT EXISTS agent_status_created ON agent_runs(status,created_at)',
  'CREATE INDEX IF NOT EXISTS agent_issue_status ON agent_runs(issue_id,status)',
];
