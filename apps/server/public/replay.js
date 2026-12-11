// Session replay player. Recorded pages are rebuilt in a same-origin iframe that cannot run script: the iframe is
// sandboxed without allow-scripts and its CSP forbids script. Recordings come from browsers and are untrusted, so
// unsafe elements become comments, event handler attributes are dropped, and only http(s) and image data URLs are kept.

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const UNSAFE_TAGS = new Set(['script', 'noscript', 'template', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'portal', 'base', 'meta', 'param', 'xmp', 'plaintext', 'title']);
const URL_ATTRIBUTES = new Set(['href', 'src', 'xlink:href', 'action', 'formaction', 'poster', 'background', 'cite', 'data', 'ping', 'lowsrc', 'dynsrc', 'longdesc', 'manifest', 'codebase', 'usemap', 'icon']);
const DROPPED_ATTRIBUTES = new Set(['srcdoc', 'autofocus', 'target', 'formtarget', 'http-equiv', 'nonce']);
const ATTRIBUTE_NAME = /^[a-zA-Z_:][-a-zA-Z0-9_:.]*$/;

/** Whether a recorded URL may be loaded: relative, http(s), or an image data URL. */
export function safeUrl(value) {
  const compact = String(value).replace(/[\u0000- \u007f-\u009f]/g, '');
  const scheme = /^([a-z][a-z\d+.-]*):/i.exec(compact)?.[1]?.toLowerCase();
  if (!scheme || scheme === 'http' || scheme === 'https') return true;
  return scheme === 'data' && /^data:image\/(?:png|gif|jpe?g|webp|avif|bmp|svg\+xml)[;,]/i.test(compact);
}

function setAttribute(element, name, value) {
  const lower = name.toLowerCase();
  if (!ATTRIBUTE_NAME.test(name) || lower.startsWith('on') || DROPPED_ATTRIBUTES.has(lower)) return;
  const text = String(value);
  if (URL_ATTRIBUTES.has(lower) && !safeUrl(text)) return;
  if ((lower === 'srcset' || lower === 'imagesrcset') && !text.split(',').every((candidate) => safeUrl(candidate.trim().split(/\s+/)[0] ?? ''))) return;
  try {
    if (lower.startsWith('xlink:')) element.setAttributeNS(XLINK_NS, name, text);
    else element.setAttribute(name, text);
  } catch { /* Invalid for this element. */ }
}

function isStylesheet(attributes) { return /\bstylesheet\b/i.test(attributes?.rel ?? '') && safeUrl(attributes?.href ?? ''); }

function insertRules(sheet, rules) {
  for (const rule of rules) {
    // A rule the viewer's browser can't parse keeps its place, so later insertRule indexes still match.
    try { sheet.insertRule(rule, sheet.cssRules.length); } catch { try { sheet.insertRule('@media not all {}', sheet.cssRules.length); } catch { /* ignore */ } }
  }
}

/** Rebuilds a recorded document inside `document` and applies recorded changes to it. */
export class ReplayMirror {
  constructor(document) {
    this.document = document;
    this.nodes = new Map();
    this.url = '';
  }

  node(id) { return this.nodes.get(id); }

  /** Replaces the document with a full snapshot. */
  load(event) {
    const doc = this.document;
    this.nodes = new Map([[event.node.id, doc]]);
    this.url = event.url;
    for (const child of [...doc.childNodes]) if (child.nodeType !== 10) doc.removeChild(child);
    const after = [];
    for (const child of event.node.c ?? []) {
      const built = this.build(child, after);
      if (!built) continue;
      try { doc.appendChild(built); } catch { /* A document has one root element. */ }
    }
    if (!doc.documentElement) doc.appendChild(doc.createElement('html'));
    let head = doc.head;
    if (!head) { head = doc.createElement('head'); doc.documentElement.prepend(head); }
    // Relative URLs in the recording resolve against the recorded page.
    if (/^https?:/i.test(event.url)) {
      const base = doc.createElement('base');
      base.setAttribute('href', event.url);
      head.prepend(base);
    }
    if (event.adopted?.length) {
      const style = doc.createElement('style');
      head.append(style);
      if (style.sheet) insertRules(style.sheet, event.adopted);
    }
    this.finish(after);
    this.scroll(event.node.id, event.x, event.y);
  }

