# TraceSpider

Lightweight, self-hostable, AI-native error monitoring. A single process handles ingestion, grouping, search, and the dashboard. To scale out, switch to Postgres and run multiple stateless API/worker instances. No Kafka, Elasticsearch, or separate frontend service is required.

## Features

- **Complete capture**: Browser global errors, unhandled promise rejections, and Node exceptions; `Error.cause` chains, raw and source-mapped stack traces, user, session, trace, request, and custom tags/contexts/extra.
- **Path to the error**: Semantic clicks, SPA/browser navigation, Fetch/XHR status, duration, and error response summaries, console and custom breadcrumbs; React/Vue component context, Node local source and outgoing requests, and W3C `traceparent` correlation between frontend and backend.
- **Noise reduction and diagnosis**: Environment-scoped fingerprints that survive new deploys (build hashes, script hosts, and minified function names are ignored), cross-browser message normalization, custom fingerprints, client-side limits for error loops, affected user counts, inbound noise filters, release tracking, automatic reopening of resolved issues on regression, resolving in the next or a named release, ignoring until a number of events, users, or a time, assignment, a search syntax with tag filters such as `browser.name:Safari release:1.4 events:>100`, per-issue tag breakdowns, and sorting.
- **Production debugging**: Source map resolution by path or Debug ID, a CLI and Vite/Rollup/webpack/esbuild plugins that add debug IDs and upload maps, LRU cache, 5 lines of source before and after each frame, signed webhooks, and Release Health crash-free session rate.
- **Data protection**: Redaction of sensitive keys, Bearer tokens, and JWTs, true circular reference detection, URL parameter filtering, length limits, gzip, bounded exponential backoff retries, sampling, rate limiting, and retention cleanup.
- **AI-friendly**: Structured Markdown with the exception chain, source for the top stack frames, a replayable timeline, the request as cURL, a profile of the latest 128 events, related events in the same trace, the commit, and constraints for agent fixes.
- **Agent autofix**: Fix jobs on the server or in your repository's GitHub Actions, a root-cause analysis with every job (or on its own), the release and commits where the error started, earlier fix attempts in the prompt, merged fix PRs that resolve the issue in the next release, untrusted log boundaries, isolated worktrees, a verification command, idempotent jobs, timeout recovery, an hourly quota, and draft PRs by default.
- **Session replay**: Optional, error-only recording of the minute around each error, with masked text and form values by default, a player on the issue page, and the user's actions in the AI reproduction log.
- **Integrations**: Native SDK, [Sentry SDKs](#sentry-sdks) (errors and sessions, by changing only the DSN), OTLP/JSON Logs, and an MCP server for triage and fix actions.
- **Alert rules**: New issues, regressions, spikes, or N events within M minutes, filtered by level and environment, sent to Slack, Microsoft Teams, Discord, Feishu/Lark, DingTalk, WeCom, signed webhooks, or email, with a cooldown shared by all instances.
- **Lightweight dashboard**: No frontend framework or runtime CDN. Metrics, a 7-day hourly event chart, issue search and sorting, per-issue charts and tag breakdowns, older events, stack traces, breadcrumbs, assignment and resolve options, AI log copy, and agent actions are served by the same process.
- **Accounts and permissions**: Email and password, OIDC single sign-on, and passkey sign-in; TOTP two-factor authentication with recovery codes; invite-only members, four roles, teams that limit which projects members see, take issue assignments, and receive email alerts (synced from identity provider groups if you like), SCIM 2.0 provisioning of accounts and teams from Okta, Microsoft Entra ID, and other identity providers, scoped API tokens, an audit log, and a server-side CLI for recovery.
- **Email**: Optional SMTP for email alerts, self-service password reset, and invitation emails.
- **Optional storage for scale**: Source maps and session replays in S3-compatible object storage (AWS S3, Cloudflare R2, MinIO, and others), and raw events in ClickHouse. Both are off by default, need no extra packages, and are turned on with environment variables.

## Quick start

Requires Node.js **22.13+** (for the built-in SQLite; the current LTS is recommended).

```bash
npm install
npm run build
npm start
```

On first start there are no accounts, and the server log prints a one-time setup code (`complete setup with this code: XXXX-XXXX-XXXX-XXXX`). Open `http://localhost:3000`, enter the setup code, and create the owner account. Then create a project and copy its DSN. See [Accounts, sign-in, and permissions](#accounts-sign-in-and-permissions) for accounts, two-factor authentication, and API tokens.

### SDK

```bash
npm install @tracespider/sdk
```

The package is not on the npm registry until its first public release. For local development, use the current workspace. See the [SDK publishing guide](docs/publishing.md) for the release and Changesets versioning process.

Browser (initialize as early as possible in your app entry point):

```ts
import { init, setUser, addBreadcrumb } from '@tracespider/sdk';

init({
  dsn: 'https://PUBLIC_KEY@errors.example.com/api/v1/PROJECT_ID',
  release: 'web@1.4.0',             // Unique per deploy and matching the source maps
  commit: 'GIT_COMMIT_SHA',
  environment: 'production',
  tracePropagationTargets: ['https://api.example.com'],
  sampleRate: 1,
  maxBreadcrumbs: 50,
  maxDuplicatesPerMinute: 10,        // Identical errors sent per minute (browser default; unlimited in Node)
  denyKeys: ['tenant_secret'],       // Added to the default sensitive keys
  beforeSend(event) { return event; } // Return null to drop the event
});
setUser({ id: 'user-123' });          // Prefer an internal ID; don't send phone numbers or other direct identifiers
addBreadcrumb({ category: 'checkout', message: 'Submitted order', data: { sku: 'demo' } });
```

Node / Express (register the request handler before your routes and the error handler after them):

```ts
import express from 'express';
import { init, requestHandler, errorHandler } from '@tracespider/sdk/node';

init({ dsn: process.env.TRACESPIDER_DSN!, release: 'api@1.4.0' });
const app = express();
app.use(requestHandler());
app.get('/orders/:id', async () => { throw new Error('Order failed'); });
app.use(errorHandler());
```

The SDK sends events in batches without blocking your application and gzips them when `CompressionStream` is available. Network errors, 429, and 5xx responses are retried with bounded exponential backoff, and the SDK sends nothing until the backoff (or the server's `Retry-After`) has passed; 4xx responses are not retried indefinitely. When the page is hidden or closed, queued events are sent with `navigator.sendBeacon`. Call `flush()` before a serverless function exits; it also waits for events that are still in `beforeSend`. The in-process queue is not durable, so very high-traffic setups should put a durable queue in front of the gateway.

Identical errors (same level, type, message, and throw location) beyond `maxDuplicatesPerMinute` are dropped on the client, so an error thrown in a render loop cannot flood the server. The limit defaults to 10 per minute in the browser and is off in Node.js, where identical errors usually come from different users.

Trace IDs link events that belong together: in the browser, every error and outgoing request on the same page view shares one trace ID (a new one starts when the path changes); in Node.js, `requestHandler()` continues the incoming `traceparent` or starts a trace per request, and calls made outside a request each get their own trace. The Node.js SDK raises `Error.stackTraceLimit` to 50 frames (V8 keeps 10 by default). In the browser, the SDK also provides `captureReactError()`, `createVueErrorHandler()`, and an optional summary of the DOM structure around the error (off by default).

### Session replay

The optional replay integration records the page in the browser and sends the recording only when an error is captured: the 30 to 60 seconds before the error, and 30 seconds after it. Pages without errors send nothing. The issue page plays the replay of each event, with a marker for every click and error, and the AI reproduction log lists the user's actions around the error (page loads, navigation, clicks, typing, checkboxes, scrolling, and viewport changes).

```ts
import { init } from '@tracespider/sdk';
import { replayIntegration } from '@tracespider/sdk/replay';

init({
  dsn: 'https://PUBLIC_KEY@errors.example.com/api/v1/PROJECT_ID',
  integrations: [replayIntegration({
    bufferSeconds: 60,            // Activity kept in memory before an error
    recordAfterErrorSeconds: 30,  // 0 sends only what happened before the error
    sampleRate: 1,                // Share of page views that record
    unmask: ['.product-title'],   // Show this text in the clear
    block: ['.payment-form'],     // Replace these elements with placeholders
  })],
});
```

The recorder adds about 5.5 KB (minified and gzipped) and is only in your bundle when you import `@tracespider/sdk/replay`. Privacy is the default: all text is replaced with `*` (`maskAllText`), form values are masked (`maskAllInputs`; passwords, hidden fields, and card fields always are), and images, video, and audio become placeholders of the same size (`blockAllMedia`). Add `data-ts-mask`, `data-ts-unmask`, or `data-ts-block` to elements, or pass selectors as `mask`, `unmask`, and `block`. Scripts, frames, canvas, and event handler attributes are never recorded, and sensitive URL parameters are filtered. Style sheets are inlined where the browser allows it, including rules that CSS-in-JS libraries add in script; cross-origin style sheets, fonts, and unblocked images load from your site when the replay plays. Shadow DOM content and frames are not recorded.

The dashboard rebuilds recordings in a sandboxed frame that cannot run script, and drops unsafe elements, attributes, and URLs, because anyone with the public key can upload a recording. Replays are kept as long as events (`TRACESPIDER_RETENTION_DAYS`); each replay is limited to 100 segments and 30 MB, and `TRACESPIDER_REPLAY_SEGMENTS_PER_MINUTE` limits uploads per project. Recordings are stored in the database unless [S3 storage](#object-storage-s3) is configured.

### Source maps

Generate source maps at build time, but don't deploy them publicly to your static site. Uploaded maps are used only for server-side resolution.

`@tracespider/cli` gives each script and its map a **debug ID**, then uploads the maps. The browser SDK reports the debug ID of every script in a stack, so each frame is resolved with the exact map of its own file, regardless of CDN paths or release names. Like the SDK, the package is not on the npm registry until its first public release; use the workspace package until then.

```bash
npm install --save-dev @tracespider/cli
```

The upload token (`TRACESPIDER_TOKEN`) is created on the dashboard's **API Token** page. It only needs `artifact:write` and can be limited to the project. Use the same release name as the SDK's `release` option.

**Build plugins** for Vite, Rollup, webpack 5, and esbuild add debug IDs during the build and upload the maps when it finishes:

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import tracespider from '@tracespider/cli/vite';

export default defineConfig({
  build: { sourcemap: 'hidden' }, // Generate maps without referencing them from the deployed scripts
  plugins: [tracespider({ release: process.env.RELEASE })],
});
```

```js
// webpack.config.js
import { TraceSpiderWebpackPlugin } from '@tracespider/cli/webpack';

export default {
  devtool: 'hidden-source-map',
  plugins: [new TraceSpiderWebpackPlugin({ release: process.env.RELEASE })],
};
```

With Rollup, use `@tracespider/cli/rollup` and `output.sourcemap: 'hidden'` (or `true`). With esbuild, use `@tracespider/cli/esbuild` and `sourcemap: 'external'` (or `true`). Every plugin takes the same options:

| Option | Default | Description |
|---|---|---|
| `url`, `project`, `release`, `authToken` | `TRACESPIDER_URL`, `TRACESPIDER_PROJECT`, `TRACESPIDER_RELEASE`, `TRACESPIDER_TOKEN` | Server, project ID, release name, and upload token |
| `urlPrefix` | Vite `base`, webpack `output.publicPath`, or esbuild `publicPath` when it is a fixed path | URL path the files are served under, such as `/static/` |
| `inject` | `true` | Add debug IDs to the scripts and maps |
| `upload` | Upload when all four settings are present | `false` never uploads; `true` fails the build when a setting is missing |
| `deleteAfterUpload` | `false` | Delete the map files after a successful upload so they are not deployed |
| `failOnError` | `false` | Fail the build when an upload fails; by default the error is only logged |
| `silent` | `false` | Hide informational messages |

The Vite plugin runs only for client builds (not SSR). The webpack plugin does not upload in watch mode. Inline source maps are not supported.

**The CLI** works with any build tool:

```bash
npx tracespider-cli sourcemaps inject dist
TRACESPIDER_TOKEN=... npx tracespider-cli sourcemaps upload dist \
  --url https://errors.example.com --project "$PROJECT_ID" --release web@1.4.0 --url-prefix /static/ --delete-after
```

`inject` processes every `.js`, `.mjs`, and `.cjs` file with an external map: the file named by its `sourceMappingURL` comment, or `<file>.map` next to it for hidden maps. It adds a short snippet at the start of the script (after any hashbang and `'use strict'`) that registers the ID before other code runs, a `//# debugId=` comment, and `debugId` and `debug_id` fields in the map. The snippet adds no line, and the map is shifted on that one line, so every mapping stays exact. Running `inject` again keeps existing debug IDs, including those written by `sentry-cli`. Deploy the injected scripts. `upload` sends each map gzip-compressed with its script's debug ID, four at a time, and retries network errors, 429, and 5xx responses; `--dry-run` shows what either command would do. `--url`, `--project`, and `--release` default to `TRACESPIDER_URL`, `TRACESPIDER_PROJECT`, and `TRACESPIDER_RELEASE`; the token is only read from `TRACESPIDER_TOKEN`.

Each map is uploaded under the script's path relative to the directory, prefixed with `--url-prefix`, plus `.map`: `dist/assets/app.js` served at `/static/assets/app.js` becomes `static/assets/app.js.map`. Events without a debug ID (for example from scripts built without the plugin) are resolved by release and path: the server tries the script's URL path plus `.map`, then its file name plus `.map`. You can also upload a map directly:

```bash
curl -X PUT "$TRACESPIDER_URL/api/v1/artifacts/$PROJECT_ID/web%401.4.0/assets/app.js.map" \
  -H "Authorization: Bearer $TRACESPIDER_TOKEN" \
  -H 'content-type: application/octet-stream' \
  --data-binary @dist/assets/app.js.map
```

With SQLite, maps are stored gzip-compressed in `.tracespider/artifacts` by default. With Postgres, they are stored in the shared database by default. Parsed `TraceMap` objects are kept in a bounded LRU cache.

The server reads the `debug_id` or `debugId` field from each uploaded map, so maps from other tools that inject debug IDs work too. The browser SDK reports one ID per script in `debug_meta.images`, and the server resolves every frame with the map of its own file, falling back to the release and path when no map matches. Events from Sentry SDKs carry the same `debug_meta`. The older event-level `debug_id` field is deprecated; the server only uses it when every frame comes from the same file.

### Sentry SDKs

Apps that already use a Sentry SDK can send their errors to TraceSpider without code changes beyond the DSN. Each project has a numeric ID (`ingest_id`, 1, 2, 3, … in creation order) because Sentry SDKs only accept DSNs that end in a number. The Setup page shows the Sentry DSN, and creating a project through the API returns it as `sentryDsn`:

```ts
import * as Sentry from '@sentry/browser';

Sentry.init({
  dsn: 'https://<public key>@tracespider.example.com/<ingest_id>',
  release: 'web@1.0.0',
});
```

The SDK posts to `/api/<ingest_id>/envelope/`; SDKs that predate envelopes post single events to `/api/<ingest_id>/store/`. If TraceSpider is served under a path, put it before the ID (`https://<key>@example.com/tracespider/<ingest_id>`). The server reads error events (exceptions, messages, tags, user, request, breadcrumbs, contexts, and `debug_meta` for [source maps](#source-maps)) and sessions, which count toward the crash-free session rate. A session that reports a crash stays crashed. Transactions, attachments, replays, and client reports are accepted and ignored. The `{{auto}}` IP address placeholder is not stored. When the project's rate limit is reached, the response includes `X-Sentry-Rate-Limits`, so the SDK pauses instead of retrying at once. The project's allowed origins (`settings.allowedOrigins`) and inbound filters apply as with the native SDK.

## Issue search

The search box, `GET /api/v1/projects/:id/issues?query=...`, and the MCP `list_unresolved_issues` tool share one syntax. Filters combine with AND; words without a key match the issue title and culprit.

| Filter | Matches |
|---|---|
| `is:unresolved`, `is:resolved`, `is:ignored`, `is:all` | Issue status; overrides the `status` parameter |
| `level:error`, `environment:production` (or `env:`) | The issue's level and environment |
| `release:web@1.4` | Issues with events in that release; `first-release:` matches the release where the issue first appeared |
| `events:>100`, `users:>=10` | Event count and affected users; also `<`, `<=`, and an exact number |
| `age:-24h`, `lastSeen:+7d` | First seen within the last 24 hours, last seen more than 7 days ago; units `m`, `h`, `d`, `w` |
| Any other `key:value` | Issues with an event carrying that tag |

`!` negates a filter (`!browser.name:Safari`), `*` is a wildcard in tag values (`url:*/checkout/*`), and quotes keep spaces (`release:"web 1.4"`). `sort=last_seen|first_seen|events|users` sets the order.

The server derives these tags from every event: `browser` (`Chrome 126`), `browser.name`, `os` (`iOS 17`), `os.name`, `device` (`mobile`, `tablet`, `desktop`, or `bot`), `url` (without the query string, ID-like path segments replaced by `:id`), `transaction`, `release`, `environment`, `level`, `handled`, `mechanism`, `runtime`, and `server_name`. Custom tags set with `setTag` are added too, up to 50 per event, when their key is made of letters, digits, and `._:-`. Browser and OS come from the user agent, which the server parses so raw user agent strings don't end up as browser names. An issue's detail page and `GET .../issues/:issueId/tags` show the most common values of each tag, which is often the quickest way to see that an error only happens on one browser, release, or page.

## Issue workflow

On an issue's page (or with `PATCH /api/v1/projects/:id/issues/:issueId`), you can:

- **Assign** it to an account, `{"assignee": "<user id>"}`, or to a [team](#teams-and-project-access), `{"assignee": "team:<team id>"}`; `null` unassigns. An issue has one assignee, so assigning an account replaces the team and the other way around. `GET /api/v1/assignees?projectId=<id>` lists the active accounts and teams that can open the project. Search with `assigned:me`, `assigned:alice@example.com`, `assigned:#checkout` (a team slug), `assigned:my_teams`, `is:assigned`, or `is:unassigned`.
- **Resolve** it: `{"status": "resolved"}` reopens it on any new event. `"resolveIn": "next_release"` keeps it resolved while the current release still reports it, and reopens it on an event from a newer release. `"resolveIn": {"release": "web@1.5.0"}` reopens it on events from that release or newer. Releases are ordered by when TraceSpider first saw them, and events without a release always reopen the issue.
- **Ignore** it: `{"status": "ignored"}` keeps it ignored for good. `"ignoreUntil": {"minutes": 60, "events": 100, "users": 10}` (any combination) reopens it when the first condition is reached: the time passes, 100 more events arrive, or 10 more users are affected.

Events that don't reopen an issue are still counted. A reopened issue sends the same alerts as a regression. Events that arrive late, such as from offline clients, are counted without replacing the issue's latest event, title, or release.

## Alert rules

Each project can have up to 50 alert rules, managed on the **Setup** page or with `GET/POST /api/v1/projects/:id/alert-rules` and `PATCH/DELETE .../alert-rules/:ruleId` (`project:write` to change them). A rule fires on any of its triggers:

```json
{
  "name": "Production errors to #oncall",
  "triggers": ["new", "regression"],
  "frequency": { "events": 100, "minutes": 10 },
  "levels": ["fatal", "error"],
  "environments": ["production"],
  "cooldownMinutes": 30,
  "channels": [
    { "type": "slack", "url": "https://hooks.slack.com/services/..." },
    { "type": "email", "recipients": ["oncall@example.com"], "teams": ["<team id>"] }
  ]
}
```

- `triggers`: `new` (first event of an issue), `regression` (a resolved issue comes back, or an ignored one reaches its condition), and `spike` (an issue passes 10, 50, 100, 500, or 1,000 events within 5 minutes of first appearing).
- `frequency`: an issue receives at least `events` events within `minutes` (1 to 1,440), counted by when they arrive.
- `levels` and `environments` limit the rule to matching issues; empty means all.
- `cooldownMinutes` (default 30): each rule alerts at most once per issue and trigger in this period. Cooldowns are stored in the database, so several instances send each alert once.
- `channels`: `slack`, `teams`, `discord`, `feishu`, `dingtalk`, and `wecom` take the incoming webhook URL that the service gives you; their URLs must be on that service's own webhook host. `webhook` posts the JSON payload described under [HTTP API](#http-api) to any HTTP(S) URL. `webhook`, `feishu`, and `dingtalk` accept an optional signing `secret`. `email` needs SMTP and sends to its `recipients` and to the active members of its `teams` at the time of the alert. When editing an email channel, omitted `recipients` or `teams` keep their value, and an empty list clears them.

Channel URLs and secrets are encrypted with `TRACESPIDER_SECRET_KEY` and never returned; the API shows a masked target instead. To edit a rule without re-entering a URL, send the channel's `id` alone. `POST .../alert-rules/:ruleId/test` sends a sample alert to every channel and reports each one's result. Error text is escaped so it cannot add mentions or links to chat messages. The older `alertWebhook` and `emailAlerts` project settings keep working alongside rules.

## AI agent → draft PR

Every agent job gets the AI reproduction log as its prompt and is asked to find the root cause before changing code. Besides the events, the log names the release where the issue was first seen, its commit and the release before it (from the `commit` field of events), a `git log` command for the changes in between that touched the failing files, and earlier fix attempts with their outcome. The agent writes a root-cause analysis to the file named by `TRACESPIDER_ANALYSIS_FILE`; it appears on the issue page and in the PR description.

Jobs run in one of two places, chosen per project with `agent.runner`:

- `local` (default): the server runs your agent command in a temporary worktree of a local clone.
- `github`: the server starts a GitHub Actions workflow in your repository, which runs the agent and opens the PR. The server needs no clone, `gh`, or agent CLI.

`agent.mode` is `draft` (default, a draft PR), `pr` (a ready PR), `branch` (a branch without a PR; the example workflow opens a draft PR instead), or `analysis` (only the root-cause analysis, without changing code).

### Run fixes on the server

1. Prepare a local clone of the target GitHub repository, install and sign in to `gh`, and make sure your coding agent CLI supports non-interactive runs.
2. Configure the server and restart it:

```bash
export TRACESPIDER_TARGET_REPO=/absolute/path/to/target-repo
export TRACESPIDER_AGENT_BASE_BRANCH=main
# Example: Claude Code. Any agent that reads TRACESPIDER_PROMPT_FILE works.
# acceptEdits lets the non-interactive agent edit files in the worktree.
export TRACESPIDER_AGENT_COMMAND='claude -p --permission-mode acceptEdits "$(cat "$TRACESPIDER_PROMPT_FILE")"'
export TRACESPIDER_VERIFY_COMMAND='npm test'
export TRACESPIDER_AGENT_MODE=draft       # draft (default) / pr / branch / analysis
export TRACESPIDER_AGENT_TIMEOUT_MS=600000
npm start
```

3. On an issue's detail page, click **Run agent**, or copy the **AI reproduction log** into any agent. For multi-project deployments, set `TRACESPIDER_AGENT_ENABLED=true` and configure a separate repository, verification command, and storm-protection quota for each project.

Configuring the agent requires the `agent:configure` permission, which only the owner role can grant (the agent command runs on the server):

```bash
curl -X PATCH "$TRACESPIDER_URL/api/v1/projects/$PROJECT_ID" \
  -H "Authorization: Bearer $TRACESPIDER_TOKEN" -H 'content-type: application/json' \
  -d '{"settings":{"autoAgent":true,"agent":{"targetRepo":"/repos/checkout-web","command":"claude -p --permission-mode acceptEdits \"$(cat \"$TRACESPIDER_PROMPT_FILE\")\"","baseBranch":"main","verifyCommand":"npm test","mode":"draft","passEnv":["ANTHROPIC_API_KEY"],"minEvents":3,"maxPerHour":5}}}'
```

The agent command is a trusted local command granted by an administrator, and it runs only in a newly created worktree (a detached checkout in `analysis` mode). The child process does not inherit the database URL or API tokens. It receives only basic variables such as `PATH` and `HOME`, plus agent keys explicitly allowed through `passEnv`. Error logs are wrapped in random boundary markers and labeled as untrusted data. Pushing and opening PRs are external writes, so use a least-privilege account and review your branch protection. `branch` mode only creates a local branch. Without a verification command, the PR is clearly marked as unverified.

### Run fixes in GitHub Actions

1. Copy [`examples/github-autofix.yml`](examples/github-autofix.yml) to `.github/workflows/` of the application repository. In the repository settings, add the variable `TRACESPIDER_URL` (the public URL of TraceSpider) and the secret `ANTHROPIC_API_KEY`, or replace the agent step with your own. Adjust the `Verify` step to your test command.
2. Create a fine-grained GitHub token for that repository only, with **Contents: Read and write** (needed to send `repository_dispatch` events) and **Pull requests: Read**. For GitHub Enterprise Server, also set `apiUrl`.
3. Set `TRACESPIDER_PUBLIC_URL` on the server to an address that GitHub-hosted (or your self-hosted) runners can reach, and configure the project:

```bash
curl -X PATCH "$TRACESPIDER_URL/api/v1/projects/$PROJECT_ID" \
  -H "Authorization: Bearer $TRACESPIDER_TOKEN" -H 'content-type: application/json' \
  -d '{"settings":{"autoAgent":true,"agent":{"runner":"github","mode":"draft","baseBranch":"main","minEvents":3,"maxPerHour":5,"github":{"repository":"acme/checkout-web","token":"github_pat_..."}}}}'
```

For each job, TraceSpider sends a `repository_dispatch` event of type `tracespider-autofix` (change it with `github.eventType`) whose payload carries the job ID and a one-time job token. The workflow uses that token to read the prompt from `GET /api/v1/agent-runs/:runId` and to report the PR, the analysis, and its run link to `POST /api/v1/agent-runs/:runId/result`. The token works only for that job, stops working once the result is in, and expires with the job after 3 hours; jobs without a result by then fail. The workflow only talks to the `TRACESPIDER_URL` variable, whatever the payload says, masks the token in logs, and keeps it out of the agent's environment. Reported PR and run links must belong to the configured repository.

The GitHub token is write-only: it is encrypted with `TRACESPIDER_SECRET_KEY` before it is stored, and the API returns `tokenSet: true` instead. Updates without a token keep the stored one, unless they change the repository or `apiUrl`, so a token is never sent to a host it wasn't entered for. Use a private repository: workflow logs show the agent's output, which is based on your users' telemetry.

### From PR to resolved issue

When a project has `agent.github` with a token (with either runner), TraceSpider checks its open fix PRs every 5 minutes. A merged fix resolves the issue in the next release, so events from the release that still has the bug don't reopen it, while the same error in a later release reopens it as a regression; the audit log records the change with the PR. Set `agent.resolveOnMerge` to `false` to only track PRs. While a fix PR is open, the issue doesn't get another job. A closed PR, or a merged fix whose error came back, allows a new attempt, and the next prompt lists what was tried and how it ended.

## MCP

The server exposes `POST /api/mcp` (Bearer API token). Tools include `list_unresolved_issues` (takes an optional `query` in the [issue search](#issue-search) syntax and a `sort`), `get_issue_tags`, `get_reproduction_pack` (these three require `issue:read`), `mark_issue_resolved` (`issue:write`), and `trigger_autofix` (`agent:run`). `tools/list` returns only the tools the token is allowed to call. For read-only triage, grant only `issue:read`. Configure it in any client that supports Streamable HTTP MCP:

```json
{
  "mcpServers": {
    "tracespider": {
      "url": "https://errors.example.com/api/mcp",
      "headers": { "Authorization": "Bearer tsp_YOUR_API_TOKEN" }
    }
  }
}
```

## Accounts, sign-in, and permissions

### First-time setup

While the instance has no accounts, `/setup` requires the setup code to create the owner. This prevents the first visitor on the public internet from claiming the instance. The setup code is printed in the startup log and derived from the secret key, so all instances share the same code. You can also create the first owner in one of these ways:

- Set `TRACESPIDER_ADMIN_EMAIL` and `TRACESPIDER_ADMIN_PASSWORD` to create it automatically on startup (ignored once an account exists). This suits Docker and IaC.
- Run `tracespider user create --email you@example.com --name You --role owner`.
- When upgrading from an earlier version, the setup code field also accepts your existing `TRACESPIDER_API_TOKEN`.

### Sign-in and sessions

- Passwords are hashed with scrypt (N=2^15, r=8, p=3). They must be 8–128 characters, with no required character classes.
- Sessions are stored on the server. The browser only receives an `HttpOnly; SameSite=Lax` cookie (with `Secure` and the `__Host-` prefix over HTTPS). Sessions expire after 7 days of inactivity or 30 days after sign-in. Changing the password, disabling the account, or resetting two-factor authentication signs the user out of all sessions.
- Write requests authenticated by cookie must come from the site's own origin (CSRF protection).
- Failed sign-in, two-factor, setup, and Bearer authentication attempts are rate-limited per IP and per account. Exceeding the limit returns `429`.
- Responses include CSP, `X-Frame-Options: DENY`, `Referrer-Policy`, and other security headers, plus HSTS over HTTPS.

### Two-factor authentication

On the **Account security** page, scan the QR code with any TOTP app (Google Authenticator, 1Password, Bitwarden, and others). After that, password sign-in requires a 6-digit code. Setup generates 10 single-use recovery codes, shown only once. The owner can require it for everyone under **Members and teams → Security policy**; members who sign in with a password and have not set it up must do so first. TOTP secrets are stored encrypted with an AES-256-GCM key derived from `TRACESPIDER_SECRET_KEY`.

Two-factor authentication applies only to password sign-in. With single sign-on, the identity provider is responsible for multi-factor authentication (turn on MFA there). A passkey already combines two factors: possession of the device and biometrics or the device PIN.

### Passkeys

After adding a passkey under **Account security → Passkeys**, click **Sign in with a passkey** on the sign-in page and use your fingerprint, face, or device PIN. No password or code is needed. Passkeys are bound to the domain of `TRACESPIDER_PUBLIC_URL`, so phishing sites cannot use them.

- Browsers allow passkeys only over HTTPS or on `localhost`.
- To stop a stolen session from adding a long-lived credential, adding a passkey requires a sign-in within the last 30 minutes.
- When an administrator clicks **Reset two-factor** on the Members page, or runs `tracespider user reset-2fa`, the user's passkeys are deleted as well.
- If you change the domain of `TRACESPIDER_PUBLIC_URL`, existing passkeys stop working and must be added again.

### Single sign-on (OIDC)

Any standard OpenID Connect identity provider is supported, such as Google Workspace, Microsoft Entra ID, Okta, Keycloak, and Authentik. TraceSpider uses the authorization code flow with PKCE and validates state and nonce.

1. Create a web application in your identity provider and set the redirect URI to `https://your-host/api/v1/auth/oidc/callback` (the startup log prints the full URL).
2. Configure and restart:

```bash
export TRACESPIDER_PUBLIC_URL=https://errors.example.com      # Required
export TRACESPIDER_OIDC_ISSUER=https://accounts.google.com
export TRACESPIDER_OIDC_CLIENT_ID=...
export TRACESPIDER_OIDC_CLIENT_SECRET=...                     # Optional for public clients that use PKCE only
export TRACESPIDER_OIDC_DISPLAY_NAME='Google'                 # Sign-in button label
export TRACESPIDER_OIDC_ALLOWED_DOMAINS=example.com           # Email domains allowed to sign up automatically
export TRACESPIDER_OIDC_DEFAULT_ROLE=member                   # Role for auto-created accounts; defaults to viewer
# Optional: sync roles from identity provider groups (cannot map to owner)
export TRACESPIDER_OIDC_ROLE_CLAIM=groups
export TRACESPIDER_OIDC_ROLE_MAP='tracespider-admins=admin,engineering=member'
# Optional: sync team memberships from the same claim (group=team-slug; a group may map to several teams)
export TRACESPIDER_OIDC_TEAM_MAP='checkout-devs=checkout,checkout-devs=web,sre=oncall'
```

How accounts are matched at sign-in:

- Once an identity provider account (issuer + subject) has signed in, it always maps to the same TraceSpider account.
- On first sign-in, the identity provider's **verified** email is matched against existing accounts and pending invitations. For providers that don't return `email_verified`, such as Microsoft Entra ID, set `TRACESPIDER_OIDC_ALLOW_UNVERIFIED_EMAIL=true`. Only do this after confirming that regular users cannot change the email field.
- If there is neither an account nor an invitation, an account is created automatically only when `TRACESPIDER_OIDC_ALLOWED_DOMAINS` is set and the email domain matches (or when `TRACESPIDER_OIDC_AUTO_CREATE=true` is set explicitly).
- When a role map is configured, the role is synced from groups at every sign-in. The owner role is managed only inside TraceSpider and is never changed by sync. If the identity provider doesn't return the claim, the role is left unchanged.
- When a team map is configured, every sign-in adds the account to the mapped teams of its groups and removes it from mapped teams of groups it left. Teams that aren't in the map keep members added in TraceSpider, teams must already exist (by slug), and a missing claim leaves memberships unchanged. Changes are recorded in the audit log as `team.synced`.
- Single sign-on is unavailable until the instance has been set up. The first owner must be created with the setup code.

Set `TRACESPIDER_AUTH_PASSWORD_ENABLED=false` to allow only single sign-on and passkeys. This turns off password sign-in, password reset, and accepting invitations with a password. If the identity provider goes down, set it back to `true` and restart to restore password sign-in.

### Email (SMTP)

SMTP is optional. When configured, it enables email alerts, self-service password reset, and invitation emails. Without it, these features are hidden and everything else works as usual.

```bash
export TRACESPIDER_SMTP_HOST=smtp.example.com
export TRACESPIDER_SMTP_PORT=587                 # Port 465 uses implicit TLS automatically
export TRACESPIDER_SMTP_USER=apikey
export TRACESPIDER_SMTP_PASSWORD=...
export TRACESPIDER_SMTP_FROM='TraceSpider <alerts@example.com>'
export TRACESPIDER_PUBLIC_URL=https://errors.example.com   # Required for links in emails
```

- TLS is required by default (port 587 must support STARTTLS). Set `TRACESPIDER_SMTP_REQUIRE_TLS=false` only for a local or internal relay that doesn't support TLS.
- Password reset and invitation links are built only from `TRACESPIDER_PUBLIC_URL`, never from the request's Host header, so attackers cannot point reset links at their own domain. Both features are off when it is not set.
- Password reset links are valid for 1 hour and can be used once, and a new link invalidates the previous one. The endpoint returns the same response whether or not the email exists. A reset signs the user out of all sessions, does not sign them in automatically, and leaves two-factor authentication in effect.
- The owner can send a test email from **Members and teams → Security policy → Email**.

**Email alerts**: Under **Setup → Email alerts**, enter recipients (up to 20) and choose triggers (new issue, regression, spike). You can also configure them through the API:

```bash
curl -X PATCH "$TRACESPIDER_URL/api/v1/projects/$PROJECT_ID" \
  -H "Authorization: Bearer $TRACESPIDER_TOKEN" -H 'content-type: application/json' \
  -d '{"settings":{"emailAlerts":{"recipients":["oncall@example.com"],"triggers":["new","regression"]}}}'
```

Alert emails are plain text and include the error title, environment, release, event count, and a link to the issue. They share the `alertCooldownMinutes` cooldown with webhooks.

### Roles

| Role | Permissions |
|---|---|
| Owner (`owner`) | Everything, including configuring the agent command, managing owners, and enforcing two-factor authentication |
| Admin (`admin`) | Manage projects, invite and disable members, view the audit log, trigger the agent |
| Member (`member`) | View and triage issues, upload source maps, trigger the agent |
| Viewer (`viewer`) | View projects and issues |

Members join through invitation links. A link is valid for 7 days and can be used once. The token is in the URL fragment, so it never reaches server logs. An invitation can add the new member to teams. The system always keeps at least one active owner.

### Teams and project access

The instance is the organization; teams group its members. Owners and admins manage them on the **Members and teams** page or through the API:

- Create a team with a name; its slug (such as `checkout`) is derived from the name or set explicitly, and names it in search and OIDC mappings.
- Add members, and give the team access to projects. A new project can be created for teams with `"teamIds": [...]`.
- Assign issues to a team, and send email alerts to its active members.

By default everyone sees every project, as before. An owner can set **Project access** to "Members and viewers see only their teams' projects" (`PATCH /api/v1/instance/settings` with `{"projectAccess": "teams"}`). Then:

- Members and viewers see and open only the projects of their teams. Owners and admins still see every project, and projects without a team are visible only to them.
- API tokens shrink to what their owner can currently see, like scopes do when a role changes, and a token can only be limited to projects its creator can see.
- Issues can only be assigned to accounts and teams that can open the project.
- Membership and access changes apply on the next request.

Deleting a team removes the access it gave and unassigns its issues. Team changes are recorded in the audit log.

### SCIM provisioning

TraceSpider implements SCIM 2.0 at `https://your-host/scim/v2`, so an identity provider such as Okta or Microsoft Entra ID can create accounts, keep their names and emails current, deactivate them when people leave, and manage teams as groups.

1. As an owner, open **Members and teams**, and under **Security policy → SCIM provisioning** select **Create token**. The token is shown once; only a hash is stored. Creating a new token replaces the old one, and **Turn off** revokes it.
2. In the identity provider, add a SCIM app with the base URL shown there (it uses `TRACESPIDER_PUBLIC_URL`) and the token as the bearer token or "API token".

How provisioned accounts behave:

- Users are accounts and Groups are teams. A user's email is its primary work email, or `userName` when that is an email address. `userName` may differ from the email (Entra ID user principal names, for example) and is used for lookups.
- New accounts are viewers unless the request sends a `roles` value of `admin`, `member`, or `viewer`. The owner role cannot be assigned through SCIM, and an owner's role is never changed by it.
- Provisioned accounts have no password. People sign in with [single sign-on](#single-sign-on-oidc), which matches them by verified email, or with a passkey.
- An existing account with the same email, for example one created from an invitation, is linked to the identity provider instead of duplicated.
- `active: false` disables the account and ends its sessions; its API tokens stop working. `DELETE` removes the account with its sessions, tokens, and team memberships, and unassigns its issues. Neither works on the last active owner.
- Groups create teams with a slug derived from the name. Renaming a group keeps the slug. Deleting a group deletes the team. Which projects a team can open is still set in TraceSpider.
- Supported: `GET`/`POST /Users`, `GET`/`PUT`/`PATCH`/`DELETE /Users/:id`, the same for `/Groups`, `ServiceProviderConfig`, `ResourceTypes`, `Schemas`, `attribute eq "value"` filters on `userName`, `externalId`, `emails.value`, `displayName`, and `id`, paging with `startIndex` and `count` (up to 200), and `excludedAttributes=members`. Bulk operations, sorting, and ETags are not supported. Attributes that TraceSpider doesn't store, such as titles and phone numbers, are accepted and ignored.
- Every change is recorded in the audit log with the actor `scim`.

Use either SCIM groups or `TRACESPIDER_OIDC_TEAM_MAP` for a team's members, not both, or the two will undo each other's changes.

### API tokens

CI, MCP clients, and scripts use tokens starting with `tsp_`, created on the **API Token** page:

- Scopes: `project:read`, `project:write`, `issue:read`, `issue:write`, `artifact:write`, `agent:run`, `agent:configure`. A token cannot exceed its creator's role. If the creator is downgraded or disabled, the token's effective permissions shrink or stop working accordingly.
- Tokens can be limited to specific projects and set to expire after 30 days, 90 days, 1 year, or never.
- A token is shown only once at creation. The database stores only its SHA-256 hash.
- Tokens can be created only from a signed-in session; a token cannot create other tokens. Member management and instance settings also require a signed-in session, so a leaked token cannot bypass two-factor authentication.

`TRACESPIDER_API_TOKEN` is deprecated. If set, it still works as a full-access Bearer token and logs a warning. In production it must be at least 32 characters and cannot be `tracespider-dev`. Switch to API tokens and then remove the variable.

### Audit log

Admins can view the **Audit log** page for successful and failed sign-ins, two-factor changes, token creation and revocation, member invitations and role changes, project changes, issue status changes, and agent triggers, including the actor and IP address.

### Server-side CLI

If someone forgets their password or loses their two-factor device, run these on the server (with the same `TRACESPIDER_DATABASE_URL` as the server):

```bash
tracespider user list
tracespider user create --email bob@example.com --name Bob --role admin
tracespider user reset-password --email bob@example.com   # Generates and prints a new password; --password-stdin reads it from stdin
tracespider user reset-2fa --email bob@example.com        # Also deletes the user's passkeys
# Docker: docker exec -it <container> node apps/server/dist/index.js user reset-password --email bob@example.com
```

Without SMTP, invitation links must be sent manually and password resets go through the CLI. SAML single sign-on is not supported yet.

## Deployment and scaling

### Default: SQLite

Data is written to `.tracespider/tracespider.db` in WAL mode, with no extra services. This suits small to mid-sized products and single-instance deployments.

```bash
docker build -t tracespider .
docker run -p 3000:3000 -v tracespider-data:/data \
  -e TRACESPIDER_PUBLIC_URL=https://errors.example.com \
  -e TRACESPIDER_DATABASE_URL=/data/tracespider.db tracespider
```

In SQLite mode, if `TRACESPIDER_SECRET_KEY` is not set, a `secret.key` file (mode 0600) is generated next to the database. Back it up together with the database. If it is lost, existing two-factor secrets cannot be decrypted and must be reset with the CLI.

### HTTPS and reverse proxies

Public deployments should be served over HTTPS; otherwise the session cookie cannot be marked `Secure`. When running behind Nginx, Caddy, or a load balancer:

- Set `TRACESPIDER_PUBLIC_URL` to the URL browsers use. It is used for the DSNs, invitation links, the CSRF origin check, and deciding whether cookies are `Secure`.
- Set `TRACESPIDER_TRUST_PROXY`. Otherwise every request appears to come from the proxy's IP, and rate limits apply to the proxy. Accepted values are `true` (trust all proxy headers), a hop count such as `1`, or a comma-separated list of proxy IPs/CIDRs. **Don't enable it without a proxy**, or clients can spoof `X-Forwarded-For` to bypass rate limits.

### Horizontal scaling: Postgres

```bash
export TRACESPIDER_DATABASE_URL='postgresql://user:password@postgres:5432/tracespider'
export TRACESPIDER_DB_POOL_SIZE=10
export TRACESPIDER_SECRET_KEY="$(openssl rand -base64 32)"   # Use the same value on every instance
npm start
```

All instances share Postgres. The API is stateless, and agent jobs are claimed through database state. Write volume is controlled by sampling in both the SDK and the project, and by `TRACESPIDER_INGEST_PER_MINUTE` (default 600 per minute per project per instance). Release Health sessions have their own limit, `TRACESPIDER_SESSIONS_PER_MINUTE` (default 6000), so page-view traffic never uses up the error quota. With multiple instances, the rate limits are per-instance quotas. For a strict global quota, rate-limit at a gateway in front of the API.

Common environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` / `HOST` | `3000` / `0.0.0.0` | HTTP listener |
| `TRACESPIDER_DATABASE_URL` | `.tracespider/tracespider.db` | SQLite file or Postgres URL |
| `TRACESPIDER_PUBLIC_URL` | Request origin | Public URL used for the DSNs, invitation links, CSRF checks, and secure cookies; required behind a reverse proxy and for the GitHub Actions agent runner |
| `TRACESPIDER_SECRET_KEY` | SQLite: auto-generated `secret.key` | Encrypts two-factor secrets and derives the setup code; at least 32 characters. Required for Postgres in production, and must be the same on every instance |
| `TRACESPIDER_SECRET_KEY_FILE` | `secret.key` in the database directory | Location of the key file when `TRACESPIDER_SECRET_KEY` is not set |
| `TRACESPIDER_TRUST_PROXY` | Off | Trust forwarded IP/protocol headers: `true`, a hop count, or a list of proxy IPs/CIDRs |
| `TRACESPIDER_ADMIN_EMAIL` / `TRACESPIDER_ADMIN_PASSWORD` / `TRACESPIDER_ADMIN_NAME` | None | Create the owner on startup when there are no accounts |
| `TRACESPIDER_AUTH_PASSWORD_ENABLED` | `true` | Set to `false` to allow only single sign-on and passkeys (requires OIDC) |
| `TRACESPIDER_SMTP_HOST` / `_PORT` / `_SECURE` / `_USER` / `_PASSWORD` / `_FROM` | None / `587` / `true` when the port is 465 | Outgoing email over SMTP; FROM is required when HOST is set |
| `TRACESPIDER_SMTP_REQUIRE_TLS` | `true` | Whether connections without implicit TLS must upgrade with STARTTLS |
| `TRACESPIDER_OIDC_ISSUER` / `_CLIENT_ID` / `_CLIENT_SECRET` | None | OIDC single sign-on; requires `TRACESPIDER_PUBLIC_URL` |
| `TRACESPIDER_OIDC_DISPLAY_NAME` / `_SCOPES` | `SSO` / `openid email profile` | Sign-in button label and requested scopes |
| `TRACESPIDER_OIDC_ALLOWED_DOMAINS` / `_AUTO_CREATE` / `_DEFAULT_ROLE` | None / `true` when domains are set / `viewer` | Automatic sign-up rules |
| `TRACESPIDER_OIDC_ROLE_CLAIM` / `_ROLE_MAP` | None | Sync roles from groups, e.g. `groups` and `admins=admin,devs=member` |
| `TRACESPIDER_OIDC_TEAM_MAP` | None | Sync team memberships from the groups claim, e.g. `devs=checkout,sre=oncall`; requires `TRACESPIDER_OIDC_ROLE_CLAIM` |
| `TRACESPIDER_OIDC_ALLOW_UNVERIFIED_EMAIL` | `false` | Trust emails without `email_verified` (Entra ID and others) |
| `TRACESPIDER_RETENTION_DAYS` | `30` | Days to keep raw events, session replays, and Release Health sessions; issues are kept |
| `TRACESPIDER_STATS_RETENTION_DAYS` | `90` | Days to keep hourly event counts, and the affected-user fingerprints of issues not seen in that time; never shorter than `TRACESPIDER_RETENTION_DAYS` |
| `TRACESPIDER_EVENTS_PER_ISSUE_HOUR` | `100` | Events per issue and hour stored in full before sampling starts; `0` stores every event |
| `TRACESPIDER_ARTIFACT_DIR` | `.tracespider/artifacts` | Gzipped source map directory in SQLite mode, when S3 storage is not configured |
| `TRACESPIDER_S3_BUCKET` | None | Store source maps and session replays in this S3-compatible bucket; see [Object storage: S3](#object-storage-s3) |
| `TRACESPIDER_S3_REGION` / `_ENDPOINT` | `AWS_REGION` or `us-east-1` / `https://s3.<region>.amazonaws.com` | Region and service URL for other S3-compatible services |
| `TRACESPIDER_S3_ACCESS_KEY_ID` / `_SECRET_ACCESS_KEY` / `_SESSION_TOKEN` | The `AWS_*` equivalents | Credentials for the bucket |
| `TRACESPIDER_S3_FORCE_PATH_STYLE` / `_PREFIX` | `false` / None | Path-style addressing (MinIO), and a key prefix for a shared bucket |
| `TRACESPIDER_CLICKHOUSE_URL` | None | Keep raw events in ClickHouse, e.g. `https://user:password@host:8443/database`; see [Raw events in ClickHouse](#raw-events-in-clickhouse) |
| `TRACESPIDER_INGEST_PER_MINUTE` | `600` | Ingest limit per project per instance |
| `TRACESPIDER_INGEST_CONCURRENCY` | `4` | Postgres only: ingest batches each instance writes in parallel. Keep it below `TRACESPIDER_DB_POOL_SIZE` so API requests still get connections. SQLite always writes one batch at a time |
| `TRACESPIDER_SESSIONS_PER_MINUTE` | `6000` | Release Health session limit per project per instance |
| `TRACESPIDER_REPLAY_SEGMENTS_PER_MINUTE` | `600` | Session replay upload limit per project per instance |
| `TRACESPIDER_API_TOKEN` | None | Deprecated full-access Bearer token, kept only for older deployments; also accepted as the setup code |

Busy issues don't store every event. Each issue stores its first `TRACESPIDER_EVENTS_PER_ISSUE_HOUR` events of an hour in full. After that, the k-th event of the hour is stored with probability limit/k, so an issue with 40,000 events in an hour stores about 700 of them, spread over the hour. Every event is still counted in the issue's totals, hourly chart, affected users, and alerts, and the event that creates or reopens an issue is always stored.

Retention cleanup runs at startup and then hourly, in batches of 2,000 rows, until nothing older than the cutoff remains.

### Object storage: S3

Set a bucket to keep uploaded source maps and session replay recordings in S3-compatible object storage instead of the database or the local disk. This keeps the database small and lets every instance read the same artifacts without a shared volume. TraceSpider signs requests itself (Signature Version 4), so no AWS SDK is installed.

```bash
export TRACESPIDER_S3_BUCKET=tracespider-artifacts
export TRACESPIDER_S3_REGION=eu-west-1
export TRACESPIDER_S3_ACCESS_KEY_ID=...
export TRACESPIDER_S3_SECRET_ACCESS_KEY=...
# Other services: set the endpoint. MinIO also needs path-style addressing.
export TRACESPIDER_S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com   # Cloudflare R2 (region: auto)
export TRACESPIDER_S3_ENDPOINT=http://minio:9000 TRACESPIDER_S3_FORCE_PATH_STYLE=true
export TRACESPIDER_S3_PREFIX=prod/     # Optional, to share a bucket
```

- The standard `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, and `AWS_REGION` variables are used when the `TRACESPIDER_S3_*` ones are not set. Instance roles (IMDS, ECS, IRSA) are not supported; use access keys.
- The keys need `s3:PutObject`, `s3:GetObject`, and `s3:DeleteObject` on the bucket.
- Objects are gzip-compressed and stored under `artifacts/` and `replays/`. Artifact keys are hashes, so release and file names never appear in them.
- Source maps uploaded before the bucket was set stay readable from the database or `TRACESPIDER_ARTIFACT_DIR`, and older replay recordings stay readable from the database.
- Retention cleanup deletes the objects of expired replays before their database rows. If the bucket is unreachable, the rest of the cleanup still runs, the log reports the failure, and replays are tried again the next hour. A lifecycle rule that expires `replays/` a few days after `TRACESPIDER_RETENTION_DAYS` is a sensible safety net.
- If you remove the bucket settings later, recordings and source maps in the bucket are no longer read, and cleanup no longer deletes them.
- If an upload fails, the replay segment or source map upload answers `503` and the client retries; nothing points to a missing object.

### Raw events in ClickHouse

For high event volumes, set `TRACESPIDER_CLICKHOUSE_URL` to keep raw events in ClickHouse. Issues, counts, hourly charts, tags, alerts, and everything else stay in SQLite or Postgres, so the dashboard and API work as before. TraceSpider talks to the ClickHouse HTTP interface directly; no client library is installed.

```bash
export TRACESPIDER_CLICKHOUSE_URL='https://tracespider:password@clickhouse.internal:8443/tracespider'
```

- The URL holds the user, password, and database (`default` when the path is empty). On startup TraceSpider creates the database if it is missing and the `tracespider_events` table. The user needs `CREATE TABLE`, `INSERT`, `SELECT`, and `ALTER TABLE ... DROP PARTITION` on the database, and `CREATE DATABASE` only if the database does not exist yet.
- Events are written in batches about once a second, because ClickHouse handles few large inserts much better than many small ones. Buffered events are already visible in the dashboard, the API, and duplicate checks.
- If ClickHouse is unreachable, ingest, issues, counts, and alerts keep working, and up to 64 MB of raw events wait in memory and are written once it is back. Meanwhile issue pages show only the buffered events, and a retried event is recognized only while it is still buffered. Beyond that, the oldest buffered events are dropped and the log says how many. Events still in the buffer when the process is killed are lost; a normal shutdown writes them first.
- Retention drops whole days: events are partitioned by the day they arrived, so they are kept for up to a day longer than `TRACESPIDER_RETENTION_DAYS`.
- Events stored in the SQL database before ClickHouse was configured stay readable until retention removes them.
- With several instances, a client retry that reaches another instance within a second of the original can be counted twice; ClickHouse still keeps one copy of the event.

### Schema changes and upgrades

Postgres tables are created automatically. Later schema changes run in version order through the `schema_migrations` table, and an advisory lock serializes migrations when several instances start at once. Back up the database before upgrading. When the grouping algorithm changes, existing issues keep receiving their events: the first matching event moves an issue to its new fingerprint, so an upgrade does not reopen every active error as a new issue.

## HTTP API

Management endpoints accept a signed-in session cookie or an `Authorization: Bearer tsp_...` API token; the required permissions are described above. Ingest endpoints use only the project's public ingest key.

- `GET /api/v1/auth/session`, `POST /api/v1/auth/setup|login|mfa|logout`: Setup, sign-in, two-factor verification, and sign-out.
- `POST /api/v1/auth/password`, `GET /api/v1/auth/2fa`, `POST /api/v1/auth/2fa/setup|enable|disable|recovery-codes`: Your own account security settings (session only).
- `GET/POST /api/v1/tokens`, `DELETE /api/v1/tokens/:id`: API tokens (session only).
- `GET /api/v1/users`, `PATCH /api/v1/users/:id`, `GET/POST /api/v1/invites` (`teamIds` adds the new member to teams), `DELETE /api/v1/invites/:id`, `GET /api/v1/audit-logs`: Member management and audit log (`member:manage`, session only).
- `GET /api/v1/teams` (`project:read`; each team's members and the projects you can see), `POST /api/v1/teams`, `PATCH/DELETE /api/v1/teams/:teamId`, `PUT/DELETE /api/v1/teams/:teamId/members/:userId`, `PUT/DELETE /api/v1/teams/:teamId/projects/:projectId`: Teams (`member:manage`, session only for changes). See [Teams and project access](#teams-and-project-access).
- `POST /api/v1/auth/invite/lookup|accept`: Look up and accept invitations.
- `POST /api/v1/auth/password-reset`, `POST /api/v1/auth/password-reset/confirm`: Password reset by email.
- `GET /api/v1/auth/oidc/start`, `GET /api/v1/auth/oidc/callback`: OIDC single sign-on.
- `POST /api/v1/auth/passkey/options|verify`: Passkey sign-in. `GET/POST /api/v1/auth/passkeys`, `POST /api/v1/auth/passkeys/options`, `DELETE /api/v1/auth/passkeys/:id`: Manage your own passkeys (session only).
- `GET/PATCH /api/v1/instance/settings`, `POST /api/v1/instance/email/test`: Instance security policy (`require2fa`, `projectAccess`), email status, and test email (owner).
- `GET /api/v1/instance/scim`, `POST/DELETE /api/v1/instance/scim/token`: SCIM status and base URL, and creating (shown once) or revoking the SCIM token (owner, session only).
- `/scim/v2/Users`, `/scim/v2/Groups`, `/scim/v2/ServiceProviderConfig`, `/scim/v2/ResourceTypes`, `/scim/v2/Schemas`: SCIM 2.0 provisioning with `Authorization: Bearer tss_...`; see [SCIM provisioning](#scim-provisioning).
- `POST /api/v1/:projectId/events`: A single event or `{events:[...]}` (up to 100), with the `X-TraceSpider-Key` header or `?public_key=`. The body may be `application/json` or JSON sent as `text/plain` (what `navigator.sendBeacon` uses), compressed with gzip, br, or deflate. All events of a request are written in one batch. If they cannot be stored, the response is `503` with `Retry-After`, and SDKs retry.
- `POST /api/v1/:projectId/envelope`, `POST /api/:projectId/envelope/`: Sentry Envelope, authenticated with `X-Sentry-Auth` or the `?sentry_key=` query parameter that Sentry browser SDKs use; gzip, br, and deflate supported. Event and session items are ingested; attachments, transactions, replays, and client reports are skipped. See [Sentry SDKs](#sentry-sdks).
- `POST /api/:projectId/store/`: A single Sentry event as JSON, for older Sentry SDKs, with the same authentication.
- `POST /v1/logs`: OTLP/JSON Logs, with `X-TraceSpider-Key`; Protobuf is not supported. Only records with an `exception.*` attribute or a severity of ERROR or higher become events (the response reports the rest as `filtered`). Severities follow `severityNumber`, falling back to `severityText`, and the record's `traceId` links the event to its trace.
- `POST /api/v1/:projectId/sessions`: Release Health session counts. The crash-free rate covers sessions started in the last 7 days.
- `POST /api/v1/:projectId/replays/:replayId/segments/:segment`: One part of a session replay, `{events:[...]}`, with `X-TraceSpider-Key`; gzip supported. Repeated segments are ignored; a replay over its limit answers `413`.

Ingest endpoints accept the project ID or its numeric `ingest_id` as `:projectId`, and allow cross-origin requests; other endpoints don't.
- `POST /api/mcp`: MCP Streamable HTTP JSON-RPC.
- `GET/POST /api/v1/projects`, `PATCH /api/v1/projects/:id`: Project management. `GET` lists the projects you can see; `POST` takes an optional `teamIds`.
- `GET /api/v1/projects/:id/stats`: Summary metrics.
- `GET /api/v1/projects/:id/issues?status=unresolved&query=foo&sort=events`: Issue search; see [Issue search](#issue-search). An invalid search answers `400` with `code: "invalid_search"`.
- `GET/PATCH /api/v1/projects/:id/issues/:issueId`: Issue details with its 20 latest stored events; change `status`, `resolveIn`, `ignoreUntil`, and `assignee` (see [Issue workflow](#issue-workflow)).
- `GET .../issues/:issueId/events?before=<ISO time>&limit=20`: Older stored events, newest first.
- `GET /api/v1/projects/:id/replays/:replayId`: A session replay and all its recorded events (`issue:read`). An event's replay ID is in `contexts.replay.replay_id`.
- `GET /api/v1/assignees?projectId=<id>`: Active accounts and teams that issues can be assigned to; with `projectId`, only those that can open that project (`issue:read`).
- `GET .../issues/:issueId/tags`: The 10 most common values of each tag, with each tag's total and number of distinct values.
- `GET .../issues/:issueId/stats?hours=168`: The issue's events per hour (up to 90 days).
- `GET .../issues/:issueId/events/:eventId/ai`: AI Markdown; `?format=json` returns the structured event.
- `PUT /api/v1/artifacts/:projectId/:release/:name`: Upload a source map; the name may include nested paths.
- `GET/POST /api/v1/projects/:id/alert-rules`, `PATCH/DELETE .../alert-rules/:ruleId`, `POST .../alert-rules/:ruleId/test`: Alert rules; see [Alert rules](#alert-rules).
- `POST .../issues/:issueId/agent-runs`, `GET .../agent-runs`: Agent jobs.
- `GET /api/v1/agent-runs/:runId`, `POST /api/v1/agent-runs/:runId/result`: For GitHub Actions workflows: read a job's prompt and report its result, with `Authorization: Bearer tsr_...` (the job token from the dispatch payload). The result is `{status, pr_url, branch, analysis, output, error, external_url}`, where `status` is `running` (only links the workflow run), `succeeded`, or `failed`.
- `GET /api/health`: Liveness plus database and agent status.

Webhook JSON requests carry `X-TraceSpider-Timestamp` and `X-TraceSpider-Signature: sha256=...`. The signed content is `timestamp.body`, and the key is the project's `alertWebhook.secret` or the alert rule channel's `secret`. The body has `type` (`issue.new`, `issue.regression`, `issue.spike`, or `issue.frequency`), `project`, `issue`, and `event`; alert rule webhooks add `rule`, `link` (when `TRACESPIDER_PUBLIC_URL` is set), and, for frequency alerts, `frequency` with the `count` in the window. The secret is encrypted with `TRACESPIDER_SECRET_KEY` before it is stored, and the API never returns it. Plaintext secrets left by earlier versions are encrypted automatically on startup. If the key file is lost or replaced, TraceSpider cannot decrypt the secret and stops sending that project's webhooks instead of sending unsigned alerts. Set `alertWebhook.secret` again to resume.

## Design research and trade-offs

The design draws on proven features described in official documentation: [Sentry issue fingerprint grouping](https://docs.sentry.io/product/issues/issue-details/error-issues/), [Sentry breadcrumbs](https://docs.sentry.io/product/issues/issue-details/breadcrumbs/) and [source maps](https://docs.sentry.io/platforms/javascript/sourcemaps/), [Rollbar telemetry](https://docs.rollbar.com/docs/rollbarjs-telemetry) and [custom grouping](https://docs.rollbar.com/docs/custom-grouping), and [Bugsnag user impact](https://docs.bugsnag.com/platforms/javascript/automatically-captured-data/) and [error grouping](https://docs.bugsnag.com/product/error-grouping/).

TraceSpider focuses on actionable errors and does not try to replace a full APM or logging platform. It stores raw event JSON (a sample of it for busy issues), hourly aggregate buckets, and a small set of indexed fields. Writes use 25 ms / 200-event micro-batches with pre-aggregation for hot issues. Each batch is written with a fixed number of multi-row statements however many issues it touches, and with Postgres each instance writes several batches in parallel. An ingest request is answered only after its events are committed, so an accepted event is not lost when an instance stops; a request that fails before that is retried by the SDK. Mobile dSYM/ProGuard, SAML single sign-on, OTLP Protobuf, issue comments, and manual issue merge/split are not in the current version. S3-compatible object storage and ClickHouse are optional and off by default; Redis/Kafka and Postgres partitioning are not supported. None of them is a hidden dependency of the default deployment, and TraceSpider makes no throughput promises it has not measured.

## Development and verification

Every code commit must update the `[Unreleased]` section of the root [CHANGELOG.md](CHANGELOG.md), recording user-facing changes under the Keep a Changelog categories. On release, move them under the corresponding version. Public SDK version numbers and the per-package CHANGELOGs are managed by Changesets, while the root CHANGELOG tracks the whole repository.

```bash
npm run build
npm test
npm run bench   # Ingest throughput through the HTTP route, in process, on a temporary SQLite database

# Run the server tests against Postgres; every test app gets its own schema in this database
TRACESPIDER_TEST_DATABASE_URL=postgresql://postgres@localhost:5432/tracespider_test npm run test --workspace @tracespider/server

# Also run the object storage and event store tests against real services (each run uses its own prefix or database)
TRACESPIDER_TEST_S3_BUCKET=tracespider TRACESPIDER_TEST_S3_ENDPOINT=http://localhost:9000 TRACESPIDER_TEST_S3_FORCE_PATH_STYLE=true \
TRACESPIDER_TEST_S3_ACCESS_KEY_ID=... TRACESPIDER_TEST_S3_SECRET_ACCESS_KEY=... \
TRACESPIDER_TEST_CLICKHOUSE_URL=http://user:password@localhost:8123 npm run test --workspace @tracespider/server
```

`npm test` runs the core, SDK, CLI, and server tests (Node's built-in test runner); CI runs them on every push. Core and SDK tests cover redaction, grouping, delivery and backoff, duplicate limits, and trace context. SDK tests record pages in happy-dom and check masking, blocking, DOM changes, input, navigation, style rules, and that recordings are only sent after an error. CLI tests check that debug ID injection keeps every mapping exact, build real Rollup, Vite, webpack, and esbuild projects with the plugins, and cover file discovery, uploads, retries, and the command line; a server test uploads with the CLI and resolves events by debug ID and by release and path. Replay tests rebuild recorded pages in the dashboard player after every kind of DOM change, check that the player never rebuilds script, event handlers, frames, or unsafe URLs, and cover replay uploads, limits, the AI log, the player frame's security headers, and retention. Server ingest tests cover beacon bodies, batching, storage failures, Sentry envelopes, events and sessions sent by the Sentry SDK client from `@sentry/core`, the legacy Sentry store endpoint, OTLP logs, per-file source maps, issues from the previous grouping algorithm, sessions, spike alerts, event sampling, batches that span many issues, parallel batch writes, and retention cleanup. Issue tests cover user agent parsing, tags, the search syntax, facets, resolving in a release, conditional ignore, assignment, late events, and event paging. Alert tests cover rule validation, chat payload escaping and signing, frequency rules, channel tests, encrypted channel storage, and shared cooldowns. CI runs the server tests on SQLite and on Postgres. Server tests also cover setup, sign-in rate limiting, CSRF, two-factor authentication, invitations, roles, API token permissions, email alerts and password reset, OIDC (with a built-in mock identity provider), passkeys (with a software authenticator), SCIM provisioning with Okta- and Entra ID-style requests, and webhook secret encryption. Storage tests check request signing against the AWS Signature Version 4 examples, replay and source map storage in objects, failed uploads, and cleanup, and run raw events through an event store with batching, duplicate checks, outages, older SQL events, and retention; set the variables above to run them against a real bucket and ClickHouse server. Before a release, verify the full ingest → issue → AI log → regression flow, and verify the agent's isolated changes and no-change guard in a temporary Git repository. The Postgres adapter uses the same Store implementation; run the Postgres suite above before changing SQL.
