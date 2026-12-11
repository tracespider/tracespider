# @tracespider/core

## 0.2.0

### Minor Changes

- 81e5a62: Agent root-cause context and GitHub Actions runner types.
  
  - `formatAiContext()` takes an optional fifth argument, `extras`, with `replay`, `introduced` (the release and commit where the issue started, and the release before it), and `attempts` (earlier fix jobs and their outcome). The log adds "Where it started" and "Previous fix attempts" sections, and asks agents to find the root cause first.
  - New types `AiContextExtras`, `AiIntroducedContext`, and `AiFixAttempt`.
  - Project agent settings add `runner` (`local` or `github`), the `analysis` mode, `resolveOnMerge`, and `github` (`repository`, write-only `token`, `eventType`, `apiUrl`).
  - `AgentRun` adds `runner`, `analysis`, `pr_state`, `pr_merged_at`, and `external_url`.
- 3911db8: Grouping, redaction, and delivery fixes.
  
  - `fingerprintEvent` ignores build hashes, script hosts, minified function names, and source context, so new deploys and late source map uploads no longer create new issues. `legacyFingerprintEvent` returns the previous fingerprint so servers can migrate existing issues.
  - Redaction matches whole words in field names: `accessToken` and `x-api-key` are filtered, `className` and `tokenizer` are not. New `isSensitiveKey` and `sanitizeQueryString` exports; `request.query_string` keeps its original form.
  - New `debug_meta.images` event field for per-script source map debug IDs. The browser SDK fills it from IDs injected by build tools. The event-level `debug_id` is deprecated.
  - `flush()` waits for events still in `beforeSend`, so Node.js crash events are no longer lost on exit.
  - The SDK sends nothing during a `Retry-After` or backoff period.
  - New `maxDuplicatesPerMinute` option (10 in the browser, unlimited in Node.js) drops identical errors from loops.
  - Trace IDs are scoped to a page view in the browser and to a request in Node.js; outgoing calls outside a request no longer link unrelated errors.
  - The Node.js SDK raises `Error.stackTraceLimit` to 50.
- 28aaba8: Issue search and sorting types.
  
  - `IssueFilters.query` documents the issue search syntax, and the new `IssueFilters.sort` (`IssueSort`: `last_seen`, `first_seen`, `events`, or `users`) sets the order.
  - `formatAiContext` lists the browser with its major version (for example `Chrome 126`) in the event profile when the event has a parsed browser version.
- 8b257a6: `Issue` adds optional `assignee_id`, `resolved_in` (`{ mode: 'release' | 'next_release', release }`), and `ignore_until` (`{ time?, event_count?, affected_users? }`) fields for assignment, resolving in a release, and conditional ignore.
- 9295beb: `Project['settings']` adds the optional `emailAlerts` field (`recipients` and `triggers`) for server-side email alerts.
- 8da9114: `Project` adds an optional numeric `ingest_id`. Ingest endpoints accept it in place of the project ID, and Sentry SDK DSNs end with it.
- 4b94c94: Session replay.
  
  - `@tracespider/sdk/replay` exports `replayIntegration()`, which records the page and uploads the activity around each captured error, with text and form values masked and media blocked by default, and `ReplayRecorder`, the recorder it uses.
  - `BrowserOptions.integrations` runs optional integrations, and `client.on('event' | 'queued', callback)` lets them see and change captured events.
  - The browser SDK no longer records its own requests to the TraceSpider server, such as the session request, as HTTP breadcrumbs.
  - Core adds the replay format types (`ReplayEvent`, `ReplayNode`), `summarizeReplay()`, and a `replay` field in the new `extras` argument of `formatAiContext()` that adds the recorded user actions to the reproduction log.
- 9b01a3a: `Issue` adds `assignee_team_id`, the team an issue is assigned to. An issue is assigned to an account or a team, not both.
