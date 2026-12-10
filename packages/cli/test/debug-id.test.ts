import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { parseStack } from '@tracespider/core';
import { transform } from 'esbuild';
import { debugIdFromContent, debugIdSnippet, injectDebugId, insertionOffset, readDebugId, shiftMappings } from '../src/debug-id.js';
import { assertShifted } from './helpers.js';

const SOURCE = `export function total(items) {
  let sum = 0;
  for (const item of items) {
    if (item.price < 0) throw new Error('negative price for ' + item.name);
    sum += item.price * item.quantity;
  }
  return sum;
}
total(globalThis.cart ?? []);
`;

async function minified(banner = '') {
  const result = await transform(SOURCE, { minify: true, sourcemap: 'external', sourcefile: 'src/cart.js', format: 'iife', banner });
  return { code: result.code, map: result.map };
}

test('debug IDs are stable UUIDs derived from the content', () => {
  const id = debugIdFromContent('console.log(1)');
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(debugIdFromContent('console.log(1)'), id);
  assert.notEqual(debugIdFromContent('console.log(2)'), id);
});

test('injection keeps every mapping of a minified one-line file exact', async () => {
  const before = await minified();
  const after = injectDebugId(before.code, before.map);
  assert.equal(after.injected, true);
  assert.ok(after.code.startsWith(debugIdSnippet(after.debugId)), 'the snippet runs before the bundle');
  assert.equal(readDebugId(after.code), after.debugId);
  const map = JSON.parse(after.map!);
  assert.equal(map.debug_id, after.debugId);
  assert.equal(map.debugId, after.debugId);
  assert.ok(assertShifted(before, { map: after.map! }, debugIdSnippet(after.debugId).length) > 10);

  const thrown = after.code.indexOf('throw');
  const position = originalPositionFor(new TraceMap(after.map!), { line: 1, column: thrown });
  assert.equal(position.source, 'src/cart.js');
  assert.equal(position.line, 4);
});

test('the snippet goes after a hashbang and directives, which must stay first', async () => {
  const before = await minified('#!/usr/bin/env node\n/*! license */\n"use strict";');
  assert.ok(before.code.startsWith('#!/usr/bin/env node\n/*! license */\n"use strict";'));
  const after = injectDebugId(before.code, before.map);
  assert.ok(after.code.startsWith(`#!/usr/bin/env node\n/*! license */\n"use strict";${debugIdSnippet(after.debugId)}`));
  assert.ok(assertShifted(before, { map: after.map! }, debugIdSnippet(after.debugId).length) > 10);

  assert.equal(insertionOffset("'use strict'\nfoo()"), "'use strict'".length);
  assert.equal(insertionOffset('"use strict" + x'), 0, 'an expression is not a directive');
  assert.equal(insertionOffset('#!node'), '#!node'.length);
});

test('injection is idempotent and keeps sourceMappingURL last', async () => {
  const before = await minified();
  const code = `${before.code}//# sourceMappingURL=cart.js.map\n`;
  const first = injectDebugId(code, before.map);
  assert.match(first.code, /\n\/\/# debugId=[0-9a-f-]{36}\n\/\/# sourceMappingURL=cart\.js\.map\n$/);
  const second = injectDebugId(first.code, first.map);
  assert.equal(second.injected, false);
  assert.equal(second.code, first.code);
  assert.equal(second.debugId, first.debugId);
  assert.equal(second.map, first.map);

  // A map without the ID gets it from the script.
  const repaired = injectDebugId(first.code, before.map);
  assert.equal(JSON.parse(repaired.map!).debug_id, first.debugId);
});

test('debug IDs are only read from trailing comments', () => {
  const id = '0f6c2c64-4b2a-4f5e-9d6f-2a1b3c4d5e6f';
  assert.equal(readDebugId(`code()\n//# debugId=${id}\n//# sourceMappingURL=a.js.map\n\n`), id);
  assert.equal(readDebugId(`const text = "\\n//# debugId=${id}";\nrun(text)\n`), undefined);
  assert.equal(readDebugId(`//# debugId=${id}\ncode()\n`), undefined);
  assert.equal(readDebugId('code()\n//# debugId=not-a-uuid\n'), undefined);
});

test('index maps get the snippet at the end so no mapping moves', () => {
  const map = JSON.stringify({ version: 3, sections: [{ offset: { line: 0, column: 0 }, map: { version: 3, sources: ['a.js'], names: [], mappings: 'AAAA' } }] });
  const result = injectDebugId('run();\n', map);
  assert.ok(result.code.startsWith('run();\n;!function'));
  assert.ok(result.code.endsWith(`//# debugId=${result.debugId}\n`));
  assert.equal(JSON.parse(result.map!).debug_id, result.debugId);
});

test('shifting changes only the first segment at or after the column', () => {
  // Columns 0 and 5; the second segment moves its source column back by one.
  assert.equal(shiftMappings('AAAA,KAAD', 0, 3, 3), 'AAAA,QAAD');
  assert.equal(shiftMappings('AAAA,KAAD;AACA', 0, 0, 3), 'GAAA,KAAD;AACA');
  assert.equal(shiftMappings('AAAA,UAAC', 0, 5, 40), 'AAAA,kDAAC');
  assert.equal(shiftMappings('kDAAC', 0, 0, 1), 'mDAAC');
  assert.equal(shiftMappings('UAAA;;AACA', 1, 0, 3), 'UAAA;;AACA', 'a line without mappings is unchanged');
  assert.equal(shiftMappings('AAAA', 0, 9, 3), 'AAAA', 'nothing after the column');
});

test('the snippet registers the ID under a stack the browser SDK can match to the file', async () => {
  const before = await minified();
  const after = injectDebugId(before.code, before.map);
  const context = vm.createContext({ Error });
  vm.runInContext(after.code, context, { filename: 'https://example.com/assets/cart.js' });
  const registry = (context as { _tracespiderDebugIds?: Record<string, string> })._tracespiderDebugIds;
  assert.ok(registry);
  const [[stack, debugId]] = Object.entries(registry);
  assert.equal(debugId, after.debugId);
  assert.equal(parseStack(stack).findLast((frame) => frame.abs_path)?.abs_path, 'https://example.com/assets/cart.js');
});
