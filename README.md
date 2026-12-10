# TraceSpider

轻量、可自托管、AI 原生的错误监控。一个进程即可完成采集、聚合、检索和展示；需要扩展时切换 Postgres 并水平运行多个无状态 API/Worker 实例，不需要 Kafka、Elasticsearch 或独立前端服务。

## 已实现能力

- **完整采集**：浏览器全局错误、未处理 Promise、Node 异常；Error.cause 异常链、原始及还原调用栈、用户、Session、Trace、请求、自定义 tags/contexts/extra。
- **出错路径**：语义化点击、SPA/浏览器导航、Fetch/XHR 状态、耗时与错误响应摘要、Console 和自定义面包屑；React/Vue 组件上下文、Node 本地源码与出站请求、W3C `traceparent` 前后端关联。
- **降噪与诊断**：环境隔离指纹、跨浏览器文案归一化、自定义 fingerprint、影响用户数、入站噪声过滤、Release 关联、解决后回归重开、搜索与状态过滤。
- **生产调试**：路径或 Debug ID Source Map 还原、LRU 缓存、源码前后各 5 行、签名 Webhook、Release Health 无崩溃会话率。
- **数据保护**：敏感键/Bearer/JWT 脱敏、真正的循环引用检测、URL 参数过滤、长度限制、gzip、有限指数退避重试、采样、限流、保留期清理。
- **AI 友好**：结构化 Markdown 包含异常链、Top 栈帧源码、可重放时间线、请求 cURL、最近 128 事件画像、同 Trace 关联事件、commit 和 Agent 修复约束。
- **Agent 自动修复**：项目级仓库配置、环境变量白名单、不可信日志边界、独立 worktree、验证命令、任务幂等/超时恢复/每小时配额，默认草稿 PR。
- **生态接入**：原生 SDK、Sentry Envelope、OTLP/JSON Logs，以及支持排障和修复操作的 MCP Server。
- **轻量 Dashboard**：无前端框架/运行时 CDN，指标、Issue、调用栈、轨迹、AI 日志复制和 Agent 操作集中在同一服务。

## 快速开始

要求 Node.js **22.13+**（使用内置 SQLite；推荐当前 LTS）。

```bash
npm install
npm run build
TRACESPIDER_API_TOKEN='replace-with-a-long-random-token' npm start
```

打开 `http://localhost:3000`，使用上述 Token 登录，创建项目并复制 DSN。本地开发可使用默认 Token `tracespider-dev`；公开部署必须覆盖它。

### SDK

```bash
npm install @tracespider/sdk
```

首次公开发布前，npm registry 上不会有此包；本地开发可直接使用当前 workspace。正式发布与 Changesets 版本流程见 [SDK 发布教程](docs/publishing.md)。

浏览器（应用入口尽早初始化）：

```ts
import { init, setUser, addBreadcrumb } from '@tracespider/sdk';

init({
  dsn: 'https://PUBLIC_KEY@errors.example.com/api/v1/PROJECT_ID',
  release: 'web@1.4.0',             // 每次部署保持唯一且与 Source Map 一致
  commit: 'GIT_COMMIT_SHA',
  environment: 'production',
  tracePropagationTargets: ['https://api.example.com'],
  sampleRate: 1,
  maxBreadcrumbs: 50,
  denyKeys: ['tenant_secret'],       // 在默认敏感词之外追加
  beforeSend(event) { return event; } // 返回 null 可丢弃
});
setUser({ id: 'user-123' });          // 建议内部 ID，不上传手机号等直接身份信息
addBreadcrumb({ category: 'checkout', message: 'Submitted order', data: { sku: 'demo' } });
```

Node / Express（请求中间件放在路由前，错误中间件放在路由后）：

```ts
import express from 'express';
import { init, requestHandler, errorHandler } from '@tracespider/sdk/node';

init({ dsn: process.env.TRACESPIDER_DSN!, release: 'api@1.4.0' });
const app = express();
app.use(requestHandler());
app.get('/orders/:id', async () => { throw new Error('Order failed'); });
app.use(errorHandler());
```

SDK 默认批量发送且不阻塞业务，`CompressionStream` 可用时自动 gzip；网络错误、429 和 5xx 使用有限指数退避，4xx 不会无限重试。`flush()` 可用于 Serverless 结束前。进程内队列不是持久队列，极高流量场景应在网关前置持久队列。浏览器还提供 `captureReactError()`、`createVueErrorHandler()` 和可选的报错 DOM 结构摘要（默认关闭）。

### Source Map

构建时生成 `.map`，不要把 map 公开部署到静态站点。上传后的 map 只用于服务端还原：

