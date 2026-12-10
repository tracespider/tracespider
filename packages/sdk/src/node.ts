import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { hostname, platform as osPlatform, release as osRelease, arch, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { BaseClient, type ClientOptions, type Scope } from './client.js';
import { eventId, normalizeException, sanitizeUrl, type ExceptionValue, type JsonObject, type StackFrame } from '@tracespider/core';

export interface NodeOptions extends ClientOptions {
  autoInstrument?: boolean;
  captureUncaughtException?: boolean;
  captureUnhandledRejection?: boolean;
}
const scopeSymbol = Symbol('tracespider.scope');
type RequestLike = { method?: string; url?: string; originalUrl?: string; headers?: Record<string, string | string[] | undefined>; body?: unknown; ip?: string; [scopeSymbol]?: Scope };
type ResponseLike = { statusCode?: number; on?: (event: string, callback: () => void) => void };
type Next = (error?: unknown) => void;

let defaultClient: NodeClient | undefined;
const requestScopes = new AsyncLocalStorage<Scope>();
const sourceCache = new Map<string, string[]>();

export class NodeClient extends BaseClient {
  private installed = false;
  constructor(options: NodeOptions) {
    super(options);
    // V8 keeps only 10 frames by default, which often cuts off the application code that led to the error.
    if (Error.stackTraceLimit < 50) Error.stackTraceLimit = 50;
    if (options.autoInstrument !== false) this.instrument(options);
  }
  platform() { return 'node' as const; }
  protected currentScope(): Scope { return requestScopes.getStore() ?? this.scope; }
  protected runtimeContexts(): Record<string, JsonObject> {
    return {
      runtime: { name: 'node', version: process.version, pid: process.pid },
      os: { name: osPlatform(), release: osRelease(), arch: arch(), hostname: hostname(), memory_bytes: totalmem() },
      process: { cwd: process.cwd(), argv: process.argv.slice(0, 20), uptime_seconds: Math.round(process.uptime()) },
    };
  }

  override captureException(error: unknown, mechanism: { type: string; handled: boolean } = { type: 'manual', handled: true }): string {
    const exception = { values: normalizeExceptionWithSource(error, mechanism) };
    return this.capture({ level: mechanism.handled ? 'error' : 'fatal', exception });
  }

  requestHandler() {
    return (request: RequestLike, response: ResponseLike, next: Next) => {
      const scope: Scope = {
        tags: {}, contexts: {}, breadcrumbs: [], request: requestContext(request),
        trace_id: parseTraceParent(request.headers?.traceparent) ?? eventId(),
      };
      request[scopeSymbol] = scope;
      response.on?.('finish', () => this.addBreadcrumb({ category: 'http', type: 'http', message: `${request.method ?? 'GET'} ${request.originalUrl ?? request.url ?? '/'} → ${response.statusCode ?? 0}`, data: { status: response.statusCode } }));
      requestScopes.run(scope, () => next());
    };
  }

  errorHandler() {
    return (error: unknown, request: RequestLike, _response: ResponseLike, next: Next) => {
      const scope = request[scopeSymbol];
      if (scope) requestScopes.run(scope, () => this.captureException(error, { type: 'http.middleware', handled: true }));
      else this.captureException(error, { type: 'http.middleware', handled: true });
      next(error);
    };
  }

  private instrument(options: NodeOptions): void {
    if (this.installed) return;
    this.installed = true;
    if (options.captureUnhandledRejection !== false) process.on('unhandledRejection', (reason) => this.captureException(reason, { type: 'unhandledrejection', handled: false }));
    if (options.captureUncaughtException !== false) {
      process.on('uncaughtException', (error) => {
        this.captureException(error, { type: 'uncaughtexception', handled: false });
        const timeout = setTimeout(() => process.exit(1), 2000);
        timeout.unref();
        void this.flush().finally(() => { clearTimeout(timeout); process.exit(1); });
      });
    }
    process.on('beforeExit', () => { void this.flush(); });
    this.instrumentFetch();
  }

  private instrumentFetch(): void {
    const original = globalThis.fetch;
    const client = this;
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : undefined;
      const url = request?.url ?? String(input);
      if (url.startsWith(client.dsn.endpoint)) return original(input, init);
      const method = init?.method ?? request?.method ?? 'GET';
      const started = Date.now();
      // Inside a request, outgoing calls continue the request's trace. Outside one, each call starts its own
      // trace so unrelated background work is never linked together.
      const requestScope = requestScopes.getStore();
      const traceId = requestScope ? (requestScope.trace_id ??= eventId()) : eventId();
      const headers = new Headers(init?.headers ?? request?.headers);
      if (!headers.has('traceparent')) headers.set('traceparent', `00-${traceId}-${eventId().slice(0, 16)}-01`);
      try {
        const response = await original(input, { ...init, headers });
        client.addBreadcrumb({ category: 'http.outgoing', type: 'http', level: response.status >= 400 ? 'warning' : 'info', message: `${method} ${url} → ${response.status}`, data: { method, url, status: response.status, duration_ms: Date.now() - started, request_id: response.headers.get('x-request-id') } });
        return response;
      } catch (error) {
        client.addBreadcrumb({ category: 'http.outgoing', type: 'http', level: 'error', message: `${method} ${url} failed`, data: { method, url, duration_ms: Date.now() - started } });
        throw error;
      }
    };
  }
}

