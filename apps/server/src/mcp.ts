import { formatAiContext, type IssueSort } from '@tracespider/core';
import type { FastifyInstance } from 'fastify';
import type { Permission } from './auth/permissions.js';
import type { Auth } from './auth/routes.js';
import type { Store } from './store.js';

const tools = [
  { name: 'list_unresolved_issues', description: 'List unresolved TraceSpider issues for a project, optionally narrowed with the issue search syntax', inputSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'string' }, query: { type: 'string', description: 'Search such as "level:error browser.name:Safari release:1.4 events:>100 age:-24h checkout"; an is: filter overrides the unresolved default' }, sort: { type: 'string', enum: ['last_seen', 'first_seen', 'events', 'users'] }, limit: { type: 'number' } } } },
  { name: 'get_issue_tags', description: 'Get the most common tag values of an issue (browser, OS, device, URL, release, custom tags) with counts, to spot what its events have in common', inputSchema: { type: 'object', required: ['projectId', 'issueId'], properties: { projectId: { type: 'string' }, issueId: { type: 'string' } } } },
  { name: 'get_reproduction_pack', description: 'Get redacted AI-friendly reproduction context for an issue event', inputSchema: { type: 'object', required: ['projectId', 'issueId'], properties: { projectId: { type: 'string' }, issueId: { type: 'string' }, eventId: { type: 'string' } } } },
  { name: 'trigger_autofix', description: 'Queue an isolated coding Agent run for an issue', inputSchema: { type: 'object', required: ['projectId', 'issueId'], properties: { projectId: { type: 'string' }, issueId: { type: 'string' } } } },
  { name: 'mark_issue_resolved', description: 'Mark an issue resolved', inputSchema: { type: 'object', required: ['projectId', 'issueId'], properties: { projectId: { type: 'string' }, issueId: { type: 'string' } } } },
];

const TOOL_PERMISSIONS: Record<string, Permission> = {
  list_unresolved_issues: 'issue:read',
  get_issue_tags: 'issue:read',
  get_reproduction_pack: 'issue:read',
  trigger_autofix: 'agent:run',
  mark_issue_resolved: 'issue:write',
};

export function registerMcp(app: FastifyInstance, store: Store, auth: Auth, agentEnabled: boolean): void {
  app.post('/api/mcp', { preHandler: auth.require() }, async (request, reply) => {
    const principal = request.principal!;
    const body = request.body as { jsonrpc?: string; id?: string | number; method?: string; params?: Record<string, unknown> };
    if (body.jsonrpc !== '2.0' || !body.method) return reply.code(400).send(rpcError(body.id, -32600, 'Invalid JSON-RPC request'));
    if (!body.id) return reply.code(202).send();
    if (body.method === 'initialize') return { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'tracespider', version: '0.1.0' } } };
    if (body.method === 'tools/list') return { jsonrpc: '2.0', id: body.id, result: { tools: tools.filter((tool) => principal.permissions.has(TOOL_PERMISSIONS[tool.name])) } };
    if (body.method !== 'tools/call') return rpcError(body.id, -32601, 'Method not found');
    const name = String(body.params?.name ?? '');
    const args = (body.params?.arguments ?? {}) as { projectId?: string; issueId?: string; eventId?: string; limit?: number; query?: string; sort?: IssueSort };
    const permission = TOOL_PERMISSIONS[name];
    if (!permission) return toolError(body.id, `Unknown tool: ${name}`);
    if (!principal.permissions.has(permission)) return toolError(body.id, `Missing permission: ${permission}`);
    try {
      const project = args.projectId && auth.canAccessProject(principal, args.projectId) ? await store.getProject(args.projectId) : null;
      if (!project) return toolError(body.id, 'Project not found');
      if (name === 'list_unresolved_issues') {
        const sort = args.sort && ['last_seen', 'first_seen', 'events', 'users'].includes(args.sort) ? args.sort : undefined;
        const issues = await store.listIssues(project.id, { status: 'unresolved', query: typeof args.query === 'string' ? args.query : undefined, sort, limit: Math.min(args.limit ?? 20, 100) });
        return toolResult(body.id, issues);
      }
      const issue = args.issueId ? await store.getIssue(project.id, args.issueId) : null;
      if (!issue) return toolError(body.id, 'Issue not found');
      if (name === 'get_issue_tags') return toolResult(body.id, await store.issueTags(project.id, issue.id));
      if (name === 'get_reproduction_pack') {
        const event = await store.getEvent(project.id, issue.id, args.eventId ?? issue.last_event_id);
        if (!event) return toolError(body.id, 'Event not found');
        const [recent, related, replay] = await Promise.all([
          store.listEvents(project.id, issue.id, 128),
          event.trace_id ? store.getTraceEvents(project.id, event.trace_id, event.event_id) : Promise.resolve([]),
          store.getReplayContext(project.id, event),
        ]);
        return toolResult(body.id, formatAiContext(issue, event, recent, related, replay));
      }
      if (name === 'mark_issue_resolved') {
        const updated = await store.updateIssueStatus(project.id, issue.id, 'resolved');
        await auth.audit(request, 'issue.status_changed', issue.id, { projectId: project.id, status: 'resolved', via: 'mcp' });
        return toolResult(body.id, updated);
      }
      if (name === 'trigger_autofix') {
        if (!agentEnabled && !project.settings.agent?.command) return toolError(body.id, 'Agent is not configured for this project');
        const run = await store.createAgentRun(project, issue, issue.last_event_id, 'manual');
        await auth.audit(request, 'agent.triggered', issue.id, { projectId: project.id, runId: run.id, via: 'mcp' });
        return toolResult(body.id, run);
      }
      return toolError(body.id, `Unknown tool: ${name}`);
    } catch (error) { return toolError(body.id, error instanceof Error ? error.message : String(error)); }
  });
}

function toolResult(id: string | number | undefined, value: unknown) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], structuredContent: typeof value === 'string' ? { text: value } : value } };
}
function toolError(id: string | number | undefined, message: string) { return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: message }], isError: true } }; }
function rpcError(id: string | number | undefined, code: number, message: string) { return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }; }
