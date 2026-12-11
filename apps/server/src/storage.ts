import { ClickHouseClient, ClickHouseEventStore, clickHouseConfigFromEnv } from './clickhouse.js';
import { PostgresAdapter } from './postgres.js';
import { S3ObjectStore, s3ConfigFromEnv } from './s3.js';
import { SqliteAdapter } from './sqlite.js';
import { Store } from './store.js';

export function createStore(databaseUrl?: string): Store {
  if (databaseUrl?.startsWith('postgres://') || databaseUrl?.startsWith('postgresql://')) {
    return new Store(new PostgresAdapter(databaseUrl));
  }
  return new Store(new SqliteAdapter(databaseUrl ?? '.tracespider/tracespider.db'));
}

/** S3-compatible storage for source maps and replay segments, from TRACESPIDER_S3_*; undefined when no bucket is set. */
export function objectStoreFromEnv(env: NodeJS.ProcessEnv = process.env): S3ObjectStore | undefined {
  const config = s3ConfigFromEnv(env);
  return config ? new S3ObjectStore(config) : undefined;
}

/** ClickHouse storage for raw events, from TRACESPIDER_CLICKHOUSE_URL; undefined when it is not set. */
export function eventStoreFromEnv(log: { warn(message: string): void; error(message: string): void }, env: NodeJS.ProcessEnv = process.env): ClickHouseEventStore | undefined {
  const config = clickHouseConfigFromEnv(env);
  return config ? new ClickHouseEventStore(new ClickHouseClient(config), { log }) : undefined;
}

export { Store } from './store.js';
export type { IngestResult } from './store.js';
