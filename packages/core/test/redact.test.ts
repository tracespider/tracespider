import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isSensitiveKey, redact, sanitizeEvent, sanitizeQueryString, type TraceSpiderEvent } from '../src/index.js';

describe('redaction', () => {
  it('filters credential and payment keys in any naming style', () => {
    for (const key of ['password', 'passwd', 'dbPassword', 'Authorization', 'proxy-authorization', 'Set-Cookie', 'cookies', 'accessToken', 'refresh_token', 'csrftoken', 'x-api-key', 'apiKey', 'APIKey', 'api_key', 'private_key', 'privateKey', 'client_secret', 'creditCardNumber', 'card_number', 'cvv', 'user_ssn', 'userSSN']) {
      assert.equal(isSensitiveKey(key), true, key);
    }
  });

  it('keeps ordinary keys that merely contain a sensitive substring', () => {
    for (const key of ['className', 'businessName', 'tokenizer', 'secretary', 'session_id', 'public_key_id', 'keyboard', 'address']) {
      assert.equal(isSensitiveKey(key), false, key);
    }
  });

  it('redacts nested values, custom keys, and token-shaped strings', () => {
    const value = redact({ ui: { className: 'btn' }, auth: { accessToken: 'abc' }, tenant_secret_id: 'x', note: 'Bearer abc.def', plan: 'pro' }, ['plan']) as Record<string, Record<string, unknown>>;
    assert.deepEqual(value.ui, { className: 'btn' });
    assert.equal(value.auth.accessToken, '[Filtered]');
    assert.equal(value.tenant_secret_id, '[Filtered]');
    assert.equal(value.note, '[Filtered]');
    assert.equal(value.plan, '[Filtered]');
  });

  it('filters sensitive query string parameters without rewriting the rest', () => {
    assert.equal(sanitizeQueryString('page=2&q=red%20shoes&access_token=abc&flag'), 'page=2&q=red%20shoes&access_token=[Filtered]&flag');
    assert.equal(sanitizeQueryString('?api%5Fkey=1&a=b'), '?api%5Fkey=[Filtered]&a=b');
    const event = sanitizeEvent({ request: { query_string: 'page=2&q=shoes' } } as unknown as TraceSpiderEvent);
    assert.equal(event.request?.query_string, 'page=2&q=shoes');
  });
});
