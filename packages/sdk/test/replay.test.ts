import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { after, afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import type { ReplayEvent, ReplayNode } from '@tracespider/core';
import { ReplayRecorder, replayIntegration, type RecorderSettings } from '../src/replay.js';

const settings: RecorderSettings = { maskAllText: true, maskAllInputs: true, mask: '[data-ts-mask]', unmask: '[data-ts-unmask]', block: 'img,video,[data-ts-block]' };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function page(html: string, url = 'https://shop.example/checkout?token=secret&step=2') {
  const window = new Window({ url, width: 1280, height: 720 });
  window.document.write(`<!doctype html><html><head><title>Checkout</title></head><body>${html}</body></html>`);
  return window;
}

function record(window: Window, overrides: Partial<RecorderSettings> = {}) {
  const events: ReplayEvent[] = [];
  const recorder = new ReplayRecorder({ ...settings, ...overrides }, (event) => events.push(event), window.document as unknown as Document);
  recorder.start();
  return { events, recorder };
}

/** Finds the first recorded node that matches. */
function find(node: ReplayNode | undefined, test: (node: ReplayNode) => boolean): ReplayNode | undefined {
  if (!node) return undefined;
  if (test(node)) return node;
  for (const child of node.c ?? []) { const found = find(child, test); if (found) return found; }
  return undefined;
}
const full = (events: ReplayEvent[]) => events.find((event): event is Extract<ReplayEvent, { k: 'full' }> => event.k === 'full')!;

describe('replay recorder', () => {
  const windows: Window[] = [];
  after(async () => { for (const window of windows) await window.happyDOM.close(); });

  it('masks text, field values, and text attributes, and blocks media and scripts', () => {
    const window = page(`<main><h1 title="Order for Ada">Hello Ada</h1>
      <input id="email" value="ada@example.com"><input type="password" value="hunter2"><textarea>private note</textarea>
      <button onclick="steal()" aria-label="Pay now">Pay 12 €</button><img src="/avatar.png" alt="Ada's photo">
      <script>window.secret = 1</script><p data-ts-unmask>Visible <b>terms</b></p><style>.a { color: red }</style></main>`);
    windows.push(window);
    const { events, recorder } = record(window);
    recorder.stop();
    const snapshot = full(events);
    assert.equal(snapshot.url, 'https://shop.example/checkout?token=%5BFiltered%5D&step=2', 'sensitive query parameters are filtered');
    assert.equal(snapshot.w, 1280);
    const texts: string[] = [];
    const walk = (node: ReplayNode) => { if (node.x !== undefined && node.x.trim()) texts.push(node.x.trim()); node.c?.forEach(walk); };
    walk(snapshot.node);
    assert.deepEqual(texts, ['********', '***** ***', '******* ****', '*** ** *', 'Visible', 'terms', '.a { color: red }']);
    const h1 = find(snapshot.node, (node) => node.t === 'h1')!;
    assert.equal(h1.a?.title, '***** *** ***');
    const [email, password] = [find(snapshot.node, (node) => node.a?.id === 'email')!, find(snapshot.node, (node) => node.a?.type === 'password')!];
    assert.equal(email.v, '***************');
    assert.equal(email.a?.value, '***************');
    assert.equal(password.v, '*******');
    const button = find(snapshot.node, (node) => node.t === 'button')!;
    assert.equal(button.a?.onclick, undefined, 'event handler attributes are dropped');
    assert.equal(button.a?.['aria-label'], '*** ***');
    const image = find(snapshot.node, (node) => node.t === 'img')!;
    assert.ok(image.b, 'images are blocked');
    assert.equal(image.a, undefined);
    const script = find(snapshot.node, (node) => node.t === 'script')!;
    assert.equal(script.c, undefined, 'script content is not recorded');
  });

  it('records text in the clear when masking is off, but always masks passwords', () => {
    const window = page('<p>Hello Ada</p><input value="ada"><input type="password" value="hunter2"><span data-ts-mask>secret</span>');
    windows.push(window);
    const { events, recorder } = record(window, { maskAllText: false, maskAllInputs: false });
    recorder.stop();
    const node = full(events).node;
    assert.equal(find(node, (item) => item.t === 'p')!.c![0].x, 'Hello Ada');
    assert.equal(find(node, (item) => item.t === 'input' && item.a?.type !== 'password')!.v, 'ada');
    assert.equal(find(node, (item) => item.a?.type === 'password')!.v, '*******');
    assert.equal(find(node, (item) => item.t === 'span')!.c![0].x, '******');
  });

  it('records DOM changes, input, clicks, navigation, and style rules', async () => {
    const window = page('<ul id="list"><li id="a">A</li><li id="c">C</li></ul><input id="q"><style id="css"></style>');
    windows.push(window);
    const { events, recorder } = record(window, { maskAllText: false });
    const document = window.document;
    const list = document.getElementById('list')!;
    const b = document.createElement('li');
    b.id = 'b';
    b.textContent = 'B';
    list.insertBefore(b, document.getElementById('c'));
    document.getElementById('a')!.setAttribute('class', 'done');
    document.getElementById('c')!.firstChild!.nodeValue = 'C2';
    document.getElementById('a')!.remove();
    await tick();
    const input = document.getElementById('q') as unknown as HTMLInputElement;
    input.value = 'shoes';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    (document.getElementById('c') as unknown as HTMLElement).click();
    window.history.pushState({}, '', '/checkout/pay?token=abc');
    document.body.append(document.createElement('div'));
    await tick();
    ((document.getElementById('css') as unknown as HTMLStyleElement).sheet as CSSStyleSheet).insertRule('.x { color: blue; }', 0);
    recorder.stop();

    const mutations = events.filter((event): event is Extract<ReplayEvent, { k: 'mut' }> => event.k === 'mut');
    const first = mutations[0];
    assert.equal(first.add?.length, 1);
    assert.equal(first.add![0].node.a?.id, 'b');
    assert.ok(first.rem?.length, 'the removed item is recorded');
    assert.deepEqual(first.text?.map((change) => change.x), ['C2']);
    const inputEvent = events.find((event) => event.k === 'input') as Extract<ReplayEvent, { k: 'input' }>;
    assert.equal(inputEvent.v, '*****', 'field values stay masked');
    assert.equal(inputEvent.l, 'input#q');
    const click = events.find((event) => event.k === 'click') as Extract<ReplayEvent, { k: 'click' }>;
    assert.equal(click.l, 'li#c "C2"');
    const navigation = events.find((event) => event.k === 'nav') as Extract<ReplayEvent, { k: 'nav' }>;
    assert.equal(navigation.url, 'https://shop.example/checkout/pay?token=%5BFiltered%5D');
    const rule = events.find((event) => event.k === 'rule') as Extract<ReplayEvent, { k: 'rule' }>;
    assert.equal(rule.i, 0);
    assert.match(rule.r ?? '', /\.x\s*\{\s*color: blue;?\s*\}/);
  });
});

describe('replay integration', () => {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  afterEach(() => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    saved.clear();
  });

  /** Makes a happy-dom window the browser globals the SDK reads. */
  function useWindow(window: Window) {
    const keys = ['window', 'document', 'location', 'history', 'navigator', 'screen', 'sessionStorage', 'XMLHttpRequest', 'MutationObserver', 'innerWidth', 'innerHeight',
      'devicePixelRatio', 'scrollX', 'scrollY', 'addEventListener', 'removeEventListener'];
    for (const key of keys) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      const value = (window as unknown as Record<string, unknown>)[key];
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(window) : value });
    }
  }

  it('sends the recording only after an error, and links the error to it', async () => {
    const window = page('<button id="pay">Pay</button>', 'https://shop.example/cart');
    useWindow(window);
    const uploads: Array<{ url: string; events: ReplayEvent[] }> = [];
    saved.set('fetch', Object.getOwnPropertyDescriptor(globalThis, 'fetch'));
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true, writable: true,
      value: async (url: string, init: { body: string | ArrayBuffer; headers: Record<string, string> }) => {
        const body = typeof init.body === 'string' ? init.body : gunzipSync(Buffer.from(init.body)).toString('utf8');
        if (url.includes('/replays/')) uploads.push({ url, events: JSON.parse(body).events });
        return new Response('{}', { status: 200 });
      },
    });
    const { BrowserClient } = await import('../src/browser.js');
    const sent: Array<{ contexts: Record<string, unknown> }> = [];
    const client = new BrowserClient({
      dsn: 'https://key@errors.example/api/v1/project-1', autoInstrument: false,
      transport: { async send(events) { sent.push(...events); } },
      integrations: [replayIntegration({ recordAfterErrorSeconds: 0 })],
    });
    try {
      window.document.getElementById('pay')!.textContent = 'Paying…';
      await tick();
      client.captureMessage('Just a note', 'info');
      await client.flush();
      assert.equal(uploads.length, 0, 'nothing is sent without an error');

      const id = client.captureException(new TypeError('Cannot read properties of undefined'));
      await client.flush();
      for (let attempt = 0; attempt < 50 && !uploads.length; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
      const replayId = (sent.at(-1)!.contexts.replay as { replay_id: string }).replay_id;
      assert.match(replayId, /^[\da-f]{32}$/);
      assert.equal(uploads.length, 1);
      assert.equal(uploads[0].url, `https://errors.example/api/v1/project-1/replays/${replayId}/segments/0`);
      const kinds = uploads[0].events.map((event) => event.k);
      assert.equal(kinds[0], 'full');
      assert.ok(kinds.includes('mut'));
      const marker = uploads[0].events.find((event) => event.k === 'error') as Extract<ReplayEvent, { k: 'error' }>;
      assert.equal(marker.event_id, id);
      assert.equal(marker.m, 'TypeError: Cannot read properties of undefined');
      assert.equal(sent[0].contexts.replay, undefined, 'only errors are linked to a replay');

      client.captureException(new Error('second'));
      await client.flush();
      const next = (sent.at(-1)!.contexts.replay as { replay_id: string }).replay_id;
      assert.notEqual(next, replayId, 'once a recording ends, the next error starts a new replay');
    } finally {
      await client.close();
      await window.happyDOM.close();
    }
  });
});
