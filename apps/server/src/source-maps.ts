import { originalPositionFor, sourceContentFor, TraceMap } from '@jridgewell/trace-mapping';
import type { StackFrame, TraceSpiderEvent } from '@tracespider/core';
import type { ArtifactStore } from './artifacts.js';
import type { Store } from './store.js';

interface CacheEntry { tracer: TraceMap; bytes: number }

const MISS_TTL_MS = 30_000;
const MAX_MISSES = 10_000;

export class SourceMapSymbolicator {
  private cache = new Map<string, CacheEntry>();
  /** Artifacts that were not found, with the time until which they are not looked up again. */
  private misses = new Map<string, number>();
  private bytes = 0;
  constructor(private artifacts: ArtifactStore, private legacy: Store, private maxBytes = 256 * 1024 * 1024) {}

  async symbolicate(event: TraceSpiderEvent, projectId: string): Promise<void> {
    if (event.platform !== 'javascript') return;
    const images = new Map((event.debug_meta?.images ?? []).map((image) => [image.code_file, image.debug_id]));
    if (!event.release && !images.size && !event.debug_id) return;
    const frames = event.exception?.values.flatMap((exception) => exception.stacktrace?.frames ?? []) ?? [];
    // The deprecated event-level debug ID cannot say which file it belongs to, so it is only trusted for single-file stacks.
    const files = new Set(frames.map((frame) => frame.abs_path).filter(Boolean));
    const eventDebugId = event.debug_id && files.size === 1 ? event.debug_id : undefined;
    for (const frame of frames) {
      if (!frame.abs_path || !frame.lineno) continue;
      const tracer = await this.tracerFor(projectId, event.release, frame.abs_path, images.get(frame.abs_path) ?? eventDebugId);
      if (tracer) applyMap(frame, tracer);
    }
  }

  private async tracerFor(projectId: string, release: string | undefined, absPath: string, debugId: string | undefined): Promise<TraceMap | null> {
    if (debugId && this.artifacts.getByDebugId) {
      const tracer = await this.load(`${projectId}:debug:${debugId}`, () => this.artifacts.getByDebugId!(projectId, debugId));
      if (tracer) return tracer;
    }
    if (!release) return null;
    const pathname = new URL(absPath, 'http://relative.local').pathname;
    for (const name of new Set([`${pathname.replace(/^\//, '')}.map`, `${pathname.split('/').at(-1)}.map`])) {
      const tracer = await this.load(`${projectId}:${release}:${name}`, async () => await this.artifacts.get(projectId, release, name) ?? await this.legacy.getArtifact(projectId, release, name));
      if (tracer) return tracer;
    }
    return null;
  }

  private async load(key: string, read: () => Promise<string | null>): Promise<TraceMap | null> {
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached.tracer;
    }
    if ((this.misses.get(key) ?? 0) > Date.now()) return null;
    const content = await read();
    if (!content) { this.miss(key); return null; }
    try {
      const tracer = new TraceMap(content);
      const bytes = Buffer.byteLength(content) * 2;
      if (bytes <= this.maxBytes) {
        while (this.cache.size && (this.bytes + bytes > this.maxBytes || this.cache.size >= 32)) {
          const oldestKey = this.cache.keys().next().value!;
          this.bytes -= this.cache.get(oldestKey)!.bytes;
          this.cache.delete(oldestKey);
        }
        this.cache.set(key, { tracer, bytes });
        this.bytes += bytes;
      }
      this.misses.delete(key);
      return tracer;
    } catch { this.miss(key); return null; }
  }

  /** Remembers a missing artifact. The map is bounded because release names and paths come from untrusted events. */
  private miss(key: string): void {
    const now = Date.now();
    if (this.misses.size >= MAX_MISSES) {
      for (const [item, until] of this.misses) if (until <= now) this.misses.delete(item);
      for (const item of this.misses.keys()) {
        if (this.misses.size < MAX_MISSES) break;
        this.misses.delete(item);
      }
    }
    this.misses.delete(key);
    this.misses.set(key, now + MISS_TTL_MS);
  }
}

function applyMap(frame: StackFrame, tracer: TraceMap): void {
  try {
    const original = originalPositionFor(tracer, { line: frame.lineno!, column: Math.max(0, (frame.colno ?? 1) - 1) });
    if (!original.source || original.line == null) return;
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

export async function symbolicateEvent(event: TraceSpiderEvent, projectId: string, store: Store, artifacts?: ArtifactStore, symbolicator?: SourceMapSymbolicator): Promise<void> {
  const resolved = symbolicator ?? new SourceMapSymbolicator(artifacts ?? new (await import('./artifacts.js')).DatabaseArtifactStore(store), store);
  return resolved.symbolicate(event, projectId);
}
