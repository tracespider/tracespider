import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fingerprintEvent, legacyFingerprintEvent, type StackFrame, type TraceSpiderEvent } from '../src/index.js';

function event(frames: StackFrame[], overrides: Partial<TraceSpiderEvent> = {}): TraceSpiderEvent {
  return {
    event_id: 'a'.repeat(32), timestamp: '2026-12-10T00:00:00.000Z', platform: 'javascript', level: 'error', environment: 'production',
    sdk: { name: 'test', version: '1' }, tags: {}, contexts: {}, breadcrumbs: [],
    exception: { values: [{ type: 'TypeError', value: "Cannot read properties of undefined (reading 'id')", stacktrace: { frames } }] },
    ...overrides,
  };
}
const frame = (filename: string, fn = 'loadOrder', extra: Partial<StackFrame> = {}): StackFrame => ({ filename, abs_path: filename, function: fn, lineno: 1, colno: 10, in_app: true, ...extra });
const same = (a: TraceSpiderEvent, b: TraceSpiderEvent) => assert.equal(fingerprintEvent(a), fingerprintEvent(b));
const different = (a: TraceSpiderEvent, b: TraceSpiderEvent) => assert.notEqual(fingerprintEvent(a), fingerprintEvent(b));

describe('grouping', () => {
  it('ignores build hashes in Vite, webpack, and Next.js file names', () => {
    same(event([frame('https://cdn.example.com/assets/index-BXyGz1aQ.js')]), event([frame('https://cdn.example.com/assets/index-Ck29PqLm.js')]));
    same(event([frame('/assets/index-BjxB7_Y-.js')]), event([frame('/assets/index-D-3k_9xq.js')]));
    same(event([frame('/static/js/main.3f2a1b9c.chunk.js')]), event([frame('/static/js/main.a1b2c3d4.chunk.js')]));
    same(event([frame('/_next/static/chunks/pages/checkout-3f2a1b9c0d1e2f3a.js')]), event([frame('/_next/static/chunks/pages/checkout-0b1c2d3e4f5a6b7c.js')]));
    same(event([frame('/_next/static/aB3dE5fG7hJ9kL1mN3pQ5/app.js')]), event([frame('/_next/static/Zy9Xw8Vu7Ts6Rq5Po4Nm3/app.js')]));
  });

  it('ignores the host the script was served from', () => {
    same(event([frame('https://cdn.example.com/assets/app.js')]), event([frame('https://www.example.com/assets/app.js')]));
  });

  it('keeps ordinary file names apart', () => {
    different(event([frame('/assets/checkout-PageView.js')]), event([frame('/assets/checkout-PageList.js')]));
    different(event([frame('/src/cart.ts')]), event([frame('/src/checkout.ts')]));
  });

  it('does not depend on whether source context is attached', () => {
    same(event([frame('/src/checkout.ts')]), event([frame('/src/checkout.ts', 'loadOrder', { context_line: 'return order.id', pre_context: ['const order = load()'] })]));
  });

  it('separates errors thrown from different functions in the same file', () => {
    different(event([frame('/src/checkout.ts', 'loadOrder')]), event([frame('/src/checkout.ts', 'submitPayment')]));
  });

  it('ignores minified browser function names and browser-specific prefixes', () => {
    same(event([frame('/assets/app.js', 'a')]), event([frame('/assets/app.js', 'Tn')]));
    same(event([frame('/src/form.ts', 'HTMLButtonElement.handleSubmit')]), event([frame('/src/form.ts', 'handleSubmit/<')]));
  });

  it('keeps the previous fingerprint for custom fingerprints and events without a stack', () => {
    const custom = event([frame('/assets/index-BXyGz1aQ.js')], { fingerprint: ['checkout', 'timeout'] });
    assert.equal(fingerprintEvent(custom), legacyFingerprintEvent(custom));
    const message = event([], { exception: undefined, message: 'Payment provider timed out' });
    assert.equal(fingerprintEvent(message), legacyFingerprintEvent(message));
  });

  it('still scopes issues by environment', () => {
    different(event([frame('/src/a.ts')]), event([frame('/src/a.ts')], { environment: 'staging' }));
  });
});
