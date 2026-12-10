import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { findSourceFiles } from '../src/files.js';
import { injectDebugIds } from '../src/inject.js';
import { UploadError, uploadSourceMaps, type UploadOptions } from '../src/upload.js';
import { uploadServer } from './helpers.js';

const MAP = JSON.stringify({ version: 3, sources: ['src/a.ts'], names: [], mappings: 'AAAA' });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'tracespider-cli-'));
  await mkdir(join(root, 'assets/maps'), { recursive: true });
  await mkdir(join(root, 'node_modules/pkg'), { recursive: true });
  // Hidden map: no comment, map next to the script.
  await writeFile(join(root, 'assets/a.js'), 'run();\n');
  await writeFile(join(root, 'assets/a.js.map'), MAP);
  // Linked map in another directory.
  await writeFile(join(root, 'assets/b.mjs'), 'go();\n//# sourceMappingURL=maps/b.mjs.map\n');
  await writeFile(join(root, 'assets/maps/b.mjs.map'), MAP);
  // Inline map, no map, and node_modules are skipped.
  await writeFile(join(root, 'assets/c.js'), 'x();\n//# sourceMappingURL=data:application/json;base64,e30=\n');
  await writeFile(join(root, 'assets/d.js'), 'y();\n');
  await writeFile(join(root, 'node_modules/pkg/e.js'), 'z();\n');
  await writeFile(join(root, 'node_modules/pkg/e.js.map'), MAP);
  return root;
}

function options(url: string, extra: Partial<UploadOptions> = {}): UploadOptions {
  return { url, project: 'web', release: 'web@1.4.0', authToken: 'tsp_secret_token', warn: () => {}, ...extra };
}

test('finds scripts with external maps and skips inline maps and node_modules', async () => {
  const root = await fixture();
  const warnings: string[] = [];
  const files = await findSourceFiles([root], (message) => warnings.push(message));
  assert.deepEqual(files.map((file) => [file.name, file.map.slice(root.length + 1)]), [
    ['assets/a.js', 'assets/a.js.map'],
    ['assets/b.mjs', 'assets/maps/b.mjs.map'],
  ]);
  assert.match(warnings.join('\n'), /c\.js: inline source maps are not supported/);
  // A file argument is named relative to its own directory.
  assert.deepEqual((await findSourceFiles([join(root, 'assets/a.js')])).map((file) => file.name), ['a.js']);
  await assert.rejects(findSourceFiles([join(root, 'missing')]), /Path not found/);
  await rm(root, { recursive: true });
});

test('inject writes debug IDs once and dry runs change nothing', async () => {
  const root = await fixture();
  const dry = await injectDebugIds([root], { dryRun: true, warn: () => {} });
  assert.equal(dry.length, 2);
  assert.equal(await readFile(join(root, 'assets/a.js'), 'utf8'), 'run();\n');

  const first = await injectDebugIds([root], { warn: () => {} });
  assert.deepEqual(first.map((result) => result.injected), [true, true]);
  const code = await readFile(join(root, 'assets/b.mjs'), 'utf8');
  assert.match(code, new RegExp(`//# debugId=${first[1].debugId}\\n//# sourceMappingURL=maps/b.mjs.map\\n$`));
  assert.equal(JSON.parse(await readFile(join(root, 'assets/maps/b.mjs.map'), 'utf8')).debug_id, first[1].debugId);

  const second = await injectDebugIds([root], { warn: () => {} });
  assert.deepEqual(second.map((result) => [result.injected, result.debugId]), first.map((result) => [false, result.debugId]));
  assert.equal(await readFile(join(root, 'assets/b.mjs'), 'utf8'), code);
  await rm(root, { recursive: true });
});

test('uploads gzipped maps with the debug ID under the URL prefix', async () => {
  const root = await fixture();
  const [, injected] = await injectDebugIds([root], { warn: () => {} });
  // The map on disk loses its ID; the upload restores it from the script.
  await writeFile(injected.map, MAP);
  const api = await uploadServer(() => ({ status: 201 }));
  const results = await uploadSourceMaps([root], options(`${api.url}/tracespider/`, { urlPrefix: 'https://cdn.example.com/static/' }));
  assert.deepEqual(results.map((result) => result.name), ['static/assets/a.js.map', 'static/assets/b.mjs.map']);
  const urls = api.received.map((request) => request.url).sort();
  assert.deepEqual(urls, [
    '/tracespider/api/v1/artifacts/web/web%401.4.0/static/assets/a.js.map',
    '/tracespider/api/v1/artifacts/web/web%401.4.0/static/assets/b.mjs.map',
  ]);
  for (const request of api.received) {
    assert.equal(request.method, 'PUT');
    assert.equal(request.headers.authorization, 'Bearer tsp_secret_token');
    assert.equal(request.headers['content-type'], 'application/octet-stream');
    assert.equal(request.headers['content-encoding'], 'gzip');
  }
  const uploaded = api.received.find((request) => request.url?.endsWith('b.mjs.map'))!;
  assert.equal(JSON.parse(uploaded.body).debug_id, injected.debugId);
  assert.equal(results.find((result) => result.name.endsWith('b.mjs.map'))?.debugId, injected.debugId);
  await api.close();
  await rm(root, { recursive: true });
});

test('retries temporary failures and deletes maps only after every upload succeeded', async () => {
  const root = await fixture();
  const api = await uploadServer((request, count) => count === 1 ? { status: 503, headers: { 'retry-after': '0' } } : { status: 201 });
  await uploadSourceMaps([join(root, 'assets/a.js')], options(api.url, { deleteAfterUpload: true }));
  assert.equal(api.received.length, 2, 'the 503 was retried');
  await assert.rejects(stat(join(root, 'assets/a.js.map')), /ENOENT/);
  await api.close();

  const denied = await uploadServer((request) => request.url?.endsWith('b.mjs.map') ? { status: 403, body: { error: 'Token lacks artifact:write' } } : { status: 201 });
  const error = await uploadSourceMaps([root], options(denied.url, { deleteAfterUpload: true })).catch((reason: unknown) => reason);
  assert.ok(error instanceof UploadError);
  assert.match(error.message, /1 of 1 source maps failed to upload:\n {2}assets\/b\.mjs\.map: 403 Token lacks artifact:write/);
  assert.equal(denied.received.length, 1, '4xx responses are not retried');
  await stat(join(root, 'assets/maps/b.mjs.map'));
  await denied.close();
  await rm(root, { recursive: true });
});

test('validates settings and keeps the token out of errors', async () => {
  const root = await fixture();
  await assert.rejects(uploadSourceMaps([root], options('', { release: ' ' })), /Missing upload settings: url, release/);
  await assert.rejects(uploadSourceMaps([root], options('ftp://example.com')), /must use http or https/);
  await assert.rejects(uploadSourceMaps([root], options('https://user:pass@example.com')), /must not contain credentials/);
  const error = await uploadSourceMaps([root], options('http://127.0.0.1:9', { authToken: 'tsp_do_not_print' })).then(() => assert.fail('expected an error'), (reason: Error) => reason);
  assert.match(error.message, /failed to upload/);
  assert.doesNotMatch(error.message, /tsp_do_not_print/);

  const api = await uploadServer(() => ({ status: 201 }));
  const dry = await uploadSourceMaps([root], options(api.url, { dryRun: true, deleteAfterUpload: true }));
  assert.equal(dry.length, 2);
  assert.equal(api.received.length, 0);
  await stat(join(root, 'assets/a.js.map'));
  await api.close();
  await rm(root, { recursive: true });
});
