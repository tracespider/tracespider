import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { createStore, type Store } from '../src/storage.js';
import { setupOwner, SECRET } from './helpers.js';

const rawSettings = async (store: Store) => (await store.db.query<{ settings_json: string }>('SELECT settings_json FROM projects'))[0].settings_json;

describe('alert webhook secret encryption', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tracespider-webhook-'));
  const databaseUrl = join(dir, 'ts.db');
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('encrypts plaintext secrets from older versions on startup and still signs webhooks', async () => {
    const legacy = createStore(databaseUrl);
    await legacy.init();
    const received: Array<{ body: string; timestamp: string; signature: string }> = [];
    const receiver = createServer(async (request, response) => {
      let body = ''; for await (const chunk of request) body += chunk;
      received.push({ body, timestamp: String(request.headers['x-tracespider-timestamp']), signature: String(request.headers['x-tracespider-signature']) });
      response.end('ok');
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
    const project = await legacy.createProject('legacy', { alertWebhook: { url, secret: 'whsec-plaintext-value' } });
    assert.match(await rawSettings(legacy), /whsec-plaintext-value/);
    await legacy.close();

    const app = await buildApp({ databaseUrl, secretKey: SECRET, logger: false, mailer: null });
    try {
      const raw = await rawSettings(app.store);
      assert.doesNotMatch(raw, /whsec-plaintext-value/);
      assert.match(raw, /"secretEncrypted":"v1\./);

      const ingest = await app.inject({ method: 'POST', url: `/api/v1/${project.id}/events`, headers: { 'content-type': 'application/json', 'x-tracespider-key': project.public_key }, payload: JSON.stringify({ message: 'boom' }) });
      assert.equal(ingest.statusCode, 202);
      for (let i = 0; i < 100 && !received.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      const [hook] = received;
      assert.equal(hook.signature, `sha256=${createHmac('sha256', 'whsec-plaintext-value').update(`${hook.timestamp}.${hook.body}`).digest('hex')}`);

      const owner = await setupOwner(app as never);
      const listed = await owner.request('GET', '/api/v1/projects');
      assert.equal(listed.body.projects[0].settings.alertWebhook.secret, undefined);
      assert.equal(listed.body.projects[0].settings.alertWebhook.secretEncrypted, undefined);
    } finally { await app.close(); }

    const wrongKey = await buildApp({ databaseUrl, secretKey: 'a-different-secret-key-of-32-characters!!', logger: false, mailer: null });
    try {
      const before = received.length;
      await wrongKey.inject({ method: 'POST', url: `/api/v1/${project.id}/events`, headers: { 'content-type': 'application/json', 'x-tracespider-key': project.public_key }, payload: JSON.stringify({ message: 'another distinct failure' }) });
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(received.length, before, 'must not send an unsigned webhook');
    } finally { await wrongKey.close(); receiver.close(); }
  });
});
