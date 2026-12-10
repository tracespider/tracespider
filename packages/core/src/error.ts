import type { ExceptionValue, StackFrame, TraceSpiderEvent } from './types.js';

export function eventId(): string {
  const uuid = globalThis.crypto?.randomUUID?.() ??
    '00000000-0000-4000-8000-000000000000'.replace(/[018]/g, (digit) =>
      (Number(digit) ^ Math.floor(Math.random() * 256) >> (Number(digit) / 4)).toString(16));
  return uuid.replaceAll('-', '');
}

export function parseStack(stack = ''): StackFrame[] {
  const frames: StackFrame[] = [];
  for (const line of stack.split('\n')) {
    const trimmed = line.trim();
    let match = /^at\s+(?:(.*?)\s+\()?((?:file|https?|webpack|node):\/\/.*?|.*?):(\d+):(\d+)\)?$/.exec(trimmed);
    if (!match) match = /^(.*?)@((?:https?|webpack):\/\/.*?):(\d+):(\d+)$/.exec(trimmed);
    if (!match) continue;
    const [, fn, filename, lineText, columnText] = match;
    const cleanFile = filename.replace(/^webpack:\/\/[^/]*\//, '').replace(/[?#].*$/, '');
    frames.push({
      function: fn || '<anonymous>',
      filename: cleanFile,
      abs_path: filename,
      lineno: Number(lineText),
      colno: Number(columnText),
      in_app: !/(node_modules|[/\\]node[/\\]internal|node:internal)/.test(filename),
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
  if (event.fingerprint?.length) return hash(event.fingerprint.join('|'));
  const exception = event.exception?.values.at(-1);
  if (!exception) return hash(`${event.logger ?? 'default'}|${event.message ?? 'unknown'}`);
  const appFrames = exception.stacktrace?.frames.filter((frame) => frame.in_app) ?? [];
  const frames = (appFrames.length ? appFrames : exception.stacktrace?.frames ?? []).slice(-3);
  const frameKey = frames.map((frame) => `${frame.function ?? ''}:${normalizePath(frame.filename ?? '')}`).join('|');
  return hash(`${exception.type}|${normalizeMessage(exception.value)}|${frameKey}`);
}

function normalizeMessage(message: string): string {
  return message
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, '<uuid>')
    .replace(/\b\d{2,}\b/g, '<number>')
    .replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '<string>')
    .slice(0, 512);
}

function normalizePath(path: string): string {
  return path.replace(/^.*?(\/dist\/|\/build\/)/, '').replace(/-[a-f0-9]{8,}(?=\.)/g, '');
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
