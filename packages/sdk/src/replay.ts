import { eventId, sanitizeUrl, type ReplayAddition, type ReplayEvent, type ReplayNode, type TraceSpiderEvent } from '@tracespider/core';
import type { BrowserClient, BrowserIntegration } from './browser.js';

export interface ReplayOptions {
  /** Seconds of activity kept in memory and sent when an error happens. Default 60. */
  bufferSeconds?: number;
  /** Seconds the recording continues after an error. Default 30; 0 sends only what happened before the error. */
  recordAfterErrorSeconds?: number;
  /** Share of page views that record, from 0 to 1. Default 1. Nothing is sent unless an error happens. */
  sampleRate?: number;
  /** Replace all text with `*`. Default true. Use `unmask` to show text of selected elements. */
  maskAllText?: boolean;
  /** Replace the values of all form fields with `*`. Default true. Passwords and hidden fields are always masked. */
  maskAllInputs?: boolean;
  /** Replace images, video, and audio with placeholders of the same size. Default true. */
  blockAllMedia?: boolean;
  /** Elements whose text and field values are masked, in addition to `[data-ts-mask]` and `.ts-mask`. */
  mask?: string[];
  /** Elements whose text and field values are recorded, in addition to `[data-ts-unmask]` and `.ts-unmask`. */
  unmask?: string[];
  /** Elements replaced by placeholders, in addition to `[data-ts-block]` and `.ts-block`. */
  block?: string[];
}

export interface RecorderSettings {
  maskAllText: boolean;
  maskAllInputs: boolean;
  /** Selector lists; an empty string matches nothing. */
  mask: string;
  unmask: string;
  block: string;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const ALWAYS_BLOCKED = 'iframe,frame,frameset,object,embed,canvas,portal';
const MEDIA = 'img,picture,video,audio,image';
const OPAQUE = new Set(['script', 'noscript', 'template']);
const TEXT_ATTRIBUTES = new Set(['title', 'placeholder', 'alt', 'aria-label', 'aria-description', 'aria-placeholder', 'aria-roledescription', 'aria-valuetext']);
const ELEMENT = 1; const TEXT = 3; const CDATA = 4; const COMMENT = 8; const DOCUMENT = 9;

/**
 * Records a document as `ReplayEvent`s: a full snapshot, then DOM changes, style rules added in script, form input,
 * scrolling, pointer movement, clicks, viewport changes, and navigation. Text and field values are masked as the
 * settings say before they leave the page.
 */
export class ReplayRecorder {
  private ids = new WeakMap<Node, number>();
  private nextId = 1;
  /** Elements whose content is not recorded: scripts and blocked elements. */
  private opaque = new WeakSet<Node>();
  private observer?: MutationObserver;
  private cleanups: Array<() => void> = [];
  private scrolled = new Set<Node>();
  private pointer?: { x: number; y: number };
  private resized = false;
  private timer?: ReturnType<typeof setTimeout>;
  private url = '';
  private values = new WeakMap<Element, string>();
  /** The style and link elements of recorded style sheets, for environments that don't set `ownerNode`. */
  private sheetOwners = new WeakMap<CSSStyleSheet, Element>();
  private readonly window: Window & typeof globalThis;
  private readonly blockSelector: string;
  private readonly maskSelector: string;

  constructor(private settings: RecorderSettings, private emit: (event: ReplayEvent) => void, private document: Document = globalThis.document) {
    this.window = document.defaultView as Window & typeof globalThis;
    this.blockSelector = [ALWAYS_BLOCKED, settings.block].filter(Boolean).join(',');
    this.maskSelector = [settings.mask, settings.unmask].filter(Boolean).join(',');
  }

  start(): void {
    const { window, document } = this;
    this.observer = new window.MutationObserver((records) => this.mutations(records));
    this.observer.observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
    const on = (target: EventTarget, type: string, listener: (event: Event) => void) => {
      const options = { capture: true, passive: true };
      target.addEventListener(type, listener, options);
      this.cleanups.push(() => target.removeEventListener(type, listener, options));
    };
    on(document, 'input', (event) => this.input(event.target));
    on(document, 'change', (event) => this.input(event.target));
    on(document, 'scroll', (event) => { if (event.target) { this.scrolled.add(event.target as Node); this.schedule(); } });
    on(document, 'pointermove', (event) => { const pointer = event as PointerEvent; this.pointer = { x: pointer.clientX, y: pointer.clientY }; this.schedule(); });
    on(document, 'click', (event) => this.click(event as MouseEvent));
    on(window, 'resize', () => { this.resized = true; this.schedule(); });
    on(window, 'popstate', () => this.checkUrl());
    on(window, 'hashchange', () => this.checkUrl());
    this.patchStyleSheets();
    this.snapshot();
  }

