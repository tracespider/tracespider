import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { Client, HOST, newApp, ORIGIN, setupOwner, type App } from './helpers.js';

const b64u = (value: Buffer | Uint8Array) => Buffer.from(value).toString('base64url');

/** A software authenticator that produces "none" attestations and ES256 assertions with user verification. */
class SoftAuthenticator {
  private keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  readonly credentialId = randomBytes(16);
  userHandle = '';
  private counter = 0;

  private authData(flags: number, attested?: Buffer) {
    const counter = Buffer.alloc(4); counter.writeUInt32BE(this.counter);
    return Buffer.concat([createHash('sha256').update(HOST).digest(), Buffer.from([flags]), counter, attested ?? Buffer.alloc(0)]);
  }
  private clientData(type: string, challenge: string, origin = ORIGIN) { return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false })); }

  create(options: { challenge: string; user: { id: string } }) {
    this.userHandle = options.user.id;
    const jwk = this.keys.publicKey.export({ format: 'jwk' });
    const cose = isoCBOR.encode(new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')]]));
    const length = Buffer.alloc(2); length.writeUInt16BE(this.credentialId.length);
    const attested = Buffer.concat([Buffer.alloc(16), length, this.credentialId, Buffer.from(cose)]);
    const attestationObject = isoCBOR.encode(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', this.authData(0x45, attested)]]) as never);
    return {
      id: b64u(this.credentialId), rawId: b64u(this.credentialId), type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: b64u(this.clientData('webauthn.create', options.challenge)), attestationObject: b64u(attestationObject), transports: ['internal'] },
    };
  }

  get(options: { challenge: string }, origin = ORIGIN) {
    this.counter++;
    const authenticatorData = this.authData(0x05);
    const clientDataJSON = this.clientData('webauthn.get', options.challenge, origin);
    const signature = sign('sha256', Buffer.concat([authenticatorData, createHash('sha256').update(clientDataJSON).digest()]), this.keys.privateKey);
    return {
      id: b64u(this.credentialId), rawId: b64u(this.credentialId), type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authenticatorData), signature: b64u(signature), userHandle: this.userHandle },
    };
  }
}

/** Client that also keeps the short-lived WebAuthn challenge cookie between the options and verify calls. */
async function call(app: App, client: Client, method: string, url: string, body: unknown, challengeCookie = '') {
  const response = await app.inject({
    method: method as 'POST', url,
    headers: { host: HOST, origin: ORIGIN, 'content-type': 'application/json', cookie: [client.cookie, challengeCookie].filter(Boolean).join('; ') },
    payload: JSON.stringify(body),
  });
  const cookies = [response.headers['set-cookie'] ?? []].flat().map((item) => String(item).split(';')[0]);
  const session = cookies.find((item) => item.startsWith('tracespider_session='));
  if (session) client.cookie = session;
  return { status: response.statusCode, body: response.json(), challenge: cookies.find((item) => item.startsWith('tracespider_webauthn=') && item.length > 'tracespider_webauthn='.length) ?? '' };
}

describe('passkeys', () => {
  let app: App; let owner: Client; const authenticator = new SoftAuthenticator();
  before(async () => { app = await newApp({ publicUrl: ORIGIN }); owner = await setupOwner(app); });
  after(() => app.close());

  it('registers a passkey after a recent sign-in', async () => {
    const options = await call(app, owner, 'POST', '/api/v1/auth/passkeys/options', {});
    assert.equal(options.status, 200);
    assert.equal(options.body.rp.id, HOST);
    assert.equal(options.body.authenticatorSelection.residentKey, 'required');
    const created = await call(app, owner, 'POST', '/api/v1/auth/passkeys', { response: authenticator.create(options.body), name: 'MacBook' }, options.challenge);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal((await owner.request('GET', '/api/v1/auth/passkeys')).body.passkeys[0].name, 'MacBook');
  });

  it('signs in without a password, and rejects replays and foreign origins', async () => {
    const anonymous = new Client(app);
    const options = await call(app, anonymous, 'POST', '/api/v1/auth/passkey/options', {});
    const assertion = authenticator.get(options.body);
    const login = await call(app, anonymous, 'POST', '/api/v1/auth/passkey/verify', { response: assertion }, options.challenge);
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const session = await anonymous.request('GET', '/api/v1/auth/session');
    assert.equal(session.body.user.email, 'owner@example.com');
    assert.equal(session.body.sessionMethod, 'passkey');

    const replay = await call(app, new Client(app), 'POST', '/api/v1/auth/passkey/verify', { response: assertion }, options.challenge);
    assert.equal(replay.status, 401);

    const phishing = await call(app, new Client(app), 'POST', '/api/v1/auth/passkey/options', {});
    const foreign = await call(app, new Client(app), 'POST', '/api/v1/auth/passkey/verify', { response: authenticator.get(phishing.body, 'https://evil.example') }, phishing.challenge);
    assert.equal(foreign.status, 401);
  });

  it('removes passkeys when an admin resets two-factor authentication', async () => {
    const invite = await owner.request('POST', '/api/v1/invites', { email: 'pk@example.com', role: 'member' });
    const member = new Client(app);
    await member.request('POST', '/api/v1/auth/invite/accept', { token: new URL(invite.body.url).hash.slice('#token='.length), name: 'PK', password: 'member password' });
    const device = new SoftAuthenticator();
    const options = await call(app, member, 'POST', '/api/v1/auth/passkeys/options', {});
    assert.equal((await call(app, member, 'POST', '/api/v1/auth/passkeys', { response: device.create(options.body) }, options.challenge)).status, 201);
    const users = (await owner.request('GET', '/api/v1/users')).body.users as Array<{ id: string; email: string }>;
    await owner.request('PATCH', `/api/v1/users/${users.find((user) => user.email === 'pk@example.com')!.id}`, { resetTwoFactor: true });
    const retry = await call(app, new Client(app), 'POST', '/api/v1/auth/passkey/options', {});
    assert.equal((await call(app, new Client(app), 'POST', '/api/v1/auth/passkey/verify', { response: device.get(retry.body) }, retry.challenge)).status, 401);
  });
});
