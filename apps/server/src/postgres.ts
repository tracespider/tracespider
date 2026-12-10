import { AsyncLocalStorage } from 'node:async_hooks';
import pg, { type PoolClient } from 'pg';
import { schema } from './schema.js';
import type { DbAdapter } from './store.js';

export class PostgresAdapter implements DbAdapter {
  readonly kind = 'postgres' as const;
  private pool: pg.Pool;
  private clients = new AsyncLocalStorage<PoolClient>();

  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: Number(process.env.TRACESPIDER_DB_POOL_SIZE ?? 10) });
  }

  async init(): Promise<void> {
    for (const statement of schema) await this.pool.query(statement);
    await this.pool.query('ALTER TABLE events ADD COLUMN IF NOT EXISTS trace_id TEXT');
    await this.pool.query('CREATE INDEX IF NOT EXISTS events_trace ON events(project_id,trace_id,timestamp)');
  }

  async close(): Promise<void> { await this.pool.end(); }

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const client = this.clients.getStore();
    const result = client
      ? await client.query(placeholders(sql), params)
      : await this.pool.query(placeholders(sql), params);
    return result.rows as T[];
  }

  async transaction<T>(callback: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await this.clients.run(client, callback);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

function placeholders(sql: string): string {
  let index = 0;
  return sql.replaceAll('?', () => `$${++index}`);
}
