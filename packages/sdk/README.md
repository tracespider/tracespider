# @tracespider/sdk

The TraceSpider error monitoring SDK for browsers and Node.js. It automatically captures exceptions, stack traces, user activity breadcrumbs, requests, device information, and release context, and redacts sensitive data before sending.

## Installation

```bash
npm install @tracespider/sdk
```

The package is ESM-only. It requires Node.js 18+ at runtime. In the browser, it needs modern ES modules, Fetch, and optionally `crypto.randomUUID`.

## Browser

```ts
import { init, setUser, addBreadcrumb } from '@tracespider/sdk';

init({
  dsn: 'https://PUBLIC_KEY@errors.example.com/api/v1/PROJECT_ID',
  release: 'web@1.0.0',
  commit: 'GIT_COMMIT_SHA',
  environment: 'production',
  tracePropagationTargets: ['https://api.example.com'],
  sampleRate: 1,
  maxBreadcrumbs: 50,
});

setUser({ id: 'user-123' });
addBreadcrumb({ category: 'checkout', message: 'Submitted order' });
```

By default, the SDK captures global errors, unhandled promise rejections, semantic clicks, navigation, Fetch/XHR, error response summaries, and console breadcrumbs, and links them to the backend through W3C `traceparent`. It also provides `captureReactError()`, `createVueErrorHandler()`, and an optional DOM structure summary. Cookies, Authorization headers, tokens, passwords, and similar values are filtered by default; extend the filtering with `denyKeys` and `beforeSend`. On initialization, the SDK reports one session per release for the crash-free session rate.

### Session replay

```ts
import { init } from '@tracespider/sdk';
import { replayIntegration } from '@tracespider/sdk/replay';

init({ dsn: 'https://PUBLIC_KEY@errors.example.com/api/v1/PROJECT_ID', integrations: [replayIntegration()] });
```

The replay integration records the page and sends the recording only when an error is captured: up to `bufferSeconds` (default 60) before the error and `recordAfterErrorSeconds` (default 30) after it. Text and form values are masked and images, video, and audio are blocked by default (`maskAllText`, `maskAllInputs`, `blockAllMedia`); use `data-ts-unmask`, `data-ts-mask`, and `data-ts-block` attributes or the `unmask`, `mask`, and `block` selector options to change that per element. `sampleRate` sets the share of page views that record. The recorder is only bundled when you import `@tracespider/sdk/replay`.

## Node.js / Express

```ts
import express from 'express';
import { init, requestHandler, errorHandler } from '@tracespider/sdk/node';

init({ dsn: process.env.TRACESPIDER_DSN!, release: 'api@1.0.0' });
const app = express();
app.use(requestHandler());
app.get('/', async () => { throw new Error('Example'); });
app.use(errorHandler());
```

On Node, the SDK attaches readable local source lines around each frame and breadcrumbs for outgoing Fetch requests. It gzips payloads automatically. Network errors, 429, and 5xx responses are retried with bounded exponential backoff; other 4xx responses are not retried. Call `await flush()` before a serverless function or short-lived job exits. The DSN can only write events and is not a management API token, but you should still configure allowed origins in production. See the root README of the project for full server deployment and source map setup.