  stop(): void {
    this.observer?.disconnect();
    this.cleanups.splice(0).forEach((cleanup) => cleanup());
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Records the whole page. Players start from the latest full snapshot before the time they show. */
  snapshot(): void {
    this.flush();
    const { window, document } = this;
    this.url = sanitizeUrl(window.location.href);
    const node = this.serialize(document, this.settings.maskAllText);
    if (!node) return;
    const event: ReplayEvent = { t: Date.now(), k: 'full', url: this.url, w: window.innerWidth, h: window.innerHeight, x: window.scrollX, y: window.scrollY, node };
    const adopted = (document as Document & { adoptedStyleSheets?: CSSStyleSheet[] }).adoptedStyleSheets?.flatMap((sheet) => rules(sheet) ?? []);
    if (adopted?.length) event.adopted = adopted;
    this.emit(event);
  }

  /** Emits changes that are still waiting, so events recorded after this call come after them. */
  flush(): void {
    const records = this.observer?.takeRecords();
    if (records?.length) this.mutations(records);
    this.emitPending();
  }

  private id(node: Node): number {
    let id = this.ids.get(node);
    if (id === undefined) { id = this.nextId++; this.ids.set(node, id); }
    return id;
  }

  private serialize(node: Node, mask: boolean): ReplayNode | undefined {
    switch (node.nodeType) {
      case TEXT: case CDATA: {
        const parent = node.parentNode as Element | null;
        const text = node.nodeValue ?? '';
        return { id: this.id(node), x: parent?.localName === 'style' || !mask ? text : maskText(text) };
      }
      case COMMENT: return { id: this.id(node), m: 1 };
      case DOCUMENT: return { id: this.id(node), d: 1, c: this.children(node, mask) };
      case ELEMENT: return this.element(node as Element, mask);
      default: return undefined;
    }
  }

  private children(node: Node, mask: boolean): ReplayNode[] {
    const result: ReplayNode[] = [];
    for (let child = node.firstChild; child; child = child.nextSibling) {
      const serialized = this.serialize(child, mask);
      if (serialized) result.push(serialized);
    }
    return result;
  }

  private element(element: Element, inherited: boolean): ReplayNode {
    const tag = element.localName;
    const node: ReplayNode = { id: this.id(element), t: tag };
    if (element.namespaceURI === SVG_NS) node.s = 1;
    if (OPAQUE.has(tag)) { this.opaque.add(element); return node; }
    if (element.matches(this.blockSelector)) {
      const box = element.getBoundingClientRect();
      node.b = [Math.round(box.width), Math.round(box.height)];
      this.opaque.add(element);
      return node;
    }
    const mask = this.maskSelector && element.matches(this.maskSelector) ? Boolean(this.settings.mask && element.matches(this.settings.mask)) : inherited;
    const attributes = this.attributes(element, mask);
    if (attributes) node.a = attributes;
    const sheet = (element as HTMLStyleElement).sheet;
    if (sheet) this.sheetOwners.set(sheet, element);
    if (tag === 'link') {
      const link = element as HTMLLinkElement;
      if (!/\bstylesheet\b/i.test(link.rel)) delete node.a;
      else {
        // Inline the rules so the player doesn't depend on the site; cross-origin sheets keep their absolute URL.
        const inlined = link.sheet ? rules(link.sheet, link.href) : undefined;
        if (inlined) node.r = inlined;
        else if (node.a && link.href) node.a.href = link.href;
      }
    } else if (tag === 'style') {
      // CSS-in-JS libraries add rules in script, so the element has no text.
      if (sheet && !element.textContent?.trim()) {
        const inserted = rules(sheet);
        if (inserted?.length) node.r = inserted;
      }
    } else if (isField(element)) {
      const field = element as HTMLInputElement;
      if (field.type === 'checkbox' || field.type === 'radio') node.ck = field.checked;
      else if (!(tag === 'select' && this.masksField(element))) node.v = this.fieldValue(element, field.value);
    }
    if (element.scrollTop || element.scrollLeft) node.sc = [element.scrollLeft, element.scrollTop];
    const children = this.children(element, mask || (tag === 'textarea' && this.masksField(element)));
    if (children.length) node.c = children;
    return node;
  }

  private attributes(element: Element, mask: boolean): Record<string, string> | undefined {
    let result: Record<string, string> | undefined;
    for (const attribute of element.attributes) {
      const value = this.attribute(element, attribute.name, attribute.value, mask);
      if (value !== undefined) (result ??= {})[attribute.name] = value;
    }
    return result;
  }

  private attribute(element: Element, name: string, value: string, mask: boolean): string | undefined {
    const lower = name.toLowerCase();
    if (lower.startsWith('on')) return undefined;
    if (lower === 'value' && isField(element)) return this.fieldValue(element, value);
    if (mask && TEXT_ATTRIBUTES.has(lower)) return maskText(value);
    return value;
  }

  private masksField(element: Element): boolean {
    const field = element as HTMLInputElement;
    if (field.type === 'password' || field.type === 'hidden' || /\bcc-/.test(field.autocomplete ?? '')) return true;
    if (!this.maskSelector) return this.settings.maskAllInputs;
    const match = element.closest(this.maskSelector);
    if (!match) return this.settings.maskAllInputs;
    return Boolean(this.settings.mask && match.matches(this.settings.mask));
  }

  private fieldValue(element: Element, value: string): string { return this.masksField(element) ? '*'.repeat(value.length) : value; }

  private masksText(element: Element | null): boolean {
    const match = element && this.maskSelector ? element.closest(this.maskSelector) : null;
    if (!match) return this.settings.maskAllText;
    return Boolean(this.settings.mask && match.matches(this.settings.mask));
  }

  private mutations(records: MutationRecord[]): void {
    const removed: number[] = [];
    const added = new Set<Node>();
    const attributes = new Map<Element, Set<string>>();
    const texts = new Set<Node>();
    for (const record of records) {
      const target = record.target;
      if (record.type === 'childList') {
        if (this.opaque.has(target)) continue;
        record.removedNodes.forEach((node) => {
          added.delete(node);
          const id = this.ids.get(node);
          if (id !== undefined) removed.push(id);
        });
        record.addedNodes.forEach((node) => added.add(node));
      } else if (!this.ids.has(target) || this.opaque.has(target)) continue;
      else if (record.type === 'attributes') {
        const names = attributes.get(target as Element) ?? new Set<string>();
        names.add(record.attributeName!);
        attributes.set(target as Element, names);
      } else texts.add(target);
    }
    const event: Extract<ReplayEvent, { k: 'mut' }> = { t: Date.now(), k: 'mut' };
    if (removed.length) event.rem = removed;
    const roots = [...added].filter((node) => {
      const parent = node.parentNode;
      if (!node.isConnected || !parent || !this.ids.has(parent) || this.opaque.has(parent)) return false;
      for (let ancestor: Node | null = parent; ancestor; ancestor = ancestor.parentNode) if (added.has(ancestor)) return false;
      return true;
    });
    // Insert from the end, so the sibling each node goes before is already in the player.
    roots.sort((a, b) => (a.compareDocumentPosition(b) & 4 ? 1 : -1));
    const additions: ReplayAddition[] = [];
    for (const root of roots) {
      const parent = root.parentNode!;
      const mask = parent.nodeType === ELEMENT ? this.masksText(parent as Element) || ((parent as Element).localName === 'textarea' && this.masksField(parent as Element)) : this.settings.maskAllText;
      const node = this.serialize(root, mask);
      if (!node) continue;
      let next = root.nextSibling;
      while (next && !this.ids.has(next)) next = next.nextSibling;
      additions.push({ p: this.ids.get(parent)!, n: next ? this.ids.get(next)! : null, node });
    }
    if (additions.length) event.add = additions;
    const changed: NonNullable<typeof event.attr> = [];
    for (const [element, names] of attributes) {
      if (!element.isConnected) continue;
      const mask = this.masksText(element);
      const values: Record<string, string | null> = {};
      let any = false;
      for (const name of names) {
        const raw = element.getAttribute(name);
        const value = raw === null ? null : this.attribute(element, name, raw, mask);
        if (value === undefined) continue;
        values[name] = value;
        any = true;
      }
      if (any) changed.push({ id: this.ids.get(element)!, a: values });
    }
    if (changed.length) event.attr = changed;
    const textChanges: NonNullable<typeof event.text> = [];
    for (const node of texts) {
      if (!node.isConnected) continue;
      const parent = node.parentNode as Element | null;
      const text = node.nodeValue ?? '';
      textChanges.push({ id: this.ids.get(node)!, x: parent?.localName === 'style' || !this.masksText(parent) ? text : maskText(text) });
    }
    if (textChanges.length) event.text = textChanges;
    if (event.rem || event.add || event.attr || event.text) this.emit(event);
    this.checkUrl();
  }

  private input(target: EventTarget | null): void {
    const element = target as HTMLInputElement | null;
    if (!element || element.nodeType !== ELEMENT || !isField(element)) return;
    const id = this.ids.get(element);
    if (id === undefined) return;
    const checkable = element.type === 'checkbox' || element.type === 'radio';
    const value = checkable ? String(element.checked) : this.fieldValue(element, element.value);
    if (this.values.get(element) === value) return;
    this.values.set(element, value);
    this.flush();
    const label = describe(element, this.masksText(element));
    this.emit(checkable ? { t: Date.now(), k: 'input', id, l: label, c: element.checked } : { t: Date.now(), k: 'input', id, l: label, v: value });
  }

  private click(event: MouseEvent): void {
    let target = event.target as Node | null;
    while (target && (target.nodeType !== ELEMENT || !this.ids.has(target))) target = target.parentNode;
    if (!target) return;
    this.flush();
    this.emit({ t: Date.now(), k: 'click', id: this.ids.get(target)!, x: event.clientX, y: event.clientY, l: describe(target as Element, this.masksText(target as Element)) });
  }

  private schedule(): void {
    this.timer ??= setTimeout(() => { this.timer = undefined; this.emitPending(); }, 100);
  }

  private emitPending(): void {
    const t = Date.now();
    for (const target of this.scrolled) {
      const id = this.ids.get(target);
      if (id === undefined) continue;
      if (target.nodeType === DOCUMENT) this.emit({ t, k: 'scroll', id, x: this.window.scrollX, y: this.window.scrollY });
      else this.emit({ t, k: 'scroll', id, x: (target as Element).scrollLeft, y: (target as Element).scrollTop });
    }
    this.scrolled.clear();
    if (this.pointer) { this.emit({ t, k: 'move', ...this.pointer }); this.pointer = undefined; }
    if (this.resized) { this.emit({ t, k: 'resize', w: this.window.innerWidth, h: this.window.innerHeight }); this.resized = false; }
  }

  private checkUrl(): void {
    const url = sanitizeUrl(this.window.location.href);
    if (url === this.url) return;
    this.url = url;
    this.emit({ t: Date.now(), k: 'nav', url });
  }

  /** Records rules that CSS-in-JS libraries add and remove with `insertRule` and `deleteRule`. */
  private patchStyleSheets(): void {
    const prototype = this.window.CSSStyleSheet?.prototype;
    if (!prototype) return;
    const { insertRule, deleteRule } = prototype;
    const recorder = this;
    prototype.insertRule = function (this: CSSStyleSheet, rule: string, index?: number) {
      const position = insertRule.call(this, rule, index);
      recorder.ruleChanged(this, position, this.cssRules[position]?.cssText ?? rule);
      return position;
    };
    prototype.deleteRule = function (this: CSSStyleSheet, index: number) {
      deleteRule.call(this, index);
      recorder.ruleChanged(this, index);
    };
    this.cleanups.push(() => { prototype.insertRule = insertRule; prototype.deleteRule = deleteRule; });
  }

  private ruleChanged(sheet: CSSStyleSheet, index: number, rule?: string): void {
    const owner = sheet.ownerNode ?? this.sheetOwners.get(sheet);
    const id = owner ? this.ids.get(owner) : undefined;
    if (id === undefined || !owner?.isConnected) return;
    this.emit(rule === undefined ? { t: Date.now(), k: 'rule', id, i: index } : { t: Date.now(), k: 'rule', id, i: index, r: rule });
  }
}

/** Keeps the 60 seconds before an error in memory and uploads them, plus what follows, when an error is captured. */
class ReplayBuffer {
  private events: ReplayEvent[] = [];
  /** Index of the latest full snapshot in `events`; everything before it belongs to the previous snapshot. */
  private checkpoint = 0;
  private replayId = eventId();
  private recording = false;
  private segment = 0;
  private startedAt = 0;
  private until = 0;
  private flushTimer?: ReturnType<typeof setInterval>;
  private checkoutTimer: ReturnType<typeof setInterval>;
  private sending: Promise<void> = Promise.resolve();
  private recorder: ReplayRecorder;
  private cleanups: Array<() => void> = [];
  private readonly afterErrorMs: number;

