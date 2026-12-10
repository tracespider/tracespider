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
  environment: 'production',
  sampleRate: 1,
  maxBreadcrumbs: 50,
});

setUser({ id: 'user-123' });
addBreadcrumb({ category: 'checkout', message: 'Submitted order' });
```

默认捕获全局错误、未处理 Promise、点击、导航、Fetch 和 Console 轨迹。Cookie、Authorization、Token、密码等默认过滤；可通过 `denyKeys` 和 `beforeSend` 扩展。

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

Serverless 或短生命周期任务退出前调用 `await flush()`。DSN 只拥有事件写入权限，不是管理 API Token；生产环境仍应配置允许来源。完整服务端部署和 Source Map 配置见项目根 README。
