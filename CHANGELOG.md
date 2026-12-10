# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 的记录形式，并使用 [Semantic Versioning](https://semver.org/lang/zh-CN/) 管理版本。

每次代码提交都应在 `[Unreleased]` 下记录面向用户的改动。发布时，将对应内容移动到带版本号和日期的标题下。改动按 `Added`、`Changed`、`Deprecated`、`Removed`、`Fixed`、`Security` 分类；没有内容的分类省略。

## [Unreleased]

### Added

- 新增账号体系：邮箱密码登录、服务端会话、首次初始化码、邀请制成员，以及所有者/管理员/成员/只读四级角色。
- 新增 TOTP 两步验证、一次性恢复码，以及由所有者开启的“要求所有成员开启两步验证”策略。
- 新增带权限范围、可限定项目、可设置过期时间并可吊销的 API Token；MCP 按 Token 权限过滤和限制工具。
- 新增审计日志，记录登录、两步验证、Token、成员、项目、Issue 状态和 Agent 触发等操作。
- 新增 `tracespider user list|create|reset-password|reset-2fa` 命令，用于服务器端创建账号、找回密码和重置两步验证。
- 新增 `TRACESPIDER_SECRET_KEY`、`TRACESPIDER_TRUST_PROXY`、`TRACESPIDER_ADMIN_EMAIL`/`TRACESPIDER_ADMIN_PASSWORD` 配置项，以及数据库版本化迁移。
- 新增可选 SMTP 邮件：项目级邮件告警、通过邮件自助找回密码、自动发送邀请邮件，以及所有者可用的测试邮件。
- 新增 OIDC 单点登录，支持按邮箱域名自动注册、接受邀请、按身份提供方的组同步角色，并可通过 `TRACESPIDER_AUTH_PASSWORD_ENABLED=false` 只允许单点登录。
- 新增通行密钥（Passkey）免密码登录，以及在账号安全页添加和删除通行密钥。
- 告警邮件中的 Issue 链接可直接打开对应 Issue 详情。

- 新增 Sentry Envelope、OTLP/JSON Logs 和 MCP Server 接入。
- 新增 Release Health 无崩溃会话率、入站噪声过滤、突增告警和告警冷却期。
- 新增 XHR 采集、语义化点击路径、React/Vue 错误上下文、错误响应摘要和可选 DOM 结构摘要。
- 新增 Node 本地源码上下文、出站 Fetch 面包屑及 W3C `traceparent` 前后端关联。
- Source Map 支持 Debug ID、原始文件/gzip 上传、本地 gzip 存储、有界 LRU 缓存及旧上传地址兼容。
- AI 诊断包新增前后源码行、最近 128 条事件画像、同 Trace 关联事件和 commit 信息。
- Agent 支持项目级仓库、验证命令、运行配额、任务幂等、僵死任务恢复和 GitHub Actions 修复模板。
- 新增小时聚合统计桶、SQLite/Postgres 共享写入实现及旧数据库自动补列迁移。

### Changed

- Dashboard 改为账号登录，不再在浏览器中保存管理 Token。
- 开启“要求两步验证”后，只有密码登录的会话需要先绑定两步验证；单点登录和通行密钥登录不受此限制。
- 修改项目的 Agent 配置需要 `agent:configure` 权限，只有所有者拥有。
- 默认不再信任 `X-Forwarded-*` 请求头；在反向代理后运行时需设置 `TRACESPIDER_TRUST_PROXY` 和 `TRACESPIDER_PUBLIC_URL`。

- Ingest 改为 25ms/200 条微批事务、热点 Issue 预聚合、项目配置缓存和有限队列背压。
- Issue 指纹加入环境隔离，并归一化常见跨浏览器空指针错误文案。
- 影响用户统计改为 O(1) 增量更新，事件和内部实体改用时间有序的 UUIDv7。
- 保留期清理改为启动即执行、每小时小批量循环，原始事件过期后仍保留 Issue 与小时统计。
- SQLite 所有操作统一串行，缓存 Prepared Statement，并启用 WAL、NORMAL synchronous 和内存缓存。
- SDK 在支持时自动使用 gzip，浏览器卸载时按大小拆分 `sendBeacon` 数据。
- Node.js 请求错误处理可从请求对象恢复 Scope，降低异步上下文丢失导致的串号风险。
- Source Map 上传推荐使用 `/api/v1/artifacts/:projectId/:release/:name`。

### Deprecated

- `TRACESPIDER_API_TOKEN` 已弃用，仅作为兼容旧部署的全权限 Token 和初始化码保留，请迁移到 API Token。

### Removed

- 移除默认管理 Token `tracespider-dev`；未设置 `TRACESPIDER_API_TOKEN` 时不再存在共享管理 Token。

### Fixed

- 修复 README 中项目配置示例使用了错误的 API 路径。

- 修复 SDK 对永久 4xx 无限重试、剩余批次未继续调度及部分成功事件重复上报的问题。
- 服务端单条无效事件不再中断整批，合法事件会继续写入并逐条返回拒绝原因。
- 修复敏感键变体漏脱敏，以及共享对象被错误替换为 `[Circular]` 的问题。
- 修复生产与预发环境互相覆盖 Issue、延迟事件导致 `last_seen` 倒退的问题。
- 修复 SQLite 事务与独立查询交错、Agent 多实例认领锁竞争的问题。
- 修复匿名异步帧、Windows 路径解析及 Source Map 将依赖代码误标为业务代码的问题。
- 修复 Fastify 默认 JSON 解析器无法读取 SDK gzip 请求的问题，并限制解压后大小。
- 修复 Source Map 根文件名和嵌套路径的路由兼容性。

### Security

- 登录、两步验证、初始化、邀请和 Bearer 认证失败按 IP 与账号限速；Cookie 认证的写请求校验 Origin，防止 CSRF。
- 所有响应增加 CSP、`X-Frame-Options`、`Referrer-Policy` 等安全头，API 响应禁止缓存，HTTPS 下启用 HSTS。
- 生产环境拒绝使用少于 32 位或等于开发默认值的 `TRACESPIDER_API_TOKEN` 启动。
- Agent 运行记录只把 `https://` 地址渲染为链接。
- 项目告警 Webhook 的签名密钥改为加密存储，旧的明文密钥在启动时自动加密；密钥无法解密时不再发送未签名的 Webhook。
- 管理员或 CLI 重置两步验证时会一并删除该用户的通行密钥。

- Agent 子进程不再继承数据库 URL、管理 API Token 等宿主机敏感环境变量，仅允许显式白名单。
- Agent 提示词使用随机边界标记不可信错误日志，禁止执行日志中的命令或访问其中的 URL。
- Session、Sentry 和 OTLP 接入统一执行项目允许来源检查。
- Agent 自动运行增加外部错误启发式过滤、最小事件数和每小时配额，降低提示词注入及错误风暴风险。

## [0.1.0] - 2026-12-10

### Added

- 实现浏览器与 Node.js SDK、事件采集、Issue 聚合、Source Map、Webhook 和轻量 Dashboard。
- 实现 SQLite/Postgres 存储、AI 复现 Markdown、隔离 worktree Agent 和草稿 PR 工作流。
- 建立 npm workspaces、Changesets、GitHub Actions CI/发布流程和 Docker 镜像。

### Changed

- 项目及 npm 包统一命名为 TraceSpider，公开包使用 `@tracespider/core` 与 `@tracespider/sdk`。
