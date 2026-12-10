import type { JsonObject, TraceSpiderEvent } from '@tracespider/core';

export type DeviceType = 'mobile' | 'tablet' | 'desktop' | 'bot';
export interface UserAgentInfo { browser?: { name: string; version?: string }; os?: { name: string; version?: string }; device: DeviceType }

// Order matters: most browsers also claim to be Chrome or Safari.
const BROWSERS: Array<[string, RegExp]> = [
  ['Edge', /\bEdg(?:e|A|iOS)?\/([\d.]+)/],
  ['Opera', /\b(?:OPR|Opera)\/([\d.]+)/],
  ['Samsung Internet', /\bSamsungBrowser\/([\d.]+)/],
  ['WeChat', /\bMicroMessenger\/([\d.]+)/],
  ['Yandex', /\bYaBrowser\/([\d.]+)/],
  ['UC Browser', /\bUCBrowser\/([\d.]+)/],
  ['Headless Chrome', /\bHeadlessChrome\/([\d.]+)/],
  ['Firefox', /\b(?:Firefox|FxiOS)\/([\d.]+)/],
  ['Chrome', /\b(?:Chrome|CriOS)\/([\d.]+)/],
  ['Safari', /\bVersion\/([\d.]+)(?: Mobile\/\w+)? Safari\//],
  ['Internet Explorer', /\b(?:MSIE |Trident\/.*\brv:)([\d.]+)/],
];
const WINDOWS: Record<string, string> = { '10.0': '10', '6.3': '8.1', '6.2': '8', '6.1': '7', '6.0': 'Vista', '5.1': 'XP' };
const OPERATING_SYSTEMS: Array<[string, RegExp, (match: RegExpExecArray) => string | undefined]> = [
  ['Windows', /\bWindows NT ([\d.]+)/, (match) => WINDOWS[match[1]] ?? match[1]],
  ['iOS', /\b(?:iPhone|iPad|iPod)\b.*? OS ([\d_]+)/, (match) => match[1].replaceAll('_', '.')],
  ['Android', /\bAndroid ([\d.]+)/, (match) => match[1]],
  ['Chrome OS', /\bCrOS\b/, () => undefined],
  ['macOS', /\bMac OS X ([\d_.]+)/, (match) => match[1].replaceAll('_', '.')],
  ['Linux', /\bLinux\b/, () => undefined],
];
/** Node's os.platform() names. */
const PLATFORM_NAMES: Record<string, string> = { darwin: 'macOS', linux: 'Linux', win32: 'Windows', freebsd: 'FreeBSD', openbsd: 'OpenBSD', android: 'Android' };

const cache = new Map<string, UserAgentInfo>();

/** A small parser for the browsers and systems that produce most web traffic; unknown agents keep only the device type. */
export function parseUserAgent(userAgent: string): UserAgentInfo {
  const cached = cache.get(userAgent);
  if (cached) return cached;
  const info: UserAgentInfo = { device: deviceType(userAgent) };
  for (const [name, pattern] of BROWSERS) {
    const match = pattern.exec(userAgent);
    if (match) { info.browser = { name, version: match[1] }; break; }
  }
  for (const [name, pattern, version] of OPERATING_SYSTEMS) {
    const match = pattern.exec(userAgent);
    if (match) { info.os = { name, version: version(match) }; break; }
  }
  if (cache.size >= 1000) cache.delete(cache.keys().next().value!);
  cache.set(userAgent, info);
  return info;
}

function deviceType(userAgent: string): DeviceType {
  if (/bot\b|crawl|spider|slurp|HeadlessChrome|Lighthouse/i.test(userAgent)) return 'bot';
  if (/\biPad\b|Tablet/i.test(userAgent) || (/\bAndroid\b/.test(userAgent) && !/\bMobile\b/.test(userAgent))) return 'tablet';
  if (/Mobi|\biPhone\b|\biPod\b/.test(userAgent)) return 'mobile';
  return 'desktop';
}

/** Full user agent strings look like "Mozilla/5.0 (...)"; parsed names such as "Chrome" do not. */
const looksLikeUserAgent = (value: unknown): value is string => typeof value === 'string' && /^[\w.-]+\/[\d.]+/.test(value) && /[\s(]/.test(value);

function userAgentOf(event: TraceSpiderEvent): string | undefined {
  const browser = event.contexts.browser as JsonObject | undefined;
  for (const value of [browser?.user_agent, browser?.name]) if (looksLikeUserAgent(value)) return value;
  const headers = event.request?.headers;
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === 'user-agent' && looksLikeUserAgent(value)) return value;
  return undefined;
}

/**
 * Replaces raw user agent strings with parsed browser and OS contexts, keeping the original as `browser.user_agent`.
 * Server-side events keep their own `os` context; the client's system goes to `client_os`.
 */
export function enrichEvent(event: TraceSpiderEvent): void {
  const userAgent = userAgentOf(event);
  if (!userAgent) return;
  const info = parseUserAgent(userAgent);
  const browser = (event.contexts.browser ?? {}) as JsonObject;
  if (info.browser && (typeof browser.name !== 'string' || looksLikeUserAgent(browser.name))) {
    event.contexts.browser = { ...browser, name: info.browser.name, version: info.browser.version, user_agent: userAgent };
  } else if (looksLikeUserAgent(browser.name)) {
    event.contexts.browser = { ...browser, name: undefined, user_agent: userAgent };
  }
  if (info.os) {
    const target = event.contexts.os ? 'client_os' : 'os';
    event.contexts[target] ??= { name: info.os.name, version: info.os.version };
  }
}

const major = (version: unknown) => typeof version === 'string' || typeof version === 'number' ? String(version).replace(/^v/, '').split('.')[0] : undefined;
const osVersion = (name: string, version: unknown) => {
  if (typeof version !== 'string' && typeof version !== 'number') return undefined;
  const text = String(version);
  // macOS 10.x releases differ by their minor version.
  return name === 'macOS' && text.startsWith('10.') ? text.split('.').slice(0, 2).join('.') : major(text);
};
const ID_SEGMENT = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{24,})$/i;
const CUSTOM_KEY = /^[\w.:-]{1,64}$/;

