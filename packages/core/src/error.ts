import type { ExceptionValue, StackFrame, TraceSpiderEvent } from './types.js';

export function uuidV7(): string {
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index++) bytes[index] = Math.floor(Math.random() * 256);
  const timestamp = BigInt(Date.now());
  let time = timestamp;
  for (let index = 5; index >= 0; index--) {
    bytes[index] = Number(time & 0xffn);
    time >>= 8n;
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function eventId(): string { return uuidV7().replaceAll('-', ''); }

export function parseStack(stack = ''): StackFrame[] {
  const frames: StackFrame[] = [];
  for (const line of stack.split('\n')) {
    let value = line.trim();
    if (/^(?:at\s+)?asyncFunctionResume/.test(value)) continue;
    let fn = '';
    let asyncFrame = false;
    if (value.startsWith('at ')) {
      value = value.slice(3).trim();
      if (value.startsWith('async ')) { asyncFrame = true; value = value.slice(6).trim(); }
      const parenthesized = /^(.*?)\s+\((.*):(\d+):(\d+)\)$/.exec(value);
      if (parenthesized) {
        fn = parenthesized[1];
        value = `${parenthesized[2]}:${parenthesized[3]}:${parenthesized[4]}`;
      } else if (value.includes(' ')) {
        const parts = value.split(/\s+/);
        const location = parts.at(-1)!;
        if (!/:\d+:\d+\)?$/.test(location)) continue;
        fn = parts.slice(0, -1).join(' ');
        value = location;
      }
    } else if (value.includes('@')) {
      const at = value.lastIndexOf('@');
      fn = value.slice(0, at);
      value = value.slice(at + 1);
      if (fn.startsWith('async ')) { asyncFrame = true; fn = fn.slice(6).trim(); }
    } else continue;
    const match = /^(.*?):(\d+):(\d+)\)?$/.exec(value);
    if (!match) continue;
    const [, filename, lineText, columnText] = match;
    const cleanFile = filename
      .replaceAll('\\', '/')
      .replace(/^webpack:\/\/(?:[^/]+\/)?(?:\.\/)?/, '')
      .replace(/^rsc:\/\//, '')
      .replace(/[?#].*$/, '');
    frames.push({
      function: fn || '<anonymous>',
      filename: cleanFile,
      abs_path: filename,
      lineno: Number(lineText),
      colno: Number(columnText),
      in_app: !/(node_modules|[/\\]node[/\\]internal|node:internal)/.test(filename),
      ...(asyncFrame ? { async: true } : {}),
    });
  }
  return frames.reverse();
}

export function normalizeException(input: unknown, mechanism?: { type: string; handled: boolean }): ExceptionValue[] {
  const values: ExceptionValue[] = [];
  const seen = new Set<unknown>();
  let current = input;
  while (values.length < 4 && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error) {
      const frames = parseStack(current.stack);
      values.push({
        type: current.name || 'Error',
        value: current.message || String(current),
        ...(current.stack ? { rawStack: current.stack } : {}),
        ...(frames.length ? { stacktrace: { frames } } : {}),
        mechanism,
      });
      current = (current as Error & { cause?: unknown }).cause;
    } else {
      values.push({
        type: typeof input === 'string' ? 'Error' : 'NonErrorException',
        value: typeof current === 'string' ? current : safeStringify(current),
        mechanism,
      });
      break;
    }
    if (current == null) break;
  }
  return values.reverse();
}

function safeStringify(value: unknown): string {
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}

export function fingerprintEvent(event: TraceSpiderEvent): string {
  const environment = event.environment || 'production';
  if (event.fingerprint?.length) return hash(`${environment}|${event.fingerprint.join('|')}`);
  const exception = event.exception?.values.at(-1);
  if (!exception) return hash(`${environment}|${event.logger ?? 'default'}|${event.message ?? 'unknown'}`);
  const appFrames = exception.stacktrace?.frames.filter((frame) => frame.in_app) ?? [];
  const frames = (appFrames.length ? appFrames : exception.stacktrace?.frames ?? []).slice(-3);
  const reliableSource = frames.some((frame) => frame.context_line && frame.filename);
  const frameKey = frames.map((frame) => reliableSource
    ? `${normalizePath(frame.filename ?? '')}:${normalizeCode(frame.context_line ?? '')}`
    : normalizePath(frame.filename ?? '')).join('|');
  return hash(`${environment}|${exception.type}|${normalizeMessage(exception.value)}|${frameKey}`);
}

function normalizeMessage(message: string): string {
  let normalized = message;
  const chrome = /Cannot read propert(?:y|ies) of (?:undefined|null) \(reading '([^']+)'\)/.exec(normalized);
  const safari = /(?:undefined|null) is not an object \(evaluating '[^']*\.([^'.]+)'\)/.exec(normalized);
  if (chrome || safari) normalized = `nullish property access:${(chrome ?? safari)![1]}`;
  return normalized
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, '<uuid>')
    .replace(/\b\d{2,}\b/g, '<number>')
    .replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '<string>')
    .slice(0, 512);
}

function normalizeCode(code: string): string {
  return code.replace(/\s+/g, ' ').trim().replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '<string>').slice(0, 512);
}

function normalizePath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^.*?(\/dist\/|\/build\/)/, '').replace(/-[a-f0-9]{8,}(?=\.)/g, '');
}

function hash(value: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  const part = (number: number) => (number >>> 0).toString(16).padStart(8, '0');
  return `${part(first)}${part(second)}${part(first ^ second)}${part(Math.imul(first, second))}`;
}

export function issueTitle(event: TraceSpiderEvent): string {
  const exception = event.exception?.values.at(-1);
  return (exception ? `${exception.type}: ${exception.value}` : event.message ?? 'Untitled event').slice(0, 512);
}

export function culprit(event: TraceSpiderEvent): string {
  const exception = event.exception?.values.at(-1);
  const frames = exception?.stacktrace?.frames ?? [];
  const frame = frames.filter((item) => item.in_app).at(-1) ?? frames.at(-1);
  return frame ? `${frame.function ?? '<anonymous>'} (${frame.filename ?? 'unknown'})` : event.transaction ?? 'unknown';
}
