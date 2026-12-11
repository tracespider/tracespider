import { eventId, normalizeException, sanitizeEvent, type Breadcrumb, type JsonObject, type Level, type TraceSpiderEvent } from '@tracespider/core';

export interface Dsn { endpoint: string; publicKey: string; projectId: string }
export interface Transport { send(events: TraceSpiderEvent[], dsn: Dsn): Promise<void> }
export class TransportError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfterMs?: number) { super(message); }
}
export interface Scope {
  user?: TraceSpiderEvent['user'];
  tags: Record<string, string>;
  contexts: Record<string, JsonObject>;
  extra?: JsonObject;
  request?: TraceSpiderEvent['request'];
  trace_id?: string;
  breadcrumbs: Breadcrumb[];
}
export interface ClientOptions {
  dsn: string;
  release?: string;
  commit?: string;
  environment?: string;
  sampleRate?: number;
  maxBreadcrumbs?: number;
  maxQueueSize?: number;
  maxRetries?: number;
  enabled?: boolean;
  debug?: boolean;
  denyKeys?: string[];
  /**
   * Maximum number of identical events (same level, type, message, and throw location) sent per minute.
   * Protects against error loops. Defaults to 10 in the browser and no limit in Node.js, where identical
   * errors usually come from different users.
   */
  maxDuplicatesPerMinute?: number;
  beforeSend?: (event: TraceSpiderEvent) => TraceSpiderEvent | null | Promise<TraceSpiderEvent | null>;
  transport?: Transport;
}

export function parseDsn(value: string): Dsn {
  const url = new URL(value);
  const match = /^\/api\/v1\/([^/]+)$/.exec(url.pathname);
  if (!url.username || !match) throw new Error('Invalid DSN. Expected https://PUBLIC_KEY@host/api/v1/PROJECT_ID');
  return { publicKey: url.username, projectId: match[1], endpoint: `${url.origin}${url.pathname}/events` };
}

export const fetchTransport: Transport = {
  async send(events, dsn) {
    const json = JSON.stringify({ events });
    let body: string | ArrayBuffer = json;
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-tracespider-key': dsn.publicKey };
    if (json.length > 1024 && typeof CompressionStream !== 'undefined') {
      const stream = new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'));
      body = await new Response(stream).arrayBuffer();
      headers['content-encoding'] = 'gzip';
    }
    const size = typeof body === 'string' ? new TextEncoder().encode(body).byteLength : body.byteLength;
    const response = await fetch(dsn.endpoint, { method: 'POST', headers, body, keepalive: size < 60_000 });
    if (!response.ok) {
      const retryAfter = Number(response.headers.get('retry-after'));
      throw new TransportError(`TraceSpider ingest failed: ${response.status}`, response.status, Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined);
    }
  },
};

/**
 * `event` runs for every captured event before `beforeSend`, and may change it. `queued` runs once the event passed
 * `beforeSend` and is queued for sending.
 */
export type ClientHook = 'event' | 'queued';

