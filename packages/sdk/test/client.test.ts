import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import type { TraceSpiderEvent } from '@tracespider/core';
import { TransportError, type Transport } from '../src/client.js';
import { NodeClient } from '../src/node.js';

const dsn = 'http://publickey@localhost:1/api/v1/project';
const tick = () => new Promise((resolve) => setImmediate(resolve));

function recorder(): Transport & { events: TraceSpiderEvent[]; calls: number } {
  return { events: [], calls: 0, async send(events) { this.calls++; this.events.push(...events); } };
}

describe('SDK delivery', () => {
  it('flush() waits for events that are still in an async beforeSend', async () => {
    const transport = recorder();
    const client = new NodeClient({ dsn, autoInstrument: false, transport, beforeSend: async (event) => { await new Promise((resolve) => setTimeout(resolve, 20)); return event; } });
    client.captureException(new Error('fatal before exit'));
    await client.flush();
    assert.equal(transport.events.length, 1);
  });

  it('does not send while the server asked to back off with Retry-After', async () => {
    let calls = 0;
    const client = new NodeClient({ dsn, autoInstrument: false, transport: { async send() { calls++; throw new TransportError('rate limited', 429, 60_000); } } });
    for (let index = 0; index < 100; index++) { client.captureException(new Error(`loop ${index}`)); await tick(); }
    await client.flush();
    assert.equal(calls, 1);
  });

  it('drops identical errors beyond maxDuplicatesPerMinute', async () => {
    const transport = recorder();
    const client = new NodeClient({ dsn, autoInstrument: false, transport, maxDuplicatesPerMinute: 3 });
    const error = new Error('render loop');
    for (let index = 0; index < 10; index++) client.captureException(error);
    client.captureException(new Error('a different error'));
    await client.flush();
    assert.deepEqual(transport.events.map((event) => event.exception?.values.at(-1)?.value), ['render loop', 'render loop', 'render loop', 'a different error']);
  });

  it('captures up to 50 stack frames in Node.js', () => {
    new NodeClient({ dsn, autoInstrument: false, transport: recorder() });
    const deep = (depth: number): never => { if (depth === 0) throw new Error('deep'); return deep(depth - 1); };
    try { deep(30); } catch (error) { assert.ok((error as Error).stack!.split('\n').length > 30); }
  });
});

describe('Node.js trace context', () => {
  const received: IncomingHttpHeaders[] = [];
  const server = createServer((request, response) => { received.push(request.headers); response.end('ok'); });
  after(() => server.close());

  it('links an error to its request and outgoing calls, but not unrelated background errors', async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const transport = recorder();
    const client = new NodeClient({ dsn, transport, captureUncaughtException: false, captureUnhandledRejection: false });

    await fetch(url);
    client.captureException(new Error('background one'));
    client.captureException(new Error('background two'));

    const incoming = { method: 'GET', url: '/orders/1', headers: { host: 'api.test', traceparent: `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01` } };
    await new Promise<void>((resolve, reject) => {
      client.requestHandler()(incoming, { on() {} }, () => {
        fetch(url).then(() => { client.captureException(new Error('in request')); resolve(); }, reject);
      });
    });
    await client.flush();

    const [first, second, inRequest] = transport.events;
    assert.notEqual(first.trace_id, second.trace_id);
    assert.equal(inRequest.trace_id, '1'.repeat(32));
    assert.match(String(received.at(-1)?.traceparent), new RegExp(`^00-${'1'.repeat(32)}-[0-9a-f]{16}-01$`));
    assert.notEqual(String(received[0].traceparent).split('-')[1], first.trace_id);
  });
});
