import type { JsonObject, TraceSpiderEvent } from './types.js';

export const DEFAULT_DENY_KEYS = [
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'password', 'passwd',
  'secret', 'token', 'access_token', 'refresh_token', 'api_key', 'apikey', 'private_key',
  'credit_card', 'card_number', 'cvv', 'ssn', 'sessionid',
];

/** Cheap pre-check. Only keys that match it go through the word-level check below. */
const candidateKey = /authorization|cookie|passw|secret|token|api[-_]?key|private[-_]?key|credit[-_]?card|card[-_]?number|cvv|ssn/i;
/** A key word that is, or ends with, one of these is sensitive: `password`, `dbPassword`, `csrftoken`, `client_secret`. */
const sensitiveSuffixes = ['authorization', 'cookie', 'password', 'passwd', 'secret', 'token', 'apikey', 'privatekey'];
const sensitiveWords = new Set(['cvv', 'ssn']);
const sensitivePairs = new Set(['api key', 'private key', 'credit card', 'card number']);
const keyCache = new Map<string, boolean>();

const bearerValue = /^Bearer\s+\S+/i;
const jwtValue = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/;
const apiTokenValue = /\b(?:sk|rk|pk)_[A-Za-z0-9_-]{16,}\b|\bsk-[A-Za-z0-9_-]{16,}\b/;

function sensitiveString(value: string): boolean {
  return bearerValue.test(value) || jwtValue.test(value) || apiTokenValue.test(value);
}

function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((word) => (word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word));
}

/**
 * Whether a field name looks like it holds a credential or payment data. Matching is done on words, so
 * `accessToken`, `x-api-key` and `creditCardNumber` match while `className`, `businessName` and `tokenizer` do not.
 */
export function isSensitiveKey(key: string): boolean {
  if (!candidateKey.test(key)) return false;
  const cached = keyCache.get(key);
  if (cached !== undefined) return cached;
  const words = keyWords(key);
  const result = words.some((word, index) => sensitiveWords.has(word)
    || sensitiveSuffixes.some((suffix) => word.endsWith(suffix))
    || (index + 1 < words.length && sensitivePairs.has(`${word} ${words[index + 1]}`)));
  if (keyCache.size >= 2000) keyCache.clear();
  keyCache.set(key, result);
  return result;
}

export function redact(value: unknown, denyKeys: string[] = DEFAULT_DENY_KEYS): unknown {
  const denied = new Set(denyKeys.map((key) => key.toLowerCase()));
  const seen = new WeakSet<object>();
  const visit = (input: unknown, depth: number): unknown => {
    if (input == null || typeof input === 'boolean' || typeof input === 'number') return input;
    if (typeof input === 'bigint') return String(input);
    if (typeof input === 'string') {
      if (sensitiveString(input)) return '[Filtered]';
      return input.length > 16_384 ? `${input.slice(0, 16_384)}…[truncated]` : input;
    }
    if (typeof input === 'function' || typeof input === 'symbol') return String(input);
    if (input instanceof Error) return { name: input.name, message: input.message, stack: input.stack };
    if (depth > 8) return '[Max depth]';
    if (seen.has(input as object)) return '[Circular]';
    seen.add(input as object);
    if (Array.isArray(input)) {
      const result = input.slice(0, 200).map((item) => visit(item, depth + 1));
      seen.delete(input);
      return result;
    }
    const output: JsonObject = {};
    for (const [key, item] of Object.entries(input as object).slice(0, 200)) {
      output[key] = denied.has(key.toLowerCase()) || isSensitiveKey(key) ? '[Filtered]' : visit(item, depth + 1);
    }
    seen.delete(input as object);
    return output;
  };
  return visit(value, 0);
}

export function sanitizeUrl(value: string): string {
  try {
    const url = new URL(value, 'http://relative.local');
    url.username = '';
    url.password = '';
    for (const key of [...url.searchParams.keys()]) {
      if (isSensitiveKey(key)) url.searchParams.set(key, '[Filtered]');
    }
    return value.startsWith('http') ? url.toString() : `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return value.slice(0, 2048);
  }
}

/** Filters sensitive parameters in a raw query string such as `page=2&token=abc`, leaving the other parameters untouched. */
export function sanitizeQueryString(query: string): string {
  const prefix = query.startsWith('?') ? '?' : '';
  return prefix + query.slice(prefix.length).split('&').map((part) => {
    const separator = part.indexOf('=');
    const rawKey = separator === -1 ? part : part.slice(0, separator);
    let key = rawKey;
    try { key = decodeURIComponent(rawKey.replaceAll('+', ' ')); } catch { /* Keep the raw key when it is not valid percent-encoding. */ }
    return isSensitiveKey(key) ? `${rawKey}=[Filtered]` : part;
  }).join('&');
}

export function sanitizeEvent(event: TraceSpiderEvent, denyKeys?: string[]): TraceSpiderEvent {
  const clean = redact(event, denyKeys) as TraceSpiderEvent;
  if (clean.request?.url) clean.request.url = sanitizeUrl(clean.request.url);
  if (clean.request?.query_string && typeof clean.request.query_string === 'string') {
    clean.request.query_string = sanitizeQueryString(clean.request.query_string);
  }
  return clean;
}
