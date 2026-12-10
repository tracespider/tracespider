import type { TraceSpiderEvent } from '@tracespider/core';
import type { IngestResult } from './store.js';

interface QueueItem { projectId: string; event: TraceSpiderEvent; resolve: (result: IngestResult) => void; reject: (error: Error) => void }
type Writer = (projectId: string, events: TraceSpiderEvent[]) => Promise<IngestResult[]>;

export class QueueFullError extends Error {
  constructor() { super('Ingest queue is full'); }
}

export interface IngestQueueOptions {
  /** How long the first event of a batch waits for more. */
  flushMs?: number;
  /** Events per write transaction. */
  batchSize?: number;
  /** Events waiting or being written before new ones are refused. */
  maxPending?: number;
  /** Batches written at the same time. SQLite serializes writes, so more than 1 only helps Postgres. */
  concurrency?: number;
}

/**
 * Collects events for a few milliseconds and writes them in batches of up to `batchSize` per transaction, with up to
 * `concurrency` batches in flight. Events that arrive while every writer is busy form the next batch.
 */
export class IngestQueue {
  private items: QueueItem[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private writing = new Set<Promise<void>>();
  private inFlight = 0;
  private readonly flushMs: number;
  private readonly batchSize: number;
  private readonly maxPending: number;
  private readonly concurrency: number;

  constructor(private writer: Writer, options: IngestQueueOptions = {}) {
    this.flushMs = options.flushMs ?? 25;
    this.batchSize = options.batchSize ?? 200;
    this.maxPending = options.maxPending ?? 5000;
    this.concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
  }

  /** Events waiting to be written or being written. */
  get pending(): number { return this.items.length + this.inFlight; }

  enqueue(projectId: string, event: TraceSpiderEvent): Promise<IngestResult> {
    return this.enqueueMany(projectId, [event]).then((results) => results[0]);
  }

  /** Queues all events of one request together, so they share a write batch. Rejects the whole set when full. */
  enqueueMany(projectId: string, events: TraceSpiderEvent[]): Promise<IngestResult[]> {
    if (!events.length) return Promise.resolve([]);
    if (this.pending + events.length > this.maxPending) return Promise.reject(new QueueFullError());
    const results = events.map((event) => new Promise<IngestResult>((resolve, reject) => {
      this.items.push({ projectId, event, resolve, reject });
    }));
    if (this.items.length >= this.batchSize) this.start();
    else this.timer ??= setTimeout(() => { this.timer = undefined; this.start(); }, this.flushMs);
    return Promise.all(results);
  }

  /** Writes everything queued so far and resolves when it is stored. */
  async flush(): Promise<void> {
    this.start();
    while (this.writing.size) {
      await Promise.all(this.writing);
      this.start();
    }
  }

  async close(): Promise<void> {
    await this.flush();
  }

  /** Starts writers until every queued event is taken or all writers are busy. */
  private start(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    while (this.items.length && this.writing.size < this.concurrency) {
      const batch = this.items.splice(0, this.batchSize);
      this.inFlight += batch.length;
      const task: Promise<void> = this.write(batch).finally(() => {
        this.inFlight -= batch.length;
        this.writing.delete(task);
        if (this.items.length) this.start();
      });
      this.writing.add(task);
    }
  }

  private async write(batch: QueueItem[]): Promise<void> {
    const groups = new Map<string, QueueItem[]>();
    for (const item of batch) {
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
