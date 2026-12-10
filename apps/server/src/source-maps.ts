import { originalPositionFor, sourceContentFor, TraceMap } from '@jridgewell/trace-mapping';
import type { TraceSpiderEvent } from '@tracespider/core';
import type { Store } from './store.js';

export async function symbolicateEvent(event: TraceSpiderEvent, projectId: string, store: Store): Promise<void> {
  if (event.platform !== 'javascript' || !event.release) return;
  for (const exception of event.exception?.values ?? []) {
    for (const frame of exception.stacktrace?.frames ?? []) {
      if (!frame.abs_path || !frame.lineno) continue;
      const pathname = new URL(frame.abs_path, 'http://relative.local').pathname;
      const script = pathname.split('/').at(-1);
      if (!script) continue;
      const candidates = [`${pathname.replace(/^\//, '')}.map`, `${script}.map`];
      let map: string | null = null;
      for (const name of [...new Set(candidates)]) {
        map = await store.getArtifact(projectId, event.release, name);
        if (map) break;
      }
      if (!map) continue;
      try {
        const tracer = new TraceMap(map);
        const original = originalPositionFor(tracer, { line: frame.lineno, column: Math.max(0, (frame.colno ?? 1) - 1) });
        if (!original.source || original.line == null) continue;
        frame.filename = original.source;
        frame.function = original.name ?? frame.function;
        frame.lineno = original.line;
        frame.colno = original.column == null ? undefined : original.column + 1;
        frame.in_app = true;
        const source = sourceContentFor(tracer, original.source);
        if (source) {
          const lines = source.split('\n');
          frame.context_line = lines[original.line - 1];
          frame.pre_context = lines.slice(Math.max(0, original.line - 4), original.line - 1);
          frame.post_context = lines.slice(original.line, original.line + 3);
        }
      } catch { /* Invalid uploaded artifacts must not reject the original error event. */ }
    }
  }
}
