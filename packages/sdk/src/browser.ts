import { BaseClient, type ClientOptions, type Scope } from './client.js';
import type { JsonObject } from '@tracespider/core';

export interface BrowserOptions extends ClientOptions { autoInstrument?: boolean }
let defaultClient: BrowserClient | undefined;

export class BrowserClient extends BaseClient {
  private cleanups: Array<() => void> = [];

  constructor(options: BrowserOptions) {
    super(options);
    this.addBreadcrumb({ category: 'navigation', type: 'navigation', message: 'Page loaded', data: { url: location.href } });
    if (options.autoInstrument !== false) this.instrument();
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
    return super.capture(partial);
  }

  private instrument(): void {
    this.on(window, 'error', (event) => {
      this.captureException(event.error ?? event.message, { type: 'window.onerror', handled: false });
    });
    this.on(window, 'unhandledrejection', (event: PromiseRejectionEvent) => {
      this.captureException(event.reason, { type: 'unhandledrejection', handled: false });
    });
    this.on(document, 'click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      this.addBreadcrumb({ category: 'ui.click', type: 'user', message: `Click ${selector(target)}`, data: { path: location.pathname } });
    }, true);
    this.on(window, 'popstate', () => this.navigation('popstate'));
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
    this.instrumentConsole();
    this.on(window, 'pagehide', () => { void this.flush(); });
  }

  private navigation(type: string): void {
    this.addBreadcrumb({ category: 'navigation', type: 'navigation', message: `Navigation (${type})`, data: { url: location.href } });
    this.setTag('route', location.pathname);
  }

  private instrumentFetch(): void {
    const original = window.fetch;
    const client = this;
    window.fetch = async function (input, init) {
      const request = input instanceof Request ? input : undefined;
      const method = init?.method ?? request?.method ?? 'GET';
      const url = request?.url ?? String(input);
      if (url.startsWith(client.dsn.endpoint)) return original.call(this, input, init);
      const started = Date.now();
      try {
        const response = await original.call(this, input, init);
        client.addBreadcrumb({ category: 'http', type: 'http', level: response.status >= 400 ? 'warning' : 'info', message: `${method} ${url} → ${response.status}`, data: { method, url, status: response.status, duration_ms: Date.now() - started } });
        return response;
      } catch (error) {
        client.addBreadcrumb({ category: 'http', type: 'http', level: 'error', message: `${method} ${url} failed`, data: { method, url, duration_ms: Date.now() - started } });
        throw error;
      }
    };
    this.cleanups.push(() => { window.fetch = original; });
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

  private on<K extends keyof WindowEventMap>(target: Window, type: K, listener: (event: WindowEventMap[K]) => void): void;
  private on(target: Document, type: string, listener: (event: Event) => void, capture?: boolean): void;
  private on(target: Window | Document, type: string, listener: EventListener, capture = false): void {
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
function required(): BrowserClient { if (!defaultClient) throw new Error('Call init() first'); return defaultClient; }

function sessionId(): string {
  try {
    let id = sessionStorage.getItem('tracespider.session');
    if (!id) { id = crypto.randomUUID(); sessionStorage.setItem('tracespider.session', id); }
    return id;
  } catch { return 'unavailable'; }
}

function selector(element: Element): string {
  if (element.id) return `#${element.id}`;
  const label = element.getAttribute('data-tracespider-label') ?? element.getAttribute('aria-label');
  const name = element.tagName.toLowerCase();
  return `${name}${label ? `[label=${JSON.stringify(label)}]` : ''}`.slice(0, 256);
}
