import { BaseClient, type ClientOptions, type Scope } from './client.js';
import { eventId, parseStack, type DebugImage, type JsonObject, type StackFrame } from '@tracespider/core';

export interface BrowserOptions extends ClientOptions {
  autoInstrument?: boolean;
  tracePropagationTargets?: Array<string | RegExp>;
  captureDomSnapshot?: boolean;
  /** Optional features such as `replayIntegration()` from `@tracespider/sdk/replay`. */
  integrations?: BrowserIntegration[];
}

/** An optional feature. `setup` runs once when the client starts and may return a function that stops it. */
export interface BrowserIntegration {
  name: string;
  setup(client: BrowserClient): void | (() => void);
}
let defaultClient: BrowserClient | undefined;

export class BrowserClient extends BaseClient {
  private cleanups: Array<() => void> = [];
  protected override defaultMaxDuplicatesPerMinute = 10;
  private pagePath = location.pathname;
  /** URL prefix of this project's ingest endpoints; the SDK's own requests to them are not breadcrumbs. */
  readonly ingestBase: string;

  constructor(options: BrowserOptions) {
    super(options);
    this.ingestBase = this.dsn.endpoint.replace(/events$/, '');
    // One trace per page view: errors and the requests made on the same page share a trace ID.
    this.scope.trace_id = eventId();
    this.addBreadcrumb({ category: 'navigation', type: 'navigation', message: 'Page loaded', data: { url: location.href } });
    if (options.autoInstrument !== false) this.instrument();
    this.reportSession();
    for (const integration of options.integrations ?? []) {
      try {
        const stop = integration.setup(this);
        if (stop) this.cleanups.push(stop);
      } catch (error) { this.log(error); }
    }
  }

  platform() { return 'javascript' as const; }

  protected runtimeContexts(): Record<string, JsonObject> {
    const nav = navigator as Navigator & { connection?: { effectiveType?: string; downlink?: number } };
    return {
      browser: { name: nav.userAgent, language: nav.language, online: nav.onLine, cookies_enabled: nav.cookieEnabled },
      device: { platform: nav.platform, hardware_concurrency: nav.hardwareConcurrency, memory_gb: (nav as Navigator & { deviceMemory?: number }).deviceMemory, touch_points: nav.maxTouchPoints },
      screen: { width: screen.width, height: screen.height, pixel_ratio: devicePixelRatio, viewport_width: innerWidth, viewport_height: innerHeight },
      network: { effective_type: nav.connection?.effectiveType, downlink: nav.connection?.downlink },
      page: { url: location.href, path: location.pathname, referrer: document.referrer, title: document.title },
      session: { id: sessionId() },
    };
  }

  capture(partial: Parameters<BaseClient['capture']>[0]): string {
    partial.session_id ??= sessionId();
    if (!partial.debug_meta) {
      const images = debugImages(partial.exception?.values.flatMap((value) => value.stacktrace?.frames ?? []) ?? []);
      if (images.length) partial.debug_meta = { images };
    }
    if ((this.options as BrowserOptions).captureDomSnapshot) {
      partial.extra = { ...partial.extra, dom_snapshot: domSnapshot() };
    }
    return super.capture(partial);
  }

