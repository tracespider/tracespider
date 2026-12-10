import type { TraceSpiderEvent } from '@tracespider/core';
import type { IngestResult } from './store.js';

interface QueueItem { projectId: string; event: TraceSpiderEvent; resolve: (result: IngestResult) => void; reject: (error: Error) => void }
type Writer = (projectId: string, events: TraceSpiderEvent[]) => Promise<IngestResult[]>;

export class IngestQueue {
  private items: QueueItem[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private flushing?: Promise<void>;
  constructor(private writer: Writer, private flushMs = 25, private batchSize = 200, private maxPending = 5000) {}

  get pending(): number { return this.items.length; }

  enqueue(projectId: string, event: TraceSpiderEvent): Promise<IngestResult> {
    if (this.items.length >= this.maxPending) return Promise.reject(new Error('Ingest queue is full'));
    return new Promise((resolve, reject) => {
      this.items.push({ projectId, event, resolve, reject });
      if (this.items.length >= this.batchSize) void this.flush();
      else if (!this.timer) {
        this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, this.flushMs);
      }
    });
  }

  async flush(): Promise<void> {
    if (this.flushing) { await this.flushing; if (!this.items.length) return; }
    const items = this.items.splice(0, this.batchSize);
    if (!items.length) return;
    const groups = new Map<string, QueueItem[]>();
    for (const item of items) {
      const group = groups.get(item.projectId) ?? [];
      group.push(item);
      groups.set(item.projectId, group);
    }
    this.flushing = Promise.all([...groups].map(async ([projectId, group]) => {
      try {
        const results = await this.writer(projectId, group.map((item) => item.event));
        group.forEach((item, index) => item.resolve(results[index]));
      } catch (error) {
        group.forEach((item) => item.reject(error instanceof Error ? error : new Error(String(error))));
      }
    })).then(() => undefined).finally(() => { this.flushing = undefined; });
    await this.flushing;
    if (this.items.length) await this.flush();
  }

  async close(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.flush();
  }
}
