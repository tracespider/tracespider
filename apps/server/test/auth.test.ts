import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { base32Decode, SecretBox, totpCode, verifyTotp } from '../src/auth/crypto.js';

const HOST = 'tracespider.test';
const ORIGIN = `http://${HOST}`;
const SECRET = 'test-secret-key-that-is-at-least-32-chars';
type App = FastifyInstance & { store: unknown };

async function newApp(options: Parameters<typeof buildApp>[0] = {}): Promise<App> {
  return buildApp({ databaseUrl: ':memory:', secretKey: SECRET, logger: false, ...options }) as Promise<App>;
}

function cookieFrom(response: { headers: Record<string, unknown> }): string {
  const header = response.headers['set-cookie'];
  const value = Array.isArray(header) ? header[0] : String(header ?? '');
  return value.split(';')[0];
}

class Client {
  cookie = '';
  constructor(private app: App) {}
  async request(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await this.app.inject({
      method: method as 'GET', url,
      headers: { host: HOST, ...(method === 'GET' ? {} : { origin: ORIGIN }), ...(this.cookie ? { cookie: this.cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      payload: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.headers['set-cookie']) this.cookie = cookieFrom(response);
    return { status: response.statusCode, body: response.body ? safeJson(response.body) : undefined, headers: response.headers };
  }
}
function safeJson(text: string) { try { return JSON.parse(text); } catch { return text; } }

async function setupOwner(app: App, email = 'owner@example.com') {
  const client = new Client(app);
  const response = await client.request('POST', '/api/v1/auth/setup', { setupCode: new SecretBox(SECRET).setupCode(), email, name: 'Owner', password: 'correct horse battery' });
  assert.equal(response.status, 201);
  return client;
}

describe('crypto', () => {
  it('matches the RFC 6238 SHA-1 test vector', () => {
    const secret = Buffer.from('12345678901234567890');
    assert.equal(totpCode(secret, Math.floor(59 / 30), 8), '94287082');
    assert.equal(totpCode(secret, Math.floor(1111111109 / 30), 8), '07081804');
  });
  it('rejects replayed TOTP steps', () => {
    const secret = Buffer.from('12345678901234567890');
    const now = 1_700_000_000_000; const step = Math.floor(now / 30_000);
    assert.equal(verifyTotp(secret, totpCode(secret, step), null, now), step);
    assert.equal(verifyTotp(secret, totpCode(secret, step), step, now), null);
  });
});

describe('first-run setup', () => {
  let app: App;
  before(async () => { app = await newApp(); });
  after(() => app.close());

  it('requires the setup code and only runs once', async () => {
    const anonymous = new Client(app);
    assert.equal((await anonymous.request('GET', '/api/v1/auth/session')).body.setupRequired, true);
    assert.equal((await anonymous.request('GET', '/api/v1/projects')).status, 401);
    assert.equal((await anonymous.request('POST', '/api/v1/auth/setup', { setupCode: 'WRONG', email: 'a@example.com', name: 'A', password: 'long enough pw' })).status, 401);
    const owner = await setupOwner(app);
    assert.match(owner.cookie, /^tracespider_session=/);
    assert.equal((await owner.request('GET', '/api/v1/projects')).status, 200);
    const again = await anonymous.request('POST', '/api/v1/auth/setup', { setupCode: new SecretBox(SECRET).setupCode(), email: 'b@example.com', name: 'B', password: 'long enough pw' });
    assert.equal(again.status, 409);
  });

  it('blocks cross-site cookie writes', async () => {
    const owner = new Client(app);
    await owner.request('POST', '/api/v1/auth/login', { email: 'owner@example.com', password: 'correct horse battery' });
    assert.equal((await owner.request('POST', '/api/v1/projects', { name: 'x' }, { origin: 'https://evil.example' })).body.code, 'csrf');
    const response = await app.inject({ method: 'POST', url: '/api/v1/projects', headers: { host: HOST, cookie: owner.cookie, 'content-type': 'application/json' }, payload: '{"name":"x"}' });
    assert.equal(response.statusCode, 403);
    assert.equal((await owner.request('POST', '/api/v1/projects', { name: 'ok' })).status, 201);
  });

  it('sets security headers', async () => {
    const response = await new Client(app).request('GET', '/api/v1/auth/session');
    assert.match(String(response.headers['content-security-policy']), /frame-ancestors 'none'/);
    assert.equal(response.headers['cache-control'], 'no-store');
  });
});

describe('password login', () => {
  let app: App;
  before(async () => { app = await newApp(); await setupOwner(app); });
  after(() => app.close());

  it('rejects wrong passwords and rate limits per account and IP', async () => {
    const client = new Client(app);
    for (let i = 0; i < 10; i++) assert.equal((await client.request('POST', '/api/v1/auth/login', { email: 'owner@example.com', password: 'wrong password' })).status, 401);
    assert.equal((await client.request('POST', '/api/v1/auth/login', { email: 'owner@example.com', password: 'correct horse battery' })).status, 429);
  });

  it('uses the same error for unknown accounts', async () => {
    const response = await new Client(app).request('POST', '/api/v1/auth/login', { email: 'nobody@example.com', password: 'whatever pw' });
    assert.equal(response.status, 401);
    assert.equal(response.body.error, 'Invalid email or password');
  });
});

describe('two-factor authentication', () => {
  let app: App;
  let owner: Client;
  let secret: Buffer;
  let recoveryCodes: string[];
  before(async () => { app = await newApp(); owner = await setupOwner(app); });
  after(() => app.close());

  it('enables TOTP and returns recovery codes', async () => {
    const setup = await owner.request('POST', '/api/v1/auth/2fa/setup', {});
    assert.equal(setup.status, 200);
    assert.match(setup.body.qrSvg, /^<svg/);
    secret = base32Decode(setup.body.secret);
    assert.equal((await owner.request('POST', '/api/v1/auth/2fa/enable', { code: '000000' })).status, 400);
    const enabled = await owner.request('POST', '/api/v1/auth/2fa/enable', { code: totpCode(secret, Math.floor(Date.now() / 30_000)) });
    assert.equal(enabled.status, 200);
    recoveryCodes = enabled.body.recoveryCodes;
    assert.equal(recoveryCodes.length, 10);
  });

  it('requires the second factor after the password', async () => {
    const client = new Client(app);
    const login = await client.request('POST', '/api/v1/auth/login', { email: 'owner@example.com', password: 'correct horse battery' });
    assert.equal(login.body.mfaRequired, true);
    assert.equal((await client.request('GET', '/api/v1/projects')).body.code, 'mfa_required');
    const code = totpCode(secret, Math.floor(Date.now() / 30_000) + 1);
    assert.equal((await client.request('POST', '/api/v1/auth/mfa', { code })).status, 200);
    assert.equal((await client.request('GET', '/api/v1/projects')).status, 200);

    const replay = new Client(app);
    await replay.request('POST', '/api/v1/auth/login', { email: 'owner@example.com', password: 'correct horse battery' });
    assert.equal((await replay.request('POST', '/api/v1/auth/mfa', { code })).status, 401);
  });

  it('accepts each recovery code once', async () => {
    for (const expected of [200, 401]) {
      const client = new Client(app);
      await client.request('POST', '/api/v1/auth/login', { email: 'owner@example.com', password: 'correct horse battery' });
      assert.equal((await client.request('POST', '/api/v1/auth/mfa', { code: recoveryCodes[0].toUpperCase() })).status, expected);
    }
  });

  it('lets owners require 2FA and forces setup for new members', async () => {
    assert.equal((await owner.request('PATCH', '/api/v1/instance/settings', { require2fa: true })).status, 200);
    const invite = await owner.request('POST', '/api/v1/invites', { email: 'new@example.com', role: 'member' });
    const token = new URL(invite.body.url).hash.replace('#token=', '');
    const member = new Client(app);
    const accepted = await member.request('POST', '/api/v1/auth/invite/accept', { token, name: 'New', password: 'member password' });
    assert.equal(accepted.status, 201);
    assert.equal(accepted.body.mfaSetupRequired, true);
    assert.equal((await member.request('GET', '/api/v1/projects')).body.code, 'mfa_setup_required');
    assert.equal((await member.request('POST', '/api/v1/auth/2fa/setup', {})).status, 200);
  });
});

describe('roles, invites and API tokens', () => {
  let app: App;
  let owner: Client;
  let member: Client;
  let projectA: string;
  let projectB: string;
  before(async () => {
    app = await newApp({ agentEnabled: true });
    owner = await setupOwner(app);
    projectA = (await owner.request('POST', '/api/v1/projects', { name: 'A' })).body.project.id;
    projectB = (await owner.request('POST', '/api/v1/projects', { name: 'B' })).body.project.id;
    const invite = await owner.request('POST', '/api/v1/invites', { email: 'member@example.com', role: 'member' });
    member = new Client(app);
    await member.request('POST', '/api/v1/auth/invite/accept', { token: new URL(invite.body.url).hash.slice('#token='.length), name: 'Member', password: 'member password' });
  });
  after(() => app.close());

  it('accepts an invite only once', async () => {
    const invite = await owner.request('POST', '/api/v1/invites', { email: 'once@example.com', role: 'viewer' });
    const token = new URL(invite.body.url).hash.slice('#token='.length);
    assert.equal((await new Client(app).request('POST', '/api/v1/auth/invite/accept', { token, name: 'One', password: 'viewer password' })).status, 201);
    assert.equal((await new Client(app).request('POST', '/api/v1/auth/invite/accept', { token, name: 'Two', password: 'viewer password' })).status, 404);
  });

  it('keeps agent configuration and member management away from members', async () => {
    assert.equal((await member.request('GET', '/api/v1/projects')).status, 200);
    assert.equal((await member.request('PATCH', `/api/v1/projects/${projectA}`, { settings: { agent: { command: 'id' } } })).status, 403);
    assert.equal((await member.request('GET', '/api/v1/users')).status, 403);
    assert.equal((await owner.request('PATCH', `/api/v1/projects/${projectA}`, { settings: { autoAgent: false } })).status, 200);
  });

  it('prevents owners from changing their own role', async () => {
    const users = (await owner.request('GET', '/api/v1/users')).body.users as Array<{ id: string; email: string }>;
    const self = users.find((user) => user.email === 'owner@example.com')!;
    assert.equal((await owner.request('PATCH', `/api/v1/users/${self.id}`, { role: 'member' })).status, 400);
  });

  it('scopes tokens by permission and project', async () => {
    assert.equal((await member.request('POST', '/api/v1/tokens', { name: 'x', scopes: ['agent:configure'] })).status, 403);
    const created = await owner.request('POST', '/api/v1/tokens', { name: 'ci', scopes: ['project:read', 'issue:read'], projectIds: [projectA], expiresInDays: 30 });
    assert.equal(created.status, 201);
    const bearer = { authorization: `Bearer ${created.body.token}` };
    const api = new Client(app);
    const projects = await api.request('GET', '/api/v1/projects', undefined, bearer);
    assert.deepEqual(projects.body.projects.map((project: { id: string }) => project.id), [projectA]);
    assert.equal((await api.request('GET', `/api/v1/projects/${projectB}/issues`, undefined, bearer)).status, 403);
    assert.equal((await api.request('GET', `/api/v1/projects/${projectA}/issues`, undefined, bearer)).status, 200);
    assert.equal((await api.request('POST', `/api/v1/projects`, { name: 'C' }, bearer)).status, 403);
    assert.equal((await api.request('POST', '/api/v1/tokens', { name: 'nested', scopes: ['issue:read'] }, bearer)).status, 403);

    const tools = await api.request('POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, bearer);
    assert.deepEqual(tools.body.result.tools.map((tool: { name: string }) => tool.name).sort(), ['get_reproduction_pack', 'list_unresolved_issues']);

    assert.equal((await owner.request('DELETE', `/api/v1/tokens/${created.body.apiToken.id}`)).status, 204);
    assert.equal((await api.request('GET', '/api/v1/projects', undefined, bearer)).status, 401);
  });

  it('signs out disabled users', async () => {
    const users = (await owner.request('GET', '/api/v1/users')).body.users as Array<{ id: string; email: string }>;
    const target = users.find((user) => user.email === 'member@example.com')!;
    assert.equal((await owner.request('PATCH', `/api/v1/users/${target.id}`, { disabled: true })).status, 200);
    assert.equal((await member.request('GET', '/api/v1/projects')).status, 401);
  });

  it('records security-relevant actions in the audit log', async () => {
    const actions = (await owner.request('GET', '/api/v1/audit-logs')).body.entries.map((entry: { action: string }) => entry.action);
    for (const action of ['user.setup', 'user.invited', 'user.joined', 'token.created', 'token.revoked', 'user.updated']) assert.ok(actions.includes(action), action);
  });
});

describe('legacy API token', () => {
  it('still works as a deprecated full-access token and as the setup code', async () => {
    const legacy = 'legacy-token-with-more-than-32-characters';
    const app = await newApp({ apiToken: legacy });
    try {
      const client = new Client(app);
      assert.equal((await client.request('GET', '/api/v1/projects', undefined, { authorization: `Bearer ${legacy}` })).status, 200);
      assert.equal((await client.request('GET', '/api/v1/projects', undefined, { authorization: 'Bearer wrong' })).status, 401);
      const setup = await client.request('POST', '/api/v1/auth/setup', { setupCode: legacy, email: 'o@example.com', name: 'O', password: 'long enough pw' });
      assert.equal(setup.status, 201);
    } finally { await app.close(); }
  });

  it('refuses weak legacy tokens in production', async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try { await assert.rejects(newApp({ apiToken: 'tracespider-dev' }), /too weak/); }
    finally { process.env.NODE_ENV = previous; }
  });
});
