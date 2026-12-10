import type { TraceSpiderEvent } from '@tracespider/core';
import type { IngestResult } from './store.js';

interface QueueItem { projectId: string; event: TraceSpiderEvent; resolve: (result: IngestResult) => void; reject: (error: Error) => void }
type Writer = (projectId: string, events: TraceSpiderEvent[]) => Promise<IngestResult[]>;

export class QueueFullError extends Error {
  constructor() { super('Ingest queue is full'); }
}

/** Collects events for a few milliseconds and writes them in batches of up to `batchSize` per transaction. */
export class IngestQueue {
  private items: QueueItem[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private flushing?: Promise<void>;
  constructor(private writer: Writer, private flushMs = 25, private batchSize = 200, private maxPending = 5000) {}

  get pending(): number { return this.items.length; }

  enqueue(projectId: string, event: TraceSpiderEvent): Promise<IngestResult> {
    return this.enqueueMany(projectId, [event]).then((results) => results[0]);
  }

  /** Queues all events of one request together, so they share a write batch. Rejects the whole set when full. */
  enqueueMany(projectId: string, events: TraceSpiderEvent[]): Promise<IngestResult[]> {
    if (!events.length) return Promise.resolve([]);
    if (this.items.length + events.length > this.maxPending) return Promise.reject(new QueueFullError());
    const results = events.map((event) => new Promise<IngestResult>((resolve, reject) => {
      this.items.push({ projectId, event, resolve, reject });
    }));
    if (this.items.length >= this.batchSize) void this.flush();
    else this.timer ??= setTimeout(() => { this.timer = undefined; void this.flush(); }, this.flushMs);
    return Promise.all(results);
  }

  flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.flushing ??= this.drain().finally(() => {
      this.flushing = undefined;
      if (this.items.length) void this.flush();
    });
    return this.flushing;
  }

  private async drain(): Promise<void> {
    while (this.items.length) {
      const groups = new Map<string, QueueItem[]>();
      for (const item of this.items.splice(0, this.batchSize)) {
        const group = groups.get(item.projectId) ?? [];
        group.push(item);
        groups.set(item.projectId, group);
      }
      await Promise.all([...groups].map(async ([projectId, group]) => {
        try {
          const results = await this.writer(projectId, group.map((item) => item.event));
          group.forEach((item, index) => item.resolve(results[index]));
        } catch (error) {
          group.forEach((item) => item.reject(error instanceof Error ? error : new Error(String(error))));
        }
      }));
    }
  }

  async close(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.flush();
  }
}
