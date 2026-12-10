import { eventId, normalizeException, sanitizeEvent, type Breadcrumb, type JsonObject, type Level, type TraceSpiderEvent } from '@tracespider/core';

export interface Dsn { endpoint: string; publicKey: string; projectId: string }
export interface Transport { send(events: TraceSpiderEvent[], dsn: Dsn): Promise<void> }
export interface Scope {
  user?: TraceSpiderEvent['user'];
  tags: Record<string, string>;
  contexts: Record<string, JsonObject>;
  extra?: JsonObject;
  request?: TraceSpiderEvent['request'];
  breadcrumbs: Breadcrumb[];
}
export interface ClientOptions {
  dsn: string;
  release?: string;
  environment?: string;
  sampleRate?: number;
  maxBreadcrumbs?: number;
  maxQueueSize?: number;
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
    const response = await fetch(dsn.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tracespider-key': dsn.publicKey },
      body: JSON.stringify({ events }),
      keepalive: true,
    });
    if (!response.ok) throw new Error(`TraceSpider ingest failed: ${response.status}`);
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

  captureMessage(message: string, level: Level = 'info'): string {
    return this.capture({ message, level });
  }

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
      sdk: { name: '@tracespider/sdk', version: '0.1.0' },
      trace_id: eventId(),
      ...scope,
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

  private scheduleFlush(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, 1500);
    if (typeof this.timer === 'object' && 'unref' in this.timer) this.timer.unref();
  }

  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (!this.queue.length) return;
    const events = this.queue.splice(0, 20);
    this.flushing = this.transport.send(events, this.dsn)
      .catch((error) => { this.queue.unshift(...events); this.log(error); })
      .finally(() => { this.flushing = undefined; });
    return this.flushing;
  }

  async close(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    while (this.queue.length) {
      const before = this.queue.length;
      await this.flush();
      if (this.queue.length >= before) break;
    }
  }

  protected log(error: unknown): void {
    if (this.options.debug) console.warn('[tracespider]', error);
  }
}
