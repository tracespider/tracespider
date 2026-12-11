import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { SecretBox } from '../src/auth/crypto.js';
import type { MailMessage, Mailer } from '../src/mailer.js';

export const HOST = 'tracespider.test';
export const ORIGIN = `http://${HOST}`;
export const SECRET = 'test-secret-key-that-is-at-least-32-chars';
export type App = FastifyInstance & { store: unknown };

export async function newApp(options: Parameters<typeof buildApp>[0] = {}): Promise<App> {
  // Object and event stores are opt-in per test, so S3 or ClickHouse settings in the shell never reach the suite.
  return buildApp({ databaseUrl: await testDatabaseUrl(), secretKey: SECRET, logger: false, mailer: null, objectStore: null, eventStore: null, ...options }) as Promise<App>;
}

/**
 * In-memory SQLite by default. Set TRACESPIDER_TEST_DATABASE_URL to a Postgres URL to run the suite against Postgres;
 * every app then gets its own empty schema.
 */
export async function testDatabaseUrl(): Promise<string> {
  const base = process.env.TRACESPIDER_TEST_DATABASE_URL;
  if (!base) return ':memory:';
  const schema = `test_${randomUUID().replaceAll('-', '')}`;
  const client = new pg.Client({ connectionString: base });
  await client.connect();
  try { await client.query(`CREATE SCHEMA ${schema}`); } finally { await client.end(); }
  const url = new URL(base);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return url.toString();
}

export function cookieFrom(response: { headers: Record<string, unknown> }): string {
  const header = response.headers['set-cookie'];
  const value = Array.isArray(header) ? header[0] : String(header ?? '');
  return value.split(';')[0];
}

export class Client {
  cookie = '';
  constructor(private app: App) {}
  async request(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await this.app.inject({
      method: method as 'GET', url,
      headers: { host: HOST, ...(method === 'GET' ? {} : { origin: ORIGIN }), ...(this.cookie ? { cookie: this.cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      payload: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookies = [response.headers['set-cookie'] ?? []].flat().map((item) => String(item).split(';')[0]);
    const session = setCookies.find((item) => /^(__Host-)?tracespider_session=/.test(item));
    if (session) this.cookie = session;
    return { status: response.statusCode, body: response.body ? safeJson(response.body) : undefined, headers: response.headers };
  }
}
function safeJson(text: string) { try { return JSON.parse(text); } catch { return text; } }

export async function setupOwner(app: App, email = 'owner@example.com') {
  const client = new Client(app);
  const response = await client.request('POST', '/api/v1/auth/setup', { setupCode: new SecretBox(SECRET).setupCode(), email, name: 'Owner', password: 'correct horse battery' });
  assert.equal(response.status, 201);
  return client;
}

/** Records messages instead of sending them. */
export class MemoryMailer implements Mailer {
  messages: MailMessage[] = [];
  fail = false;
  async send(message: MailMessage) {
    if (this.fail) throw new Error('SMTP unavailable');
    this.messages.push(message);
  }
  async waitFor(count: number) {
    for (let i = 0; i < 100 && this.messages.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    return this.messages;
  }
}

export function fragmentToken(text: string): string {
  const match = /#token=([A-Za-z0-9_-]+)/.exec(text);
  assert.ok(match, 'expected a #token= link');
  return match[1];
}
