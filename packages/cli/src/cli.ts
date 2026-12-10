#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { injectDebugIds } from './inject.js';
import { uploadSourceMaps } from './upload.js';

const HELP = `Usage: tracespider-cli sourcemaps <command> <path...> [options]

Commands:
  inject <path...>   Add debug IDs to JavaScript files with external source maps and to their maps.
  upload <path...>   Upload the source maps of JavaScript files to a TraceSpider server.

Upload options:
  --url <url>          Server URL. Defaults to TRACESPIDER_URL.
  --project <id>       Project ID. Defaults to TRACESPIDER_PROJECT.
  --release <name>     Release name the SDK reports. Defaults to TRACESPIDER_RELEASE.
  --url-prefix <path>  URL path the files are served under, such as /static/.
  --delete-after       Delete the map files after a successful upload.

Common options:
  --dry-run            Show what would change without writing or uploading.
  -h, --help           Show this help.
  -v, --version        Show the version.

The upload token is read from TRACESPIDER_TOKEN. It needs the artifact:write scope.
`;

async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        url: { type: 'string' },
        project: { type: 'string' },
        release: { type: 'string' },
        'url-prefix': { type: 'string' },
        'delete-after': { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (error) {
    return usage((error as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.version) { console.log(version()); return 0; }
  if (values.help || !positionals.length) { console.log(HELP); return values.help ? 0 : 2; }
  const [group, command, ...paths] = positionals;
  if (group !== 'sourcemaps' || (command !== 'inject' && command !== 'upload')) return usage(`Unknown command: ${positionals.slice(0, 2).join(' ')}`);
  if (!paths.length) return usage(`sourcemaps ${command} needs at least one file or directory`);
  const dryRun = values['dry-run'] ?? false;
  const prefix = dryRun ? '[dry run] ' : '';

  if (command === 'inject') {
    const results = await injectDebugIds(paths, { dryRun });
    for (const result of results) console.log(`${prefix}${result.injected ? 'injected' : 'kept    '} ${result.debugId}  ${result.name}`);
    const injected = results.filter((result) => result.injected).length;
    console.log(`${prefix}${injected} of ${results.length} file${results.length === 1 ? '' : 's'} got a new debug ID.`);
    if (!results.length) console.warn('No JavaScript files with external source maps were found.');
    return 0;
  }

  const settings = {
    url: values.url ?? process.env.TRACESPIDER_URL ?? '',
    project: values.project ?? process.env.TRACESPIDER_PROJECT ?? '',
    release: values.release ?? process.env.TRACESPIDER_RELEASE ?? '',
    authToken: process.env.TRACESPIDER_TOKEN ?? '',
  };
  const missing = [['url', '--url or TRACESPIDER_URL'], ['project', '--project or TRACESPIDER_PROJECT'], ['release', '--release or TRACESPIDER_RELEASE'], ['authToken', 'TRACESPIDER_TOKEN']]
    .filter(([key]) => !settings[key as keyof typeof settings].trim()).map(([, hint]) => hint);
  if (missing.length) return usage(`Missing upload settings: ${missing.join(', ')}`);
  const release = settings.release;
  const results = await uploadSourceMaps(paths, { ...settings, urlPrefix: values['url-prefix'], deleteAfterUpload: values['delete-after'], dryRun });
  const verb = dryRun ? 'would upload' : 'uploaded';
  for (const result of results) console.log(`${prefix}${verb} ${result.name}${result.debugId ? `  (debug ID ${result.debugId})` : ''}`);
  if (!results.length) console.warn('No JavaScript files with external source maps were found.');
  else console.log(`${prefix}${results.length} source map${results.length === 1 ? '' : 's'} ${verb} for release ${release}.${values['delete-after'] && !dryRun ? ' The map files were deleted.' : ''}`);
  return 0;
}

function usage(message: string): number {
  console.error(`${message}\nRun tracespider-cli --help for usage.`);
  return 2;
}

function version(): string {
  return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error: Error) => {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
});
