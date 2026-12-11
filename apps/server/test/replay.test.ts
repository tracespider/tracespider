import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { after, before, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import type { ReplayEvent } from '@tracespider/core';
import { ReplayRecorder } from '@tracespider/sdk/replay';
// @ts-expect-error The dashboard player is plain JavaScript without type declarations.
import { ReplayMirror, safeUrl } from '../public/replay.js';
import { REPLAY_LIMITS, type Store } from '../src/store.js';
import { newApp, ORIGIN, setupOwner, type App, type Client } from './helpers.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Replays `events` into a fresh document, as the dashboard player does. */
function mirror(events: ReplayEvent[]) {
  const window = new Window({ url: 'https://tracespider.test/replay-frame.html' });
  window.document.write('<!doctype html><html><head></head><body></body></html>');
  const player = new ReplayMirror(window.document);
  for (const event of events) player.apply(event);
  return { window, document: window.document, player };
}

describe('session replay', () => {
  const windows: Window[] = [];
  after(async () => { for (const window of windows) await window.happyDOM.close(); });

  it('rebuilds the recorded page after every kind of DOM change', async () => {
    const source = new Window({ url: 'https://shop.example/cart', width: 1024, height: 768 });
    windows.push(source);
    const document = source.document;
    document.write('<!doctype html><html><head><style>.done{opacity:.5}</style></head><body><main id="app"><ul id="list"><li id="a">Apples</li><li id="c">Cherries</li></ul><p id="total">Total: <b>3</b></p><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"></circle></svg></main></body></html>');
    const events: ReplayEvent[] = [];
    const recorder = new ReplayRecorder({ maskAllText: false, maskAllInputs: false, mask: '', unmask: '', block: '' }, (event) => events.push(event), document as unknown as Document);
    recorder.start();
    const list = document.getElementById('list')!;
    // One batch: insert before a sibling that is itself new, append, and edit text.
    const b = document.createElement('li'); b.id = 'b'; b.textContent = 'Bananas';
    const b2 = document.createElement('li'); b2.textContent = 'Blueberries';
    list.insertBefore(b2, document.getElementById('c'));
    list.insertBefore(b, b2);
    list.append(Object.assign(document.createElement('li'), { textContent: 'Dates' }));
    document.getElementById('total')!.querySelector('b')!.firstChild!.nodeValue = '5';
    await tick();
    // Next batch: move a node, change and remove attributes, remove a node, and replace a subtree.
    list.append(document.getElementById('a')!);
    document.getElementById('a')!.className = 'done';
    document.querySelector('svg')!.setAttribute('viewBox', '0 0 20 20');
    document.getElementById('c')!.remove();
    document.getElementById('total')!.innerHTML = 'Total: <b>4</b> <i>items</i>';
    await tick();
    // A node added and removed in the same batch never reaches the player.
    const flash = document.createElement('div'); document.body.append(flash); flash.remove();
    const nested = document.createElement('section');
    nested.innerHTML = '<h2>Recommended</h2><ol><li>Figs</li></ol>';
    document.getElementById('app')!.prepend(nested);
    nested.querySelector('ol')!.append(Object.assign(document.createElement('li'), { textContent: 'Grapes' }));
    recorder.flush();
    recorder.stop();

    const { document: copy, window } = mirror(events);
    windows.push(window);
    assert.equal(copy.body.innerHTML, document.body.innerHTML);
    assert.equal(copy.querySelector('base')?.getAttribute('href'), 'https://shop.example/cart', 'relative URLs resolve against the recorded page');
    assert.equal(copy.querySelector('circle')?.namespaceURI, 'http://www.w3.org/2000/svg');

    // Seeking replays from the snapshot, so the first snapshot alone shows the page as it was.
    const start = mirror(events.slice(0, 1));
    windows.push(start.window);
    assert.match(start.document.body.innerHTML, /<li id="c">Cherries<\/li>/);
  });

  it('never rebuilds script, event handlers, frames, or unsafe URLs from a recording', () => {
    const node = (id: number, t: string, a?: Record<string, string>, c?: unknown[]) => ({ id, t, ...(a ? { a } : {}), ...(c ? { c } : {}) });
    const events = [{
      t: 1, k: 'full', url: 'https://shop.example/', w: 800, h: 600, x: 0, y: 0,
      node: { id: 1, d: 1, c: [node(2, 'html', {}, [node(3, 'head', {}, [node(4, 'meta', { 'http-equiv': 'refresh', content: '0;url=https://evil.example' }), node(5, 'link', { rel: 'stylesheet', href: 'javascript:alert(1)' })]), node(6, 'body', {}, [
        node(7, 'script', {}, [{ id: 8, x: 'alert(1)' }]),
        node(9, 'img', { src: 'data:text/html,<script>alert(1)</script>', onerror: 'alert(1)', alt: 'x' }),
        node(10, 'a', { href: ' java\tscript:alert(1)', target: '_top' }, [{ id: 11, x: 'link' }]),
        node(12, 'iframe', { srcdoc: '<script>alert(1)</script>' }),
        node(13, 'img', { src: 'data:image/png;base64,AAAA', srcset: 'a.png 1x, javascript:alert(1) 2x' }),
        { id: 14, t: 'a', s: 1, a: { 'xlink:href': 'javascript:alert(1)' } },
        node(15, 'form', { action: 'javascript:alert(1)' }, [node(16, 'button', { formaction: 'https://shop.example/pay', onclick: 'x()' })]),
      ])])] },
    }, { t: 2, k: 'mut', attr: [{ id: 13, a: { onload: 'alert(1)', src: 'javascript:alert(1)', class: 'ok' } }], add: [{ p: 6, n: null, node: node(17, 'object', { data: 'evil.swf' }) }] }] as ReplayEvent[];
    const { document, window } = mirror(events);
    windows.push(window);
    const html = document.documentElement.outerHTML;
    assert.doesNotMatch(html, /alert|evil|onerror|onclick|onload|srcdoc|_top|<script|<iframe|<object|<meta|<link/i);
    const images = document.querySelectorAll('img');
    assert.equal(images[0].hasAttribute('src'), false);
    assert.equal(images[1].getAttribute('src'), 'data:image/png;base64,AAAA', 'image data URLs are kept');
    assert.equal(images[1].hasAttribute('srcset'), false);
    assert.equal(images[1].getAttribute('class'), 'ok');
    assert.equal(document.querySelector('button')?.getAttribute('formaction'), 'https://shop.example/pay');
    assert.equal(safeUrl('/relative/path'), true);
    assert.equal(safeUrl('JAVASCRIPT:alert(1)'), false);
    assert.equal(safeUrl('data:image/svg+xml;base64,AAAA'), true);
  });
});

describe('replay API', () => {
  let app: App;
  let owner: Client;
  let store: Store;
  let project: { id: string; public_key: string };
  const replayId = 'a'.repeat(32);
  const upload = (segment: number, events: unknown, headers: Record<string, string> = {}, id = replayId) => app.inject({
    method: 'POST', url: `/api/v1/${project.id}/replays/${id}/segments/${segment}`,
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-tracespider-key': project.public_key, origin: 'https://shop.example', ...headers },
    payload: gzipSync(JSON.stringify(events)),
  });
  const start = Date.parse('2026-12-01T10:00:00.000Z');
  const page: ReplayEvent[] = [
    { t: start, k: 'full', url: 'https://shop.example/cart?token=abc', w: 1280, h: 720, x: 0, y: 0, node: { id: 1, d: 1, c: [{ id: 2, t: 'html', c: [{ id: 3, t: 'body', c: [{ id: 4, t: 'button', a: { id: 'pay' }, c: [{ id: 5, x: '***' }] }] }] }] } },
    { t: start + 1000, k: 'click', id: 4, x: 10, y: 10, l: 'button#pay' },
    { t: start + 1500, k: 'input', id: 4, l: 'input[name="email"]', v: '****' },
    { t: start + 2000, k: 'error', event_id: 'b'.repeat(32), m: 'TypeError: total is undefined' },
  ];

  before(async () => {
    app = await newApp();
    store = app.store as Store;
    owner = await setupOwner(app);
    project = (await owner.request('POST', '/api/v1/projects', { name: 'Shop' })).body.project;
  });
  after(async () => { await app.close(); });

  it('stores segments in any order, ignores repeats, and returns the whole recording', async () => {
    const later: ReplayEvent[] = [{ t: start + 3000, k: 'nav', url: 'https://shop.example/help?token=xyz' }];
    assert.equal((await upload(1, { events: later })).statusCode, 200);
    const first = await upload(0, { events: page });
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(first.json(), { stored: true });
    assert.deepEqual((await upload(0, { events: page })).json(), { stored: false }, 'a retried segment is stored once');

    const response = await owner.request('GET', `/api/v1/projects/${project.id}/replays/${replayId}`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.replay, {
      id: replayId, started_at: '2026-12-01T10:00:00.000Z', ended_at: '2026-12-01T10:00:03.000Z', url: 'https://shop.example/cart?token=%5BFiltered%5D', segments: 2, bytes: response.body.replay.bytes,
    });
    assert.deepEqual(response.body.events.map((event: ReplayEvent) => event.k), ['full', 'click', 'input', 'error', 'nav']);
    assert.equal(response.body.events.at(-1).url, 'https://shop.example/help?token=%5BFiltered%5D', 'the server filters sensitive URL parameters too');
    assert.equal((await owner.request('GET', `/api/v1/projects/${project.id}/replays/${'f'.repeat(32)}`)).status, 404);
    assert.equal((await app.inject({ method: 'GET', url: `/api/v1/projects/${project.id}/replays/${replayId}` })).statusCode, 401, 'reading replays requires sign-in');
  });

  it('rejects bad uploads and enforces the size limit', async () => {
    assert.equal((await upload(0, { events: page }, { 'x-tracespider-key': 'wrong' })).statusCode, 401);
    assert.equal((await upload(0, { events: page }, {}, 'not-a-replay')).statusCode, 400);
    assert.equal((await upload(REPLAY_LIMITS.segments, { events: page })).statusCode, 400);
    assert.equal((await upload(2, { events: [{ t: 'soon', k: 'full' }] })).statusCode, 400);
    assert.equal((await upload(2, { events: [{ t: 1, k: 'unknown' }] })).statusCode, 400);
    assert.equal((await upload(2, { events: [{ t: 1, k: 'nav', url: 42 }] })).statusCode, 400);
    assert.equal((await upload(2, {})).statusCode, 400);
    const limit = REPLAY_LIMITS.bytes;
    REPLAY_LIMITS.bytes = 100;
    try {
      const full = await upload(0, { events: page }, {}, 'c'.repeat(32));
      assert.equal(full.statusCode, 413);
    } finally { REPLAY_LIMITS.bytes = limit; }
    const preflight = await app.inject({ method: 'OPTIONS', url: `/api/v1/${project.id}/replays/${replayId}/segments/0`, headers: { origin: 'https://shop.example', 'access-control-request-method': 'POST' } });
    assert.equal(preflight.statusCode, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], 'https://shop.example');
  });

  it('adds the recorded actions to the AI reproduction log', async () => {
    const ingest = await app.inject({
      method: 'POST', url: `/api/v1/${project.id}/events`, headers: { 'content-type': 'application/json', 'x-tracespider-key': project.public_key },
      payload: JSON.stringify({ event_id: 'b'.repeat(32), timestamp: new Date(start + 2000).toISOString(), platform: 'javascript', level: 'error', exception: { values: [{ type: 'TypeError', value: 'total is undefined' }] }, contexts: { replay: { replay_id: replayId } } }),
    });
    assert.equal(ingest.statusCode, 202, ingest.body);
    const [issue] = await store.listIssues(project.id, { status: 'all', limit: 1 });
    const log = await owner.request('GET', `/api/v1/projects/${project.id}/issues/${issue.id}/events/${'b'.repeat(32)}/ai`);
    assert.equal(log.status, 200);
    assert.match(log.body, /## Session replay\n- replay_id: a{32}/);
    assert.match(log.body, /- -00:02\.0 Page https:\/\/shop\.example\/cart\?token=%5BFiltered%5D \(viewport 1280×720\)/);
    assert.match(log.body, /- -00:01\.0 Clicked button#pay/);
    assert.match(log.body, /- -00:00\.5 Typed into input\[name="email"\]: 4 characters, masked/);
    assert.match(log.body, /- \+00:01\.0 Navigated to https:\/\/shop\.example\/help/);
  });

  it('serves the player frame with a policy that forbids script', async () => {
    const frame = await app.inject({ method: 'GET', url: '/replay-frame.html' });
    assert.equal(frame.statusCode, 200);
    assert.match(String(frame.headers['content-security-policy']), /script-src 'none'/);
    assert.match(String(frame.headers['content-security-policy']), /frame-ancestors 'self'/);
    assert.equal(frame.headers['x-frame-options'], 'SAMEORIGIN');
    const dashboard = await app.inject({ method: 'GET', url: '/', headers: { origin: ORIGIN } });
    assert.match(String(dashboard.headers['content-security-policy']), /frame-ancestors 'none'/);
    assert.equal(dashboard.headers['x-frame-options'], 'DENY');
  });

  it('deletes replays with expired events', async () => {
    const removed = await store.prune(new Date(Date.now() + 86_400_000).toISOString());
    assert.equal(removed.replays, 1);
    assert.equal((await owner.request('GET', `/api/v1/projects/${project.id}/replays/${replayId}`)).status, 404);
    const left = await store.db.query<{ count: number }>('SELECT COUNT(*) AS count FROM replay_segments');
    assert.equal(Number(left[0].count), 0);
  });
});
