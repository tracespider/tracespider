import type { Issue, Level } from '@tracespider/core';

/** A search the user can fix; routes answer 400 with its message. */
export class SearchError extends Error { readonly statusCode = 400; }

export type Comparison = '>' | '>=' | '<' | '<=' | '=';
export type Condition =
  | { kind: 'column'; column: 'level' | 'environment' | 'first_release'; value: string; negate: boolean }
  | { kind: 'tag'; key: string; value: string; negate: boolean }
  | { kind: 'number'; column: 'event_count' | 'affected_users'; op: Comparison; value: number }
  | { kind: 'time'; column: 'first_seen' | 'last_seen'; op: '>=' | '<'; value: string }
  /** `me`, `none`, `any`, or an account email. */
  | { kind: 'assignee'; value: string; negate: boolean };

export interface IssueQuery { status?: Issue['status'] | 'all'; text: string[]; conditions: Condition[] }

const TOKEN = /(!?)([A-Za-z][\w.-]*):("(?:[^"\\]|\\.)*"|\S*)|"((?:[^"\\]|\\.)*)"|(\S+)/g;
const STATUSES = new Set(['unresolved', 'resolved', 'ignored', 'all']);
const LEVELS = new Set<Level>(['fatal', 'error', 'warning', 'info', 'debug']);
const DURATION = /^([+-])(\d+)([mhdw])$/;
const UNITS: Record<string, number> = { m: 60_000, h: 3600_000, d: 86400_000, w: 604800_000 };
const NUMBER = /^(>=|<=|>|<|=)?(\d+)$/;
const NUMBER_KEYS: Record<string, 'event_count' | 'affected_users'> = { events: 'event_count', times_seen: 'event_count', users: 'affected_users' };
const TIME_KEYS: Record<string, 'first_seen' | 'last_seen'> = { age: 'first_seen', firstseen: 'first_seen', first_seen: 'first_seen', lastseen: 'last_seen', last_seen: 'last_seen' };
/** Words followed by a colon that are part of normal text, not filters. */
const TEXT_KEYS = new Set(['http', 'https', 'file', 'blob', 'data']);

const unquote = (value: string) => value.startsWith('"') ? value.slice(1, -1).replace(/\\(.)/g, '$1') : value;

/**
 * Parses the issue search syntax, for example `is:unresolved level:error browser.name:Safari release:1.4 !url:*admin*
 * events:>100 age:-24h checkout failed`. Unknown keys filter by tag; `*` in a tag value is a wildcard; a leading `!`
 * negates a filter. Words without a key match the issue title and culprit.
 */
export function parseIssueQuery(input: string, now = Date.now()): IssueQuery {
  const query: IssueQuery = { text: [], conditions: [] };
  for (const match of input.slice(0, 1000).matchAll(TOKEN)) {
    const [whole, bang, rawKey, rawValue, phrase, word] = match;
    if (rawKey === undefined) { const text = phrase ?? word; if (text) query.text.push(text); continue; }
    const key = rawKey.toLowerCase();
    const value = unquote(rawValue);
    if (!value || TEXT_KEYS.has(key)) { query.text.push(whole); continue; }
    const negate = bang === '!';
    if (key === 'is' && (value === 'assigned' || value === 'unassigned')) {
      query.conditions.push({ kind: 'assignee', value: value === 'assigned' ? 'any' : 'none', negate });
    } else if (key === 'is') {
      if (negate || !STATUSES.has(value)) throw new SearchError(`is: accepts unresolved, resolved, ignored, all, assigned, or unassigned`);
      query.status = value as IssueQuery['status'];
    } else if (key === 'assigned' || key === 'assignee') {
      query.conditions.push({ kind: 'assignee', value: value === 'me' || value === 'none' ? value : value.slice(0, 254), negate });
    } else if (key === 'level') {
      if (!LEVELS.has(value as Level)) throw new SearchError(`level: accepts ${[...LEVELS].join(', ')}`);
      query.conditions.push({ kind: 'column', column: 'level', value, negate });
    } else if (key === 'environment' || key === 'env') {
      query.conditions.push({ kind: 'column', column: 'environment', value, negate });
    } else if (key === 'first-release' || key === 'first_release' || key === 'firstrelease') {
      query.conditions.push({ kind: 'column', column: 'first_release', value, negate });
    } else if (NUMBER_KEYS[key]) {
      const number = NUMBER.exec(value);
      if (!number || negate) throw new SearchError(`${rawKey}: takes a number with an optional >, >=, <, or <=, such as ${rawKey}:>100`);
      query.conditions.push({ kind: 'number', column: NUMBER_KEYS[key], op: (number[1] ?? '=') as Comparison, value: Number(number[2]) });
    } else if (TIME_KEYS[key]) {
      const duration = DURATION.exec(value);
      if (!duration || negate) throw new SearchError(`${rawKey}: takes a relative time such as -24h (within the last 24 hours) or +7d (more than 7 days ago); units are m, h, d, and w`);
      const at = new Date(now - Number(duration[2]) * UNITS[duration[3]]).toISOString();
      query.conditions.push({ kind: 'time', column: TIME_KEYS[key], op: duration[1] === '-' ? '>=' : '<', value: at });
    } else {
      // Tag keys are case-sensitive, so the key keeps its original spelling.
      query.conditions.push({ kind: 'tag', key: rawKey, value: value.slice(0, 200), negate });
    }
  }
  return query;
}

/** SQL LIKE pattern for a tag value with `*` wildcards, escaped with `\`. */
export function likePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`).replaceAll('*', '%');
}
