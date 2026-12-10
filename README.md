# TraceSpider

轻量、可自托管、AI 原生的错误监控。一个进程即可完成采集、聚合、检索和展示；需要扩展时切换 Postgres 并水平运行多个无状态 API/Worker 实例，不需要 Kafka、Elasticsearch 或独立前端服务。

## 已实现能力

- **完整采集**：浏览器全局错误、未处理 Promise、Node 异常；Error.cause 异常链、原始及还原调用栈、用户、Session、Trace、请求、自定义 tags/contexts/extra。
- **出错路径**：点击、SPA/浏览器导航、Fetch 状态与耗时、Console 和自定义面包屑；设备、浏览器、视口、网络、页面来源、Node OS/进程上下文。
- **降噪与诊断**：默认指纹 + 自定义 fingerprint、异常聚合、影响用户数、首次/最近出现、Release 关联、解决后回归重开、搜索与状态过滤。
- **生产调试**：上传 Source Map 后，服务端还原源码文件、行列和上下文；签名 Webhook 在新 Issue/回归时通知。
- **数据保护**：递归脱敏、URL 敏感查询参数过滤、循环/深度/长度限制、批量、采样、项目限流、允许来源、保留期清理。公开 DSN 只能写入，管理 API 使用独立 Bearer Token。
- **AI 友好**：每个事件提供结构化 Markdown，包含事实 ID、异常链、应用栈、可重放时间线、请求 cURL、设备与 Agent 修复约束；也可读取完整脱敏 JSON。
- **Agent 自动修复**：可插拔任意编码 Agent；独立 git worktree、可配置验证命令、无变更不提交、默认草稿 PR、作业状态与输出可追踪。支持手动或新 Issue 自动触发。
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
  environment: 'production',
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

SDK 默认批量发送且不阻塞业务；`flush()` 可用于 Serverless 结束前。传输失败会在当前进程保留有限队列，不是持久化可靠队列；极高流量场景应在网关前置自己的持久队列后调用同一 ingest API。

### Source Map

构建时生成 `.map`，不要把 map 公开部署到静态站点。上传后的 map 只用于服务端还原：

```bash
curl -X PUT "$TRACESPIDER_URL/api/v1/$PROJECT_ID/releases/web%401.4.0/artifacts/assets/app.js.map" \
  -H "Authorization: Bearer $TRACESPIDER_API_TOKEN" \
  -H 'content-type: application/json' \
  --data-binary "$(node -e 'console.log(JSON.stringify({content:require("fs").readFileSync(process.argv[1],"utf8")}))' dist/assets/app.js.map)"
```

 artifact 名称必须与压缩脚本文件名一致并追加 `.map`，例如 `app.a1b2c3.js` 对应 `app.a1b2c3.js.map`。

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

3. 在 Issue 详情点击 **Agent 修复 PR**，或复制 **AI 复现日志**给任意 Agent。要自动处理每个新 Issue，可更新项目：

```bash
curl -X PATCH "$TRACESPIDER_URL/api/v1/$PROJECT_ID" \
  -H "Authorization: Bearer $TRACESPIDER_API_TOKEN" -H 'content-type: application/json' \
  -d '{"settings":{"autoAgent":true}}'
```

Agent 命令是管理员授予的受信任本机命令，只在新建的 worktree 中运行。推送和建 PR 是外部写操作，应使用权限最小化的 GitHub 账号，并审查分支保护、密钥与 CI 策略。`branch` 模式只创建本地分支，不推送。没有配置验证命令时仍可运行，但输出和 PR 会明确标记未验证；生产建议使用 `TRACESPIDER_VERIFY_COMMAND`。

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
| `TRACESPIDER_RETENTION_DAYS` | `30` | 原始事件保留天数，Issue 聚合保留 |
| `TRACESPIDER_INGEST_PER_MINUTE` | `600` | 每实例每项目接收上限 |
| `TRACESPIDER_API_TOKEN` | `tracespider-dev` | 管理 API / Dashboard Token |

Postgres 表会自动创建。首次部署先运行一个实例完成建表，再扩展副本；生产环境应使用备份、连接池和数据库迁移流程管理后续变更。

## HTTP API

- `POST /api/v1/:projectId/events`：单事件或 `{events:[...]}`，Header `X-TraceSpider-Key`。
- `GET/POST /api/v1/projects`、`PATCH /api/v1/projects/:id`：项目管理。
- `GET /api/v1/projects/:id/stats`：汇总指标。
- `GET /api/v1/projects/:id/issues?status=unresolved&query=foo`：Issue 查询。
- `GET/PATCH /api/v1/projects/:id/issues/:issueId`：详情/状态。
- `GET .../issues/:issueId/events/:eventId/ai`：AI Markdown；`?format=json` 返回结构化事件。
- `PUT .../releases/:release/artifacts/*`：上传 Source Map。
- `POST .../issues/:issueId/agent-runs`、`GET .../agent-runs`：Agent 作业。
- `GET /api/health`：存活与数据库/Agent 状态。

Webhook JSON 使用 `X-TraceSpider-Timestamp` 和 `X-TraceSpider-Signature: sha256=...`；签名内容是 `timestamp.body`，密钥为项目 `alertWebhook.secret`。

## 设计调研与取舍

参考了官方文档中的成熟能力：[Sentry Issue 指纹聚合](https://docs.sentry.io/product/issues/issue-details/error-issues/)、[Sentry Breadcrumbs](https://docs.sentry.io/product/issues/issue-details/breadcrumbs/) 与 [Source Maps](https://docs.sentry.io/platforms/javascript/sourcemaps/)，[Rollbar Telemetry](https://docs.rollbar.com/docs/rollbarjs-telemetry)、[自定义分组](https://docs.rollbar.com/docs/custom-grouping)，以及 [Bugsnag 用户影响](https://docs.bugsnag.com/platforms/javascript/automatically-captured-data/) 和 [错误分组](https://docs.bugsnag.com/product/error-grouping/)。

TraceSpider 专注“可操作错误”而非替代完整 APM/日志平台：原始事件 JSON + 少量索引字段，避免多存储和复杂控制面。会话回放、完整分布式追踪、移动端 dSYM/ProGuard、多租户 SSO 不在当前版本内；协议保留 `trace_id` 和扩展上下文，可独立增加而不改变 ingest 核心。

## 开发验证

```bash
npm run build
```

发布前应验证完整 ingest → Issue → AI 日志 → 回归链路，并在临时 Git 仓库验证 Agent 的隔离修改与无变更保护。Postgres 适配器使用相同 Store 实现；没有外部数据库的环境不应把 SQLite 验证当作 Postgres 集成验证。
