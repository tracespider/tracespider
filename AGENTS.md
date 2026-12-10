# AGENTS.md

## 变更记录

- 每次修改代码都必须同步更新根目录 `CHANGELOG.md`。
- 将改动写入 `[Unreleased]`，按照 Keep a Changelog 的 `Added`、`Changed`、`Deprecated`、`Removed`、`Fixed`、`Security` 分类，使用简洁、面向用户的表述。
- 不要只在提交信息或总结中说明改动，也不要把内部实现细节直接当作用户变更说明。
- 发布时将 `[Unreleased]` 中对应内容归入具体版本号和日期，并保留新的空 `[Unreleased]`。

## 文档维护

- 当安装方式、SDK/API 行为、配置项、环境变量、部署方式、使用步骤或架构发生变化时，必须同步更新 `README.md` 及相关示例。
- 小型内部重构、不影响用户行为的缺陷修复不必修改 `README.md`，但仍需更新 `CHANGELOG.md`。
- 修改公开 SDK 行为时，还需按 `docs/publishing.md` 添加 Changeset；包内 CHANGELOG 由 Changesets 生成，不要手工编写。

## 提交前验证

- 代码变更后运行 `npm run build`。
- 修改公开包时，额外运行 `npm run pack:check`，确保类型声明、源码和编译产物正常进入 npm 包。
- 提交前检查文档、示例与实际代码行为一致。
