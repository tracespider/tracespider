# Changelog

This project follows the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format and uses [Semantic Versioning](https://semver.org/).

Every code commit should record its user-facing changes under `[Unreleased]`. On release, move those entries under a heading with the version number and date. Group changes under `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, and `Security`, and omit empty categories.

## [Unreleased]

### Added

- Accounts: email and password sign-in, server-side sessions, a first-run setup code, invite-only members, and four roles (owner, admin, member, viewer).
- TOTP two-factor authentication, single-use recovery codes, and an owner-controlled policy that requires all members to turn on two-factor authentication.
- Scoped API tokens that can be limited to specific projects, set to expire, and revoked. MCP filters and restricts tools based on the token's scopes.
- An audit log that records sign-ins, two-factor changes, tokens, members, projects, issue status changes, and agent triggers.
- `tracespider user list|create|reset-password|reset-2fa` commands for creating accounts, resetting passwords, and resetting two-factor authentication on the server.
- `TRACESPIDER_SECRET_KEY`, `TRACESPIDER_TRUST_PROXY`, and `TRACESPIDER_ADMIN_EMAIL`/`TRACESPIDER_ADMIN_PASSWORD` settings, plus versioned database migrations.
- Optional SMTP email: per-project email alerts, self-service password reset by email, automatic invitation emails, and a test email for owners.
- OIDC single sign-on, with automatic sign-up by email domain, invitation acceptance, role sync from identity provider groups, and `TRACESPIDER_AUTH_PASSWORD_ENABLED=false` to allow only single sign-on.
- Passwordless sign-in with passkeys, and adding and removing passkeys on the Account security page.
- Issue links in alert emails open the issue's detail page directly.

- Sentry Envelope, OTLP/JSON Logs, and MCP server integrations.
- Release Health crash-free session rate, inbound noise filters, spike alerts, and an alert cooldown period.
- XHR capture, semantic click paths, React/Vue error context, error response summaries, and an optional DOM structure summary.
- Node local source context, outgoing Fetch breadcrumbs, and W3C `traceparent` correlation between frontend and backend.
- Source maps support Debug IDs, raw and gzip uploads, local gzip storage, a bounded LRU cache, and the legacy upload URL.
- The AI diagnostic pack adds surrounding source lines, a profile of the latest 128 events, related events in the same trace, and commit information.
- The agent supports per-project repositories, verification commands, run quotas, idempotent jobs, recovery of stuck jobs, and a GitHub Actions fix template.
- Hourly aggregate stat buckets, a shared SQLite/Postgres write implementation, and automatic column migrations for older databases.
- The issues page shows a chart of events per hour for the last 7 days, with hover and keyboard readouts and a daily totals table.
- The SDK option `maxDuplicatesPerMinute` drops identical errors beyond a per-minute limit (10 by default in the browser, off in Node.js), so error loops cannot flood the server.
- Source maps are resolved per script with debug IDs from `debug_meta.images`. The browser SDK reports the debug IDs injected by build tools such as `sentry-cli sourcemaps inject`, and Sentry SDK events keep theirs.
- Sentry envelopes and native ingest accept br and deflate compression in addition to gzip.
- `TRACESPIDER_SESSIONS_PER_MINUTE` sets a separate rate limit for Release Health sessions (default 6000 per minute per project per instance).
- `npm run bench` measures ingest throughput, and `npm test` now runs core, SDK, and server tests, including in CI.
- `TRACESPIDER_EVENTS_PER_ISSUE_HOUR` (default 100) sets how many events per issue and hour are stored in full before sampling starts; `0` stores every event.
- `TRACESPIDER_STATS_RETENTION_DAYS` (default 90) sets how long hourly event counts are kept.
- CI also runs the server tests against Postgres. Set `TRACESPIDER_TEST_DATABASE_URL` to do the same locally.
- Issue search syntax: `is:`, `level:`, `environment:`, `release:`, `first-release:`, `events:>N`, `users:>N`, `age:-24h`, `lastSeen:+7d`, and any tag as `key:value`, with `!` negation, `*` wildcards, and quoted values. Issues can also be sorted by last seen, first seen, events, or users.
- Every event is tagged with its browser, OS, device type, URL route, transaction, release, environment, level, handled state, runtime, server, and custom tags. `GET .../issues/:issueId/tags` returns the most common values of each tag, and `GET .../issues/:issueId/stats` returns the issue's events per hour.
- MCP: `list_unresolved_issues` accepts a search `query` and `sort`, and the new `get_issue_tags` tool returns an issue's tag breakdown.
- Issues can be assigned to an account, resolved in the next release or in a named release, and ignored until a time passes, more events arrive, or more users are affected. Search adds `assigned:me`, `assigned:<email>`, `is:assigned`, and `is:unassigned`.
- `GET .../issues/:issueId/events` pages back through an issue's stored events, and `GET /api/v1/assignees` lists the accounts issues can be assigned to.
- Alert rules: alert on new issues, regressions, spikes, or N events within M minutes, filtered by level and environment, and send to Slack, Microsoft Teams, Discord, Feishu/Lark, DingTalk, WeCom, signed webhooks, or email. Rules are managed on the Setup page or through `/api/v1/projects/:id/alert-rules`, can send a test alert, and store channel URLs and secrets encrypted.
- The issue page shows the issue's events per hour, its most common tag values (click one to search for it), assignment and resolve options, and Newer/Older buttons to step through stored events. The issue list adds an Ignored filter and sorting.
- `@tracespider/cli`: `tracespider-cli sourcemaps inject` adds debug IDs to built scripts and their source maps without changing any mapping, and `tracespider-cli sourcemaps upload` uploads the maps with retries. Plugins for Vite, Rollup, webpack 5, and esbuild do both during the build, with options to delete the maps after upload and to fail the build on upload errors.
- Session replay: `replayIntegration()` from `@tracespider/sdk/replay` records the page and sends the minute around each error, with text and form values masked and media blocked by default. The issue page plays the replay with markers for clicks and errors, the AI reproduction log and MCP list the user's actions around the error, and replays follow event retention. `TRACESPIDER_REPLAY_SEGMENTS_PER_MINUTE` limits uploads.
- The browser SDK accepts `integrations`, and clients have `on('event' | 'queued', callback)` hooks for integrations.
- Agent jobs can run in the application repository's GitHub Actions: with `agent.runner: "github"`, TraceSpider starts the workflow from `examples/github-autofix.yml` for each job and gives it a one-time token to read the prompt and report the PR, the root-cause analysis, and the run link. The GitHub token is stored encrypted and never returned by the API.
- Every agent job writes a root-cause analysis, shown on the issue page and in the PR description, and `agent.mode: "analysis"` asks only for the analysis without changing code.
- The AI reproduction log and agent prompts name the release where the issue started, its commit and the release before it, a `git log` command for the changes in between that touched the failing files, and earlier fix attempts with their outcome.
- Fix PRs are tracked: a merged fix resolves its issue in the next release and is recorded in the audit log (turn this off with `agent.resolveOnMerge: false`), and a closed PR or a fix whose error came back allows a new attempt.
- Teams: owners and admins create teams, add members, and give teams access to projects on the new **Members and teams** page or through `/api/v1/teams`. Invitations and new projects can name teams.
- Project access can be limited to teams: members and viewers then see only their teams' projects, while owners and admins see all. API tokens shrink to what their owner can see. Set it under Security policy or with `projectAccess` in `/api/v1/instance/settings`; by default everyone still sees every project.
- Issues can be assigned to a team (`"assignee": "team:<id>"`), and searched with `assigned:#team-slug` and `assigned:my_teams`.
- Email alert channels can send to the active members of teams.
- `TRACESPIDER_OIDC_TEAM_MAP` syncs team memberships from identity provider groups at every single sign-on.
- SCIM 2.0 provisioning at `/scim/v2`: identity providers such as Okta and Microsoft Entra ID can create, update, deactivate, and delete accounts, and manage teams as groups. Owners create and revoke the SCIM token under **Members and teams → Security policy**, provisioned accounts are marked **SCIM**, and every change is recorded in the audit log.
- Optional S3-compatible object storage for source maps and session replay recordings, set with `TRACESPIDER_S3_BUCKET` and related settings. It works with AWS S3, Cloudflare R2, MinIO, and other S3-compatible services, and source maps and recordings stored earlier stay readable.
- Optional ClickHouse storage for raw events, set with `TRACESPIDER_CLICKHOUSE_URL`. Issues, counts, and alerts stay in SQLite or Postgres, events are written in batches, ingest keeps working while ClickHouse is unreachable, and events stored earlier in the database stay readable until retention removes them.
- Sentry SDKs can report to TraceSpider by changing only the DSN. Each project gets a numeric ID for the Sentry DSN, which the Setup page shows and project creation returns as `sentryDsn`. Sentry sessions count toward the crash-free session rate, older Sentry SDKs can post to `/api/:projectId/store/`, and rate-limited responses tell Sentry SDKs to pause.

### Changed

- Cross-origin requests are allowed only on ingest endpoints. Before, any URL that contained `events`, `envelope`, or `sessions` allowed them.
- An issue whose fix PR was closed without merging, or whose merged fix didn't stop the error, can get a new agent job. Before, any earlier job with a PR blocked new ones.
- The issue page's agent button is now **Run agent**, and agent runs show where they ran, the PR state, the workflow run, and the analysis.
- Project agent settings are validated: `agent.runner`, `agent.mode`, `agent.resolveOnMerge`, and `agent.github` reject unknown values.
- `GET /api/v1/assignees` also returns teams, and with `projectId` lists only the accounts and teams that can open that project. Issues can only be assigned to accounts that can open their project.
- `is:assigned` and `is:unassigned` count team assignments, and API tokens can only be limited to projects their creator can see.
- Email alert channels need recipients, teams, or both, instead of at least one recipient.
- Source map uploads answer `503` with `Retry-After` when artifact storage is unavailable, instead of `500`.

- Ingest writes each batch with a fixed number of multi-row statements, however many issues it touches, so batches with many different errors are stored several times faster on Postgres. With Postgres, each instance now writes up to `TRACESPIDER_INGEST_CONCURRENCY` (default 4) batches in parallel. The health endpoint's `ingestPending` now also counts events that are being written.
- The dashboard, documentation, and all other user-facing text are now in English.
- The dashboard now uses account sign-in and no longer stores an admin token in the browser.
- When two-factor authentication is required, only password sessions must set it up first. Single sign-on and passkey sessions are not affected.
- Changing a project's agent configuration requires the `agent:configure` permission, which only owners have.
- `X-Forwarded-*` headers are no longer trusted by default. Behind a reverse proxy, set `TRACESPIDER_TRUST_PROXY` and `TRACESPIDER_PUBLIC_URL`.

- Ingest now uses 25 ms / 200-event micro-batch transactions, pre-aggregation for hot issues, a project settings cache, and bounded queue backpressure.
- Issue fingerprints are now scoped by environment, and common cross-browser null-reference error messages are normalized.
- Affected user counts are updated incrementally in O(1), and events and internal entities use time-ordered UUIDv7 IDs.
- Retention cleanup runs at startup and then hourly, in small batches, until the whole backlog is gone; before, it stopped after 200,000 events per hour. It also removes Release Health sessions older than `TRACESPIDER_RETENTION_DAYS`, hourly counts older than `TRACESPIDER_STATS_RETENTION_DAYS`, and the affected-user fingerprints of issues not seen in that time. Issues are kept.
- All SQLite operations are serialized, prepared statements are cached, and WAL mode, NORMAL synchronous, and an in-memory cache are enabled.
- The SDK uses gzip when available, and splits `sendBeacon` payloads by size when the browser page unloads.
- Node.js request error handling can recover the scope from the request object, which lowers the risk of mixing up users when async context is lost.
- `/api/v1/artifacts/:projectId/:release/:name` is now the recommended source map upload URL.
- Ingest is much faster: all events of a request are written in one batch instead of one at a time, and alerts use the stored issue state without reading it back. On a laptop, HTTP ingest went from about 650 to about 9,000–13,000 events per second, and a 20-event request from about 600 ms to about 30–40 ms.
- Grouping no longer depends on build hashes in file names (Vite, webpack, Next.js), the host that served the script, minified function names, or whether source context is attached, so new deploys and late source map uploads no longer create new issues. Existing issues move to the new fingerprint when their next event arrives.
- Trace IDs: in the browser, errors and requests on the same page view share a trace ID; in Node.js, each request has its own trace and calls outside a request start a new one.
- The Node.js SDK captures up to 50 stack frames instead of V8's default of 10.
- OTLP logs only become events when they carry an exception or have a severity of ERROR or higher. Severities follow the OTLP severity number, and the record's trace ID is kept.
- The crash-free session rate covers sessions started in the last 7 days.
- When events cannot be stored, ingest answers `503` with `Retry-After` so SDKs retry, instead of `202` with the events listed as rejected.
- The agent command examples pass `--permission-mode acceptEdits` so Claude Code can edit files when run non-interactively.
- The server parses user agents: `contexts.browser.name` becomes the browser name (such as `Chrome`) with its `version`, the original string moves to `contexts.browser.user_agent`, and the OS is filled in when the SDK didn't send one. For server-side events, the client's system goes to `contexts.client_os`.
- Alert cooldowns are stored in the database, so instances sharing a Postgres database send each alert once instead of once per instance.
- Events that arrive late, such as from offline clients or retries, are counted without replacing the issue's title, release, or latest event.
- Free-text issue search matches each word separately, and `%` and `_` are no longer treated as wildcards.
- Busy issues store a sample of their events instead of every one: the first 100 per hour in full, then a shrinking random share. Counts, charts, affected users, and alerts still include every event. On a laptop, ingest for a single hot issue rose from about 13,000 to about 20,000 events per second.

### Deprecated

- `TRACESPIDER_API_TOKEN` is deprecated. It is kept only as a full-access token and setup code for older deployments. Migrate to API tokens.
- The event-level `debug_id` field is deprecated in favor of `debug_meta.images`. The server only applies it when every frame comes from the same file.

### Removed

- Removed the default admin token `tracespider-dev`. Without `TRACESPIDER_API_TOKEN`, there is no shared admin token.

### Fixed

- The browser SDK no longer records its own Release Health session request as an HTTP breadcrumb.
- Sentry SDKs rejected TraceSpider DSNs, because they require the project ID in a DSN to be a number. Use the new Sentry DSN from the Setup page.

- A write batch that contained the same event ID twice (for example a beacon and its retry arriving together) failed as a whole and was retried indefinitely. The event is now stored once.
- Fixed the project settings example in the README, which used the wrong API path.

- Fixed the SDK retrying permanent 4xx errors forever, not scheduling the remaining batches, and resending events after a partial success.
- A single invalid event no longer fails the whole batch on the server. Valid events are still stored, and each rejected event gets its own reason.
- Fixed variants of sensitive keys escaping redaction, and shared objects being wrongly replaced with `[Circular]`.
- Fixed production and staging environments overwriting each other's issues, and delayed events moving `last_seen` backwards.
- Fixed SQLite transactions interleaving with standalone queries, and lock contention when multiple agent instances claim jobs.
- Fixed anonymous async frames, Windows path parsing, and source maps marking dependency code as application code.
- Fixed Fastify's default JSON parser failing to read gzipped SDK requests, and limited the decompressed size.
- Fixed routing for source maps with root file names and nested paths.
- Fixed events sent with `navigator.sendBeacon` when a page is hidden or closed being rejected and lost.
- Fixed Sentry browser SDKs, which authenticate with `?sentry_key=`, being rejected with 401.
- Fixed Sentry envelopes with attachments or other length-prefixed items being parsed incorrectly, and a malformed event item failing the whole envelope.
- Fixed Node.js crash events being lost on exit when `beforeSend` is set: `flush()` now waits for events that are still in `beforeSend`.
- Fixed the SDK sending new batches during a `Retry-After` or backoff period.
- Fixed unrelated errors sharing a trace ID after any outgoing request, which mixed unrelated events into "related events on the same trace".
- Fixed redaction hiding ordinary fields such as `className`, `businessName`, and `tokenizer`, and `request.query_string` being rewritten into a full URL.
- Fixed one event-level debug ID being applied to frames from every bundle, which mapped multi-chunk apps to the wrong source.
- Fixed spike alerts being skipped when a batch moved an issue's event count past a threshold.
- Fixed `examples/github-autofix.yml` calling a nonexistent API path.

### Security

- Failed sign-in, two-factor, setup, invitation, and Bearer authentication attempts are rate-limited per IP and per account. Cookie-authenticated write requests check the Origin header to prevent CSRF.
- All responses include CSP, `X-Frame-Options`, `Referrer-Policy`, and other security headers. API responses are not cached, and HSTS is enabled over HTTPS.
- In production, the server refuses to start with a `TRACESPIDER_API_TOKEN` shorter than 32 characters or equal to the development default.
- Agent run records render only `https://` URLs as links.
- Project alert webhook signing secrets are now stored encrypted, and existing plaintext secrets are encrypted on startup. If a secret cannot be decrypted, unsigned webhooks are no longer sent.
- Resetting two-factor authentication from the dashboard or the CLI also deletes the user's passkeys.

- Agent child processes no longer inherit sensitive host environment variables such as the database URL and admin API token. Only an explicit allowlist is passed through.
- Agent prompts wrap untrusted error logs in random boundary markers and forbid running commands or visiting URLs found in them.
- Session, Sentry, and OTLP ingest all enforce the project's allowed origins.
- Automatic agent runs add a heuristic filter for external errors, a minimum event count, and an hourly quota, which lowers the risk of prompt injection and error storms.
- Session ingest is rate-limited, and the server's caches of alert cooldowns and missing source maps are bounded, so events with random issue or release names can no longer grow server memory without limit.
- `examples/github-autofix.yml` passes the dispatch payload through environment variables and validates it, instead of interpolating it into the shell script, and keeps telemetry files out of the repository.

## [0.1.0] - 2026-12-10

### Added

- Browser and Node.js SDKs, event ingestion, issue grouping, source maps, webhooks, and a lightweight dashboard.
- SQLite/Postgres storage, AI reproduction Markdown, an agent that runs in an isolated worktree, and a draft PR workflow.
- npm workspaces, Changesets, GitHub Actions CI and release workflows, and a Docker image.

### Changed

- The project and npm packages are now named TraceSpider. The public packages are `@tracespider/core` and `@tracespider/sdk`.
