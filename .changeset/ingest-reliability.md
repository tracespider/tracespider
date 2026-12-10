---
"@tracespider/core": minor
"@tracespider/sdk": minor
---

Grouping, redaction, and delivery fixes.

- `fingerprintEvent` ignores build hashes, script hosts, minified function names, and source context, so new deploys and late source map uploads no longer create new issues. `legacyFingerprintEvent` returns the previous fingerprint so servers can migrate existing issues.
- Redaction matches whole words in field names: `accessToken` and `x-api-key` are filtered, `className` and `tokenizer` are not. New `isSensitiveKey` and `sanitizeQueryString` exports; `request.query_string` keeps its original form.
- New `debug_meta.images` event field for per-script source map debug IDs. The browser SDK fills it from IDs injected by build tools. The event-level `debug_id` is deprecated.
- `flush()` waits for events still in `beforeSend`, so Node.js crash events are no longer lost on exit.
- The SDK sends nothing during a `Retry-After` or backoff period.
- New `maxDuplicatesPerMinute` option (10 in the browser, unlimited in Node.js) drops identical errors from loops.
- Trace IDs are scoped to a page view in the browser and to a request in Node.js; outgoing calls outside a request no longer link unrelated errors.
- The Node.js SDK raises `Error.stackTraceLimit` to 50.
