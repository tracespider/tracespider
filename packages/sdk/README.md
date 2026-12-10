# @tracespider/sdk

TraceSpider 的浏览器与 Node.js 错误监控 SDK。自动采集异常、调用栈、用户操作轨迹、请求、设备和 Release 上下文，并在发送前脱敏。

## 安装

```bash
npm install @tracespider/sdk
```

包为 ESM；Node.js 运行时要求 18+，浏览器需要支持现代 ES Modules、Fetch 和可选的 `crypto.randomUUID`。

## 浏览器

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

默认捕获全局错误、未处理 Promise、语义化点击、导航、Fetch/XHR、错误响应摘要和 Console 轨迹，并通过 W3C `traceparent` 串联后端。提供 `captureReactError()`、`createVueErrorHandler()` 和可选 DOM 结构摘要。Cookie、Authorization、Token、密码等默认过滤；可通过 `denyKeys` 和 `beforeSend` 扩展。初始化时每个 Release 上报一次 Session，用于无崩溃会话率。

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

Node 端会附加可读的本地源码前后行和出站 Fetch 面包屑。SDK 自动 gzip，网络错误、429 和 5xx 采用有限指数退避，其他 4xx 不重试。Serverless 或短生命周期任务退出前调用 `await flush()`。DSN 只拥有事件写入权限，不是管理 API Token；生产环境仍应配置允许来源。完整服务端部署和 Source Map 配置见项目根 README。
