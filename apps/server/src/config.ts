import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const isProduction = () => process.env.NODE_ENV === 'production';
const isPostgres = (url?: string) => Boolean(url?.startsWith('postgres://') || url?.startsWith('postgresql://'));

export type TrustProxy = boolean | string | string[] | ((address: string, hop: number) => boolean);

/** `true`, a hop count such as `1`, or a comma-separated list of trusted proxy IPs/CIDRs. Off by default. */
export function parseTrustProxy(value: string | undefined): TrustProxy {
  if (!value || value === 'false') return false;
  if (value === 'true') return true;
  if (/^\d+$/.test(value)) { const hops = Number(value); return (_address, hop) => hop < hops; }
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

/**
 * Resolves the key used to encrypt 2FA secrets and derive the setup code.
 * SQLite deployments get a generated key persisted next to the database so a fresh install works without configuration;
 * Postgres production deployments must share one explicit key across instances.
 */
export function resolveSecretKey(databaseUrl: string | undefined): { key: string; source: 'env' | 'file' | 'memory'; path?: string } {
  const fromEnv = process.env.TRACESPIDER_SECRET_KEY;
  if (fromEnv) {
    if (fromEnv.length < 32) throw new Error('TRACESPIDER_SECRET_KEY must be at least 32 characters. Generate one with: openssl rand -base64 32');
    return { key: fromEnv, source: 'env' };
  }
  if (isPostgres(databaseUrl) && isProduction()) throw new Error('TRACESPIDER_SECRET_KEY is required when using Postgres in production so every instance shares the same key.');
  if (!process.env.TRACESPIDER_SECRET_KEY_FILE && (databaseUrl ?? '') === ':memory:') return { key: randomBytes(32).toString('base64url'), source: 'memory' };
  const dataDir = isPostgres(databaseUrl) ? '.tracespider' : dirname(resolve(databaseUrl ?? '.tracespider/tracespider.db'));
  const path = resolve(process.env.TRACESPIDER_SECRET_KEY_FILE ?? join(dataDir, 'secret.key'));
  try {
    return { key: readFileSync(path, 'utf8').trim(), source: 'file', path };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  mkdirSync(dirname(path), { recursive: true });
  const key = randomBytes(32).toString('base64url');
  try {
    writeFileSync(path, `${key}\n`, { mode: 0o600, flag: 'wx' });
    return { key, source: 'file', path };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return { key: readFileSync(path, 'utf8').trim(), source: 'file', path };
  }
}

export function assertLegacyToken(token: string | undefined): void {
  if (!token || !isProduction()) return;
  if (token === 'tracespider-dev' || token.length < 32) {
    throw new Error('TRACESPIDER_API_TOKEN is too weak for production (minimum 32 characters, not the development default). Remove it or generate one with: openssl rand -hex 32');
  }
}
