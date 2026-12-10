import { AsyncLocalStorage } from 'node:async_hooks';
import { hostname, platform as osPlatform, release as osRelease, arch, totalmem } from 'node:os';
import { BaseClient, type ClientOptions, type Scope } from './client.js';
import { sanitizeUrl, type JsonObject } from '@tracespider/core';

export interface NodeOptions extends ClientOptions {
  autoInstrument?: boolean;
  captureUncaughtException?: boolean;
  captureUnhandledRejection?: boolean;
}
type RequestLike = { method?: string; url?: string; originalUrl?: string; headers?: Record<string, string | string[] | undefined>; body?: unknown; ip?: string };
type ResponseLike = { statusCode?: number; on?: (event: string, callback: () => void) => void };
type Next = (error?: unknown) => void;

let defaultClient: NodeClient | undefined;
const requestScopes = new AsyncLocalStorage<Scope>();

export class NodeClient extends BaseClient {
  private installed = false;
  constructor(options: NodeOptions) {
    super(options);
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

  requestHandler() {
    return (request: RequestLike, _response: ResponseLike, next: Next) => {
      const scope: Scope = { tags: {}, contexts: {}, breadcrumbs: [], request: requestContext(request) };
      requestScopes.run(scope, () => next());
    };
  }

  errorHandler() {
    return (error: unknown, _request: RequestLike, _response: ResponseLike, next: Next) => {
      this.captureException(error, { type: 'http.middleware', handled: true });
      next(error);
    };
  }

  private instrument(options: NodeOptions): void {
    if (this.installed) return;
    this.installed = true;
    if (options.captureUnhandledRejection !== false) {
      process.on('unhandledRejection', (reason) => this.captureException(reason, { type: 'unhandledrejection', handled: false }));
    }
    if (options.captureUncaughtException !== false) {
      process.on('uncaughtException', (error) => {
        this.captureException(error, { type: 'uncaughtexception', handled: false });
        const timeout = setTimeout(() => process.exit(1), 2000);
        timeout.unref();
        void this.flush().finally(() => { clearTimeout(timeout); process.exit(1); });
      });
    }
    process.on('beforeExit', () => { void this.flush(); });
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
