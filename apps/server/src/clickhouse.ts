import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { StoredEvent } from '@tracespider/core';
import type { EventRow, EventStore } from './store.js';

const gzipAsync = promisify(gzip);
const TABLE = 'tracespider_events';
const IDENTIFIER = /^[A-Za-z_][A-Za-z\d_]{0,63}$/;

export interface ClickHouseConfig {
  /** HTTP interface address without credentials or path, such as http://localhost:8123. */
  url: string;
  database: string;
  username: string;
  password: string;
}

/** Reads TRACESPIDER_CLICKHOUSE_URL, such as http://user:password@localhost:8123/tracespider; null when unset. */
export function clickHouseConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ClickHouseConfig | null {
  const raw = env.TRACESPIDER_CLICKHOUSE_URL?.trim();
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('TRACESPIDER_CLICKHOUSE_URL must be an http:// or https:// URL of the ClickHouse HTTP interface'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('TRACESPIDER_CLICKHOUSE_URL must be an http:// or https:// URL of the ClickHouse HTTP interface');
  const database = decodeURIComponent(url.pathname.replace(/^\/+|\/+$/g, '')) || 'default';
  if (!IDENTIFIER.test(database)) throw new Error('The database in TRACESPIDER_CLICKHOUSE_URL may only contain letters, digits, and underscores');
  return { url: `${url.protocol}//${url.host}`, database, username: decodeURIComponent(url.username) || 'default', password: decodeURIComponent(url.password) };
}

/** The ClickHouse HTTP interface. Values are always sent as query parameters ({name:Type}), never spliced into SQL. */
export class ClickHouseClient {
  constructor(readonly config: ClickHouseConfig, private fetchImpl: typeof fetch = fetch) {}

  describe(): string { return `${this.config.url}/${this.config.database}`; }

  async select<T>(sql: string, params: Record<string, string | number | string[]> = {}, inDatabase = true): Promise<T[]> {
    const settings = { wait_end_of_query: '1', date_time_output_format: 'iso', output_format_json_quote_64bit_integers: '0' };
    const text = await this.request(`${sql} FORMAT JSONEachRow`, params, inDatabase ? { database: this.config.database, ...settings } : settings);
    return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as T);
  }

  /** `inDatabase: false` runs outside the configured database, which may not exist yet. */
  async command(sql: string, params: Record<string, string | number | string[]> = {}, inDatabase = true): Promise<void> {
    await this.request(sql, params, inDatabase ? { database: this.config.database } : {});
  }

  async insert(table: string, rows: object[]): Promise<void> {
    if (!rows.length) return;
    const body = await gzipAsync(rows.map((row) => JSON.stringify(row)).join('\n'), { level: 3 });
    await this.request(null, {}, { database: this.config.database, query: `INSERT INTO ${table} FORMAT JSONEachRow`, date_time_input_format: 'best_effort' }, body);
  }

  private async request(sql: string | null, params: Record<string, string | number | string[]>, settings: Record<string, string> = {}, data?: Buffer): Promise<string> {
    const url = new URL(`${this.config.url}/`);
    for (const [name, value] of Object.entries(settings)) url.searchParams.set(name, value);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(`param_${name}`, Array.isArray(value) ? `[${value.map(quote).join(',')}]` : String(value));
    const headers: Record<string, string> = { 'x-clickhouse-user': this.config.username, 'content-type': 'text/plain; charset=utf-8' };
    if (this.config.password) headers['x-clickhouse-key'] = this.config.password;
    if (data) headers['content-encoding'] = 'gzip';
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetchImpl(url, { method: 'POST', headers, body: (data as Uint8Array<ArrayBuffer> | undefined) ?? sql!, signal: AbortSignal.timeout(30_000) });
      } catch (error) {
        if (attempt < 2) { await pause(attempt); continue; }
        throw new Error(`ClickHouse request failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      const text = await response.text();
      if (response.ok && !response.headers.get('x-clickhouse-exception-code')) return text;
      if ([502, 503, 504].includes(response.status) && attempt < 2) { await pause(attempt); continue; }
      throw new Error(`ClickHouse returned HTTP ${response.status}: ${text.trim().split('\n')[0].slice(0, 500)}`);
    }
  }
}

interface ClickHouseEventStoreOptions {
  /** How long new events wait so they are written in larger batches. */
  flushMs?: number;
  batchRows?: number;
  /** Raw event bytes kept in memory while ClickHouse is unreachable; older events are dropped beyond it. */
  maxPendingBytes?: number;
  log?: { warn(message: string): void; error(message: string): void };
}

/**
 * Raw events in ClickHouse. Inserts are buffered and written in batches (ClickHouse prefers few large inserts), and
 * buffered events are already visible to reads and duplicate checks. Issues, counts, and alerts stay in the SQL database.
 */
export class ClickHouseEventStore implements EventStore {
  readonly kind = 'clickhouse';
  /** Rows not yet acknowledged by ClickHouse, by project and event ID. */
  private pending = new Map<string, EventRow>();
  private queue: EventRow[] = [];
  private pendingBytes = 0;
  private timer?: NodeJS.Timeout;
  private flushing?: Promise<void>;
  private failures = 0;
  private dropped = 0;
  private closed = false;
  private lookupWarnedAt = 0;
  private flushMs: number; private batchRows: number; private maxPendingBytes: number;

  constructor(private client: ClickHouseClient, private options: ClickHouseEventStoreOptions = {}) {
    this.flushMs = options.flushMs ?? 1000;
    this.batchRows = options.batchRows ?? 5000;
    this.maxPendingBytes = options.maxPendingBytes ?? 64 * 1024 * 1024;
  }

  describe(): string { return this.client.describe(); }

  async init(): Promise<void> {
    const { database } = this.client.config;
    // Creating the database needs a grant that a restricted user may lack, so it is only attempted when the database is missing.
    const exists = await this.client.select<{ name: string }>('SELECT name FROM system.databases WHERE name={name:String}', { name: database }, false);
    if (!exists.length) await this.client.command(`CREATE DATABASE IF NOT EXISTS ${database}`, {}, false);
    // Partitions follow the arrival day, so retention drops whole partitions and client clocks cannot create far-off ones.
    // Rows with the same sort key (a retried event) collapse when parts merge; reads also keep one row per event ID.
    await this.client.command(`CREATE TABLE IF NOT EXISTS ${TABLE} (
      project_id LowCardinality(String),issue_id String,id String,timestamp DateTime64(3, 'UTC'),received_at DateTime64(3, 'UTC'),
      level LowCardinality(String),release String,environment LowCardinality(String),trace_id String,raw_json String CODEC(ZSTD(3)),
      INDEX events_id id TYPE bloom_filter(0.01) GRANULARITY 1,INDEX events_trace trace_id TYPE bloom_filter(0.01) GRANULARITY 1
    ) ENGINE = ReplacingMergeTree PARTITION BY toYYYYMMDD(received_at) ORDER BY (project_id, issue_id, timestamp, id)`);
  }

  add(rows: EventRow[]): void {
    for (const row of rows) {
      const key = `${row.project_id}\u0000${row.id}`;
      if (this.pending.has(key)) continue;
      this.pending.set(key, row);
      this.queue.push(row);
      this.pendingBytes += row.raw_json.length;
    }
    while (this.pendingBytes > this.maxPendingBytes && this.queue.length) {
      const oldest = this.queue.shift()!;
      this.pending.delete(`${oldest.project_id}\u0000${oldest.id}`);
      this.pendingBytes -= oldest.raw_json.length;
      this.dropped++;
    }
    if (this.queue.length >= this.batchRows) void this.flush();
    else this.schedule(this.flushMs);
  }

  /** Writes buffered events now; resolves once ClickHouse has them or the attempt failed (they stay buffered). */
  flush(): Promise<void> {
    this.flushing ??= this.write().finally(() => { this.flushing = undefined; });
    return this.flushing;
  }

  async existing(projectId: string, ids: string[]): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    const missing: string[] = [];
    for (const id of ids) {
      const row = this.pending.get(`${projectId}\u0000${id}`);
      if (row) found.set(id, row.issue_id); else missing.push(id);
    }
    try {
      for (let start = 0; start < missing.length; start += 1000) {
        const rows = await this.client.select<{ id: string; issue_id: string }>(`SELECT id,issue_id FROM ${TABLE} WHERE project_id={project:String} AND id IN {ids:Array(String)} LIMIT 1 BY id`,
          { project: projectId, ids: missing.slice(start, start + 1000) });
        for (const row of rows) found.set(row.id, row.issue_id);
      }
    } catch (error) {
      // Ingest keeps working while ClickHouse is down; only events still buffered are recognized as retries meanwhile.
      this.warnUnavailable(error);
    }
    return found;
  }

  async list(projectId: string, issueId: string, limit: number, before?: string): Promise<StoredEvent[]> {
    const rows = await this.orEmpty(() => this.client.select<StoredRow>(`SELECT project_id,issue_id,received_at,raw_json FROM ${TABLE}
      WHERE project_id={project:String} AND issue_id={issue:String}${before ? ' AND timestamp<parseDateTime64BestEffort({before:String}, 3)' : ''}
      ORDER BY timestamp DESC LIMIT 1 BY id LIMIT {limit:UInt32}`, { project: projectId, issue: issueId, limit, ...(before ? { before } : {}) }));
    const buffered = this.buffered((row) => row.project_id === projectId && row.issue_id === issueId && (!before || row.timestamp < before));
    return newest([...buffered, ...rows.map(storedFrom)], limit);
  }

  async get(projectId: string, issueId: string, eventId: string): Promise<StoredEvent | null> {
    const row = this.pending.get(`${projectId}\u0000${eventId}`);
    if (row) return row.issue_id === issueId ? storedFrom(row) : null;
    const rows = await this.orEmpty(() => this.client.select<StoredRow>(`SELECT project_id,issue_id,received_at,raw_json FROM ${TABLE} WHERE project_id={project:String} AND issue_id={issue:String} AND id={id:String} LIMIT 1`,
      { project: projectId, issue: issueId, id: eventId }));
    return rows[0] ? storedFrom(rows[0]) : null;
  }

  async trace(projectId: string, traceId: string, excludeId: string, limit: number): Promise<StoredEvent[]> {
    const rows = await this.orEmpty(() => this.client.select<StoredRow>(`SELECT project_id,issue_id,received_at,raw_json FROM ${TABLE}
      WHERE project_id={project:String} AND trace_id={trace:String} AND id!={exclude:String} ORDER BY timestamp LIMIT 1 BY id LIMIT {limit:UInt32}`,
    { project: projectId, trace: traceId, exclude: excludeId, limit }));
    const buffered = this.buffered((row) => row.project_id === projectId && row.trace_id === traceId && row.id !== excludeId);
    return unique([...buffered, ...rows.map(storedFrom)]).sort((a, b) => compare(a.timestamp, b.timestamp)).slice(0, limit);
  }

  /** Drops whole days of events received before `before`; returns how many rows went. */
  async prune(before: string): Promise<number> {
    const cutoff = Number(before.slice(0, 10).replaceAll('-', ''));
    const parts = await this.client.select<{ partition_id: string; rows: number }>(`SELECT partition_id,sum(rows) rows FROM system.parts
      WHERE database={database:String} AND table={table:String} AND active GROUP BY partition_id`, { database: this.client.config.database, table: TABLE });
    let removed = 0;
    for (const part of parts) {
      if (!/^\d{8}$/.test(part.partition_id) || Number(part.partition_id) >= cutoff) continue;
      await this.client.command(`ALTER TABLE ${TABLE} DROP PARTITION ID '${part.partition_id}'`);
      removed += Number(part.rows);
    }
    return removed;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.flushing;
    if (this.queue.length) await this.flush();
    if (this.queue.length) this.options.log?.error(`ClickHouse is unreachable; ${this.queue.length} buffered events were not written`);
  }

  /** Reads answer with buffered events only while ClickHouse is unreachable, so issue pages keep working. */
  private async orEmpty<T>(read: () => Promise<T[]>): Promise<T[]> {
    try { return await read(); } catch (error) { this.warnUnavailable(error); return []; }
  }

  private warnUnavailable(error: unknown): void {
    if (Date.now() - this.lookupWarnedAt < 60_000) return;
    this.lookupWarnedAt = Date.now();
    this.options.log?.warn(`Reading events from ClickHouse failed; using buffered events only: ${error instanceof Error ? error.message : String(error)}`);
  }

  private schedule(delay: number): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, delay);
    this.timer.unref();
  }

  private async write(): Promise<void> {
    while (this.queue.length) {
      const batch = this.queue.slice(0, this.batchRows);
      try {
        await this.client.insert(TABLE, batch.map(columns));
      } catch (error) {
        this.failures++;
        if (this.failures === 1 || this.failures % 30 === 0) this.options.log?.error(`Writing events to ClickHouse failed (${this.queue.length} buffered, retrying): ${error instanceof Error ? error.message : String(error)}`);
        this.schedule(Math.min(30_000, 1000 * 2 ** Math.min(this.failures - 1, 5)));
        return;
      }
      if (this.failures) this.options.log?.warn(`Writing events to ClickHouse works again after ${this.failures} failed attempt(s)`);
      this.failures = 0;
      // Rows that were dropped for space while the insert ran are no longer at the front.
      const written = new Set(batch);
      this.queue = this.queue.filter((row) => !written.has(row));
      for (const row of batch) {
        const key = `${row.project_id}\u0000${row.id}`;
        if (this.pending.get(key) === row) { this.pending.delete(key); this.pendingBytes -= row.raw_json.length; }
      }
      if (this.dropped) { this.options.log?.error(`ClickHouse was unreachable for too long; ${this.dropped} buffered events were dropped`); this.dropped = 0; }
    }
  }

  private buffered(match: (row: EventRow) => boolean): StoredEvent[] {
    const rows: StoredEvent[] = [];
    for (const row of this.pending.values()) if (match(row)) rows.push(storedFrom(row));
    return rows;
  }
}

interface StoredRow { project_id: string; issue_id: string; received_at: string; raw_json: string }

/** Column values for ClickHouse; timestamps outside DateTime64's range are clamped there (the event JSON keeps the original). */
function columns(row: EventRow) {
  return {
    project_id: row.project_id, issue_id: row.issue_id, id: row.id, timestamp: clampTime(row.timestamp), received_at: row.received_at,
    level: row.level, release: row.release ?? '', environment: row.environment, trace_id: row.trace_id ?? '', raw_json: row.raw_json,
  };
}
function clampTime(value: string): string {
  const time = Date.parse(value);
  if (!(time >= 0)) return '1970-01-01T00:00:00.000Z';
  return time > 7258118400000 ? '2199-12-31T00:00:00.000Z' : value;
}
function storedFrom(row: StoredRow): StoredEvent {
  return { ...JSON.parse(row.raw_json), project_id: row.project_id, issue_id: row.issue_id, received_at: new Date(row.received_at).toISOString() };
}
function newest(events: StoredEvent[], limit: number): StoredEvent[] {
  return unique(events).sort((a, b) => compare(b.timestamp, a.timestamp)).slice(0, limit);
}
function unique(events: StoredEvent[]): StoredEvent[] {
  const seen = new Set<string>();
  return events.filter((event) => !seen.has(event.event_id) && Boolean(seen.add(event.event_id)));
}
function compare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
function quote(value: string): string { return `'${value.replace(/[\\']/g, (char) => `\\${char}`)}'`; }
function pause(attempt: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, 200 * 4 ** attempt)); }