  /** Applies an event that changes the page. Returns false for events the page doesn't show (pointer, resize). */
  apply(event) {
    switch (event.k) {
      case 'full': this.load(event); return true;
      case 'mut': this.mutate(event); return true;
      case 'rule': {
        const sheet = this.nodes.get(event.id)?.sheet;
        if (!sheet) return true;
        try {
          if (event.r === undefined) sheet.deleteRule(event.i);
          else sheet.insertRule(event.r, Math.min(event.i, sheet.cssRules.length));
        } catch { if (event.r !== undefined) insertRules(sheet, ['@media not all {}']); }
        return true;
      }
      case 'input': {
        const field = this.nodes.get(event.id);
        if (!field || field.nodeType !== 1) return true;
        if (event.c !== undefined) field.checked = Boolean(event.c);
        else if (event.v !== undefined) field.value = String(event.v);
        return true;
      }
      case 'scroll': this.scroll(event.id, event.x, event.y); return true;
      case 'nav': this.url = event.url; return true;
      default: return false;
    }
  }

  mutate(event) {
    for (const id of event.rem ?? []) {
      const node = this.nodes.get(id);
      node?.parentNode?.removeChild(node);
    }
    for (const addition of event.add ?? []) {
      const parent = this.nodes.get(addition.p);
      if (!parent) continue;
      const after = [];
      const built = this.build(addition.node, after);
      if (!built) continue;
      const next = addition.n == null ? null : this.nodes.get(addition.n);
      try { parent.insertBefore(built, next && next.parentNode === parent ? next : null); } catch { continue; }
      this.finish(after);
    }
    for (const change of event.attr ?? []) {
      const element = this.nodes.get(change.id);
      if (element?.nodeType !== 1 || element.dataset?.tsBlocked !== undefined) continue;
      for (const [name, value] of Object.entries(change.a ?? {})) {
        if (value === null) { try { element.removeAttribute(name); } catch { /* ignore */ } } else setAttribute(element, name, value);
      }
    }
    for (const change of event.text ?? []) {
      const node = this.nodes.get(change.id);
      if (node && (node.nodeType === 3 || node.nodeType === 4)) node.nodeValue = String(change.x);
    }
  }

  scroll(id, x, y) {
    const node = this.nodes.get(id);
    if (!node) return;
    if (node === this.document) this.document.defaultView?.scrollTo?.(x, y);
    else if (node.nodeType === 1) { node.scrollLeft = x; node.scrollTop = y; }
  }

  build(node, after) {
    const doc = this.document;
    if (!node || typeof node !== 'object' || node.d) return null;
    if (node.x !== undefined) { const text = doc.createTextNode(String(node.x)); this.nodes.set(node.id, text); return text; }
    if (node.m || typeof node.t !== 'string') { const comment = doc.createComment(''); this.nodes.set(node.id, comment); return comment; }
    const svg = node.s === 1;
    const tag = svg ? node.t : node.t.toLowerCase();
    let element;
    if (node.b) element = this.placeholder(node.b, svg);
    else if (!svg && (UNSAFE_TAGS.has(tag) || (tag === 'link' && !node.r && !isStylesheet(node.a)))) {
      const comment = doc.createComment(tag);
      this.nodes.set(node.id, comment);
      return comment;
    } else if (node.r) {
      // Inlined and script-built style sheets become style elements with the recorded rules.
      element = doc.createElement('style');
      after.push(() => { if (element.sheet) insertRules(element.sheet, node.r); });
    } else {
      try { element = svg ? doc.createElementNS(SVG_NS, tag) : doc.createElement(tag); } catch { element = svg ? doc.createElementNS(SVG_NS, 'g') : doc.createElement('div'); }
      for (const [name, value] of Object.entries(node.a ?? {})) setAttribute(element, name, value);
    }
    this.nodes.set(node.id, element);
    if (!node.b) {
      for (const child of node.c ?? []) {
        const built = this.build(child, after);
        if (built) { try { element.appendChild(built); } catch { /* ignore */ } }
      }
      if (node.v !== undefined) after.push(() => { element.value = String(node.v); });
      if (node.ck !== undefined) after.push(() => { element.checked = Boolean(node.ck); });
      if (Array.isArray(node.sc)) after.push(() => { element.scrollLeft = node.sc[0]; element.scrollTop = node.sc[1]; });
    }
    return element;
  }

