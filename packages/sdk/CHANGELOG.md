# @tracespider/sdk

## 0.2.0

### Minor Changes

- 3911db8: Grouping, redaction, and delivery fixes.
  
  - `fingerprintEvent` ignores build hashes, script hosts, minified function names, and source context, so new deploys and late source map uploads no longer create new issues. `legacyFingerprintEvent` returns the previous fingerprint so servers can migrate existing issues.
  - Redaction matches whole words in field names: `accessToken` and `x-api-key` are filtered, `className` and `tokenizer` are not. New `isSensitiveKey` and `sanitizeQueryString` exports; `request.query_string` keeps its original form.
  - New `debug_meta.images` event field for per-script source map debug IDs. The browser SDK fills it from IDs injected by build tools. The event-level `debug_id` is deprecated.
  - `flush()` waits for events still in `beforeSend`, so Node.js crash events are no longer lost on exit.
  - The SDK sends nothing during a `Retry-After` or backoff period.
  - New `maxDuplicatesPerMinute` option (10 in the browser, unlimited in Node.js) drops identical errors from loops.
  - Trace IDs are scoped to a page view in the browser and to a request in Node.js; outgoing calls outside a request no longer link unrelated errors.
  - The Node.js SDK raises `Error.stackTraceLimit` to 50.
- 4b94c94: Session replay.
  
  - `@tracespider/sdk/replay` exports `replayIntegration()`, which records the page and uploads the activity around each captured error, with text and form values masked and media blocked by default, and `ReplayRecorder`, the recorder it uses.
  - `BrowserOptions.integrations` runs optional integrations, and `client.on('event' | 'queued', callback)` lets them see and change captured events.
  - The browser SDK no longer records its own requests to the TraceSpider server, such as the session request, as HTTP breadcrumbs.
  - Core adds the replay format types (`ReplayEvent`, `ReplayNode`), `summarizeReplay()`, and a `replay` field in the new `extras` argument of `formatAiContext()` that adds the recorded user actions to the reproduction log.

### Patch Changes

- Updated dependencies [81e5a62]
- Updated dependencies [3911db8]
- Updated dependencies [28aaba8]
- Updated dependencies [8b257a6]
- Updated dependencies [9295beb]
- Updated dependencies [8da9114]
- Updated dependencies [4b94c94]
- Updated dependencies [9b01a3a]
  - @tracespider/core@0.2.0