export function init(options: NodeOptions): NodeClient { defaultClient = new NodeClient(options); return defaultClient; }
export function captureException(error: unknown): string { return required().captureException(error); }
export function captureMessage(message: string, level?: 'fatal' | 'error' | 'warning' | 'info' | 'debug'): string { return required().captureMessage(message, level); }
export function addBreadcrumb(crumb: Parameters<NodeClient['addBreadcrumb']>[0]): void { required().addBreadcrumb(crumb); }
export function setUser(user: Scope['user']): void { required().setUser(user); }
export function setTag(key: string, value: string): void { required().setTag(key, value); }
export function setContext(key: string, value: JsonObject): void { required().setContext(key, value); }
export function flush(): Promise<void> { return required().flush(); }
export function requestHandler() { return required().requestHandler(); }
export function errorHandler() { return required().errorHandler(); }
function required(): NodeClient { if (!defaultClient) throw new Error('Call init() first'); return defaultClient; }

function requestContext(request: RequestLike): NonNullable<Scope['request']> {
  const headers = Object.fromEntries(Object.entries(request.headers ?? {}).map(([key, value]) => [key, Array.isArray(value) ? value.join(',') : String(value ?? '')]));
  const path = request.originalUrl ?? request.url ?? '/';
  const host = headers.host ?? 'localhost';
  return { method: request.method ?? 'GET', url: sanitizeUrl(`${headers['x-forwarded-proto'] ?? 'http'}://${host}${path}`), headers, data: request.body, env: { remote_addr: request.ip } };
}

function parseTraceParent(value: string | string[] | undefined): string | undefined {
  const header = Array.isArray(value) ? value[0] : value;
  const match = /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(header ?? '');
  return match?.[1];
}

function normalizeExceptionWithSource(error: unknown, mechanism: { type: string; handled: boolean }): ExceptionValue[] {
  const values = normalizeException(error, mechanism);
  for (const exception of values) for (const frame of exception.stacktrace?.frames ?? []) attachSource(frame);
  return values;
}

function attachSource(frame: StackFrame): void {
  if (!frame.in_app || frame.context_line || !frame.lineno || !frame.filename || frame.filename.includes('node_modules')) return;
  try {
    const path = frame.filename.startsWith('file://') ? fileURLToPath(frame.filename) : frame.filename;
    if (!path.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(path)) return;
    let lines = sourceCache.get(path);
    if (!lines) {
      lines = readFileSync(path, 'utf8').split('\n');
      if (sourceCache.size >= 100) sourceCache.delete(sourceCache.keys().next().value!);
      sourceCache.set(path, lines);
    }
    frame.context_line = lines[frame.lineno - 1];
    frame.pre_context = lines.slice(Math.max(0, frame.lineno - 6), frame.lineno - 1);
    frame.post_context = lines.slice(frame.lineno, frame.lineno + 5);
  } catch { /* Source files can be unavailable in production containers. */ }
}
