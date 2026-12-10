import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { decodedMappings, originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { insertionOffset } from '../src/debug-id.js';

/**
 * Every mapping of the map before injection must resolve to the same original position at its location after
 * injection: shifted by the snippet length on the insertion line, unchanged everywhere else.
 */
export function assertShifted(before: { code: string; map: string }, after: { map: string }, snippetLength: number): number {
  const offset = insertionOffset(before.code);
  const lines = before.code.slice(0, offset).split('\n');
  const line = lines.length - 1;
  const column = lines.at(-1)!.length;
  const original = new TraceMap(before.map);
  const shifted = new TraceMap(after.map);
  let checked = 0;
  decodedMappings(original).forEach((segments, generatedLine) => {
    for (const segment of segments) {
      if (segment.length < 4) continue;
      const generatedColumn = generatedLine === line && segment[0] >= column ? segment[0] + snippetLength : segment[0];
      const expected = originalPositionFor(original, { line: generatedLine + 1, column: segment[0] });
      assert.deepEqual(originalPositionFor(shifted, { line: generatedLine + 1, column: generatedColumn }), expected, `mapping at ${generatedLine + 1}:${segment[0]}`);
      checked++;
    }
  });
  return checked;
}

export interface Received { method?: string; url?: string; headers: IncomingMessage['headers']; body: string }

/** A local HTTP server that records requests and answers with `respond`. */
export async function uploadServer(respond: (request: Received, count: number) => { status: number; body?: unknown; headers?: Record<string, string> } = () => ({ status: 201 })) {
  const received: Received[] = [];
  const instance = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const item = { method: request.method, url: request.url, headers: request.headers, body: request.headers['content-encoding'] === 'gzip' ? gunzipSync(raw).toString('utf8') : raw.toString('utf8') };
    received.push(item);
    const result = respond(item, received.length);
    response.writeHead(result.status, { 'content-type': 'application/json', ...result.headers });
    response.end(JSON.stringify(result.body ?? { ok: true }));
  });
  await new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(instance.address() as AddressInfo).port}`;
  return { url, received, close: () => new Promise<void>((resolve) => instance.close(() => resolve())) };
}
