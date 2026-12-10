import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Store } from './store.js';

export interface ArtifactStore {
  put(projectId: string, release: string, name: string, content: string, debugId?: string): Promise<void>;
  get(projectId: string, release: string, name: string): Promise<string | null>;
  getByDebugId?(projectId: string, debugId: string): Promise<string | null>;
}

export class LocalArtifactStore implements ArtifactStore {
  constructor(private root: string) {}
  async put(projectId: string, release: string, name: string, content: string, debugId?: string): Promise<void> {
    const compressed = gzipSync(content, { level: 6 });
    await this.write(this.path(projectId, release, name), compressed);
    if (debugId) await this.write(this.debugPath(projectId, debugId), compressed);
  }
  async get(projectId: string, release: string, name: string): Promise<string | null> { return this.read(this.path(projectId, release, name)); }
  async getByDebugId(projectId: string, debugId: string): Promise<string | null> { return this.read(this.debugPath(projectId, debugId)); }
  private path(projectId: string, release: string, name: string): string { return join(this.root, hash(projectId), hash(release), `${hash(name)}.json.gz`); }
  private debugPath(projectId: string, debugId: string): string { return join(this.root, hash(projectId), 'debug', `${hash(debugId)}.json.gz`); }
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

function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
