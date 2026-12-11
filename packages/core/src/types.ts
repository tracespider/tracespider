export type Level = 'fatal' | 'error' | 'warning' | 'info' | 'debug';
export type JsonObject = Record<string, unknown>;

export interface StackFrame {
  filename?: string;
  function?: string;
  lineno?: number;
  colno?: number;
  abs_path?: string;
  in_app?: boolean;
  async?: boolean;
  context_line?: string;
  pre_context?: string[];
  post_context?: string[];
}

export interface ExceptionValue {
  type: string;
  value: string;
  stacktrace?: { frames: StackFrame[] };
  rawStack?: string;
  mechanism?: { type: string; handled: boolean };
}

export interface Breadcrumb {
  timestamp: string;
  category: string;
  type?: 'navigation' | 'http' | 'user' | 'console' | 'error' | 'default';
  level?: Level;
  message: string;
  data?: JsonObject;
}

/** Links one script file to the debug ID of its source map. Same shape as Sentry's `debug_meta.images` entries. */
export interface DebugImage {
  type: 'sourcemap';
  /** The script URL exactly as it appears in the stack frames' `abs_path`. */
  code_file: string;
  debug_id: string;
}

export interface TraceSpiderEvent {
  event_id: string;
  timestamp: string;
  platform: 'javascript' | 'node' | 'other';
  level: Level;
  message?: string;
  logger?: string;
  release?: string;
  commit?: string;
  /**
   * @deprecated A page usually loads several bundles with different debug IDs. Use `debug_meta.images`.
   * The server only applies this value when every frame comes from the same script file.
   */
  debug_id?: string;
  /** Per-file source map debug IDs. */
  debug_meta?: { images: DebugImage[] };
  environment: string;
  server_name?: string;
  transaction?: string;
  session_id?: string;
  trace_id?: string;
  sdk: { name: string; version: string };
  user?: JsonObject & { id?: string; email?: string; username?: string; ip_address?: string };
  tags: Record<string, string>;
  contexts: Record<string, JsonObject>;
  extra?: JsonObject;
  request?: {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    query_string?: string | JsonObject;
    data?: unknown;
    env?: JsonObject;
  };
  breadcrumbs: Breadcrumb[];
  exception?: { values: ExceptionValue[] };
  fingerprint?: string[];
}

export interface Project {
  id: string;
  name: string;
  public_key: string;
  /** Numeric project ID. Ingest endpoints accept it in place of `id`, and Sentry SDK DSNs end with it. */
  ingest_id?: number;
  created_at: string;
  settings: {
    allowedOrigins?: string[];
    sampleRate?: number;
    alertWebhook?: { url: string; secret?: string; triggers?: Array<'new' | 'regression' | 'spike'> };
    /** Email alerts; requires SMTP on the server. Defaults to all triggers. */
    emailAlerts?: { recipients: string[]; triggers?: Array<'new' | 'regression' | 'spike'> };
    alertCooldownMinutes?: number;
    autoAgent?: boolean;
    inboundFilters?: boolean;
    agent?: {
      /** Where fix jobs run: `local` (default) runs `command` on the server, `github` starts a GitHub Actions workflow. */
      runner?: 'local' | 'github';
      targetRepo?: string;
      command?: string;
      baseBranch?: string;
      verifyCommand?: string;
      /** `analysis` writes a root-cause analysis without changing code. */
      mode?: 'draft' | 'pr' | 'branch' | 'analysis';
      passEnv?: string[];
      minEvents?: number;
      maxPerHour?: number;
      /** Resolve the issue in the next release when its fix pull request is merged. Default true. */
      resolveOnMerge?: boolean;
      /** The GitHub repository for the `github` runner and for tracking fix pull requests. */
      github?: {
        /** `owner/name`. */
        repository: string;
        /** Token that can send repository dispatches and read pull requests. Write-only: API responses show `tokenSet`. */
        token?: string;
        tokenSet?: boolean;
        /** `repository_dispatch` event type. Default `tracespider-autofix`. */
        eventType?: string;
        /** API URL for GitHub Enterprise Server, such as `https://github.example.com/api/v3`. Default `https://api.github.com`. */
        apiUrl?: string;
      };
    };
  };
}

export interface Issue {
  id: string;
  project_id: string;
  fingerprint: string;
  title: string;
  culprit: string;
  level: Level;
  status: 'unresolved' | 'resolved' | 'ignored';
  first_seen: string;
  last_seen: string;
  event_count: number;
  affected_users: number;
  last_event_id: string;
  first_release?: string;
  last_release?: string;
  environment?: string;
  /** User ID of the account the issue is assigned to. */
  assignee_id?: string;
  /** ID of the team the issue is assigned to. An issue is assigned to an account or a team, not both. */
  assignee_team_id?: string;
  /**
   * Set while the issue is resolved in a release. Events from `release` or newer reopen it (`release` mode), or only
   * events from releases newer than `release` (`next_release` mode, where `release` is the latest release at the
   * time it was resolved). Events from older releases are counted without reopening it.
   */
  resolved_in?: { mode: 'release' | 'next_release'; release: string };
  /** Set while the issue is ignored with conditions; it reopens when the first one is reached. */
  ignore_until?: { time?: string; event_count?: number; affected_users?: number };
}

export interface StoredEvent extends TraceSpiderEvent {
  project_id: string;
  issue_id: string;
  received_at: string;
}

export type IssueSort = 'last_seen' | 'first_seen' | 'events' | 'users';

export interface IssueFilters {
  status?: 'unresolved' | 'resolved' | 'ignored' | 'all';
  /**
   * Free text plus filters such as `is:unresolved level:error browser.name:Safari release:1.4 events:>100 age:-24h`.
   * An `is:` filter takes precedence over `status`.
   */
  query?: string;
  /** Newest activity first by default. */
  sort?: IssueSort;
  release?: string;
  environment?: string;
  limit?: number;
  offset?: number;
}

export interface AgentRun {
  id: string;
  project_id: string;
  issue_id: string;
  event_id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  trigger: 'manual' | 'auto';
  runner?: 'local' | 'github';
  created_at: string;
  started_at?: string;
  finished_at?: string;
  branch?: string;
  pr_url?: string;
  error?: string;
  output?: string;
  /** Root-cause analysis written by the agent, in Markdown. */
  analysis?: string;
  /** State of the fix pull request, tracked after the run. */
  pr_state?: 'open' | 'merged' | 'closed';
  pr_merged_at?: string;
  /** The CI run that did the work, such as a GitHub Actions run. */
  external_url?: string;
}
