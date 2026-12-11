import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { oidcConfigFromEnv, type OidcConfig } from '../src/auth/oidc.js';
import { Client, HOST, newApp, ORIGIN, setupOwner, type App } from './helpers.js';

type Claims = Record<string, unknown>;

/** Minimal OIDC provider: discovery, JWKS, and an authorization-code token endpoint with PKCE. */
class MockIdp {
  server!: Server; issuer = '';
  private keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  private codes = new Map<string, { claims: Claims; nonce: string; challenge: string; redirectUri: string }>();

  async start() {
    this.server = createServer(async (request, response) => {
      const url = new URL(request.url!, this.issuer);
      const send = (status: number, body: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
      if (url.pathname === '/.well-known/openid-configuration') return send(200, {
        issuer: this.issuer, authorization_endpoint: `${this.issuer}/authorize`, token_endpoint: `${this.issuer}/token`, jwks_uri: `${this.issuer}/jwks`,
        response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
      });
      if (url.pathname === '/jwks') return send(200, { keys: [{ ...this.keys.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] });
      if (url.pathname === '/token') {
        let raw = ''; for await (const chunk of request) raw += chunk;
        const form = new URLSearchParams(raw);
        const grant = this.codes.get(form.get('code') ?? '');
        this.codes.delete(form.get('code') ?? '');
        const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
        if (!grant || grant.challenge !== challenge || grant.redirectUri !== form.get('redirect_uri')) return send(400, { error: 'invalid_grant' });
        return send(200, { access_token: 'at', token_type: 'Bearer', expires_in: 300, id_token: this.idToken({ ...grant.claims, nonce: grant.nonce }) });
      }
      send(404, {});
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** Simulates the user approving the login at the provider; returns the callback path. */
  authorize(location: string, claims: Claims): string {
    const url = new URL(location);
    assert.equal(url.origin + url.pathname, `${this.issuer}/authorize`);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    const code = randomBytes(16).toString('hex');
    this.codes.set(code, { claims, nonce: url.searchParams.get('nonce')!, challenge: url.searchParams.get('code_challenge')!, redirectUri: url.searchParams.get('redirect_uri')! });
    const callback = new URL(url.searchParams.get('redirect_uri')!);
    return `${callback.pathname}?code=${code}&state=${encodeURIComponent(url.searchParams.get('state')!)}`;
  }

  private idToken(claims: Claims) {
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const input = `${encode({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${encode({ iss: this.issuer, aud: 'tracespider', iat: now, exp: now + 300, ...claims })}`;
    return `${input}.${sign('sha256', Buffer.from(input), this.keys.privateKey).toString('base64url')}`;
  }
}

function config(idp: MockIdp, overrides: Partial<OidcConfig> = {}): OidcConfig {
  return { issuer: idp.issuer, clientId: 'tracespider', clientSecret: 'secret', displayName: 'Acme SSO', scopes: 'openid email profile', allowedDomains: ['acme.test'], autoCreate: true, defaultRole: 'viewer', allowUnverifiedEmail: false, roleClaim: 'groups', roleMap: new Map([['ts-admins', 'admin']]), ...overrides };
}

const cookies = (response: { headers: Record<string, unknown> }) => [response.headers['set-cookie'] ?? []].flat().map((item) => String(item).split(';')[0]);

/** Runs start → provider → callback and returns the callback redirect and the session cookie. */
async function ssoLogin(app: App, idp: MockIdp, claims: Claims, tamper?: (path: string) => string) {
  const start = await app.inject({ method: 'GET', url: '/api/v1/auth/oidc/start', headers: { host: HOST } });
  if (start.statusCode !== 302 || !String(start.headers.location).startsWith(idp.issuer)) return { location: String(start.headers.location), session: '' };
  const flow = cookies(start).find((item) => item.startsWith('tracespider_oidc='))!;
  let path = idp.authorize(String(start.headers.location), claims);
  if (tamper) path = tamper(path);
  const callback = await app.inject({ method: 'GET', url: path, headers: { host: HOST, cookie: flow } });
  return { location: String(callback.headers.location), session: cookies(callback).find((item) => item.startsWith('tracespider_session=')) ?? '' };
}

describe('OIDC single sign-on', () => {
  let idp: MockIdp; let app: App; let owner: Client;
  before(async () => {
    idp = new MockIdp(); await idp.start();
    app = await newApp({ publicUrl: ORIGIN, oidc: config(idp) });
  });
  after(async () => { await app.close(); idp.server.close(); });

  it('cannot claim an instance before setup', async () => {
    assert.match((await ssoLogin(app, idp, { sub: 'x', email: 'x@acme.test', email_verified: true })).location, /sso_error=setup_required/);
    owner = await setupOwner(app);
    assert.deepEqual((await owner.request('GET', '/api/v1/auth/session')).body.oidc, { enabled: true, name: 'Acme SSO' });
  });

  it('auto-creates users from allowed domains with mapped roles', async () => {
    const result = await ssoLogin(app, idp, { sub: 'alice', email: 'Alice@acme.test', email_verified: true, name: 'Alice', groups: ['ts-admins'] });
    assert.equal(result.location, '/');
    const session = await new Client(app).request('GET', '/api/v1/auth/session', undefined, { cookie: result.session });
    assert.equal(session.body.user.email, 'alice@acme.test');
    assert.equal(session.body.user.role, 'admin');
    assert.equal(session.body.sessionMethod, 'oidc');
    assert.equal(session.body.user.hasPassword, false);
  });

  it('syncs the mapped role on later logins', async () => {
    const result = await ssoLogin(app, idp, { sub: 'alice', email: 'alice@acme.test', email_verified: true, groups: [] });
    const session = await new Client(app).request('GET', '/api/v1/auth/session', undefined, { cookie: result.session });
    assert.equal(session.body.user.role, 'viewer');
  });

  it('rejects other domains, unverified emails, and tampered state', async () => {
    assert.match((await ssoLogin(app, idp, { sub: 'eve', email: 'eve@evil.test', email_verified: true })).location, /domain_not_allowed/);
    assert.match((await ssoLogin(app, idp, { sub: 'eve2', email: 'eve@acme.test', email_verified: false })).location, /email_unverified/);
    const tampered = await ssoLogin(app, idp, { sub: 'bob', email: 'bob@acme.test', email_verified: true }, (path) => path.replace(/state=[^&]+/, 'state=forged'));
    assert.match(tampered.location, /sso_error=failed/);
    assert.equal(tampered.session, '');
    const noCookie = await app.inject({ method: 'GET', url: '/api/v1/auth/oidc/callback?code=x&state=y', headers: { host: HOST } });
    assert.match(String(noCookie.headers.location), /sso_error=expired/);
  });

  it('links an existing password account by verified email and skips local 2FA policy', async () => {
    assert.equal((await owner.request('PATCH', '/api/v1/instance/settings', { require2fa: false })).status, 200);
    const result = await ssoLogin(app, idp, { sub: 'owner-sub', email: 'owner@example.com', email_verified: true });
    assert.equal(result.location, '/');
    const session = await new Client(app).request('GET', '/api/v1/auth/session', undefined, { cookie: result.session });
    assert.equal(session.body.user.role, 'owner');
  });

  it('blocks disabled accounts', async () => {
    const users = (await owner.request('GET', '/api/v1/users')).body.users as Array<{ id: string; email: string }>;
    const alice = users.find((user) => user.email === 'alice@acme.test')!;
    await owner.request('PATCH', `/api/v1/users/${alice.id}`, { disabled: true });
    assert.match((await ssoLogin(app, idp, { sub: 'alice', email: 'alice@acme.test', email_verified: true })).location, /sso_error=disabled/);
  });
});

describe('OIDC without auto-create', () => {
  let idp: MockIdp; let app: App; let owner: Client;
  before(async () => {
    idp = new MockIdp(); await idp.start();
    app = await newApp({ publicUrl: ORIGIN, oidc: config(idp, { autoCreate: false, allowedDomains: [], roleMap: new Map(), roleClaim: undefined }), passwordLogin: false });
    owner = await setupOwner(app);
  });
  after(async () => { await app.close(); idp.server.close(); });

  it('requires an invite and honours password-login disabled', async () => {
    assert.match((await ssoLogin(app, idp, { sub: 'carol', email: 'carol@example.org', email_verified: true })).location, /no_account/);
    await owner.request('POST', '/api/v1/invites', { email: 'carol@example.org', role: 'member' });
    const result = await ssoLogin(app, idp, { sub: 'carol', email: 'carol@example.org', email_verified: true });
    const session = await new Client(app).request('GET', '/api/v1/auth/session', undefined, { cookie: result.session });
    assert.equal(session.body.user.role, 'member');
    assert.equal(session.body.passwordLogin, false);
    assert.equal((await new Client(app).request('POST', '/api/v1/auth/login', { email: 'owner@example.com', password: 'correct horse battery' })).body.code, 'password_disabled');
  });

  it('refuses to start without a public URL', async () => {
    await assert.rejects(newApp({ oidc: config(idp) }), /TRACESPIDER_PUBLIC_URL is required/);
  });
});

describe('OIDC team sync', () => {
  let idp: MockIdp; let app: App; let owner: Client;
  const teams: Record<string, string> = {};
  const memberships = async (email: string) => {
    const list = (await owner.request('GET', '/api/v1/teams')).body.teams as Array<{ slug: string; members: Array<{ email: string }> }>;
    return list.filter((team) => team.members.some((member) => member.email === email)).map((team) => team.slug).sort();
  };
  before(async () => {
    idp = new MockIdp(); await idp.start();
    app = await newApp({ publicUrl: ORIGIN, oidc: config(idp, { roleMap: new Map(), teamMap: new Map([['eng', ['checkout', 'web']], ['ops', ['oncall']]]) }) });
    owner = await setupOwner(app);
    for (const name of ['checkout', 'web', 'oncall', 'manual']) teams[name] = (await owner.request('POST', '/api/v1/teams', { name })).body.team.id;
  });
  after(async () => { await app.close(); idp.server.close(); });

  it('follows the groups claim for mapped teams only', async () => {
    const dana = { sub: 'dana', email: 'dana@acme.test', email_verified: true };
    await ssoLogin(app, idp, { ...dana, groups: ['eng'] });
    assert.deepEqual(await memberships('dana@acme.test'), ['checkout', 'web']);
    const users = (await owner.request('GET', '/api/v1/users')).body.users as Array<{ id: string; email: string }>;
    await owner.request('PUT', `/api/v1/teams/${teams.manual}/members/${users.find((user) => user.email === 'dana@acme.test')!.id}`);
    await ssoLogin(app, idp, { ...dana, groups: ['ops', 'unrelated'] });
    // Leaving a group removes the mapped teams; teams outside the map keep their members.
    assert.deepEqual(await memberships('dana@acme.test'), ['manual', 'oncall']);
    // A provider that doesn't send the claim leaves memberships alone.
    await ssoLogin(app, idp, dana);
    assert.deepEqual(await memberships('dana@acme.test'), ['manual', 'oncall']);
    const audit = (await owner.request('GET', '/api/v1/audit-logs')).body.entries as Array<{ action: string; metadata: Record<string, unknown> }>;
    assert.deepEqual(audit.filter((entry) => entry.action === 'team.synced').map((entry) => entry.metadata), [
      { added: ['oncall'], removed: ['checkout', 'web'], via: 'oidc' },
      { added: ['checkout', 'web'], removed: [], via: 'oidc' },
    ]);
  });

  it('validates TRACESPIDER_OIDC_TEAM_MAP', () => {
    const env = { TRACESPIDER_OIDC_ISSUER: 'https://idp.example', TRACESPIDER_OIDC_CLIENT_ID: 'ts' };
    assert.deepEqual([...oidcConfigFromEnv({ ...env, TRACESPIDER_OIDC_ROLE_CLAIM: 'groups', TRACESPIDER_OIDC_TEAM_MAP: 'eng=Checkout,eng=web,ops=oncall' })!.teamMap!], [['eng', ['checkout', 'web']], ['ops', ['oncall']]]);
    assert.throws(() => oidcConfigFromEnv({ ...env, TRACESPIDER_OIDC_TEAM_MAP: 'eng=checkout' }), /TRACESPIDER_OIDC_ROLE_CLAIM is required/);
    assert.throws(() => oidcConfigFromEnv({ ...env, TRACESPIDER_OIDC_ROLE_CLAIM: 'groups', TRACESPIDER_OIDC_TEAM_MAP: 'eng=bad slug' }), /must look like group=team-slug/);
  });
});
