import { PostgresAdapter } from './postgres.js';
import { SqliteAdapter } from './sqlite.js';
import { Store } from './store.js';

export function createStore(databaseUrl?: string): Store {
  if (databaseUrl?.startsWith('postgres://') || databaseUrl?.startsWith('postgresql://')) {
    return new Store(new PostgresAdapter(databaseUrl));
  }
  return new Store(new SqliteAdapter(databaseUrl ?? '.tracespider/tracespider.db'));
}

export { Store } from './store.js';
export type { IngestResult } from './store.js';