  constructor(private client: BrowserClient, options: ReplayOptions) {
    const bufferMs = Math.max(10, options.bufferSeconds ?? 60) * 1000;
    this.afterErrorMs = Math.max(0, options.recordAfterErrorSeconds ?? 30) * 1000;
    this.recorder = new ReplayRecorder({
      maskAllText: options.maskAllText !== false,
      maskAllInputs: options.maskAllInputs !== false,
      mask: selectors(['[data-ts-mask]', '.ts-mask', ...(options.mask ?? [])], client),
      unmask: selectors(['[data-ts-unmask]', '.ts-unmask', ...(options.unmask ?? [])], client),
      block: selectors([...(options.blockAllMedia === false ? [] : [MEDIA]), '[data-ts-block]', '.ts-block', ...(options.block ?? [])], client),
    }, (event) => this.events.push(event));
    this.cleanups.push(client.on('event', (event) => this.onEvent(event)), client.on('queued', (event) => this.onQueued(event)));
    const pagehide = () => this.flush(true);
    addEventListener('pagehide', pagehide);
    this.cleanups.push(() => removeEventListener('pagehide', pagehide));
    this.recorder.start();
    // A snapshot every half buffer keeps between one and two halves in memory.
    this.checkoutTimer = setInterval(() => this.checkout(), bufferMs / 2);
  }

