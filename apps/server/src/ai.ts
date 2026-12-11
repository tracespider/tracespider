import { formatAiContext, type Issue, type StoredEvent } from '@tracespider/core';
import type { Store } from './store.js';

/** The AI reproduction log of an event, with recent and related events, its replay, and earlier fix attempts. */
export async function aiContext(store: Store, projectId: string, issue: Issue, event: StoredEvent): Promise<string> {
  const [recent, related, extras] = await Promise.all([
    store.listEvents(projectId, issue.id, 128),
    event.trace_id ? store.getTraceEvents(projectId, event.trace_id, event.event_id) : Promise.resolve([]),
    store.aiContextExtras(projectId, issue, event),
  ]);
  return formatAiContext(issue, event, recent, related, extras);
}
