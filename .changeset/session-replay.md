---
"@tracespider/sdk": minor
"@tracespider/core": minor
---

Session replay.

- `@tracespider/sdk/replay` exports `replayIntegration()`, which records the page and uploads the activity around each captured error, with text and form values masked and media blocked by default, and `ReplayRecorder`, the recorder it uses.
- `BrowserOptions.integrations` runs optional integrations, and `client.on('event' | 'queued', callback)` lets them see and change captured events.
- The browser SDK no longer records its own requests to the TraceSpider server, such as the session request, as HTTP breadcrumbs.
- Core adds the replay format types (`ReplayEvent`, `ReplayNode`), `summarizeReplay()`, and a `replay` field in the new `extras` argument of `formatAiContext()` that adds the recorded user actions to the reproduction log.
