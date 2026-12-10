# @tracespider/core

TraceSpider's shared event protocol and diagnostic utilities, installed automatically with `@tracespider/sdk`. It includes the event types, exception parsing, redaction, issue fingerprinting, and formatting for AI reproduction context.

Most applications only need to install:

```bash
npm install @tracespider/sdk
```

Use this package directly only when building a custom collector or a TraceSpider integration. It is ESM-only, ships TypeScript type declarations, and is released under the MIT license.