  private instrument(): void {
    this.listen(window, 'error', (event) => this.captureException(event.error ?? event.message, { type: 'window.onerror', handled: false }));
    this.listen(window, 'unhandledrejection', (event: PromiseRejectionEvent) => this.captureException(event.reason, { type: 'unhandledrejection', handled: false }));
    this.listen(document, 'click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      this.addBreadcrumb({ category: 'ui.click', type: 'user', message: `Click ${selector(target)}`, data: { path: location.pathname } });
    }, true);
    this.listen(window, 'popstate', () => this.navigation('popstate'));
    for (const method of ['pushState', 'replaceState'] as const) {
      const original = history[method];
      history[method] = (...args) => {
        const result = original.apply(history, args);
        this.navigation(method);
        return result;
      };
      this.cleanups.push(() => { history[method] = original; });
    }
    this.instrumentFetch();
    this.instrumentXhr();
    this.instrumentConsole();
    this.listen(window, 'pagehide', () => this.flushPageHide());
  }

  private reportSession(): void {
    if (!this.options.release) return;
    const endpoint = this.dsn.endpoint.replace(/\/events$/, '/sessions');
    void fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-tracespider-key': this.dsn.publicKey }, keepalive: true,
      body: JSON.stringify({ session_id: sessionId(), release: this.options.release, environment: this.options.environment ?? 'production', started_at: new Date().toISOString() }),
    }).catch((error) => this['log'](error));
  }

  private navigation(type: string): void {
    this.addBreadcrumb({ category: 'navigation', type: 'navigation', message: `Navigation (${type})`, data: { url: location.href } });
    this.setTag('route', location.pathname);
    if (location.pathname !== this.pagePath) {
      this.pagePath = location.pathname;
      this.scope.trace_id = eventId();
    }
  }

  private traceHeaders(url: string): Record<string, string> {
    const targets = (this.options as BrowserOptions).tracePropagationTargets;
    let allowed = !targets;
    if (targets) {
      try {
        const target = new URL(url, location.href);
        allowed = targets.some((item) => typeof item === 'string' ? target.origin === item || target.href.startsWith(item) : item.test(target.href));
      } catch { allowed = false; }
    } else {
      try { allowed = new URL(url, location.href).origin === location.origin; } catch { allowed = false; }
    }
    if (!allowed) return {};
    const traceId = this.scope.trace_id ??= eventId();
    return { traceparent: `00-${traceId}-${eventId().slice(0, 16)}-01` };
  }

  private instrumentFetch(): void {
    const original = window.fetch;
    const client = this;
    window.fetch = async function (input, init) {
      const request = input instanceof Request ? input : undefined;
      const method = init?.method ?? request?.method ?? 'GET';
      const url = request?.url ?? String(input);
      if (url.startsWith(client.ingestBase)) return original.call(this, input, init);
      const started = Date.now();
      const trace = client['traceHeaders'](url);
      const headers = new Headers(init?.headers ?? request?.headers);
      Object.entries(trace).forEach(([key, value]) => headers.set(key, value));
      try {
        const response = await original.call(this, input, { ...init, headers });
        const data: JsonObject = { method, url, status: response.status, duration_ms: Date.now() - started };
        if (response.status >= 400) {
          data.request_id = response.headers.get('x-request-id') ?? undefined;
          data.response_summary = await response.clone().text().then((text) => text.slice(0, 512)).catch(() => undefined);
        }
        client.addBreadcrumb({ category: 'http', type: 'http', level: response.status >= 400 ? 'warning' : 'info', message: `${method} ${url} → ${response.status}`, data });
        return response;
      } catch (error) {
        client.addBreadcrumb({ category: 'http', type: 'http', level: 'error', message: `${method} ${url} failed`, data: { method, url, duration_ms: Date.now() - started } });
        throw error;
      }
    };
    this.cleanups.push(() => { window.fetch = original; });
  }

  private instrumentXhr(): void {
    const client = this;
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;
    const requests = new WeakMap<XMLHttpRequest, { method: string; url: string; started: number }>();
    XMLHttpRequest.prototype.open = function (method: string, url: string | URL, async?: boolean, username?: string | null, password?: string | null) {
      requests.set(this, { method, url: String(url), started: Date.now() });
      return originalOpen.call(this, method, url, async ?? true, username, password);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      const metadata = requests.get(this);
      if (metadata) {
        Object.entries(client['traceHeaders'](metadata.url)).forEach(([key, value]) => this.setRequestHeader(key, value));
        this.addEventListener('loadend', () => {
          const data: JsonObject = { ...metadata, duration_ms: Date.now() - metadata.started, status: this.status };
          if (this.status >= 400) {
            data.request_id = this.getResponseHeader('x-request-id') ?? undefined;
            if (!this.responseType || this.responseType === 'text') data.response_summary = String(this.responseText).slice(0, 512);
          }
          client.addBreadcrumb({ category: 'http', type: 'http', level: this.status >= 400 ? 'warning' : 'info', message: `${metadata.method} ${metadata.url} → ${this.status}`, data });
        });
      }
      return originalSend.apply(this, args);
    };
    this.cleanups.push(() => { XMLHttpRequest.prototype.open = originalOpen; XMLHttpRequest.prototype.send = originalSend; });
  }

  private instrumentConsole(): void {
    for (const level of ['warn', 'error'] as const) {
      const original = console[level];
      console[level] = (...args: unknown[]) => {
        this.addBreadcrumb({ category: 'console', type: 'console', level: level === 'warn' ? 'warning' : 'error', message: args.map(String).join(' ').slice(0, 2048) });
        original.apply(console, args);
      };
      this.cleanups.push(() => { console[level] = original; });
    }
  }

  private flushPageHide(): void {
    if (typeof navigator.sendBeacon !== 'function') { void this.flush(); return; }
    const events = this.takeQueuedEvents();
    const unsent: typeof events = [];
    let batch: typeof events = [];
    let size = 2;
    const flushBatch = () => {
      if (!batch.length) return;
      const body = JSON.stringify({ events: batch });
      if (!navigator.sendBeacon(`${this.dsn.endpoint}?public_key=${encodeURIComponent(this.dsn.publicKey)}`, body)) unsent.push(...batch);
      batch = [];
      size = 2;
    };
    for (const event of events) {
      let candidate = event;
      while (candidate.breadcrumbs.length && JSON.stringify(candidate).length > 45_000) {
        candidate = { ...candidate, breadcrumbs: candidate.breadcrumbs.slice(1) };
      }
      const eventSize = JSON.stringify(candidate).length;
      if (size + eventSize > 55_000) flushBatch();
      batch.push(candidate);
      size += eventSize;
    }
    flushBatch();
    this.restoreEvents(unsent);
  }

  private listen<K extends keyof WindowEventMap>(target: Window, type: K, listener: (event: WindowEventMap[K]) => void): void;
  private listen(target: Document, type: string, listener: (event: Event) => void, capture?: boolean): void;
  private listen(target: Window | Document, type: string, listener: EventListener, capture = false): void {
    target.addEventListener(type, listener, capture);
    this.cleanups.push(() => target.removeEventListener(type, listener, capture));
  }

  override async close(): Promise<void> {
    this.cleanups.splice(0).forEach((cleanup) => cleanup());
    await super.close();
  }
}

