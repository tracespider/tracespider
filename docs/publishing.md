# SDK publishing guide

This repository uses **npm workspaces + Changesets + GitHub Actions**. The SDK, server, agent, and docs all live in one repository, but only `@tracespider/core`, `@tracespider/sdk`, and `@tracespider/cli` are published. The server and agent are marked `private: true`.

> The public packages use the `@tracespider` npm organization. The publishing account must belong to that organization and have publish rights for the packages. `publishConfig.access=public` makes the scoped packages publicly installable. Before the first release, you can run `npm view @tracespider/sdk version` to check the status; a 404 is expected.

## 1. Before the first release

1. Set up an npm account with 2FA enabled.
2. Develop this repository with Node.js 22.13+. The published packages themselves require Node.js 18+ at runtime.
3. Make sure the Git working tree is clean and the build passes:

```bash
npm ci
npm run build
npm run pack:check
```

4. The public packages are configured with the real repository `github.com/tracespider/tracespider`, plus its directory, homepage, and Issues URLs. If the repository moves, update the `repository`, `homepage`, and `bugs` metadata in every public package.

The publishing configuration is in `packages/core/package.json`, `packages/sdk/package.json`, and `packages/cli/package.json`:

- `files` explicitly includes `dist` and `src`, so `.gitignore` cannot exclude the build output.
- `prepack` rebuilds before packing.
- `exports` exposes the browser entry point, the `@tracespider/sdk/node` entry point, the CLI's plugin entry points (`@tracespider/cli/vite`, `/rollup`, `/webpack`, `/esbuild`), and the TypeScript types. The CLI's `bin` installs the `tracespider-cli` command.
- `publishConfig.access=public` ensures a public release.
- The three packages share a version through the Changesets `fixed` group, and the SDK's internal dependency is updated with it.

## 2. First manual release

The first release from your machine requires an interactive login:

```bash
npm login
npm whoami
npm run build
npm run pack:check
npm run release:packages
```

`changeset publish` first publishes `@tracespider/core@0.1.0`, which does not exist on npm yet, then `@tracespider/sdk@0.1.0`, which depends on it, and `@tracespider/cli@0.1.0`, and creates the matching Git tags. Don't change version numbers by hand first, and don't publish the same version twice.

After publishing, verify the real npm package in a separate directory:

```bash
mkdir /tmp/tracespider-consumer && cd /tmp/tracespider-consumer
npm init -y
npm install @tracespider/sdk
node --input-type=module -e "import('@tracespider/sdk').then(m => console.log(typeof m.init))"
node --input-type=module -e "import('@tracespider/sdk/node').then(m => console.log(typeof m.init))"
npm install --save-dev @tracespider/cli
npx tracespider-cli --version
```

Then push the Git tags and commits to the repository:

```bash
git push --follow-tags
```

## 3. Automated releases with GitHub Actions

1. Push all code, including `.github/workflows/release.yml`, to the `main` branch on GitHub.
2. Create an npm **Granular Access Token** with publish rights for the public packages. Before the packages exist, you can temporarily grant account-level publish rights, then narrow the token to just these packages after the first release. Set an expiration date and rotate it regularly.
3. In the GitHub repository, add `NPM_TOKEN` under **Settings → Secrets and variables → Actions**.
4. Make sure Actions has read and write permissions. The workflow already declares `contents: write`, `pull-requests: write`, and `id-token: write` for npm provenance.
5. Push or merge to `main`. The Changesets action opens a **Version Packages** PR. Review and merge it to publish automatically.

The release workflow runs a clean install, a full build, and an npm package content check, and generates provenance. Don't bypass CI in branch protection. After you first configure the secret, if the current version has not been published yet, the action may publish the current `0.1.0` directly instead of opening a version PR first.

After the first release, you can configure [Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) in the npm package settings to bind publishing to this repository's `release.yml`, and then remove the long-lived `NPM_TOKEN`. This is the recommended way to reduce the risk of a leaked token.

## 4. Day-to-day development and releases

For every change to public behavior, add a changeset on your feature branch:

```bash
git checkout -b feat/sdk-improvement
# Make your changes
npm run changeset
```

Select the changed public package (`@tracespider/sdk`, `@tracespider/core`, or `@tracespider/cli`) interactively and choose the version bump:

- `patch`: Backward-compatible bug fixes.
- `minor`: Backward-compatible new features. During 0.x, this can also include changes that need attention.
- `major`: Breaking changes. Weigh the impact carefully before 1.0.0.

`core`, `sdk`, and `cli` are a fixed group, so selecting one is enough and all keep the same version. Changesets generates the public packages' version numbers and per-package CHANGELOGs. The root `CHANGELOG.md` records every commit's changes across the whole repository in Keep a Changelog format. Both need to be maintained. Commit the generated `.changeset/*.md` together with your code:

```bash
git add .
git commit -m 'feat: improve sdk diagnostics'
git push -u origin feat/sdk-improvement
```

What happens next:

1. The feature PR passes CI and is merged.
2. The release action opens or updates the **Version Packages** PR with the new version numbers, CHANGELOGs, and internal dependency updates.
3. Review and merge the Version Packages PR.
4. The action builds, publishes, and creates the Git tags automatically.

Changes limited to the server, docs, or the private agent usually don't need a changeset. Changes to the public SDK API, the event protocol, redaction, transport behavior, or the CLI's commands, plugin options, and debug ID format always do.

## 5. Local releases and troubleshooting

If GitHub Actions is unavailable, you can run the whole release process locally:

```bash
npm run changeset
npm run version:packages
npm run release:packages
git push --follow-tags
```

- **403 / package name conflict**: Check the package name and your account's permissions. Don't overwrite packages owned by other maintainers.
- **Version already exists**: npm versions cannot be overwritten. Add a changeset and publish a new version instead of forcing a republish.
- **Internal dependency not found**: Make sure `@tracespider/core` was published first and that the version the SDK depends on exists.
- **`dist` missing from the package**: Run `npm run pack:check` and make sure `files` and `prepack` have not been removed.
- **Provenance fails**: Make sure GitHub Actions has `id-token: write` and that you are publishing from the actual GitHub workflow.
- **Need to withdraw a bad version**: Prefer publishing a fixed version. If necessary, use `npm deprecate`. Don't rely on deleting or overwriting old versions.
