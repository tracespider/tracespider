# @tracespider/cli

Source map tooling for TraceSpider error monitoring: a command line tool and plugins for Vite, Rollup, webpack 5, and esbuild. They add a debug ID to each generated script and its source map, and upload the maps to your TraceSpider server so production stack traces resolve to your original code.

## Installation

```bash
npm install --save-dev @tracespider/cli
```

The package is ESM-only, has no runtime dependencies, and requires Node.js 18+.

The upload needs an API token with the `artifact:write` scope, created on the dashboard's **API Token** page, in `TRACESPIDER_TOKEN`. Use the same release name as the SDK's `release` option.

## Build plugins

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import tracespider from '@tracespider/cli/vite';

export default defineConfig({
  build: { sourcemap: 'hidden' },
  plugins: [tracespider({ url: 'https://errors.example.com', project: 'PROJECT_ID', release: process.env.RELEASE })],
});
```

| Bundler | Import | Source map setting |
|---|---|---|
| Vite | `import tracespider from '@tracespider/cli/vite'` | `build.sourcemap: 'hidden'` |
| Rollup | `import { tracespiderRollup } from '@tracespider/cli/rollup'` | `output.sourcemap: 'hidden'` or `true` |
| webpack 5 | `import { TraceSpiderWebpackPlugin } from '@tracespider/cli/webpack'` | `devtool: 'hidden-source-map'` |
| esbuild | `import { tracespiderEsbuild } from '@tracespider/cli/esbuild'` | `sourcemap: 'external'` or `true` |

Options: `url`, `project`, `release`, and `authToken` (default to `TRACESPIDER_URL`, `TRACESPIDER_PROJECT`, `TRACESPIDER_RELEASE`, and `TRACESPIDER_TOKEN`); `urlPrefix`; `inject` (default `true`); `upload` (default: upload when all four settings are present; `true` fails the build when one is missing); `deleteAfterUpload`; `failOnError` (default `false`, so a failed upload is logged without failing the build); and `silent`.

## Command line

```bash
npx tracespider-cli sourcemaps inject dist
TRACESPIDER_TOKEN=... npx tracespider-cli sourcemaps upload dist --url https://errors.example.com --project PROJECT_ID --release web@1.4.0
```

`inject` adds the debug ID snippet at the start of each script with an external map and shifts the map to match, so every mapping stays exact. Running it again keeps existing debug IDs. `upload` sends each map gzip-compressed with its script's debug ID and retries temporary failures. Use `--url-prefix /static/` when the files are served under a path, `--delete-after` to remove the maps after uploading, and `--dry-run` to preview either command.

The same functions are available from JavaScript: `injectDebugIds(paths)` and `uploadSourceMaps(paths, options)`. See the root README of the project for how the server resolves frames.