  /** Blocked elements show as striped boxes of the recorded size. */
  placeholder([width, height], svg) {
    const doc = this.document;
    if (svg) {
      const rect = doc.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('width', String(Number(width) || 0));
      rect.setAttribute('height', String(Number(height) || 0));
      rect.setAttribute('fill', '#c8ccd2');
      return rect;
    }
    const box = doc.createElement('div');
    box.dataset.tsBlocked = '';
    box.setAttribute('style', `display:inline-block;box-sizing:border-box;width:${Number(width) || 0}px;height:${Number(height) || 0}px;max-width:100%;vertical-align:top;background:repeating-linear-gradient(45deg,#d9dce1 0 8px,#c8ccd2 8px 16px);border:1px solid #b7bcc4`);
    return box;
  }

  finish(after) { for (const step of after) { try { step(); } catch { /* ignore */ } } }
}

const SPEEDS = [1, 2, 4, 8];
const clock = (ms) => { const total = Math.max(0, Math.round(ms / 1000)); return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`; };

/**
 * Shows a replay in `container` with play, pause, seeking, speed, and markers for clicks and errors. Starts a few
 * seconds before the error `focusEventId` when given. Returns a function that stops the player.
 */
export async function mountReplay(container, replay, focusEventId) {
  const events = replay.events.slice().sort((a, b) => a.t - b.t);
  const first = events.findIndex((event) => event.k === 'full');
  if (first < 0) { container.innerHTML = '<div class="empty">This replay has no page snapshot.</div>'; return () => {}; }
  const timeline = events.slice(first);
  const start = timeline[0].t;
  const duration = Math.max(1, timeline.at(-1).t - start);
  container.innerHTML = `<div class="replay"><div class="replay-stage"><div class="replay-viewport"><iframe sandbox="allow-same-origin" src="/replay-frame.html" title="Recorded page" tabindex="-1"></iframe><div class="replay-pointer" hidden></div></div></div>
    <div class="replay-track"><input type="range" min="0" max="${duration}" step="10" value="0" aria-label="Replay position"><div class="replay-markers"></div></div>
    <div class="replay-controls"><button class="secondary" data-action="play">Play</button><span class="replay-time number"></span><select aria-label="Playback speed">${SPEEDS.map((speed) => `<option value="${speed}">${speed}×</option>`).join('')}</select><label class="replay-skip"><input type="checkbox" checked> Skip inactivity</label><span class="replay-url issue-meta"></span></div></div>`;
  const frame = container.querySelector('iframe');
  const viewport = container.querySelector('.replay-viewport');
  const pointer = container.querySelector('.replay-pointer');
  const range = container.querySelector('input[type=range]');
  const playButton = container.querySelector('[data-action=play]');
  const timeLabel = container.querySelector('.replay-time');
  const urlLabel = container.querySelector('.replay-url');
  const speedSelect = container.querySelector('select');
  const skip = container.querySelector('.replay-skip input');
  await new Promise((resolve) => { if (frame.contentDocument?.readyState === 'complete' && frame.contentDocument.URL.endsWith('/replay-frame.html')) resolve(); else frame.addEventListener('load', resolve, { once: true }); });
  const mirror = new ReplayMirror(frame.contentDocument);
  let index = 0; let time = start; let playing = false; let last = 0; let size = { w: 1024, h: 768 }; let pointerAt;

  const layout = () => {
    const scale = Math.min(1, (viewport.parentElement.clientWidth || size.w) / size.w, 560 / size.h);
    frame.style.width = `${size.w}px`;
    frame.style.height = `${size.h}px`;
    frame.style.transform = `scale(${scale})`;
    viewport.style.width = `${size.w * scale}px`;
    viewport.style.height = `${size.h * scale}px`;
    if (pointerAt) { pointer.hidden = false; pointer.style.left = `${pointerAt.x * scale}px`; pointer.style.top = `${pointerAt.y * scale}px`; }
  };
  const visual = (event, animate) => {
    if (event.k === 'full' || event.k === 'resize') { size = { w: event.w || 1024, h: event.h || 768 }; layout(); }
    if (event.k === 'move' || event.k === 'click') { pointerAt = { x: event.x, y: event.y }; layout(); }
    if (animate && event.k === 'click') { pointer.classList.remove('clicked'); void pointer.offsetWidth; pointer.classList.add('clicked'); }
  };
  const step = (event, animate) => { mirror.apply(event); visual(event, animate); };
  const render = () => {
    range.value = String(time - start);
    timeLabel.textContent = `${clock(time - start)} / ${clock(duration)}`;
    urlLabel.textContent = mirror.url;
  };
  const seek = (target) => {
    time = Math.max(start, Math.min(start + duration, target));
    let snapshot = 0;
    for (let i = 0; i < timeline.length && timeline[i].t <= time; i++) if (timeline[i].k === 'full') snapshot = i;
    pointerAt = undefined; pointer.hidden = true;
    for (index = snapshot; index < timeline.length && timeline[index].t <= time; index++) step(timeline[index], false);
    render();
  };
  const tick = (now) => {
    if (!playing) return;
    time += (now - last) * Number(speedSelect.value);
    last = now;
    while (index < timeline.length && timeline[index].t <= time) step(timeline[index++], true);
    if (index >= timeline.length) { time = start + duration; pause(); render(); return; }
    // Jump over pauses longer than 3 seconds, stopping half a second before the next change.
    if (skip.checked && timeline[index].t - time > 3000) time = timeline[index].t - 500;
    render();
    requestAnimationFrame(tick);
  };
  const play = () => {
    if (index >= timeline.length) seek(start);
    playing = true; last = performance.now(); playButton.textContent = 'Pause';
    requestAnimationFrame(tick);
  };
  function pause() { playing = false; playButton.textContent = 'Play'; }

  const markers = container.querySelector('.replay-markers');
  for (const event of timeline) {
    if (event.k !== 'error' && event.k !== 'click') continue;
    const marker = document.createElement('button');
    marker.className = `replay-marker ${event.k}`;
    marker.title = event.k === 'error' ? `${clock(event.t - start)} Error: ${event.m}` : `${clock(event.t - start)} Click ${event.l}`;
    marker.setAttribute('aria-label', marker.title);
    marker.style.left = `${((event.t - start) / duration) * 100}%`;
    marker.onclick = () => { pause(); seek(event.t - (event.k === 'error' ? 2000 : 500)); };
    markers.append(marker);
  }
  playButton.onclick = () => (playing ? pause() : play());
  range.oninput = () => { pause(); seek(start + Number(range.value)); };
  addEventListener('resize', layout);
  const focus = timeline.find((event) => event.k === 'error' && event.event_id === focusEventId);
  seek(focus ? focus.t - 3000 : start);
  return () => { pause(); removeEventListener('resize', layout); };
}
