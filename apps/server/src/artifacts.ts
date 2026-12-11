import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip, gunzipSync, gzip, gzipSync } from 'node:zlib';
import type { ObjectStore } from './s3.js';
import type { Store } from './store.js';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export interface ArtifactStore {
  put(projectId: string, release: string, name: string, content: string, debugId?: string): Promise<void>;
  get(projectId: string, release: string, name: string): Promise<string | null>;
  getByDebugId?(projectId: string, debugId: string): Promise<string | null>;
}

/** Object paths use hashes, so release and file names never need escaping and keys stay short. */
function artifactPath(projectId: string, release: string, name: string): string[] { return [hash(projectId), hash(release), `${hash(name)}.json.gz`]; }
function debugIdPath(projectId: string, debugId: string): string[] { return [hash(projectId), 'debug', `${hash(debugId)}.json.gz`]; }

export class LocalArtifactStore implements ArtifactStore {
  constructor(private root: string) {}
  async put(projectId: string, release: string, name: string, content: string, debugId?: string): Promise<void> {
    const compressed = gzipSync(content, { level: 6 });
    await this.write(join(this.root, ...artifactPath(projectId, release, name)), compressed);
    if (debugId) await this.write(join(this.root, ...debugIdPath(projectId, debugId)), compressed);
  }
  async get(projectId: string, release: string, name: string): Promise<string | null> { return this.read(join(this.root, ...artifactPath(projectId, release, name))); }
  async getByDebugId(projectId: string, debugId: string): Promise<string | null> { return this.read(join(this.root, ...debugIdPath(projectId, debugId))); }
  private async write(path: string, content: Buffer): Promise<void> { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, content); }
  private async read(path: string): Promise<string | null> {
    try { return gunzipSync(await readFile(path)).toString('utf8'); } catch { return null; }
  }
}

export class DatabaseArtifactStore implements ArtifactStore {
  constructor(private store: Store) {}
  async put(projectId: string, release: string, name: string, content: string, debugId?: string): Promise<void> {
    await this.store.putArtifact(projectId, release, name, content);
    if (debugId) await this.store.putArtifact(projectId, release, `debug-id/${debugId}`, content);
  }
  get(projectId: string, release: string, name: string): Promise<string | null> { return this.store.getArtifact(projectId, release, name); }
  async getByDebugId(projectId: string, debugId: string): Promise<string | null> {
    const rows = await this.store.db.query<{ content: string }>('SELECT content FROM artifacts WHERE project_id=? AND name=? ORDER BY created_at DESC LIMIT 1', [projectId, `debug-id/${debugId}`]);
    return rows[0]?.content ?? null;
  }
}

/** Gzip-compressed artifacts in an object store such as S3, under `artifacts/`. */
export class ObjectArtifactStore implements ArtifactStore {
  constructor(private objects: ObjectStore) {}
  async put(projectId: string, release: string, name: string, content: string, debugId?: string): Promise<void> {
    const compressed = await gzipAsync(content, { level: 6 });
    await this.objects.put(['artifacts', ...artifactPath(projectId, release, name)].join('/'), compressed, 'application/gzip');
    if (debugId) await this.objects.put(['artifacts', ...debugIdPath(projectId, debugId)].join('/'), compressed, 'application/gzip');
  }
  get(projectId: string, release: string, name: string): Promise<string | null> { return this.read(['artifacts', ...artifactPath(projectId, release, name)].join('/')); }
  getByDebugId(projectId: string, debugId: string): Promise<string | null> { return this.read(['artifacts', ...debugIdPath(projectId, debugId)].join('/')); }
  private async read(key: string): Promise<string | null> {
    const body = await this.objects.get(key);
    return body ? (await gunzipAsync(body)).toString('utf8') : null;
  }
}

/** Writes to `primary` and reads from it first, then from `fallback`: artifacts uploaded before a storage change keep working. */
export class FallbackArtifactStore implements ArtifactStore {
  constructor(private primary: ArtifactStore, private fallback: ArtifactStore) {}
  put(projectId: string, release: string, name: string, content: string, debugId?: string): Promise<void> { return this.primary.put(projectId, release, name, content, debugId); }
  async get(projectId: string, release: string, name: string): Promise<string | null> {
    return await this.primary.get(projectId, release, name) ?? await this.fallback.get(projectId, release, name);
  }
  async getByDebugId(projectId: string, debugId: string): Promise<string | null> {
    return await this.primary.getByDebugId?.(projectId, debugId) ?? await this.fallback.getByDebugId?.(projectId, debugId) ?? null;
  }
}

function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
