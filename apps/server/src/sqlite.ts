import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { schema } from './schema.js';
import type { DbAdapter } from './store.js';

export class SqliteAdapter implements DbAdapter {
  readonly kind = 'sqlite' as const;
  private database: DatabaseSync;
  private queue: Promise<unknown> = Promise.resolve();
  private statements = new Map<string, StatementSync>();
  private transactionContext = new AsyncLocalStorage<boolean>();

  constructor(filename: string) {
    const path = filename === ':memory:' ? filename : resolve(filename);
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.database = new DatabaseSync(path);
    this.database.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-64000;');
  }

  async init(): Promise<void> {
    for (const statement of schema) this.database.exec(statement);
    const columns = this.database.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'trace_id')) this.database.exec('ALTER TABLE events ADD COLUMN trace_id TEXT');
    this.database.exec('CREATE INDEX IF NOT EXISTS events_trace ON events(project_id,trace_id,timestamp)');
  }

  async close(): Promise<void> {
    await this.queue;
    this.database.close();
    this.statements.clear();
  }

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    if (this.transactionContext.getStore()) return this.direct<T>(sql, params);
    return this.enqueue(() => this.direct<T>(sql, params));
  }

  private async direct<T>(sql: string, params: unknown[]): Promise<T[]> {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.database.prepare(sql);
      if (this.statements.size >= 500) this.statements.delete(this.statements.keys().next().value!);
      this.statements.set(sql, statement);
    }
    if (/^\s*(SELECT|PRAGMA)/i.test(sql.trim()) || /\bRETURNING\s+[a-zA-Z*]/i.test(sql)) return statement.all(...params.map(bind)) as T[];
    statement.run(...params.map(bind));
    return [];
  }

  transaction<T>(callback: () => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      this.database.exec('BEGIN IMMEDIATE');
      try {
        const value = await this.transactionContext.run(true, callback);
        this.database.exec('COMMIT');
        return value;
      } catch (error) {
        this.database.exec('ROLLBACK');
        throw error;
      }
    });
  }

  private enqueue<T>(callback: () => Promise<T>): Promise<T> {
    const result = this.queue.then(callback);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

function bind(value: unknown): string | number | null {
  if (value == null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' || typeof value === 'number') return value;
  return JSON.stringify(value);
}
