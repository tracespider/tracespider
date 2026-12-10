import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { schema } from './schema.js';
import type { DbAdapter } from './store.js';

export class SqliteAdapter implements DbAdapter {
  readonly kind = 'sqlite' as const;
  private database: DatabaseSync;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(filename: string) {
    const path = filename === ':memory:' ? filename : resolve(filename);
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.database = new DatabaseSync(path);
    this.database.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  }

  async init(): Promise<void> {
    for (const statement of schema) this.database.exec(statement);
  }

  async close(): Promise<void> {
    await this.queue;
    this.database.close();
  }

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const statement = this.database.prepare(sql);
    if (/^\s*(SELECT|PRAGMA)/i.test(sql.trim()) || /\bRETURNING\s+[a-zA-Z*]/i.test(sql)) {
      return statement.all(...params.map(bind)) as T[];
    }
    statement.run(...params.map(bind));
    return [];
  }

  transaction<T>(callback: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      this.database.exec('BEGIN IMMEDIATE');
      try {
        const value = await callback();
        this.database.exec('COMMIT');
        return value;
      } catch (error) {
        this.database.exec('ROLLBACK');
        throw error;
      }
    });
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