  stop(): void {
    clearInterval(this.checkoutTimer);
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.recorder.stop();
    this.cleanups.splice(0).forEach((cleanup) => cleanup());
  }

  private checkout(): void {
    if (this.recording) return;
    this.recorder.flush();
    const index = this.events.length;
    this.recorder.snapshot();
    this.events = this.events.slice(this.checkpoint);
    this.checkpoint = index - this.checkpoint;
  }

  private onEvent(event: TraceSpiderEvent): void {
    if (event.level !== 'error' && event.level !== 'fatal' && !event.exception) return;
    event.contexts = { ...event.contexts, replay: { replay_id: this.replayId } };
    this.recorder.flush();
    const exception = event.exception?.values.at(-1);
    this.events.push({ t: Date.now(), k: 'error', event_id: event.event_id, m: (exception ? `${exception.type}: ${exception.value}` : event.message ?? 'Error').slice(0, 300) });
  }

  private onQueued(event: TraceSpiderEvent): void {
    if (event.contexts?.replay?.replay_id !== this.replayId) return;
    const now = Date.now();
    if (this.recording) { this.until = Math.min(this.startedAt + 5 * 60_000, now + this.afterErrorMs); return; }
    this.recording = true;
    this.startedAt = now;
    this.until = now + this.afterErrorMs;
    this.segment = 0;
    this.send(this.events.splice(0));
    if (this.afterErrorMs) this.flushTimer = setInterval(() => this.flush(false), 5000);
    else this.endRecording();
  }

