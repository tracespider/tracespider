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

export abstract class BaseClient {
  readonly options: ClientOptions;
  readonly dsn: Dsn;
  protected scope: Scope = { tags: {}, contexts: {}, breadcrumbs: [] };
  protected queue: TraceSpiderEvent[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private flushing?: Promise<void>;
  private transport: Transport;
  private attempts = new WeakMap<TraceSpiderEvent, number>();

  constructor(options: ClientOptions) {
    this.options = options;
    this.dsn = parseDsn(options.dsn);
    this.transport = options.transport ?? fetchTransport;
  }

  abstract platform(): TraceSpiderEvent['platform'];
  protected abstract runtimeContexts(): Record<string, JsonObject>;
  protected currentScope(): Scope { return this.scope; }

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
    void this.prepareAndQueue(event);
    return id;
  }

  private async prepareAndQueue(input: TraceSpiderEvent): Promise<void> {
    try {
      let event: TraceSpiderEvent | null = sanitizeEvent(input, this.options.denyKeys);
      if (this.options.beforeSend) event = await this.options.beforeSend(event);
      if (!event) return;
      this.queue.push(event);
      const max = this.options.maxQueueSize ?? 30;
      if (this.queue.length > max) this.queue.splice(0, this.queue.length - max);
      if (this.queue.length >= 20) await this.flush();
      else this.scheduleFlush();
    } catch (error) { this.log(error); }
  }

  private scheduleFlush(delay = 1500): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, delay);
    if (typeof this.timer === 'object' && 'unref' in this.timer) this.timer.unref();
  }

  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (!this.queue.length) return;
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
    while (this.queue.length) {
      const before = this.queue.length;
      await this.flush();
      if (this.queue.length >= before) break;
    }
  }

  protected log(error: unknown): void { if (this.options.debug) console.warn('[tracespider]', error); }
}