export abstract class BaseClient {
  readonly options: ClientOptions;
  readonly dsn: Dsn;
  protected scope: Scope = { tags: {}, contexts: {}, breadcrumbs: [] };
  protected queue: TraceSpiderEvent[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private flushing?: Promise<void>;
  private transport: Transport;
  private attempts = new WeakMap<TraceSpiderEvent, number>();
  /** Events still running through sanitization and `beforeSend`. */
  private preparing = new Set<Promise<void>>();
  /** No request is sent before this time after a 429, a 5xx, or a network error. */
  private retryAt = 0;
  private duplicates = new Map<string, { started: number; count: number }>();
  protected defaultMaxDuplicatesPerMinute = Infinity;
  private hooks: Record<ClientHook, Array<(event: TraceSpiderEvent) => void>> = { event: [], queued: [] };

  constructor(options: ClientOptions) {
    this.options = options;
    this.dsn = parseDsn(options.dsn);
    this.transport = options.transport ?? fetchTransport;
  }

  abstract platform(): TraceSpiderEvent['platform'];
  protected abstract runtimeContexts(): Record<string, JsonObject>;
  protected currentScope(): Scope { return this.scope; }

  /** Registers a hook, for integrations. Returns a function that removes it. */
  on(hook: ClientHook, callback: (event: TraceSpiderEvent) => void): () => void {
    this.hooks[hook].push(callback);
    return () => { this.hooks[hook] = this.hooks[hook].filter((item) => item !== callback); };
  }

  private runHooks(hook: ClientHook, event: TraceSpiderEvent): void {
    for (const callback of this.hooks[hook]) {
      try { callback(event); } catch (error) { this.log(error); }
    }
  }

  setUser(user: TraceSpiderEvent['user']): void { this.currentScope().user = user; }
  setTag(key: string, value: string): void { this.currentScope().tags[key] = value; }
  setContext(key: string, value: JsonObject): void { this.currentScope().contexts[key] = value; }
  setExtra(value: JsonObject): void { this.currentScope().extra = value; }
  setRequest(request: TraceSpiderEvent['request']): void { this.currentScope().request = request; }

  addBreadcrumb(crumb: Partial<Breadcrumb> & Pick<Breadcrumb, 'message' | 'category'>): void {
    const breadcrumbs = this.currentScope().breadcrumbs;
    breadcrumbs.push({ timestamp: new Date().toISOString(), type: 'default', ...crumb });
    const max = this.options.maxBreadcrumbs ?? 50;
    if (breadcrumbs.length > max) breadcrumbs.splice(0, breadcrumbs.length - max);
  }

  captureException(error: unknown, mechanism: { type: string; handled: boolean } = { type: 'manual', handled: true }): string {
    return this.capture({ level: mechanism.handled ? 'error' : 'fatal', exception: { values: normalizeException(error, mechanism) } });
  }

  captureMessage(message: string, level: Level = 'info'): string { return this.capture({ message, level }); }

  capture(partial: Partial<TraceSpiderEvent>): string {
    const id = partial.event_id ?? eventId();
    if (this.options.enabled === false || Math.random() >= (this.options.sampleRate ?? 1)) return id;
    const scope = this.currentScope();
    const event: TraceSpiderEvent = {
      timestamp: new Date().toISOString(),
      platform: this.platform(),
      level: 'error',
      environment: this.options.environment ?? 'production',
      release: this.options.release,
      commit: this.options.commit,
      sdk: { name: '@tracespider/sdk', version: '0.1.0' },
      ...scope,
      trace_id: partial.trace_id ?? scope.trace_id ?? eventId(),
      contexts: { ...this.runtimeContexts(), ...scope.contexts },
      tags: { ...scope.tags },
      breadcrumbs: [...scope.breadcrumbs],
      ...partial,
      event_id: id,
    };
    if (this.isDuplicateBurst(event)) return id;
    this.runHooks('event', event);
    const task = this.prepareAndQueue(event);
    this.preparing.add(task);
    void task.finally(() => this.preparing.delete(task));
    return id;
  }

  private isDuplicateBurst(event: TraceSpiderEvent): boolean {
    const limit = this.options.maxDuplicatesPerMinute ?? this.defaultMaxDuplicatesPerMinute;
    if (!Number.isFinite(limit)) return false;
    const exception = event.exception?.values.at(-1);
    const frame = exception?.stacktrace?.frames.at(-1);
    const key = exception
      ? `${event.level}|${exception.type}|${exception.value}|${frame?.abs_path ?? frame?.filename ?? ''}:${frame?.lineno ?? ''}:${frame?.colno ?? ''}`
      : `${event.level}|${event.message ?? ''}`;
    const now = Date.now();
    const entry = this.duplicates.get(key);
    if (!entry || now - entry.started >= 60_000) {
      if (this.duplicates.size >= 200) {
        for (const [item, value] of this.duplicates) if (now - value.started >= 60_000) this.duplicates.delete(item);
        if (this.duplicates.size >= 200) this.duplicates.clear();
      }
      this.duplicates.set(key, { started: now, count: 1 });
      return limit < 1;
    }
    entry.count++;
    return entry.count > limit;
  }

  private async prepareAndQueue(input: TraceSpiderEvent): Promise<void> {
    try {
      let event: TraceSpiderEvent | null = sanitizeEvent(input, this.options.denyKeys);
      if (this.options.beforeSend) event = await this.options.beforeSend(event);
      if (!event) return;
      this.queue.push(event);
      this.runHooks('queued', event);
      const max = this.options.maxQueueSize ?? 30;
      if (this.queue.length > max) this.queue.splice(0, this.queue.length - max);
      if (this.queue.length >= 20) void this.sendBatch();
      else this.scheduleFlush();
    } catch (error) { this.log(error); }
  }

  private scheduleFlush(delay = 1500): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.sendBatch(); }, delay);
    if (typeof this.timer === 'object' && 'unref' in this.timer) this.timer.unref();
  }

  /**
   * Sends everything that is queued, including events still in `beforeSend`. Stops early while the server has
   * asked the SDK to back off, or when a send fails; those events stay queued for the scheduled retry.
   */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.preparing]);
    for (;;) {
      if (this.flushing) { await this.flushing; continue; }
      if (!this.queue.length || Date.now() < this.retryAt) return;
      const before = this.queue.length;
      await this.sendBatch();
      if (this.queue.length >= before) return;
    }
  }

  private async sendBatch(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (!this.queue.length) return;
    const wait = this.retryAt - Date.now();
    if (wait > 0) { this.scheduleFlush(wait); return; }
    const events = this.queue.splice(0, 20);
    this.flushing = this.transport.send(events, this.dsn)
      .catch((error: unknown) => {
        const retryable = !(error instanceof TransportError) || error.status === 429 || error.status === undefined || error.status >= 500;
        const retryEvents = events.filter((event) => (this.attempts.get(event) ?? 0) < (this.options.maxRetries ?? 4));
        if (retryable && retryEvents.length) {
          for (const event of retryEvents) this.attempts.set(event, (this.attempts.get(event) ?? 0) + 1);
          this.queue.unshift(...retryEvents);
          const delay = error instanceof TransportError && error.retryAfterMs != null
            ? error.retryAfterMs
            : Math.min(30_000, 1000 * 2 ** (this.attempts.get(retryEvents[0]) ?? 1));
          this.retryAt = Date.now() + delay;
          this.scheduleFlush(delay);
        }
        this.log(error);
      })
      .finally(() => {
        this.flushing = undefined;
        if (this.queue.length) this.scheduleFlush();
      });
    return this.flushing;
  }

  protected takeQueuedEvents(): TraceSpiderEvent[] { return this.queue.splice(0); }
  protected restoreEvents(events: TraceSpiderEvent[]): void { this.queue.unshift(...events); }

  async close(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.flush();
  }

  protected log(error: unknown): void { if (this.options.debug) console.warn('[tracespider]', error); }
}
