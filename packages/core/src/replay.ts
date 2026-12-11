/**
 * Session replay format. The browser SDK records the page as a tree of nodes and the changes to it, and the
 * dashboard rebuilds the page from them. Node IDs are unique within one recording.
 */
export interface ReplayNode {
  id: number;
  /** Document node. Its children are the document's children. */
  d?: 1;
  /** Element tag name. */
  t?: string;
  /** 1 for SVG elements. */
  s?: 1;
  /** Attributes. Names that start with `_` carry state that is not an attribute; see below. */
  a?: Record<string, string>;
  /** Child nodes. */
  c?: ReplayNode[];
  /** Text of a text node. */
  x?: string;
  /** Comment node; its text is not recorded. */
  m?: 1;
  /** Blocked element: its width and height in CSS pixels. Its attributes and content are not recorded. */
  b?: [number, number];
  /** CSS rules of a style sheet the page built in script, or of an inlined `<link rel="stylesheet">`. */
  r?: string[];
  /** Current value of an input, textarea, or select. */
  v?: string;
  /** Checked state of a checkbox or radio button. */
  ck?: boolean;
  /** Scroll position of a scrolled element. */
  sc?: [number, number];
}

export interface ReplayAddition {
  /** Parent node ID. */
  p: number;
  /** ID of the node to insert before, or null to append. */
  n: number | null;
  node: ReplayNode;
}

export type ReplayEvent =
  | { t: number; k: 'full'; url: string; w: number; h: number; x: number; y: number; node: ReplayNode; adopted?: string[] }
  | { t: number; k: 'mut'; rem?: number[]; add?: ReplayAddition[]; attr?: Array<{ id: number; a: Record<string, string | null> }>; text?: Array<{ id: number; x: string }> }
  | { t: number; k: 'rule'; id: number; i: number; r?: string }
  | { t: number; k: 'input'; id: number; l: string; v?: string; c?: boolean }
  | { t: number; k: 'scroll'; id: number; x: number; y: number }
  | { t: number; k: 'move'; x: number; y: number }
  | { t: number; k: 'click'; id: number; x: number; y: number; l: string }
  | { t: number; k: 'resize'; w: number; h: number }
  | { t: number; k: 'nav'; url: string }
  | { t: number; k: 'error'; event_id: string; m: string };

/** `t` is a Unix timestamp in milliseconds; `k` is the kind of event. */
export type ReplayEventKind = ReplayEvent['k'];

export const REPLAY_EVENT_KINDS: readonly ReplayEventKind[] = ['full', 'mut', 'rule', 'input', 'scroll', 'move', 'click', 'resize', 'nav', 'error'];

/**
 * The user's actions in a replay as text, for people and AI agents: page loads, navigation, clicks, typing,
 * scrolling, viewport changes, and errors. Times are relative to `errorAt` (Unix milliseconds) when given.
 * Keeps the `limit` actions closest before `errorAt` and up to 10 after it.
 */
export function summarizeReplay(events: ReplayEvent[], errorAt?: number, limit = 40): string[] {
  const actions: Array<{ t: number; text: string; key?: string }> = [];
  let documentId: number | undefined;
  let url: string | undefined;
  const add = (t: number, text: string, key?: string) => {
    const last = actions.at(-1);
    // Typing and scrolling come as many small events; keep the latest state of a run on the same target.
    if (key && last?.key === key) { last.t = t; last.text = text; return; }
    actions.push({ t, text, key });
  };
  for (const event of [...events].sort((a, b) => a.t - b.t)) {
    switch (event.k) {
      case 'full':
        documentId = event.node.id;
        if (event.url !== url) add(event.t, `Page ${event.url} (viewport ${event.w}×${event.h})`);
        url = event.url;
        break;
      case 'nav':
        if (event.url !== url) add(event.t, `Navigated to ${event.url}`);
        url = event.url;
        break;
      case 'click': add(event.t, `Clicked ${event.l}`); break;
      case 'input':
        if (event.c !== undefined) add(event.t, `${event.c ? 'Checked' : 'Unchecked'} ${event.l}`, `input:${event.id}`);
        else add(event.t, `Typed into ${event.l}: ${describeValue(event.v ?? '')}`, `input:${event.id}`);
        break;
      case 'scroll': add(event.t, `Scrolled ${event.id === documentId ? 'the page' : 'an element'} to ${Math.round(event.y)}px`, `scroll:${event.id}`); break;
      case 'resize': add(event.t, `Resized the viewport to ${event.w}×${event.h}`, 'resize'); break;
      case 'error': add(event.t, `Error captured: ${event.m} (event ${event.event_id})`); break;
      default: break;
    }
  }
  let selected = actions;
  if (errorAt !== undefined) {
    const before = actions.filter((action) => action.t <= errorAt);
    selected = [...before.slice(-limit), ...actions.filter((action) => action.t > errorAt).slice(0, 10)];
  } else selected = actions.slice(-limit);
  const origin = errorAt ?? selected[0]?.t ?? 0;
  return selected.map((action) => `${relativeTime(action.t - origin, errorAt !== undefined)} ${action.text}`);
}

function describeValue(value: string): string {
  if (!value) return 'empty';
  if (/^\*+$/.test(value)) return `${value.length} characters, masked`;
  return JSON.stringify(value.length > 80 ? `${value.slice(0, 80)}…` : value);
}

function relativeTime(ms: number, signed: boolean): string {
  const sign = ms < 0 ? '-' : signed ? '+' : '';
  const total = Math.abs(ms) / 1000;
  const minutes = Math.floor(total / 60);
  return `${sign}${String(minutes).padStart(2, '0')}:${(total - minutes * 60).toFixed(1).padStart(4, '0')}`;
}