/** URL without query or fragment, with ID-like path segments replaced by `:id` so URLs group into routes. */
export function routeUrl(url: string): string | undefined {
  let parsed: URL;
  try { parsed = new URL(url, 'relative:/'); } catch { return undefined; }
  const path = parsed.pathname.split('/').map((segment) => ID_SEGMENT.test(segment) ? ':id' : segment).join('/');
  if (parsed.protocol === 'relative:') return path;
  return `${parsed.origin === 'null' ? `${parsed.protocol}//${parsed.host}` : parsed.origin}${path}`;
}

/**
 * Searchable tags of an event. Built-in keys: level, environment, release, browser ("Chrome 126"), browser.name,
 * os ("iOS 17"), os.name, device, url, transaction, server_name, runtime, handled, mechanism. Custom tags are added
 * when their key is simple and does not collide with a built-in key.
 */
export function eventTags(event: TraceSpiderEvent): Array<[string, string]> {
  const tags = new Map<string, string>();
  const set = (key: string, value: unknown) => {
    if (value === undefined || value === null || value === '') return;
    const text = String(value).trim().slice(0, 200);
    if (text) tags.set(key, text);
  };
  for (const [key, value] of Object.entries(event.tags ?? {}).slice(0, 50)) if (CUSTOM_KEY.test(key) && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')) set(key, value);
  set('level', event.level);
  set('environment', event.environment);
  set('release', event.release);
  const browser = event.contexts.browser as JsonObject | undefined;
  if (typeof browser?.name === 'string' && !looksLikeUserAgent(browser.name)) {
    set('browser.name', browser.name);
    set('browser', [browser.name, major(browser.version)].filter(Boolean).join(' '));
  }
  const os = event.contexts.os as JsonObject | undefined;
  if (typeof os?.name === 'string') {
    const name = PLATFORM_NAMES[os.name] ?? os.name;
    set('os.name', name);
    set('os', [name, osVersion(name, os.version ?? os.release)].filter(Boolean).join(' '));
  }
  const userAgent = userAgentOf(event);
  if (userAgent) set('device', parseUserAgent(userAgent).device);
  const url = event.request?.url ?? (typeof event.contexts.page?.url === 'string' ? event.contexts.page.url : undefined);
  if (url) set('url', routeUrl(url));
  set('transaction', event.transaction);
  set('server_name', event.server_name);
  const runtime = event.contexts.runtime as JsonObject | undefined;
  if (typeof runtime?.name === 'string') set('runtime', [runtime.name, major(runtime.version)].filter(Boolean).join(' '));
  const mechanism = event.exception?.values.at(-1)?.mechanism;
  if (mechanism) { set('handled', mechanism.handled ? 'yes' : 'no'); set('mechanism', mechanism.type); }
  return [...tags];
}
