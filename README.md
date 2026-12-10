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
- **账号与权限**：邮箱密码、OIDC 单点登录和通行密钥（Passkey）登录，TOTP 两步验证与恢复码，邀请制成员、四级角色、带权限范围的 API Token、审计日志和服务器端 CLI 兜底。
- **邮件**：可选 SMTP，用于邮件告警、自助找回密码和邀请邮件。

## 快速开始

要求 Node.js **22.13+**（使用内置 SQLite；推荐当前 LTS）。

```bash
npm install
npm run build
npm start
```

首次启动时还没有任何账号，服务端日志会打印一次性初始化码（`complete setup with this code: XXXX-XXXX-XXXX-XXXX`）。打开 `http://localhost:3000`，填写初始化码并创建所有者账号，然后创建项目并复制 DSN。账号体系、两步验证和 API Token 见 [账号、登录与权限](#账号登录与权限)。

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

`TRACESPIDER_TOKEN` 是在 Dashboard **API Token** 页面创建的 Token，只需勾选 `artifact:write`，并可限定到该项目：

```bash
curl -X PUT "$TRACESPIDER_URL/api/v1/artifacts/$PROJECT_ID/web%401.4.0/assets/app.js.map" \
  -H "Authorization: Bearer $TRACESPIDER_TOKEN" \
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

配置 Agent 命令需要 `agent:configure` 权限，只有所有者账号能授予（Agent 命令会在服务器上执行）：

```bash
curl -X PATCH "$TRACESPIDER_URL/api/v1/projects/$PROJECT_ID" \
  -H "Authorization: Bearer $TRACESPIDER_TOKEN" -H 'content-type: application/json' \
  -d '{"settings":{"autoAgent":true,"agent":{"targetRepo":"/repos/checkout-web","command":"claude -p \"$(cat \"$TRACESPIDER_PROMPT_FILE\")\"","baseBranch":"main","verifyCommand":"npm test","mode":"draft","passEnv":["ANTHROPIC_API_KEY"],"minEvents":3,"maxPerHour":5}}}'
```

Agent 命令是管理员授予的受信任本机命令，只在新建的 worktree 中运行。子进程不会继承数据库/API Token，只有 `PATH/HOME` 等基础变量和 `passEnv` 显式放行的 Agent Key；错误日志以随机边界标记为不可信数据。推送和建 PR 是外部写操作，应使用权限最小化账号并审查分支保护。`branch` 模式只创建本地分支。没有验证命令时 PR 会明确标记未验证。`examples/github-autofix.yml` 还提供在业务仓库自己的 CI 中运行的参考模板。

## MCP 接入

服务端提供 `POST /api/mcp`（Bearer API Token），工具包括 `list_unresolved_issues`、`get_reproduction_pack`（需要 `issue:read`）、`mark_issue_resolved`（`issue:write`）和 `trigger_autofix`（`agent:run`）。`tools/list` 只返回 Token 有权调用的工具。只读排障可以只授予 `issue:read`。在支持 Streamable HTTP MCP 的客户端中配置：

```json
{
  "mcpServers": {
    "tracespider": {
      "url": "https://errors.example.com/api/mcp",
      "headers": { "Authorization": "Bearer tsp_YOUR_API_TOKEN" }
    }
  }
}
```

## 账号、登录与权限

### 首次初始化

实例没有任何账号时，`/setup` 需要初始化码才能创建所有者，防止公网上第一个访问的人抢先注册。初始化码打印在启动日志里，由密钥派生，多个实例共享同一个码。也可以用以下方式创建第一个所有者：

- 设置 `TRACESPIDER_ADMIN_EMAIL` 和 `TRACESPIDER_ADMIN_PASSWORD`，启动时自动创建（已有账号时忽略）。适合 Docker / IaC。
- 运行 `tracespider user create --email you@example.com --name You --role owner`。
- 从旧版本升级：初始化码输入框也接受原来的 `TRACESPIDER_API_TOKEN`。

### 登录与会话

- 密码使用 scrypt（N=2^15, r=8, p=3）哈希，长度 8–128 位，不强制字符组合。
- 会话保存在服务端，浏览器只拿到 `HttpOnly; SameSite=Lax` Cookie（HTTPS 下加 `Secure` 和 `__Host-` 前缀）。空闲 7 天或登录满 30 天后失效。改密码、禁用账号或重置两步验证会注销该用户的所有会话。
- 用 Cookie 认证的写请求必须来自本站 Origin（CSRF 防护）。
- 登录、两步验证、初始化和 Bearer 认证失败按 IP 和账号限速。失败超过上限返回 `429`。
- 响应带 CSP、`X-Frame-Options: DENY`、`Referrer-Policy` 等安全头；HTTPS 下加 HSTS。

### 两步验证

在 **账号安全** 页面扫码绑定任意 TOTP App（Google Authenticator、1Password、Bitwarden 等），之后用密码登录需要 6 位动态码。绑定时生成 10 个一次性恢复码，只显示一次。所有者可以在 **成员 → 安全策略** 中要求所有人开启，用密码登录且未开启的成员必须先完成绑定。TOTP 密钥用 `TRACESPIDER_SECRET_KEY` 派生的 AES-256-GCM 密钥加密存储。

两步验证只作用于密码登录：单点登录由身份提供方负责多因素认证（请在身份提供方开启 MFA），通行密钥本身已包含设备持有和生物识别/设备密码两个因素。

### 通行密钥（Passkey）

在 **账号安全 → 通行密钥** 中添加后，登录页点击 **使用通行密钥登录**，用指纹、面容或设备密码登录，不需要密码和动态码。通行密钥绑定 `TRACESPIDER_PUBLIC_URL` 的域名，钓鱼网站无法使用。

- 浏览器只允许在 HTTPS 或 `localhost` 下使用通行密钥。
- 为防止被盗会话添加长期凭证，添加通行密钥要求 30 分钟内登录过。
- 管理员在成员页 **重置两步验证**，或运行 `tracespider user reset-2fa`，会同时删除该用户的通行密钥。
- 更换 `TRACESPIDER_PUBLIC_URL` 的域名后，已有通行密钥会失效，需要重新添加。

### 单点登录（OIDC）

支持任何标准 OpenID Connect 身份提供方，例如 Google Workspace、Microsoft Entra ID、Okta、Keycloak、Authentik。使用授权码流程加 PKCE，校验 state 和 nonce。

1. 在身份提供方创建 Web 应用，回调地址填 `https://你的地址/api/v1/auth/oidc/callback`（启动日志会打印完整地址）。
2. 配置并重启：

```bash
export TRACESPIDER_PUBLIC_URL=https://errors.example.com      # 必填
export TRACESPIDER_OIDC_ISSUER=https://accounts.google.com
export TRACESPIDER_OIDC_CLIENT_ID=...
export TRACESPIDER_OIDC_CLIENT_SECRET=...                     # 公共客户端可不填，仅用 PKCE
export TRACESPIDER_OIDC_DISPLAY_NAME='Google'                 # 登录按钮文字
export TRACESPIDER_OIDC_ALLOWED_DOMAINS=example.com           # 允许自动注册的邮箱域名
export TRACESPIDER_OIDC_DEFAULT_ROLE=member                   # 自动注册的默认角色，默认 viewer
# 可选：按身份提供方的组同步角色（不能映射为 owner）
export TRACESPIDER_OIDC_ROLE_CLAIM=groups
export TRACESPIDER_OIDC_ROLE_MAP='tracespider-admins=admin,engineering=member'
```

登录时的账号匹配规则：

- 同一个身份提供方账号（issuer + subject）登录过后，直接对应同一个 TraceSpider 账号。
- 首次登录时，用身份提供方**已验证**的邮箱匹配已有账号或待接受的邀请。Microsoft Entra ID 等不返回 `email_verified` 的提供方，需要设置 `TRACESPIDER_OIDC_ALLOW_UNVERIFIED_EMAIL=true`，请确认邮箱字段不能被普通用户修改后再开启。
- 没有账号也没有邀请时，只有设置了 `TRACESPIDER_OIDC_ALLOWED_DOMAINS` 且邮箱域名匹配（或显式设置 `TRACESPIDER_OIDC_AUTO_CREATE=true`）才会自动注册。
- 配置了角色映射时，每次登录按组同步角色；所有者角色只在 TraceSpider 内管理，不受同步影响。身份提供方不返回该 claim 时不改动角色。
- 实例完成初始化前，单点登录不可用，第一个所有者必须用初始化码创建。

设置 `TRACESPIDER_AUTH_PASSWORD_ENABLED=false` 可以只允许单点登录和通行密钥。此时密码登录、找回密码和用密码接受邀请都会关闭；身份提供方故障时，把它改回 `true` 并重启即可恢复密码登录。

### 邮件（SMTP）

SMTP 是可选的。配置后可以使用邮件告警、自助找回密码和邀请邮件；不配置时这些功能自动隐藏，其余功能不受影响。

```bash
export TRACESPIDER_SMTP_HOST=smtp.example.com
export TRACESPIDER_SMTP_PORT=587                 # 465 时自动使用隐式 TLS
export TRACESPIDER_SMTP_USER=apikey
export TRACESPIDER_SMTP_PASSWORD=...
export TRACESPIDER_SMTP_FROM='TraceSpider <alerts@example.com>'
export TRACESPIDER_PUBLIC_URL=https://errors.example.com   # 邮件里的链接需要它
```

- 默认要求 TLS（端口 587 必须支持 STARTTLS）。只在本机或内网中继不支持 TLS 时设置 `TRACESPIDER_SMTP_REQUIRE_TLS=false`。
- 找回密码和邀请邮件的链接只用 `TRACESPIDER_PUBLIC_URL` 生成，不使用请求的 Host 头，防止攻击者把重置链接指向自己的域名。没有设置时这两项功能关闭。
- 找回密码：链接 1 小时有效，只能用一次，新链接会让旧链接失效。无论邮箱是否存在，接口都返回相同结果。重置后会注销该用户的所有会话，不会自动登录，已开启的两步验证仍然生效。
- 所有者可以在 **成员 → 安全策略 → 邮件** 中发送测试邮件。

**邮件告警**：在 **接入与设置 → 邮件告警** 中填写收件人（最多 20 个）并选择触发条件（新 Issue、回归、突增）。也可以通过 API 设置：

```bash
curl -X PATCH "$TRACESPIDER_URL/api/v1/projects/$PROJECT_ID" \
  -H "Authorization: Bearer $TRACESPIDER_TOKEN" -H 'content-type: application/json' \
  -d '{"settings":{"emailAlerts":{"recipients":["oncall@example.com"],"triggers":["new","regression"]}}}'
```

告警邮件是纯文本，包含错误标题、环境、Release、事件数和 Issue 链接。与 Webhook 共用冷却期 `alertCooldownMinutes`。

### 角色

| 角色 | 权限 |
|---|---|
| 所有者 owner | 全部权限，包括配置 Agent 命令、管理所有者、强制两步验证 |
| 管理员 admin | 管理项目、邀请/禁用成员、查看审计日志、触发 Agent |
| 成员 member | 查看和处理 Issue、上传 Source Map、触发 Agent |
| 只读 viewer | 查看项目和 Issue |

成员通过邀请链接加入。链接 7 天有效、只能用一次，Token 放在 URL 片段里，不会进入服务器日志。系统始终保留至少一个启用中的所有者。

### API Token

CI、MCP 客户端和脚本使用 **API Token** 页面创建的 `tsp_` 开头的 Token：

- 权限范围：`project:read`、`project:write`、`issue:read`、`issue:write`、`artifact:write`、`agent:run`、`agent:configure`。不能超过创建者的角色；创建者被降级或禁用后，Token 的有效权限随之缩小或失效。
- 可限定到指定项目，可设置 30 天、90 天、1 年或永不过期。
- 只在创建时显示一次，数据库只保存 SHA-256 哈希。
- 只能在登录会话中创建，Token 不能再创建 Token。成员管理和实例设置也只能在登录会话中操作，泄露的 Token 无法绕过两步验证。

`TRACESPIDER_API_TOKEN` 已弃用：设置后仍可作为全权限 Bearer Token 使用并在日志中告警，生产环境要求至少 32 位且不能是 `tracespider-dev`。请改用 API Token 后移除该变量。

### 审计日志

管理员可在 **审计日志** 页面查看登录成功/失败、两步验证变更、Token 创建/吊销、成员邀请与角色变更、项目修改、Issue 状态变更和 Agent 触发记录，包括操作者和 IP。

### 服务器端 CLI

忘记密码或丢失两步验证设备时，在服务器上执行（与服务端使用相同的 `TRACESPIDER_DATABASE_URL`）：

```bash
tracespider user list
tracespider user create --email bob@example.com --name Bob --role admin
tracespider user reset-password --email bob@example.com   # 生成并打印新密码；--password-stdin 从标准输入读取
tracespider user reset-2fa --email bob@example.com        # 同时删除通行密钥
# Docker：docker exec -it <container> node apps/server/dist/index.js user reset-password --email bob@example.com
```

未配置 SMTP 时，邀请链接需要手动发送，找回密码通过 CLI 完成。SAML 单点登录尚不支持。

## 部署与扩展

### 默认：SQLite

数据写入 `.tracespider/tracespider.db`，WAL 模式，无额外服务。适合小中型产品和单实例部署。

```bash
docker build -t tracespider .
docker run -p 3000:3000 -v tracespider-data:/data \
  -e TRACESPIDER_PUBLIC_URL=https://errors.example.com \
  -e TRACESPIDER_DATABASE_URL=/data/tracespider.db tracespider
```

SQLite 模式下，未设置 `TRACESPIDER_SECRET_KEY` 时会在数据库同目录生成 `secret.key`（权限 0600）。请和数据库一起备份；丢失后已绑定的两步验证无法解密，只能用 CLI 重置。

### HTTPS 与反向代理

公开部署应通过 HTTPS 访问，否则会话 Cookie 无法标记为 `Secure`。在 Nginx、Caddy 或负载均衡后运行时：

- 设置 `TRACESPIDER_PUBLIC_URL` 为浏览器访问的地址。它用于 DSN、邀请链接、CSRF 的 Origin 校验和 Cookie 的 `Secure` 判断。
- 设置 `TRACESPIDER_TRUST_PROXY`，否则服务端看到的 IP 都是代理地址，限速会按代理 IP 计算。取值 `true`（信任所有代理头）、跳数如 `1`，或逗号分隔的代理 IP/CIDR。**未经过代理时不要开启**，否则客户端可以伪造 `X-Forwarded-For` 绕过限速。

### 水平扩展：Postgres

```bash
export TRACESPIDER_DATABASE_URL='postgresql://user:password@postgres:5432/tracespider'
export TRACESPIDER_DB_POOL_SIZE=10
export TRACESPIDER_SECRET_KEY="$(openssl rand -base64 32)"   # 所有实例使用同一个值
npm start
```

所有实例共享 Postgres；API 无状态，Agent 作业通过数据库状态认领。SDK 和项目双层采样、`TRACESPIDER_INGEST_PER_MINUTE`（默认每实例每项目 600/分钟）控制写入量。多实例限流是每实例配额；严格全局配额可在 API 前使用网关限流。

常用环境变量：

| 变量 | 默认值 | 用途 |
|---|---|---|
| `PORT` / `HOST` | `3000` / `0.0.0.0` | HTTP 监听 |
| `TRACESPIDER_DATABASE_URL` | `.tracespider/tracespider.db` | SQLite 文件或 Postgres URL |
| `TRACESPIDER_PUBLIC_URL` | 请求 Origin | 对外访问地址，用于 DSN、邀请链接、CSRF 校验和 Secure Cookie；反向代理时必须设置 |
| `TRACESPIDER_SECRET_KEY` | SQLite：自动生成 `secret.key` | 加密两步验证密钥、派生初始化码，至少 32 位。Postgres 生产环境必填，所有实例相同 |
| `TRACESPIDER_SECRET_KEY_FILE` | 数据库目录下 `secret.key` | 未设置 `TRACESPIDER_SECRET_KEY` 时密钥文件的位置 |
| `TRACESPIDER_TRUST_PROXY` | 关闭 | 信任代理转发的 IP/协议头：`true`、跳数或代理 IP/CIDR 列表 |
| `TRACESPIDER_ADMIN_EMAIL` / `TRACESPIDER_ADMIN_PASSWORD` / `TRACESPIDER_ADMIN_NAME` | 无 | 没有账号时启动自动创建所有者 |
| `TRACESPIDER_AUTH_PASSWORD_ENABLED` | `true` | 设为 `false` 时只允许单点登录和通行密钥（需配置 OIDC） |
| `TRACESPIDER_SMTP_HOST` / `_PORT` / `_SECURE` / `_USER` / `_PASSWORD` / `_FROM` | 无 / `587` / 端口为 465 时 `true` | SMTP 发信；设置 HOST 时 FROM 必填 |
| `TRACESPIDER_SMTP_REQUIRE_TLS` | `true` | 非隐式 TLS 连接是否必须升级 STARTTLS |
| `TRACESPIDER_OIDC_ISSUER` / `_CLIENT_ID` / `_CLIENT_SECRET` | 无 | OIDC 单点登录；需要 `TRACESPIDER_PUBLIC_URL` |
| `TRACESPIDER_OIDC_DISPLAY_NAME` / `_SCOPES` | `SSO` / `openid email profile` | 登录按钮文字、请求的 scope |
| `TRACESPIDER_OIDC_ALLOWED_DOMAINS` / `_AUTO_CREATE` / `_DEFAULT_ROLE` | 无 / 设置了域名时 `true` / `viewer` | 自动注册规则 |
| `TRACESPIDER_OIDC_ROLE_CLAIM` / `_ROLE_MAP` | 无 | 按组同步角色，如 `groups` 与 `admins=admin,devs=member` |
| `TRACESPIDER_OIDC_ALLOW_UNVERIFIED_EMAIL` | `false` | 信任未标记 `email_verified` 的邮箱（Entra ID 等） |
| `TRACESPIDER_RETENTION_DAYS` | `30` | 原始事件保留天数，Issue 与小时聚合保留 |
| `TRACESPIDER_ARTIFACT_DIR` | `.tracespider/artifacts` | SQLite 模式 Source Map gzip 目录 |
| `TRACESPIDER_INGEST_PER_MINUTE` | `600` | 每实例每项目接收上限 |
| `TRACESPIDER_API_TOKEN` | 无 | 已弃用的全权限 Bearer Token，仅为兼容旧部署保留；也可作为初始化码 |

Postgres 表会自动创建，后续结构变更通过 `schema_migrations` 表按版本顺序执行，多个实例同时启动时用 advisory lock 串行迁移。升级前请先备份数据库。

## HTTP API

管理接口接受登录会话 Cookie 或 `Authorization: Bearer tsp_...` API Token，所需权限见上文。数据上报接口只使用项目公开写入密钥。

- `GET /api/v1/auth/session`、`POST /api/v1/auth/setup|login|mfa|logout`：初始化、登录、两步验证和登出。
- `POST /api/v1/auth/password`、`GET /api/v1/auth/2fa`、`POST /api/v1/auth/2fa/setup|enable|disable|recovery-codes`：自己的账号安全设置（仅会话）。
- `GET/POST /api/v1/tokens`、`DELETE /api/v1/tokens/:id`：API Token（仅会话）。
- `GET /api/v1/users`、`PATCH /api/v1/users/:id`、`GET/POST /api/v1/invites`、`DELETE /api/v1/invites/:id`、`GET /api/v1/audit-logs`：成员管理与审计（`member:manage`，仅会话）。
- `POST /api/v1/auth/invite/lookup|accept`：查看和接受邀请。
- `POST /api/v1/auth/password-reset`、`POST /api/v1/auth/password-reset/confirm`：通过邮件找回密码。
- `GET /api/v1/auth/oidc/start`、`GET /api/v1/auth/oidc/callback`：OIDC 单点登录。
- `POST /api/v1/auth/passkey/options|verify`：通行密钥登录；`GET/POST /api/v1/auth/passkeys`、`POST /api/v1/auth/passkeys/options`、`DELETE /api/v1/auth/passkeys/:id`：管理自己的通行密钥（仅会话）。
- `GET/PATCH /api/v1/instance/settings`、`POST /api/v1/instance/email/test`：实例安全策略、邮件状态和测试邮件（所有者）。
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

Webhook JSON 使用 `X-TraceSpider-Timestamp` 和 `X-TraceSpider-Signature: sha256=...`；签名内容是 `timestamp.body`，密钥为项目 `alertWebhook.secret`。该密钥用 `TRACESPIDER_SECRET_KEY` 加密后存入数据库，API 不会返回它；旧版本留下的明文密钥会在启动时自动加密。如果密钥文件丢失或更换，TraceSpider 无法解密，会停止发送该项目的 Webhook（而不是发送未签名的告警），需要重新设置 `alertWebhook.secret`。

## 设计调研与取舍

参考了官方文档中的成熟能力：[Sentry Issue 指纹聚合](https://docs.sentry.io/product/issues/issue-details/error-issues/)、[Sentry Breadcrumbs](https://docs.sentry.io/product/issues/issue-details/breadcrumbs/) 与 [Source Maps](https://docs.sentry.io/platforms/javascript/sourcemaps/)，[Rollbar Telemetry](https://docs.rollbar.com/docs/rollbarjs-telemetry)、[自定义分组](https://docs.rollbar.com/docs/custom-grouping)，以及 [Bugsnag 用户影响](https://docs.bugsnag.com/platforms/javascript/automatically-captured-data/) 和 [错误分组](https://docs.bugsnag.com/product/error-grouping/)。

TraceSpider 专注“可操作错误”而非替代完整 APM/日志平台：原始事件 JSON + 小时聚合桶 + 少量索引字段，写入使用 25ms/200 条微批和热点 Issue 预聚合。会话回放、移动端 dSYM/ProGuard、SAML 单点登录、OTLP Protobuf、条件 Snooze、Resolved in Next Release、Issue 手动合并/拆分不在当前版本内。Redis/Kafka、ClickHouse、S3/R2 与 Postgres 分区属于超大规模按需扩展，不是默认部署的隐含依赖，也不以未实测的吞吐量作为承诺。

## 开发验证

每次代码提交都必须同步更新根目录 [CHANGELOG.md](CHANGELOG.md) 的 `[Unreleased]` 区域，按 Keep a Changelog 分类记录面向用户的改动；发布时归入对应版本。公共 SDK 版本号与包内 CHANGELOG 由 Changesets 管理，根 CHANGELOG 记录整个仓库的演进。

```bash
npm run build
npm test
```

`npm test` 运行服务端测试（Node 内置 test runner），覆盖初始化、登录限速、CSRF、两步验证、邀请、角色、API Token 权限、邮件告警与找回密码、OIDC（内置模拟身份提供方）、通行密钥（软件认证器）和 Webhook 密钥加密。发布前应验证完整 ingest → Issue → AI 日志 → 回归链路，并在临时 Git 仓库验证 Agent 的隔离修改与无变更保护。Postgres 适配器使用相同 Store 实现；没有外部数据库的环境不应把 SQLite 验证当作 Postgres 集成验证。
