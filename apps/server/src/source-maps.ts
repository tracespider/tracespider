import { originalPositionFor, sourceContentFor, TraceMap } from '@jridgewell/trace-mapping';
import type { TraceSpiderEvent } from '@tracespider/core';
import type { ArtifactStore } from './artifacts.js';
import type { Store } from './store.js';

interface CacheEntry { tracer: TraceMap; bytes: number }

export class SourceMapSymbolicator {
  private cache = new Map<string, CacheEntry>();
  private misses = new Map<string, number>();
  private bytes = 0;
  constructor(private artifacts: ArtifactStore, private legacy: Store, private maxBytes = 256 * 1024 * 1024) {}

  async symbolicate(event: TraceSpiderEvent, projectId: string): Promise<void> {
    if (event.platform !== 'javascript' || (!event.release && !event.debug_id)) return;
    for (const exception of event.exception?.values ?? []) {
      for (const frame of exception.stacktrace?.frames ?? []) {
        if (!frame.abs_path || !frame.lineno) continue;
        const pathname = new URL(frame.abs_path, 'http://relative.local').pathname;
        const script = pathname.split('/').at(-1);
        const candidates = event.debug_id ? [`debug-id/${event.debug_id}`] : [`${pathname.replace(/^\//, '')}.map`, `${script}.map`];
        let tracer: TraceMap | null = null;
        for (const name of [...new Set(candidates)]) {
          tracer = await this.load(projectId, event.release ?? '', name, event.debug_id);
          if (tracer) break;
        }
        if (!tracer) continue;
        try {
          const original = originalPositionFor(tracer, { line: frame.lineno, column: Math.max(0, (frame.colno ?? 1) - 1) });
          if (!original.source || original.line == null) continue;
          frame.filename = original.source;
          frame.function = original.name ?? frame.function;
          frame.lineno = original.line;
          frame.colno = original.column == null ? undefined : original.column + 1;
          frame.in_app = !/(node_modules|webpack\/bootstrap|vite\/preload|vite\/client)/.test(original.source);
          const source = sourceContentFor(tracer, original.source);
          if (source) {
            const lines = source.split('\n');
            frame.context_line = lines[original.line - 1];
            frame.pre_context = lines.slice(Math.max(0, original.line - 6), original.line - 1);
            frame.post_context = lines.slice(original.line, original.line + 5);
          }
        } catch { /* A malformed artifact never rejects the original event. */ }
      }
    }
  }

  private async load(projectId: string, release: string, name: string, debugId?: string): Promise<TraceMap | null> {
    const key = `${projectId}:${release}:${name}`;
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached.tracer;
    }
    const missed = this.misses.get(key) ?? 0;
    if (missed > Date.now()) return null;
    const content = debugId && this.artifacts.getByDebugId
      ? await this.artifacts.getByDebugId(projectId, debugId)
      : await this.artifacts.get(projectId, release, name) ?? await this.legacy.getArtifact(projectId, release, name);
    if (!content) { this.misses.set(key, Date.now() + 30_000); return null; }
    try {
      const tracer = new TraceMap(content);
      const bytes = Buffer.byteLength(content) * 2;
      if (bytes <= this.maxBytes) {
        while (this.cache.size && (this.bytes + bytes > this.maxBytes || this.cache.size >= 32)) {
          const oldestKey = this.cache.keys().next().value!;
          const oldest = this.cache.get(oldestKey)!;
          this.bytes -= oldest.bytes;
          this.cache.delete(oldestKey);
        }
        this.cache.set(key, { tracer, bytes });
        this.bytes += bytes;
      }
      this.misses.delete(key);
      return tracer;
    } catch { this.misses.set(key, Date.now() + 30_000); return null; }
  }
}

export async function symbolicateEvent(event: TraceSpiderEvent, projectId: string, store: Store, artifacts?: ArtifactStore, symbolicator?: SourceMapSymbolicator): Promise<void> {
  const resolved = symbolicator ?? new SourceMapSymbolicator(artifacts ?? new (await import('./artifacts.js')).DatabaseArtifactStore(store), store);
  return resolved.symbolicate(event, projectId);
}
