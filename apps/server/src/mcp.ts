import { formatAiContext } from '@tracespider/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Store } from './store.js';

const tools = [
  { name: 'list_unresolved_issues', description: 'List unresolved TraceSpider issues for a project', inputSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'string' }, limit: { type: 'number' } } } },
  { name: 'get_reproduction_pack', description: 'Get redacted AI-friendly reproduction context for an issue event', inputSchema: { type: 'object', required: ['projectId', 'issueId'], properties: { projectId: { type: 'string' }, issueId: { type: 'string' }, eventId: { type: 'string' } } } },
  { name: 'trigger_autofix', description: 'Queue an isolated coding Agent run for an issue', inputSchema: { type: 'object', required: ['projectId', 'issueId'], properties: { projectId: { type: 'string' }, issueId: { type: 'string' } } } },
  { name: 'mark_issue_resolved', description: 'Mark an issue resolved', inputSchema: { type: 'object', required: ['projectId', 'issueId'], properties: { projectId: { type: 'string' }, issueId: { type: 'string' } } } },
];

export function registerMcp(app: FastifyInstance, store: Store, auth: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>, agentEnabled: boolean): void {
  app.post('/api/mcp', { preHandler: auth }, async (request, reply) => {
    const body = request.body as { jsonrpc?: string; id?: string | number; method?: string; params?: Record<string, unknown> };
    if (body.jsonrpc !== '2.0' || !body.method) return reply.code(400).send(rpcError(body.id, -32600, 'Invalid JSON-RPC request'));
    if (!body.id) return reply.code(202).send();
    if (body.method === 'initialize') return { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'tracespider', version: '0.1.0' } } };
    if (body.method === 'tools/list') return { jsonrpc: '2.0', id: body.id, result: { tools } };
    if (body.method !== 'tools/call') return rpcError(body.id, -32601, 'Method not found');
    const name = String(body.params?.name ?? '');
    const args = (body.params?.arguments ?? {}) as { projectId?: string; issueId?: string; eventId?: string; limit?: number };
    try {
      const project = args.projectId ? await store.getProject(args.projectId) : null;
      if (!project) return toolError(body.id, 'Project not found');
      if (name === 'list_unresolved_issues') {
        const issues = await store.listIssues(project.id, { status: 'unresolved', limit: Math.min(args.limit ?? 20, 100) });
        return toolResult(body.id, issues);
      }
      const issue = args.issueId ? await store.getIssue(project.id, args.issueId) : null;
      if (!issue) return toolError(body.id, 'Issue not found');
      if (name === 'get_reproduction_pack') {
        const event = await store.getEvent(project.id, issue.id, args.eventId ?? issue.last_event_id);
        if (!event) return toolError(body.id, 'Event not found');
        const [recent, related] = await Promise.all([store.listEvents(project.id, issue.id, 128), event.trace_id ? store.getTraceEvents(project.id, event.trace_id, event.event_id) : Promise.resolve([])]);
        return toolResult(body.id, formatAiContext(issue, event, recent, related));
      }
      if (name === 'mark_issue_resolved') return toolResult(body.id, await store.updateIssueStatus(project.id, issue.id, 'resolved'));
      if (name === 'trigger_autofix') {
        if (!agentEnabled && !project.settings.agent?.command) return toolError(body.id, 'Agent is not configured for this project');
        return toolResult(body.id, await store.createAgentRun(project, issue, issue.last_event_id, 'manual'));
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
