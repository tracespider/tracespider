import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { uploadServer } from './helpers.js';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

function run(args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, ['--import', 'tsx', CLI, ...args], { env: { PATH: process.env.PATH, ...env } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
    });
  });
}

test('the CLI injects and uploads, and explains usage errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tracespider-cli-bin-'));
  await writeFile(join(root, 'app.js'), 'start();\n');
  await writeFile(join(root, 'app.js.map'), JSON.stringify({ version: 3, sources: ['app.ts'], names: [], mappings: 'AAAA' }));
  const api = await uploadServer();
  try {
    const usage = await run(['sourcemaps', 'publish', root]);
    assert.equal(usage.code, 2);
    assert.match(usage.stderr, /Unknown command: sourcemaps publish/);

    const missing = await run(['sourcemaps', 'upload', root, '--url', api.url]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /Missing upload settings: --project or TRACESPIDER_PROJECT, --release or TRACESPIDER_RELEASE, TRACESPIDER_TOKEN/);

    const inject = await run(['sourcemaps', 'inject', root]);
    assert.equal(inject.code, 0, inject.stderr);
    assert.match(inject.stdout, /injected [0-9a-f-]{36} {2}app\.js\n1 of 1 file got a new debug ID\./);
    assert.match(await readFile(join(root, 'app.js'), 'utf8'), /\/\/# debugId=/);

    const upload = await run(['sourcemaps', 'upload', root, '--release', 'web@1.0.0', '--delete-after'], { TRACESPIDER_URL: api.url, TRACESPIDER_PROJECT: 'web', TRACESPIDER_TOKEN: 'tsp_cli_secret' });
    assert.equal(upload.code, 0, upload.stderr);
    assert.match(upload.stdout, /uploaded app\.js\.map {2}\(debug ID [0-9a-f-]{36}\)\n1 source map uploaded for release web@1\.0\.0\. The map files were deleted\./);
    assert.equal(api.received[0].url, '/api/v1/artifacts/web/web%401.0.0/app.js.map');
    assert.doesNotMatch(upload.stdout + upload.stderr, /tsp_cli_secret/);
    await assert.rejects(readFile(join(root, 'app.js.map')), /ENOENT/);

    const failed = await run(['sourcemaps', 'upload', join(root, 'missing'), '--url', api.url, '--project', 'web', '--release', 'r'], { TRACESPIDER_TOKEN: 't' });
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /Error: Path not found/);
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
});