export function init(options: BrowserOptions): BrowserClient {
  defaultClient?.close();
  defaultClient = new BrowserClient(options);
  return defaultClient;
}
export function captureException(error: unknown): string { return required().captureException(error); }
export function captureMessage(message: string, level?: 'fatal' | 'error' | 'warning' | 'info' | 'debug'): string { return required().captureMessage(message, level); }
export function addBreadcrumb(crumb: Parameters<BrowserClient['addBreadcrumb']>[0]): void { required().addBreadcrumb(crumb); }
export function setUser(user: Scope['user']): void { required().setUser(user); }
export function setTag(key: string, value: string): void { required().setTag(key, value); }
export function setContext(key: string, value: JsonObject): void { required().setContext(key, value); }
export function flush(): Promise<void> { return required().flush(); }
export function captureReactError(error: unknown, info: { componentStack?: string }): string {
  const client = required();
  client.setContext('react', { component_stack: info.componentStack });
  return client.captureException(error);
}
export function createVueErrorHandler(): (error: unknown, instance: { $options?: { name?: string; _componentTag?: string }; $props?: Record<string, unknown> } | null, info: string) => void {
  return (error, instance, info) => {
    const client = required();
    client.setContext('vue', { component: instance?.$options?.name ?? instance?.$options?._componentTag, props_keys: Object.keys(instance?.$props ?? {}), info });
    client.captureException(error);
  };
}
function required(): BrowserClient { if (!defaultClient) throw new Error('Call init() first'); return defaultClient; }

function sessionId(): string {
  try {
    let id = sessionStorage.getItem('tracespider.session');
    if (!id) { id = crypto.randomUUID(); sessionStorage.setItem('tracespider.session', id); }
    return id;
  } catch { return 'unavailable'; }
}

let debugIdFiles: { count: number; files: Map<string, string> } | undefined;

/**
 * Source map debug IDs for the scripts in a stack. Build tools that inject debug IDs (such as `sentry-cli sourcemaps
 * inject`) register them in a global map keyed by a stack trace captured inside each script.
 */
function debugImages(frames: StackFrame[]): DebugImage[] {
  const scope = globalThis as { _sentryDebugIds?: Record<string, string>; _tracespiderDebugIds?: Record<string, string> };
  const registries = [scope._sentryDebugIds, scope._tracespiderDebugIds].filter((item): item is Record<string, string> => Boolean(item));
  const count = registries.reduce((total, registry) => total + Object.keys(registry).length, 0);
  if (!count) return [];
  if (debugIdFiles?.count !== count) {
    const files = new Map<string, string>();
    for (const registry of registries) {
      for (const [stack, debugId] of Object.entries(registry)) {
        const file = parseStack(stack).findLast((frame) => frame.abs_path)?.abs_path;
        if (file) files.set(file, debugId);
      }
    }
    debugIdFiles = { count, files };
  }
  const images = new Map<string, DebugImage>();
  for (const frame of frames) {
    const debugId = frame.abs_path ? debugIdFiles.files.get(frame.abs_path) : undefined;
    if (debugId && !images.has(frame.abs_path!)) images.set(frame.abs_path!, { type: 'sourcemap', code_file: frame.abs_path!, debug_id: debugId });
  }
  return [...images.values()];
}

function selector(element: Element): string {
  if (element.id) return `#${element.id}`;
  const parts: string[] = [];
  let current: Element | null = element;
  while (current && parts.length < 3) {
    const tag = current.tagName.toLowerCase();
    const semantic = current.getAttribute('data-testid') ?? current.getAttribute('data-tracespider-label') ?? current.getAttribute('aria-label') ?? current.getAttribute('name') ?? current.getAttribute('role');
    const suffix = semantic ? `[${JSON.stringify(semantic.slice(0, 80))}]` : current.classList.length ? `.${[...current.classList].slice(0, 2).join('.')}` : '';
    parts.unshift(`${tag}${suffix}`);
    current = current.parentElement;
  }
  const visibleText = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? '' : (element.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 80);
  return `${parts.join(' > ')}${visibleText ? ` (${JSON.stringify(visibleText)})` : ''}`.slice(0, 300);
}

function domSnapshot(): JsonObject[] {
  const nodes: JsonObject[] = [];
  for (const element of document.body?.querySelectorAll('main,form,button,a,input,select,[role],[data-testid]') ?? []) {
    if (nodes.length >= 100) break;
    nodes.push({ tag: element.tagName.toLowerCase(), role: element.getAttribute('role'), test_id: element.getAttribute('data-testid'), name: element.getAttribute('name'), text: element instanceof HTMLInputElement ? undefined : (element.textContent ?? '').trim().slice(0, 80) });
  }
  return nodes;
}
