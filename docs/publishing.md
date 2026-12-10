# SDK 发布教程

本仓库使用 **npm workspaces + Changesets + GitHub Actions**。所有 SDK、服务端、Agent 和文档继续在一个仓库维护，只公开发布 `@tracespider/core` 与 `@tracespider/sdk`；服务端和 Agent 已标记 `private: true`。

> 公开包使用 npm 组织 `@tracespider`。发布账号必须属于该组织并拥有包发布权限；`publishConfig.access=public` 会让 scoped 包公开安装。首次发布前可运行 `npm view @tracespider/sdk version` 确认状态，预期返回 404。

## 一、首次发布前准备

1. 准备 npm 账号并开启 2FA。
2. 使用 Node.js 22.13+ 开发本仓库；发布包本身的 Node.js 运行要求为 18+。
3. 确认 Git 工作区干净、构建通过：

```bash
npm ci
npm run build
npm run pack:check
```

4. 公开包已配置真实仓库地址 `github.com/tracespider/tracespider`、目录、首页和 Issues 地址。未来如果仓库迁移，需要同步修改两个公开包的 `repository`、`homepage` 和 `bugs` 元数据。

发布配置位于 `packages/core/package.json` 和 `packages/sdk/package.json`：

- `files` 明确包含 `dist` 和 `src`，避免 `.gitignore` 排除编译产物。
- `prepack` 在打包前重新编译。
- `exports` 分别暴露浏览器入口、`@tracespider/sdk/node` 入口和 TypeScript 类型。
- `publishConfig.access=public` 确保公共发布。
- 两个包通过 Changesets `fixed` 保持相同版本，SDK 的内部依赖也会同步更新。

## 二、首次手动发布

本机首次需要交互登录：

```bash
npm login
npm whoami
npm run build
npm run pack:check
npm run release:packages
```

`changeset publish` 会先发布 npm 上尚不存在的 `@tracespider/core@0.1.0`，再发布依赖它的 `@tracespider/sdk@0.1.0`，并创建对应 Git 标签。不要先手工修改版本号，也不要重复发布相同版本。

发布后在独立目录验证真实 npm 包：

```bash
mkdir /tmp/tracespider-consumer && cd /tmp/tracespider-consumer
npm init -y
npm install @tracespider/sdk
node --input-type=module -e "import('@tracespider/sdk').then(m => console.log(typeof m.init))"
node --input-type=module -e "import('@tracespider/sdk/node').then(m => console.log(typeof m.init))"
```

随后把 Git 标签和提交推送到仓库：

```bash
git push --follow-tags
```

## 三、配置 GitHub 自动发布

1. 将全部代码和 `.github/workflows/release.yml` 推送到 GitHub 的 `main` 分支。
2. npm 创建具有这两个包发布权限的 **Granular Access Token**。首次包尚不存在时可暂时授予账号发布权限，发布后收紧到仅这两个包；设置过期时间并定期轮换。
3. 在 GitHub 仓库 **Settings → Secrets and variables → Actions** 添加 `NPM_TOKEN`。
4. 确保 Actions 拥有读写权限；workflow 已声明 `contents: write`、`pull-requests: write` 和用于 npm provenance 的 `id-token: write`。
5. 推送或合并到 `main`。Changesets Action 会创建 **Version Packages** PR；审查并合并该 PR 后自动发布。

发布 workflow 会执行干净安装、完整构建、npm 包内容检查，并生成 provenance。不要在分支保护中绕过 CI。首次配置 Secrets 后，如果当前版本尚未发布，Action 可能直接发布当前 `0.1.0`，而不是先创建版本 PR。

首次发布后，可以在 npm 包设置中配置 [Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)，将发布权限绑定到此仓库的 `release.yml`，随后移除长期 `NPM_TOKEN`。这是进一步降低令牌泄露风险的推荐做法。

## 四、日常功能开发与版本发布

每次涉及公开行为的修改，都在功能分支添加一个 Changeset：

```bash
git checkout -b feat/sdk-improvement
# 修改代码
npm run changeset
```

交互式选择 `@tracespider/sdk`，并选择版本级别：

- `patch`：向后兼容的缺陷修复。
- `minor`：向后兼容的新功能；0.x 阶段也可包含仍需注意的改动。
- `major`：破坏性变更；1.0.0 前应谨慎评估影响。

`core` 与 `sdk` 是 fixed 组，只需选择其中一个，两者会保持同版本。公共包的版本号和包内 CHANGELOG 由 Changesets 生成；根目录 `CHANGELOG.md` 则按 Keep a Changelog 记录整个仓库每次提交的改动，两者都需要维护。提交生成的 `.changeset/*.md` 与代码：

```bash
git add .
git commit -m 'feat: improve sdk diagnostics'
git push -u origin feat/sdk-improvement
```

后续流程：

1. 功能 PR 通过 CI 并合并。
2. Release Action 创建或更新 **Version Packages** PR，其中包含版本号、CHANGELOG 和内部依赖更新。
3. 审查并合并 Version Packages PR。
4. Action 自动构建、发布并创建 Git 标签。

纯服务端、文档或私有 Agent 改动通常不需要 Changeset。修改公共 SDK API、事件协议、脱敏或传输行为时必须添加。

## 五、本地发布与故障排查

无法使用 GitHub Actions 时，也可以本地完成整个版本流程：

```bash
npm run changeset
npm run version:packages
npm run release:packages
git push --follow-tags
```

- **403 / 包名冲突**：确认包名和账号权限，不要覆盖其他维护者的包。
- **版本已存在**：npm 版本不可覆盖；添加 Changeset，发布新版本，不要强行重发。
- **找不到内部依赖**：确认 `@tracespider/core` 已先发布，且 SDK 中依赖版本存在。
- **包内缺少 dist**：运行 `npm run pack:check`，确认 `files` 和 `prepack` 未被删除。
- **Provenance 失败**：确认 GitHub Actions 的 `id-token: write` 存在，并从实际 GitHub workflow 发布。
- **需要撤销问题版本**：优先发布修复版本；必要时使用 `npm deprecate`，不要依赖删除或覆盖旧版本。
