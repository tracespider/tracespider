import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Store } from '../src/store.js';
import { Client, MemoryMailer, newApp, setupOwner, type App } from './helpers.js';

type Team = { id: string; slug: string; name: string; members: Array<{ id: string; email: string }>; projectIds: string[] };

describe('teams and project access', () => {
  let app: App;
  let owner: Client;
  let mailer: MemoryMailer;
  const clients: Record<string, Client> = {};
  const ids: Record<string, string> = {};
  let web: { id: string; public_key: string };
  let api: { id: string; public_key: string };
  let checkout: Team;

  /** Invites an account with the given role (and teams) and signs it in. */
  const join = async (name: string, role: string, teamIds?: string[]) => {
    const invite = await owner.request('POST', '/api/v1/invites', { email: `${name}@example.com`, role, teamIds, sendEmail: false });
    assert.equal(invite.status, 201, JSON.stringify(invite.body));
    const client = new Client(app);
    const accepted = await client.request('POST', '/api/v1/auth/invite/accept', { token: new URL(invite.body.url).hash.slice('#token='.length), name, password: `${name} password!` });
    assert.equal(accepted.status, 201);
    clients[name] = client;
    ids[name] = accepted.body.user.id;
    return client;
  };
  const projectIds = async (client: Client, headers?: Record<string, string>) => ((await client.request('GET', '/api/v1/projects', undefined, headers)).body.projects as Array<{ id: string }>).map((project) => project.id).sort();
  const issueIn = async (project: { id: string; public_key: string }, message: string) => {
    const response = await app.inject({ method: 'POST', url: `/api/v1/${project.id}/events`, headers: { 'content-type': 'application/json', 'x-tracespider-key': project.public_key }, payload: JSON.stringify({ message, level: 'error' }) });
    assert.equal(response.statusCode, 202);
    return (await (app.store as Store).listIssues(project.id, { status: 'all', query: message, limit: 1 }))[0];
  };

  before(async () => {
    mailer = new MemoryMailer();
    app = await newApp({ mailer, publicUrl: 'http://tracespider.test' });
    owner = await setupOwner(app);
    web = (await owner.request('POST', '/api/v1/projects', { name: 'Web' })).body.project;
    api = (await owner.request('POST', '/api/v1/projects', { name: 'API' })).body.project;
  });
  after(() => app.close());

  it('creates teams with unique slugs and manages members and projects', async () => {
    const created = await owner.request('POST', '/api/v1/teams', { name: 'Checkout Squad' });
    assert.equal(created.status, 201);
    checkout = created.body.team;
    assert.equal(checkout.slug, 'checkout-squad');
    assert.equal((await owner.request('POST', '/api/v1/teams', { name: 'Other', slug: 'checkout-squad' })).status, 409);
    assert.equal((await owner.request('POST', '/api/v1/teams', { name: 'Bad', slug: '-Bad Slug' })).status, 400);
    assert.equal((await owner.request('POST', '/api/v1/teams', { name: '  ' })).status, 400);
    const renamed = await owner.request('PATCH', `/api/v1/teams/${checkout.id}`, { slug: 'checkout' });
    assert.equal(renamed.body.team.slug, 'checkout');
    assert.equal(renamed.body.team.name, 'Checkout Squad');

    await join('member', 'member', [checkout.id]);
    await join('viewer', 'viewer');
    await join('admin', 'admin');
    assert.equal((await owner.request('POST', '/api/v1/invites', { email: 'x@example.com', role: 'member', teamIds: ['nope'] })).status, 400);
    const withProject = await owner.request('PUT', `/api/v1/teams/${checkout.id}/projects/${web.id}`);
    assert.deepEqual(withProject.body.team.projectIds, [web.id]);
    assert.deepEqual(withProject.body.team.members.map((member: { email: string }) => member.email), ['member@example.com']);
    assert.equal((await owner.request('PUT', `/api/v1/teams/${checkout.id}/members/nobody`)).status, 404);
    assert.equal((await owner.request('PUT', `/api/v1/teams/${checkout.id}/projects/nothing`)).status, 404);
    // Only owners and admins manage teams.
    assert.equal((await clients.member.request('POST', '/api/v1/teams', { name: 'Mine' })).status, 403);
    assert.equal((await clients.member.request('PUT', `/api/v1/teams/${checkout.id}/members/${ids.viewer}`)).status, 403);
    assert.equal((await clients.member.request('GET', '/api/v1/teams')).status, 200);
  });

  it('keeps every project visible until access is limited to teams', async () => {
    assert.deepEqual(await projectIds(clients.member), [web.id, api.id].sort());
    assert.equal((await clients.member.request('PATCH', '/api/v1/instance/settings', { projectAccess: 'teams' })).status, 403);
    assert.equal((await clients.admin.request('PATCH', '/api/v1/instance/settings', { projectAccess: 'teams' })).status, 403);
    assert.equal((await owner.request('PATCH', '/api/v1/instance/settings', { projectAccess: 'closed' })).status, 400);
    const changed = await owner.request('PATCH', '/api/v1/instance/settings', { projectAccess: 'teams' });
    assert.deepEqual(changed.body, { require2fa: false, projectAccess: 'teams' });
    assert.equal((await owner.request('GET', '/api/v1/instance/settings')).body.projectAccess, 'teams');

    assert.deepEqual(await projectIds(clients.member), [web.id]);
    assert.deepEqual(await projectIds(clients.viewer), []);
    assert.deepEqual(await projectIds(clients.admin), [web.id, api.id].sort());
    assert.deepEqual(await projectIds(owner), [web.id, api.id].sort());
    const denied = await clients.member.request('GET', `/api/v1/projects/${api.id}/issues`);
    assert.equal(denied.status, 403);
    assert.match(denied.body.error, /add you to one of its teams/);
    assert.equal((await clients.member.request('GET', `/api/v1/projects/${web.id}/issues`)).status, 200);
    // Team lists only show projects the caller can see.
    await owner.request('PUT', `/api/v1/teams/${checkout.id}/projects/${api.id}`);
    await owner.request('DELETE', `/api/v1/teams/${checkout.id}/projects/${api.id}`);
    assert.deepEqual(((await clients.viewer.request('GET', '/api/v1/teams')).body.teams as Team[])[0].projectIds, []);
  });

  it('applies membership changes on the next request', async () => {
    await owner.request('PUT', `/api/v1/teams/${checkout.id}/members/${ids.viewer}`);
    assert.deepEqual(await projectIds(clients.viewer), [web.id]);
    await owner.request('DELETE', `/api/v1/teams/${checkout.id}/members/${ids.viewer}`);
    assert.deepEqual(await projectIds(clients.viewer), []);
    assert.equal((await owner.request('DELETE', `/api/v1/teams/${checkout.id}/members/${ids.viewer}`)).status, 404);
  });

  it('limits API tokens to what their owner can see', async () => {
    const all = await clients.member.request('POST', '/api/v1/tokens', { name: 'all', scopes: ['project:read', 'issue:read'] });
    const bearer = { authorization: `Bearer ${all.body.token}` };
    const tokenClient = new Client(app);
    assert.deepEqual(await projectIds(tokenClient, bearer), [web.id]);
    assert.equal((await tokenClient.request('GET', `/api/v1/projects/${api.id}/issues`, undefined, bearer)).status, 403);
    // A member can't create a token for a project they can't see.
    assert.equal((await clients.member.request('POST', '/api/v1/tokens', { name: 'api', scopes: ['issue:read'], projectIds: [api.id] })).status, 400);
    // A token restricted to a project keeps working only while the team has access.
    const webOnly = await clients.member.request('POST', '/api/v1/tokens', { name: 'web', scopes: ['project:read'], projectIds: [web.id] });
    const webBearer = { authorization: `Bearer ${webOnly.body.token}` };
    await owner.request('DELETE', `/api/v1/teams/${checkout.id}/projects/${web.id}`);
    assert.deepEqual(await projectIds(tokenClient, webBearer), []);
    await owner.request('PUT', `/api/v1/teams/${checkout.id}/projects/${web.id}`);
    assert.deepEqual(await projectIds(tokenClient, webBearer), [web.id]);
  });

  it('assigns issues to teams that can see the project, and searches by team', async () => {
    const issue = await issueIn(web, 'cart total is undefined');
    const other = await issueIn(web, 'payment declined');
    const platform = (await owner.request('POST', '/api/v1/teams', { name: 'Platform' })).body.team as Team;
    const patch = (body: unknown, client = clients.member, id = issue.id) => client.request('PATCH', `/api/v1/projects/${web.id}/issues/${id}`, body);

    // Only teams and accounts that can open the project are offered and accepted.
    const offered = (await clients.member.request('GET', `/api/v1/assignees?projectId=${web.id}`)).body;
    assert.deepEqual(offered.teams.map((team: Team) => team.slug), ['checkout']);
    assert.deepEqual(offered.assignees.map((user: { email: string }) => user.email).sort(), ['admin@example.com', 'member@example.com', 'owner@example.com']);
    assert.equal((await clients.member.request('GET', `/api/v1/assignees?projectId=${api.id}`)).status, 403);
    assert.match((await patch({ assignee: `team:${platform.id}` })).body.error, /no access to this project/);
    assert.match((await patch({ assignee: ids.viewer })).body.error, /cannot access this project/);
    assert.match((await patch({ assignee: 'team:missing' })).body.error, /existing team/);

    const assigned = await patch({ assignee: `team:${checkout.id}` });
    assert.equal(assigned.status, 200);
    assert.equal(assigned.body.issue.assignee_team_id, checkout.id);
    assert.equal(assigned.body.issue.assignee_id, undefined);
    const search = async (query: string) => ((await clients.member.request('GET', `/api/v1/projects/${web.id}/issues?status=all&query=${encodeURIComponent(query)}`)).body.issues as Array<{ id: string }>).map((item) => item.id);
    assert.deepEqual(await search('assigned:#checkout'), [issue.id]);
    assert.deepEqual(await search('assigned:my_teams'), [issue.id]);
    assert.deepEqual(await search('is:assigned'), [issue.id]);
    assert.deepEqual(await search('is:unassigned'), [other.id]);
    assert.deepEqual(await search('!assigned:#checkout'), [other.id]);
    assert.deepEqual(await search('assigned:me'), []);
    assert.deepEqual((await clients.admin.request('GET', `/api/v1/projects/${web.id}/issues?status=all&query=assigned:my_teams`)).body.issues, []);

    // Assigning an account replaces the team.
    const person = await patch({ assignee: ids.member });
    assert.equal(person.body.issue.assignee_id, ids.member);
    assert.equal(person.body.issue.assignee_team_id, undefined);
    await patch({ assignee: `team:${checkout.id}` });
    const audit = (await owner.request('GET', '/api/v1/audit-logs')).body.entries as Array<{ action: string; metadata: Record<string, unknown> }>;
    assert.deepEqual(audit.find((entry) => entry.action === 'issue.assigned')?.metadata, { projectId: web.id, assigneeId: null, assigneeTeamId: checkout.id });
    assert.ok(audit.some((entry) => entry.action === 'team.created'));
    assert.ok(audit.some((entry) => entry.action === 'team.project_added'));
  });

  it('emails the active members of a team', async () => {
    const created = await owner.request('POST', `/api/v1/projects/${web.id}/alert-rules`, { name: 'To checkout', triggers: ['new'], channels: [{ type: 'email', teams: [checkout.id], recipients: ['lead@example.com'] }] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body.rule.channels[0].teams, [checkout.id]);
    assert.equal((await owner.request('POST', `/api/v1/projects/${web.id}/alert-rules`, { name: 'x', triggers: ['new'], channels: [{ type: 'email', teams: ['unknown'] }] })).status, 400);
    assert.equal((await owner.request('POST', `/api/v1/projects/${web.id}/alert-rules`, { name: 'x', triggers: ['new'], channels: [{ type: 'email' }] })).status, 400);

    await owner.request('PUT', `/api/v1/teams/${checkout.id}/members/${ids.viewer}`);
    await owner.request('PATCH', `/api/v1/users/${ids.viewer}`, { disabled: true });
    const tested = await owner.request('POST', `/api/v1/projects/${web.id}/alert-rules/${created.body.rule.id}/test`);
    assert.deepEqual(tested.body.results.map((result: { ok: boolean }) => result.ok), [true]);
    assert.deepEqual(mailer.messages.at(-1)!.to, ['lead@example.com', 'member@example.com']);

    // A channel whose teams have no active members fails instead of sending nothing silently.
    const empty = (await owner.request('POST', '/api/v1/teams', { name: 'Empty' })).body.team as Team;
    const rule = await owner.request('POST', `/api/v1/projects/${web.id}/alert-rules`, { name: 'Empty', triggers: ['new'], channels: [{ type: 'email', teams: [empty.id] }] });
    const failed = await owner.request('POST', `/api/v1/projects/${web.id}/alert-rules/${rule.body.rule.id}/test`);
    assert.match(failed.body.results[0].error, /no active members/);
    // Edits that omit a field keep it; an empty list clears it.
    const edited = await owner.request('PATCH', `/api/v1/projects/${web.id}/alert-rules/${created.body.rule.id}`, { channels: [{ id: created.body.rule.channels[0].id, type: 'email', recipients: [] }] });
    assert.deepEqual(edited.body.rule.channels[0], { id: created.body.rule.channels[0].id, type: 'email', recipients: [], teams: [checkout.id] });
  });

  it('creates projects for teams, and deleting a team removes its access and assignments', async () => {
    const created = await owner.request('POST', '/api/v1/projects', { name: 'Mobile', teamIds: [checkout.id] });
    assert.equal(created.status, 201);
    assert.equal((await owner.request('POST', '/api/v1/projects', { name: 'X', teamIds: ['missing'] })).status, 400);
    assert.ok((await projectIds(clients.member)).includes(created.body.project.id));

    const [issue] = await (app.store as Store).listIssues(web.id, { status: 'all', query: 'assigned:#checkout', limit: 1 });
    assert.equal(issue.assignee_team_id, checkout.id);
    assert.equal((await owner.request('DELETE', `/api/v1/teams/${checkout.id}`)).status, 204);
    assert.equal((await owner.request('DELETE', `/api/v1/teams/${checkout.id}`)).status, 404);
    assert.equal((await (app.store as Store).getIssue(web.id, issue.id))!.assignee_team_id, undefined);
    assert.deepEqual(await projectIds(clients.member), []);

    // Back to open access: everyone sees every project again.
    await owner.request('PATCH', '/api/v1/instance/settings', { projectAccess: 'open' });
    assert.equal((await projectIds(clients.member)).length, 3);
  });
});
