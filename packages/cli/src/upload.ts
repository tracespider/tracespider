import { readFile, rm } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { readDebugId, withDebugId } from './debug-id.js';
import { findSourceFiles, type SourceFile } from './files.js';

/** The server's limit for one uncompressed source map. */
const MAX_MAP_BYTES = 20 * 1024 * 1024;
const ATTEMPTS = 3;

export interface UploadOptions {
  /** The TraceSpider server, for example `https://errors.example.com`. */
  url: string;
  /** The project ID. */
  project: string;
  /** The release name the SDK reports, for example `web@1.4.0`. */
  release: string;
  /** An API token with the `artifact:write` scope. */
  authToken: string;
  /**
   * The URL path the files are served under, such as `/static/` or `https://cdn.example.com/static/`. It is prepended
   * to each artifact name so maps can also be found by path for events without a debug ID. Defaults to the site root.
   */
  urlPrefix?: string;
  /** Deletes the map files after every upload succeeded, so they are not deployed. */
  deleteAfterUpload?: boolean;
  /** Parallel uploads. Defaults to 4. */
  concurrency?: number;
  /** Lists what would be uploaded without sending anything. */
  dryRun?: boolean;
  /** Receives warnings about skipped files. Defaults to `console.warn`. */
  warn?: (message: string) => void;
  /** Overrides the global `fetch`, mainly for tests. */
  fetch?: typeof fetch;
}

export interface UploadResult {
  file: string;
  map: string;
  /** The artifact name on the server, such as `assets/app.js.map`. */
  name: string;
  debugId?: string;
}

export class UploadError extends Error {
  constructor(message: string, readonly failures: Array<{ name: string; error: string }>) { super(message); }
}

/** Uploads the source maps of every JavaScript file with an external map in the given files and directories. */
export async function uploadSourceMaps(paths: string[], options: UploadOptions): Promise<UploadResult[]> {
  return uploadFiles(await findSourceFiles(paths, options.warn ?? console.warn), options);
}

/**
 * Uploads the maps of the given script and map pairs. Each map gets the debug ID of its script when the script has one.
 * Network errors, 429, and 5xx responses are retried. Throws an {@link UploadError} after trying every file if any failed.
 */
export async function uploadFiles(files: SourceFile[], options: UploadOptions): Promise<UploadResult[]> {
  const endpoint = validate(options);
  const prefix = urlPrefix(options.urlPrefix);
  const send = options.fetch ?? globalThis.fetch;
  const results: UploadResult[] = [];
  const failures: Array<{ name: string; error: string }> = [];
  const queue = [...files];
  const worker = async () => {
    for (let source = queue.shift(); source; source = queue.shift()) {
      const name = `${prefix}${source.name}.map`;
      try {
        const [code, map] = await Promise.all([readFile(source.file, 'utf8'), readFile(source.map, 'utf8')]);
        const debugId = readDebugId(code);
        const content = mapContent(map, debugId);
        if (Buffer.byteLength(content) > MAX_MAP_BYTES) throw new Error('the source map is larger than the 20 MB server limit');
        if (!options.dryRun) await put(send, `${endpoint}/${name.split('/').map(encodeURIComponent).join('/')}`, options.authToken, gzipSync(content));
        results.push({ file: source.file, map: source.map, name, debugId });
      } catch (error) {
        failures.push({ name, error: (error as Error).message });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency ?? 4, 16)) }, worker));
  if (failures.length) {
    const details = failures.map((failure) => `  ${failure.name}: ${failure.error}`).join('\n');
    throw new UploadError(`${failures.length} of ${files.length} source maps failed to upload:\n${details}`, failures);
  }
  if (options.deleteAfterUpload && !options.dryRun) await Promise.all(results.map((result) => rm(result.map, { force: true })));
  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

function validate(options: UploadOptions): string {
  const missing = (['url', 'project', 'release', 'authToken'] as const).filter((key) => !options[key]?.trim());
  if (missing.length) throw new Error(`Missing upload settings: ${missing.join(', ')}`);
  let base: URL;
  try { base = new URL(options.url); } catch { throw new Error(`Invalid server URL: ${options.url}`); }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') throw new Error('The server URL must use http or https');
  if (base.username || base.password) throw new Error('The server URL must not contain credentials; use an API token');
  const path = base.pathname.replace(/\/+$/, '');
  return `${base.origin}${path}/api/v1/artifacts/${encodeURIComponent(options.project.trim())}/${encodeURIComponent(options.release.trim())}`;
}

/** `/static/`, `static`, `~/static/`, and `https://cdn.example.com/static/` all become `static/`. */
function urlPrefix(value: string | undefined): string {
  if (!value) return '';
  let path = value.trim().replace(/^~/, '');
  if (/^(?:[a-z][a-z\d+.-]*:)?\/\//i.test(path)) {
    try { path = new URL(path, 'https://relative.invalid').pathname; } catch { throw new Error(`Invalid URL prefix: ${value}`); }
  }
  path = path.replace(/^\.?\/+/, '').replace(/\/+$/, '');
  return path ? `${path}/` : '';
}

async function put(send: typeof fetch, url: string, token: string, body: Buffer): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    let retryAfterMs: number | undefined;
    let message: string;
    try {
      const response = await send(url, {
        method: 'PUT',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' },
        body: new Uint8Array(body),
        signal: AbortSignal.timeout(60_000),
      });
      if (response.ok) { await response.body?.cancel(); return; }
      message = `${response.status} ${await errorText(response)}`;
      if (response.status !== 408 && response.status !== 429 && response.status < 500) throw new Error(message);
      const retryAfter = Number(response.headers.get('retry-after'));
      if (Number.isFinite(retryAfter) && retryAfter > 0) retryAfterMs = Math.min(retryAfter * 1000, 30_000);
    } catch (error) {
      if (!(error instanceof TypeError) && (error as Error).name !== 'TimeoutError') throw error;
      const cause = (error as Error & { cause?: Error }).cause;
      message = cause?.message ? `${(error as Error).message}: ${cause.message}` : (error as Error).message;
    }
    if (attempt >= ATTEMPTS) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, retryAfterMs ?? 500 * 2 ** (attempt - 1) * (1 + Math.random() / 2)));
  }
}

function mapContent(map: string, debugId: string | undefined): string {
  try {
    if (debugId) return withDebugId(map, debugId);
    JSON.parse(map);
    return map;
  } catch { throw new Error('the source map is not valid JSON'); }
}

async function errorText(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  try { return String((JSON.parse(text) as { error?: unknown }).error ?? response.statusText); } catch { return text.slice(0, 200) || response.statusText; }
}