```bash
curl -X PUT "$TRACESPIDER_URL/api/v1/artifacts/$PROJECT_ID/web%401.4.0/assets/app.js.map" \
  -H "Authorization: Bearer $TRACESPIDER_API_TOKEN" \
  -H 'content-type: application/octet-stream' \
  --data-binary @dist/assets/app.js.map
```

artifact 名称必须与压缩脚本文件名一致并追加 `.map`，例如 `app.a1b2c3.js` 对应 `app.a1b2c3.js.map`。SQLite 默认 gzip 压缩存到 `.tracespider/artifacts`，Postgres 默认共享数据库存储，解析后的 `TraceMap` 使用有界 LRU。若 map 含 `debug_id`，事件也带相同 `debug_id` 时可摆脱 CDN 路径匹配。

## AI Agent → 草稿 PR

1. 准备目标 GitHub 仓库的本地 clone，安装并登录 `gh`，确保 coding Agent CLI 支持非交互执行。
2. 配置服务端并重启：

```bash
export TRACESPIDER_TARGET_REPO=/absolute/path/to/target-repo
export TRACESPIDER_AGENT_BASE_BRANCH=main
# 示例：Claude Code。也可替换为任何读取 TRACESPIDER_PROMPT_FILE 的 Agent。
export TRACESPIDER_AGENT_COMMAND='claude -p "$(cat "$TRACESPIDER_PROMPT_FILE")"'
export TRACESPIDER_VERIFY_COMMAND='npm test'
export TRACESPIDER_AGENT_MODE=draft       # draft（默认）/ pr / branch
export TRACESPIDER_AGENT_TIMEOUT_MS=600000
npm start
```

3. 在 Issue 详情点击 **Agent 修复 PR**，或复制 **AI 复现日志**给任意 Agent。多项目部署建议设置 `TRACESPIDER_AGENT_ENABLED=true`，然后按项目配置独立仓库、验证命令和防风暴配额：

```bash
curl -X PATCH "$TRACESPIDER_URL/api/v1/$PROJECT_ID" \
  -H "Authorization: Bearer $TRACESPIDER_API_TOKEN" -H 'content-type: application/json' \
  -d '{"settings":{"autoAgent":true,"agent":{"targetRepo":"/repos/checkout-web","command":"claude -p \"$(cat \"$TRACESPIDER_PROMPT_FILE\")\"","baseBranch":"main","verifyCommand":"npm test","mode":"draft","passEnv":["ANTHROPIC_API_KEY"],"minEvents":3,"maxPerHour":5}}}'
```

Agent 命令是管理员授予的受信任本机命令，只在新建的 worktree 中运行。子进程不会继承数据库/API Token，只有 `PATH/HOME` 等基础变量和 `passEnv` 显式放行的 Agent Key；错误日志以随机边界标记为不可信数据。推送和建 PR 是外部写操作，应使用权限最小化账号并审查分支保护。`branch` 模式只创建本地分支。没有验证命令时 PR 会明确标记未验证。`examples/github-autofix.yml` 还提供在业务仓库自己的 CI 中运行的参考模板。

## MCP 接入

服务端提供 `POST /api/mcp`（Bearer 管理 Token），工具包括 `list_unresolved_issues`、`get_reproduction_pack`、`trigger_autofix`、`mark_issue_resolved`。在支持 Streamable HTTP MCP 的客户端中配置：

```json
{
  "mcpServers": {
    "tracespider": {
      "url": "https://errors.example.com/api/mcp",
      "headers": { "Authorization": "Bearer YOUR_TRACESPIDER_API_TOKEN" }
    }
  }
}
```

## 部署与扩展

### 默认：SQLite

数据写入 `.tracespider/tracespider.db`，WAL 模式，无额外服务。适合小中型产品和单实例部署。

```bash
docker build -t tracespider .
docker run -p 3000:3000 -v tracespider-data:/data \
  -e TRACESPIDER_API_TOKEN='replace-with-a-long-random-token' \
  -e TRACESPIDER_DATABASE_URL=/data/tracespider.db tracespider
```

### 水平扩展：Postgres

```bash
export TRACESPIDER_DATABASE_URL='postgresql://user:password@postgres:5432/tracespider'
export TRACESPIDER_DB_POOL_SIZE=10
npm start
```

所有实例共享 Postgres；API 无状态，Agent 作业通过数据库状态认领。SDK 和项目双层采样、`TRACESPIDER_INGEST_PER_MINUTE`（默认每实例每项目 600/分钟）控制写入量。多实例限流是每实例配额；严格全局配额可在 API 前使用网关限流。

常用环境变量：

