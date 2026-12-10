import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { injectDebugIds, uploadSourceMaps, UploadError } from '@tracespider/cli';
import { LocalArtifactStore } from '../src/artifacts.js';
import type { Store } from '../src/store.js';
import { newApp, setupOwner, type App } from './helpers.js';

const SOURCE = `export function submitOrder(cart) {
  if (!cart.items.length) throw new Error('empty cart');
  return cart.items.length;
}
`;
const MINIFIED = 'function submitOrder(a){if(!a.items.length)throw new Error("empty cart");return a.items.length}submitOrder({items:[]});\n';

/** A map with two segments: the function start and the `throw` statement. */
function sourceMap(): string {
  const throwColumn = MINIFIED.indexOf('throw');
  const sourceColumn = SOURCE.split('\n')[1].indexOf('throw');
  return JSON.stringify({ version: 3, file: 'app.min.js', sources: ['src/checkout.ts'], sourcesContent: [SOURCE], names: [], mappings: `AAAA,${vlq(throwColumn)}A${vlq(1)}${vlq(sourceColumn)}` });
}

function vlq(value: number): string {
  const digits = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let rest = value < 0 ? -value * 2 + 1 : value * 2;
  let output = '';
  do {
    const digit = rest % 32;
    rest = Math.floor(rest / 32);
    output += digits[rest > 0 ? digit | 32 : digit];
  } while (rest > 0);
  return output;
}

describe('source maps uploaded with @tracespider/cli', () => {
  let app: App;
  let store: Store;
  let url: string;
  let dist: string;
  let projectId: string;
  let publicKey: string;
  let token: string;
  let readOnlyToken: string;

  before(async () => {
    dist = await mkdtemp(join(tmpdir(), 'tracespider-dist-'));
    app = await newApp({ artifactStore: process.env.TRACESPIDER_TEST_DATABASE_URL ? undefined : new LocalArtifactStore(join(dist, '.artifacts')) });
    store = app.store as Store;
    const owner = await setupOwner(app);
    const project = (await owner.request('POST', '/api/v1/projects', { name: 'Shop' })).body.project;
    projectId = project.id;
    publicKey = project.public_key;
    token = (await owner.request('POST', '/api/v1/tokens', { name: 'ci', scopes: ['artifact:write'], projectIds: [projectId] })).body.token;
    readOnlyToken = (await owner.request('POST', '/api/v1/tokens', { name: 'read', scopes: ['project:read'] })).body.token;
    await app.listen({ port: 0, host: '127.0.0.1' });
    url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    await mkdir(join(dist, 'assets'));
    await writeFile(join(dist, 'assets/app.min.js'), MINIFIED);
    await writeFile(join(dist, 'assets/app.min.js.map'), sourceMap());
  });
  after(async () => {
    await app.close();
    await rm(dist, { recursive: true, force: true });
  });

  async function ingest(event: Record<string, unknown>) {
    const response = await app.inject({
      method: 'POST', url: `/api/v1/${projectId}/events`, payload: JSON.stringify(event),
      headers: { 'content-type': 'application/json', 'x-tracespider-key': publicKey },
    });
    const { eventId, issueId } = response.json().results[0];
    return store.getEvent(projectId, issueId, eventId);
  }

  it('injects debug IDs, uploads the maps, and resolves frames by debug ID or by release and path', async () => {
    const [injected] = await injectDebugIds([dist], { warn: () => {} });
    assert.equal(injected.name, 'assets/app.min.js');
    const uploaded = await uploadSourceMaps([dist], { url, project: projectId, release: 'shop@3.1.0', authToken: token, urlPrefix: '/static/', warn: () => {} });
    assert.deepEqual(uploaded.map((result) => [result.name, result.debugId]), [['static/assets/app.min.js.map', injected.debugId]]);

    // The deployed script now starts with the snippet, so the browser reports a column shifted by its length.
    const code = await readFile(join(dist, 'assets/app.min.js'), 'utf8');
    const absPath = 'https://shop.example/static/assets/app.min.js';
    const frame = { filename: absPath, abs_path: absPath, function: 'submitOrder', lineno: 1, colno: code.indexOf('throw') + 1, in_app: true };
    const expected = ['src/checkout.ts', 2, SOURCE.split('\n')[1]];

    // The debug ID finds the map even when the event reports a different release.
    const byDebugId = await ingest({
      platform: 'javascript', release: 'shop@9.9.9',
      exception: { values: [{ type: 'Error', value: 'empty cart', stacktrace: { frames: [frame] } }] },
      debug_meta: { images: [{ type: 'sourcemap', code_file: absPath, debug_id: injected.debugId }] },
    });
    const resolved = byDebugId?.exception?.values[0].stacktrace?.frames[0];
    assert.deepEqual([resolved?.filename, resolved?.lineno, resolved?.context_line], expected);

    // Without a debug ID, the release and the URL path under the prefix find the same map.
    const byPath = await ingest({
      platform: 'javascript', release: 'shop@3.1.0',
      exception: { values: [{ type: 'Error', value: 'empty cart again', stacktrace: { frames: [frame] } }] },
    });
    const fallback = byPath?.exception?.values[0].stacktrace?.frames[0];
    assert.deepEqual([fallback?.filename, fallback?.lineno, fallback?.context_line], expected);
  });

  it('reports permission errors from the server without retrying', async () => {
    const error = await uploadSourceMaps([dist], { url, project: projectId, release: 'shop@3.1.0', authToken: readOnlyToken, warn: () => {} })
      .then(() => assert.fail('expected the upload to fail'), (reason: unknown) => reason);
    assert.ok(error instanceof UploadError);
    assert.equal(error.failures.length, 1);
    assert.match(error.failures[0].error, /^403 /);
  });
});
