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

### Changed

- The dashboard, documentation, and all other user-facing text are now in English.
- The dashboard now uses account sign-in and no longer stores an admin token in the browser.
- When two-factor authentication is required, only password sessions must set it up first. Single sign-on and passkey sessions are not affected.
- Changing a project's agent configuration requires the `agent:configure` permission, which only owners have.
- `X-Forwarded-*` headers are no longer trusted by default. Behind a reverse proxy, set `TRACESPIDER_TRUST_PROXY` and `TRACESPIDER_PUBLIC_URL`.

- Ingest now uses 25 ms / 200-event micro-batch transactions, pre-aggregation for hot issues, a project settings cache, and bounded queue backpressure.
- Issue fingerprints are now scoped by environment, and common cross-browser null-reference error messages are normalized.
- Affected user counts are updated incrementally in O(1), and events and internal entities use time-ordered UUIDv7 IDs.
- Retention cleanup runs at startup and then in small hourly batches. Issues and hourly stats are kept after raw events expire.
- All SQLite operations are serialized, prepared statements are cached, and WAL mode, NORMAL synchronous, and an in-memory cache are enabled.
- The SDK uses gzip when available, and splits `sendBeacon` payloads by size when the browser page unloads.
- Node.js request error handling can recover the scope from the request object, which lowers the risk of mixing up users when async context is lost.
- `/api/v1/artifacts/:projectId/:release/:name` is now the recommended source map upload URL.

### Deprecated

- `TRACESPIDER_API_TOKEN` is deprecated. It is kept only as a full-access token and setup code for older deployments. Migrate to API tokens.

### Removed

- Removed the default admin token `tracespider-dev`. Without `TRACESPIDER_API_TOKEN`, there is no shared admin token.

### Fixed

- Fixed the project settings example in the README, which used the wrong API path.

- Fixed the SDK retrying permanent 4xx errors forever, not scheduling the remaining batches, and resending events after a partial success.
- A single invalid event no longer fails the whole batch on the server. Valid events are still stored, and each rejected event gets its own reason.
- Fixed variants of sensitive keys escaping redaction, and shared objects being wrongly replaced with `[Circular]`.
- Fixed production and staging environments overwriting each other's issues, and delayed events moving `last_seen` backwards.
- Fixed SQLite transactions interleaving with standalone queries, and lock contention when multiple agent instances claim jobs.
- Fixed anonymous async frames, Windows path parsing, and source maps marking dependency code as application code.
- Fixed Fastify's default JSON parser failing to read gzipped SDK requests, and limited the decompressed size.
- Fixed routing for source maps with root file names and nested paths.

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

## [0.1.0] - 2026-12-10

### Added

- Browser and Node.js SDKs, event ingestion, issue grouping, source maps, webhooks, and a lightweight dashboard.
- SQLite/Postgres storage, AI reproduction Markdown, an agent that runs in an isolated worktree, and a draft PR workflow.
- npm workspaces, Changesets, GitHub Actions CI and release workflows, and a Docker image.

### Changed

- The project and npm packages are now named TraceSpider. The public packages are `@tracespider/core` and `@tracespider/sdk`.
