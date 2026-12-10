import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { base32Decode, totpCode } from '../src/auth/crypto.js';
import { headerSafe } from '../src/mailer.js';
import { Client, fragmentToken, MemoryMailer, newApp, ORIGIN, setupOwner, type App } from './helpers.js';

describe('email alerts', () => {
  let app: App; let mailer: MemoryMailer; let owner: Client;
  before(async () => { mailer = new MemoryMailer(); app = await newApp({ mailer, publicUrl: ORIGIN }); owner = await setupOwner(app); });
  after(() => app.close());

  it('validates recipients', async () => {
    assert.equal((await owner.request('POST', '/api/v1/projects', { name: 'bad', settings: { emailAlerts: { recipients: ['not-an-email'] } } })).status, 400);
    assert.equal((await owner.request('POST', '/api/v1/projects', { name: 'bad', settings: { emailAlerts: { recipients: ['a@example.com'], triggers: ['sometimes'] } } })).status, 400);
  });

  it('emails configured recipients about new issues as plain text', async () => {
    const created = await owner.request('POST', '/api/v1/projects', { name: 'checkout', settings: { emailAlerts: { recipients: ['Team@Example.com', 'team@example.com'], triggers: ['new'] } } });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.project.settings.emailAlerts.recipients, ['team@example.com']);
    const project = created.body.project;
    const ingest = await app.inject({ method: 'POST', url: `/api/v1/${project.id}/events`, headers: { 'content-type': 'application/json', 'x-tracespider-key': project.public_key }, payload: JSON.stringify({ message: 'Checkout failed\r\nBcc: attacker@example.com <b>html</b>' }) });
    assert.equal(ingest.statusCode, 202);
    const [message] = await mailer.waitFor(1);
    assert.deepEqual(message.to, ['team@example.com']);
    assert.match(message.subject, /New issue: Checkout failed/);
    assert.match(message.text, new RegExp(`${ORIGIN}/projects/${project.id}/issues/`));
    assert.doesNotMatch(headerSafe(message.subject), /[\r\n]/);
  });
});

describe('password reset by email', () => {
  let app: App; let mailer: MemoryMailer; let owner: Client;
  before(async () => { mailer = new MemoryMailer(); app = await newApp({ mailer, publicUrl: ORIGIN }); owner = await setupOwner(app); });
  after(() => app.close());

  it('gives the same answer for unknown accounts', async () => {
    const response = await new Client(app).request('POST', '/api/v1/auth/password-reset', { email: 'nobody@example.com' });
    assert.equal(response.status, 202);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(mailer.messages.length, 0);
  });

  it('resets the password once, signs out sessions, and keeps 2FA', async () => {
    const setup = await owner.request('POST', '/api/v1/auth/2fa/setup', {});
    const secret = base32Decode(setup.body.secret);
    assert.equal((await owner.request('POST', '/api/v1/auth/2fa/enable', { code: totpCode(secret, Math.floor(Date.now() / 30_000)) })).status, 200);

    assert.equal((await new Client(app).request('POST', '/api/v1/auth/password-reset', { email: 'OWNER@example.com' })).status, 202);
    const [message] = await mailer.waitFor(1);
    assert.equal(message.to, 'owner@example.com');
    assert.ok(message.text.includes(`${ORIGIN}/reset-password#token=`));
    const token = fragmentToken(message.text);

    const anonymous = new Client(app);
    assert.equal((await anonymous.request('POST', '/api/v1/auth/password-reset/confirm', { token, password: 'short' })).status, 400);
    assert.equal((await anonymous.request('POST', '/api/v1/auth/password-reset/confirm', { token, password: 'brand new password' })).status, 200);
    assert.equal((await anonymous.request('POST', '/api/v1/auth/password-reset/confirm', { token, password: 'another new password' })).status, 404);
    assert.equal((await owner.request('GET', '/api/v1/projects')).status, 401);

    const login = await new Client(app).request('POST', '/api/v1/auth/login', { email: 'owner@example.com', password: 'brand new password' });
    assert.equal(login.body.mfaRequired, true);
  });

  it('is unavailable without a trusted public URL', async () => {
    const other = await newApp({ mailer: new MemoryMailer() });
    try {
      assert.equal((await new Client(other).request('GET', '/api/v1/auth/session')).body.passwordReset, false);
      assert.equal((await new Client(other).request('POST', '/api/v1/auth/password-reset', { email: 'a@example.com' })).status, 404);
    } finally { await other.close(); }
  });
});

describe('invite emails and SMTP test', () => {
  let app: App; let mailer: MemoryMailer; let owner: Client;
  before(async () => { mailer = new MemoryMailer(); app = await newApp({ mailer, publicUrl: ORIGIN }); owner = await setupOwner(app); });
  after(() => app.close());

  it('emails the invite link and reports delivery failures', async () => {
    const sent = await owner.request('POST', '/api/v1/invites', { email: 'new@example.com', role: 'viewer' });
    assert.equal(sent.body.emailed, true);
    assert.equal(fragmentToken(mailer.messages[0].text), fragmentToken(sent.body.url));
    mailer.fail = true;
    const failed = await owner.request('POST', '/api/v1/invites', { email: 'second@example.com', role: 'viewer' });
    assert.equal(failed.status, 201);
    assert.equal(failed.body.emailed, false);
    assert.match(failed.body.emailError, /SMTP unavailable/);
    mailer.fail = false;
  });

  it('sends a test email to the owner', async () => {
    const response = await owner.request('POST', '/api/v1/instance/email/test', {});
    assert.equal(response.status, 200);
    assert.equal(mailer.messages.at(-1)?.to, 'owner@example.com');
  });
});