| 变量 | 默认值 | 用途 |
|---|---|---|
| `PORT` / `HOST` | `3000` / `0.0.0.0` | HTTP 监听 |
| `TRACESPIDER_DATABASE_URL` | `.tracespider/tracespider.db` | SQLite 文件或 Postgres URL |
| `TRACESPIDER_PUBLIC_URL` | 请求 Origin | 对外 DSN 地址，反向代理时建议设置 |
| `TRACESPIDER_RETENTION_DAYS` | `30` | 原始事件保留天数，Issue 与小时聚合保留 |
| `TRACESPIDER_ARTIFACT_DIR` | `.tracespider/artifacts` | SQLite 模式 Source Map gzip 目录 |
| `TRACESPIDER_INGEST_PER_MINUTE` | `600` | 每实例每项目接收上限 |
| `TRACESPIDER_API_TOKEN` | `tracespider-dev` | 管理 API / Dashboard Token |

Postgres 表会自动创建。首次部署先运行一个实例完成建表，再扩展副本；生产环境应使用备份、连接池和数据库迁移流程管理后续变更。

## HTTP API

- `POST /api/v1/:projectId/events`：单事件或 `{events:[...]}`，Header `X-TraceSpider-Key`，支持 gzip。
- `POST /api/v1/:projectId/envelope`、`POST /api/:projectId/envelope/`：Sentry Envelope，`X-Sentry-Auth`。
- `POST /v1/logs`：OTLP/JSON Logs，`X-TraceSpider-Key`；不支持 Protobuf。
- `POST /api/v1/:projectId/sessions`：Release Health Session 计数。
- `POST /api/mcp`：MCP Streamable HTTP JSON-RPC。
- `GET/POST /api/v1/projects`、`PATCH /api/v1/projects/:id`：项目管理。
- `GET /api/v1/projects/:id/stats`：汇总指标。
- `GET /api/v1/projects/:id/issues?status=unresolved&query=foo`：Issue 查询。
- `GET/PATCH /api/v1/projects/:id/issues/:issueId`：详情/状态。
- `GET .../issues/:issueId/events/:eventId/ai`：AI Markdown；`?format=json` 返回结构化事件。
- `PUT /api/v1/artifacts/:projectId/:release/:name`：上传 Source Map，名称可包含嵌套路径。
- `POST .../issues/:issueId/agent-runs`、`GET .../agent-runs`：Agent 作业。
- `GET /api/health`：存活与数据库/Agent 状态。

Webhook JSON 使用 `X-TraceSpider-Timestamp` 和 `X-TraceSpider-Signature: sha256=...`；签名内容是 `timestamp.body`，密钥为项目 `alertWebhook.secret`。

## 设计调研与取舍

参考了官方文档中的成熟能力：[Sentry Issue 指纹聚合](https://docs.sentry.io/product/issues/issue-details/error-issues/)、[Sentry Breadcrumbs](https://docs.sentry.io/product/issues/issue-details/breadcrumbs/) 与 [Source Maps](https://docs.sentry.io/platforms/javascript/sourcemaps/)，[Rollbar Telemetry](https://docs.rollbar.com/docs/rollbarjs-telemetry)、[自定义分组](https://docs.rollbar.com/docs/custom-grouping)，以及 [Bugsnag 用户影响](https://docs.bugsnag.com/platforms/javascript/automatically-captured-data/) 和 [错误分组](https://docs.bugsnag.com/product/error-grouping/)。

TraceSpider 专注“可操作错误”而非替代完整 APM/日志平台：原始事件 JSON + 小时聚合桶 + 少量索引字段，写入使用 25ms/200 条微批和热点 Issue 预聚合。会话回放、移动端 dSYM/ProGuard、多租户 SSO、OTLP Protobuf、条件 Snooze、Resolved in Next Release、Issue 手动合并/拆分不在当前版本内。Redis/Kafka、ClickHouse、S3/R2 与 Postgres 分区属于超大规模按需扩展，不是默认部署的隐含依赖，也不以未实测的吞吐量作为承诺。

## 开发验证

每次代码提交都必须同步更新根目录 [CHANGELOG.md](CHANGELOG.md) 的 `[Unreleased]` 区域，按 Keep a Changelog 分类记录面向用户的改动；发布时归入对应版本。公共 SDK 版本号与包内 CHANGELOG 由 Changesets 管理，根 CHANGELOG 记录整个仓库的演进。

```bash
npm run build
```

发布前应验证完整 ingest → Issue → AI 日志 → 回归链路，并在临时 Git 仓库验证 Agent 的隔离修改与无变更保护。Postgres 适配器使用相同 Store 实现；没有外部数据库的环境不应把 SQLite 验证当作 Postgres 集成验证。