  private flush(unload: boolean): void {
    if (!this.recording) return;
    this.recorder.flush();
    const events = this.events.splice(0);
    if (events.length) this.send(events, unload);
    if (!unload && Date.now() >= this.until) this.endRecording();
  }

  private endRecording(): void {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = undefined;
    this.recording = false;
    this.replayId = eventId();
    this.events = [];
    this.checkpoint = 0;
    this.recorder.snapshot();
  }

  private send(events: ReplayEvent[], unload = false): void {
    const url = `${this.client.ingestBase}replays/${this.replayId}/segments/${this.segment++}`;
    const body = JSON.stringify({ events });
    if (body.length > 15 * 1024 * 1024) return;
    const upload = () => this.upload(url, body, !unload);
    // At page unload there is no time to wait for earlier uploads or to compress.
    if (unload) { void upload().catch(() => undefined); return; }
    this.sending = this.sending.then(upload).catch((error: unknown) => {
      if (this.client.options.debug) console.warn('[tracespider] replay upload failed', error);
    });
  }

  private async upload(url: string, body: string, compress: boolean, attempt = 1): Promise<void> {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-tracespider-key': this.client.dsn.publicKey };
    let payload: string | ArrayBuffer = body;
    if (compress && body.length > 1024 && typeof CompressionStream !== 'undefined') {
      payload = await new Response(new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
      headers['content-encoding'] = 'gzip';
    }
    const size = typeof payload === 'string' ? payload.length : payload.byteLength;
    let status: number | undefined;
    try { status = (await fetch(url, { method: 'POST', headers, body: payload, keepalive: size < 60_000 })).status; } catch { status = undefined; }
    if (status !== undefined && status < 300) return;
    if ((status === undefined || status === 429 || status >= 500) && attempt < 3 && compress) {
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      return this.upload(url, body, compress, attempt + 1);
    }
    throw new Error(`Replay upload failed${status ? `: ${status}` : ''}`);
  }
}

/**
 * Records the page while it is open and sends the recording only when an error is captured: the activity before the
 * error, and `recordAfterErrorSeconds` after it. Text and form values are masked and media is blocked by default.
 */
export function replayIntegration(options: ReplayOptions = {}): BrowserIntegration {
  return {
    name: 'replay',
    setup(client) {
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
      if (Math.random() >= (options.sampleRate ?? 1)) return;
      const buffer = new ReplayBuffer(client, options);
      return () => buffer.stop();
    },
  };
}

function isField(element: Element): boolean {
  const tag = element.localName;
  return (tag === 'input' || tag === 'textarea' || tag === 'select') && element.namespaceURI !== SVG_NS;
}

function maskText(text: string): string { return text.replace(/\S/g, '*'); }

function rules(sheet: CSSStyleSheet, href?: string): string[] | undefined {
  try {
    return Array.from(sheet.cssRules, (rule) => (href ? absoluteUrls(rule.cssText, href) : rule.cssText));
  } catch { return undefined; }
}

/** Makes `url()` references absolute, because inlined rules no longer sit next to their style sheet. */
function absoluteUrls(css: string, base: string): string {
  return css.replace(/url\(\s*(['"]?)([^'")]*)\1\s*\)/g, (match, _quote: string, url: string) => {
    if (!url || /^(?:data:|#|[a-z][a-z\d+.-]*:)/i.test(url)) return match;
    try { return `url("${new URL(url, base).href}")`; } catch { return match; }
  });
}

/** A short description of an element, such as `form#checkout > button[name="pay"] "Pay"`. */
function describe(element: Element, masked: boolean): string {
  const parts: string[] = [];
  for (let current: Element | null = element; current && parts.length < 3; current = current.parentElement) {
    let part = current.localName;
    if (current.id) { parts.unshift(`${part}#${current.id}`); break; }
    const attribute = ['data-testid', 'data-tracespider-label', 'name', 'role', ...(masked ? [] : ['aria-label'])].find((name) => current!.hasAttribute(name));
    if (attribute) part += `[${attribute}=${JSON.stringify(current.getAttribute(attribute)!.slice(0, 60))}]`;
    else if (current.classList.length) part += `.${[...current.classList].slice(0, 2).join('.')}`;
    parts.unshift(part);
  }
  const text = masked || isField(element) ? '' : (element.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
  return `${parts.join(' > ')}${text ? ` ${JSON.stringify(text)}` : ''}`.slice(0, 200);
}

/** Joins the valid selectors; invalid ones would make every `matches` call throw. */
function selectors(list: string[], client: BrowserClient): string {
  const probe = document.createElement('div');
  return list.filter((selector) => {
    try { probe.matches(selector); return true; } catch {
      if (client.options.debug) console.warn(`[tracespider] ignoring invalid replay selector ${selector}`);
      return false;
    }
  }).join(',');
}
