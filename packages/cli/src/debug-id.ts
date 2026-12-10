import { createHash } from 'node:crypto';

const DEBUG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIRECTIVE = /^(["'])use [\w ,-]*\1(?:[ \t]*;|(?=[ \t]*(?:\r?\n|\/\/|\/\*|$)))/;
const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/g;
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export interface InjectedCode {
  code: string;
  /** The updated source map JSON, or `undefined` when no map was given. */
  map?: string;
  debugId: string;
  /** False when the code already carried a debug ID and was left unchanged. */
  injected: boolean;
}

/** A stable debug ID derived from the file content, formatted as a UUID. */
export function debugIdFromContent(content: string): string {
  const hex = createHash('sha256').update(content).digest('hex');
  const variant = (8 | (parseInt(hex[16], 16) & 3)).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The debug ID from a trailing `//# debugId=` comment, which TraceSpider and sentry-cli both write. */
export function readDebugId(code: string): string | undefined {
  let end = code.length;
  while (end > 0) {
    const start = code.lastIndexOf('\n', end - 1) + 1;
    const line = code.slice(start, end).trim();
    if (line) {
      if (!line.startsWith('//')) return undefined;
      const match = /^\/\/[#@] debugId=(\S+)$/.exec(line);
      if (match && DEBUG_ID.test(match[1])) return match[1].toLowerCase();
    }
    end = start - 1;
  }
  return undefined;
}

/** Registers the debug ID under a stack trace captured inside the file, where the browser SDK looks it up. */
export function debugIdSnippet(debugId: string): string {
  return `;!function(){try{var g="undefined"!=typeof globalThis?globalThis:"undefined"!=typeof self?self:"undefined"!=typeof window?window:"undefined"!=typeof global?global:{},s=(new g.Error).stack;s&&((g._tracespiderDebugIds=g._tracespiderDebugIds||{})[s]="${debugId}")}catch(e){}}();`;
}

/**
 * Adds a debug ID to a generated JavaScript file and its source map.
 *
 * The registration snippet goes at the start of the file, after any hashbang and directive prologue, so it runs before
 * code that can throw. It never adds a line, and the map is shifted by the snippet length on that one line, so every
 * other mapping stays exact. Index maps with `sections` get the snippet at the end of the file instead.
 */
export function injectDebugId(code: string, map?: string): InjectedCode {
  const existing = readDebugId(code);
  if (existing) return { code, map: map === undefined ? undefined : withDebugId(map, existing), debugId: existing, injected: false };
  const debugId = debugIdFromContent(code);
  const snippet = debugIdSnippet(debugId);
  const parsed = map === undefined ? undefined : JSON.parse(map) as SourceMapJson;
  let output: string;
  if (parsed && typeof parsed.mappings !== 'string') {
    output = addTrailingComment(code, snippet);
  } else {
    const offset = insertionOffset(code);
    if (parsed) {
      const { line, column } = position(code, offset);
      parsed.mappings = shiftMappings(parsed.mappings!, line, column, snippet.length);
    }
    output = code.slice(0, offset) + snippet + code.slice(offset);
  }
  output = addTrailingComment(output, `//# debugId=${debugId}`);
  if (parsed) { parsed.debug_id = debugId; parsed.debugId = debugId; }
  return { code: output, map: parsed ? JSON.stringify(parsed) : undefined, debugId, injected: true };
}

/** Sets `debug_id` and `debugId` on a source map JSON string. */
export function withDebugId(map: string, debugId: string): string {
  const parsed = JSON.parse(map) as SourceMapJson;
  if (parsed.debug_id === debugId && parsed.debugId === debugId) return map;
  parsed.debug_id = debugId;
  parsed.debugId = debugId;
  return JSON.stringify(parsed);
}

/** The first VLQ field (the generated column) shifts for the first segment at or after `column`; later segments are relative to it. */
export function shiftMappings(mappings: string, line: number, column: number, by: number): string {
  const lines = mappings.split(';');
  if (!lines[line]) return mappings;
  const segments = lines[line].split(',');
  let current = 0;
  for (let index = 0; index < segments.length; index++) {
    const [delta, end] = decodeVlq(segments[index]);
    current += delta;
    if (current >= column) {
      segments[index] = encodeVlq(delta + by) + segments[index].slice(end);
      break;
    }
  }
  lines[line] = segments.join(',');
  return lines.join(';');
}

interface SourceMapJson { mappings?: string; sections?: unknown; debug_id?: string; debugId?: string }

/** Where the snippet goes: after a hashbang line and any directives such as `'use strict'`, which must stay first. */
export function insertionOffset(code: string): number {
  let offset = 0;
  if (code.startsWith('#!')) {
    const newline = code.indexOf('\n');
    if (newline < 0) return code.length;
    offset = newline + 1;
  }
  let cursor = offset;
  for (;;) {
    cursor = skipTrivia(code, cursor);
    const match = DIRECTIVE.exec(code.slice(cursor, cursor + 256));
    if (!match) return offset;
    cursor += match[0].length;
    offset = cursor;
  }
}

function skipTrivia(code: string, start: number): number {
  let cursor = start;
  for (;;) {
    while (cursor < code.length && /\s/.test(code[cursor])) cursor++;
    if (code.startsWith('//', cursor)) {
      const newline = code.indexOf('\n', cursor);
      cursor = newline < 0 ? code.length : newline + 1;
    } else if (code.startsWith('/*', cursor)) {
      const end = code.indexOf('*/', cursor + 2);
      cursor = end < 0 ? code.length : end + 2;
    } else return cursor;
  }
}

function position(code: string, offset: number): { line: number; column: number } {
  let line = 0;
  let lineStart = 0;
  for (const match of code.slice(0, offset).matchAll(LINE_BREAK)) {
    line++;
    lineStart = match.index! + match[0].length;
  }
  return { line, column: offset - lineStart };
}

/** Adds a comment line after the code, keeping a trailing `sourceMappingURL` comment last. */
function addTrailingComment(code: string, comment: string): string {
  const match = /(^|\n)[ \t]*\/\/[#@] sourceMappingURL=[^\n]*\s*$/.exec(code);
  if (match) {
    const start = match.index + match[1].length;
    const before = code.slice(0, start);
    return `${before}${before && !before.endsWith('\n') ? '\n' : ''}${comment}\n${code.slice(start)}`;
  }
  if (!code) return `${comment}\n`;
  return code.endsWith('\n') ? `${code}${comment}\n` : `${code}\n${comment}`;
}

function decodeVlq(segment: string): [value: number, end: number] {
  let result = 0;
  let shift = 0;
  let index = 0;
  for (;;) {
    const digit = BASE64.indexOf(segment[index++] ?? '');
    if (digit < 0) throw new Error('Invalid source map mappings');
    result += (digit & 31) * 2 ** shift;
    shift += 5;
    if (!(digit & 32)) break;
  }
  const magnitude = Math.floor(result / 2);
  return [result % 2 ? -magnitude : magnitude, index];
}

function encodeVlq(value: number): string {
  let rest = value < 0 ? -value * 2 + 1 : value * 2;
  let output = '';
  do {
    let digit = rest % 32;
    rest = Math.floor(rest / 32);
    if (rest > 0) digit |= 32;
    output += BASE64[digit];
  } while (rest > 0);
  return output;
}
