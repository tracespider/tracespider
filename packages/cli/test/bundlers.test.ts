import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { build as esbuild } from 'esbuild';
import { rollup } from 'rollup';
import { build as vite } from 'vite';
import webpack from 'webpack';
import { debugIdSnippet, readDebugId } from '../src/debug-id.js';
import { tracespiderEsbuild } from '../src/esbuild.js';
import type { PluginOptions } from '../src/plugin.js';
import { tracespiderRollup } from '../src/rollup.js';
import { tracespiderVite } from '../src/vite.js';
import { TraceSpiderWebpackPlugin } from '../src/webpack.js';
import { assertShifted, uploadServer } from './helpers.js';

const CART = `export function total(items) {
  let sum = 0;
  for (const item of items) {
    if (item.price < 0) throw new Error('negative price for ' + item.name);
    sum += item.price * item.quantity;
  }
  return sum;
}
export const lazy = () => import(/* webpackChunkName: "lazy" */ './lazy.js').then((module) => module.discount(total(globalThis.cart ?? [])));
lazy();
`;
const LAZY = `export function discount(value) {
  if (value > 1000) throw new RangeError('discount too large');
  return value * 0.9;
}
`;

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'tracespider-bundlers-'));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/cart.js'), CART);
  await writeFile(join(root, 'src/lazy.js'), LAZY);
  await writeFile(join(root, 'index.html'), '<!doctype html><html><body><script type="module" src="./src/cart.js"></script></body></html>');
  return root;
}

type Build = (root: string, out: string, options: PluginOptions) => Promise<void>;

/**
 * Builds the project without and with the plugin, then checks that each script got a debug ID, that every mapping of
 * the plain build still resolves the same way, that errors map back to their source lines, and that the uploaded maps
 * carry the debug ID under the expected artifact names.
 */
async function verify(build: Build, scripts: Record<string, string>, expectedNames: string[]) {
  const root = await project();
  const api = await uploadServer();
  try {
    await build(root, join(root, 'plain'), { inject: false, upload: false, silent: true });
    await build(root, join(root, 'out'), { url: api.url, project: 'web', release: 'web@2.0.0', authToken: 'tsp_token', silent: true, failOnError: true });
    for (const [script, message] of Object.entries(scripts)) {
      const plain = { code: await readFile(join(root, 'plain', script), 'utf8'), map: await readFile(join(root, 'plain', `${script}.map`), 'utf8') };
      const code = await readFile(join(root, 'out', script), 'utf8');
      const map = await readFile(join(root, 'out', `${script}.map`), 'utf8');
      const debugId = readDebugId(code);
      assert.ok(debugId, `${script} has a debug ID comment`);
      assert.ok(code.includes(debugIdSnippet(debugId)), `${script} registers its debug ID`);
      // Vite rewrites chunks with preload calls and keeps only the standard `debugId` field.
      const fields = JSON.parse(map) as { debugId?: string; debug_id?: string };
      assert.equal(fields.debugId, debugId);
      if (fields.debug_id) assert.equal(fields.debug_id, debugId);
      assert.ok(assertShifted(plain, { map }, debugIdSnippet(debugId).length) > 5, `${script} has mappings`);

      const index = code.indexOf(message);
      const before = code.slice(0, index).split('\n');
      const position = originalPositionFor(new TraceMap(map), { line: before.length, column: before.at(-1)!.length });
      const source = script.includes('lazy') ? LAZY : CART;
      assert.equal(position.line, source.split('\n').findIndex((line) => line.includes(message)) + 1, `${script} maps the throw back to its line`);

      const upload = api.received.find((request) => request.url?.endsWith(`/${script.split('/').at(-1)}.map`));
      assert.ok(upload, `${script}.map was uploaded`);
      assert.equal(JSON.parse(upload.body).debug_id, debugId);
    }
    const prefix = '/api/v1/artifacts/web/web%402.0.0/';
    assert.deepEqual(api.received.map((request) => request.url!.slice(prefix.length)).sort(), expectedNames);
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('Rollup plugin', async () => {
  await verify(async (root, out, options) => {
    const bundle = await rollup({ input: join(root, 'src/cart.js'), plugins: [tracespiderRollup(options)] });
    await bundle.write({ dir: out, format: 'es', sourcemap: true, entryFileNames: '[name].js', chunkFileNames: '[name].js' });
    await bundle.close();
  }, { 'cart.js': 'negative price', 'lazy.js': 'discount too large' }, ['cart.js.map', 'lazy.js.map']);
});

test('Vite plugin uses base as the URL prefix and keeps preload rewriting mapped', async () => {
  await verify(async (root, out, options) => {
    await vite({
      root, configFile: false, logLevel: 'silent', base: '/app/',
      build: {
        outDir: out, emptyOutDir: true, sourcemap: 'hidden',
        rolldownOptions: { output: { entryFileNames: 'assets/[name].js', chunkFileNames: 'assets/[name].js' } },
      },
      plugins: [tracespiderVite(options)],
    });
  }, { 'assets/index.js': 'negative price', 'assets/lazy.js': 'discount too large' }, ['app/assets/index.js.map', 'app/assets/lazy.js.map']);
});

test('webpack plugin', async () => {
  await verify(async (root, out, options) => {
    const compiler = webpack({
      mode: 'production', context: root, entry: { cart: './src/cart.js' }, devtool: 'hidden-source-map',
      output: { path: out, filename: '[name].js', chunkFilename: '[name].js', publicPath: '/static/' },
      optimization: { chunkIds: 'named' },
      infrastructureLogging: { level: 'error' },
      plugins: [new TraceSpiderWebpackPlugin(options)],
    });
    await new Promise<void>((resolve, reject) => compiler.run((error, stats) => {
      if (error || stats?.hasErrors()) reject(error ?? new Error(stats!.toString('errors-only')));
      else compiler.close(() => resolve());
    }));
  }, { 'cart.js': 'negative price', 'lazy.js': 'discount too large' }, ['static/cart.js.map', 'static/lazy.js.map']);
});

test('esbuild plugin', async () => {
  await verify(async (root, out, options) => {
    await esbuild({
      absWorkingDir: root, entryPoints: ['src/cart.js'], bundle: true, minify: true, format: 'esm', splitting: true,
      sourcemap: 'external', outdir: out, entryNames: '[name]', chunkNames: '[name]', logLevel: 'silent',
      plugins: [tracespiderEsbuild(options)],
    });
  }, { 'cart.js': 'negative price', 'lazy.js': 'discount too large' }, ['cart.js.map', 'lazy.js.map']);
});

test('plugins fail fast when upload is required but not configured', async () => {
  const saved = { ...process.env };
  for (const key of ['TRACESPIDER_URL', 'TRACESPIDER_PROJECT', 'TRACESPIDER_RELEASE', 'TRACESPIDER_TOKEN']) delete process.env[key];
  try {
    assert.throws(() => tracespiderRollup({ upload: true }).buildStart(), /missing url \(TRACESPIDER_URL\), project \(TRACESPIDER_PROJECT\), release \(TRACESPIDER_RELEASE\), authToken \(TRACESPIDER_TOKEN\)/);
    process.env.TRACESPIDER_URL = 'https://errors.example.com';
    process.env.TRACESPIDER_PROJECT = 'web';
    process.env.TRACESPIDER_RELEASE = 'web@1';
    process.env.TRACESPIDER_TOKEN = 'tsp_token';
    tracespiderRollup({ upload: true }).buildStart();
  } finally {
    process.env = saved;
  }
});
