import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Store } from '../store.js';
import type { Auth } from './routes.js';
import type { AuthStore, TeamRecord, UserRecord } from './store.js';

const SLUG = /^[a-z\d][a-z\d-]{0,49}$/;

export function slugify(name: string): string {
  return name.normalize('NFKD').toLowerCase().replace(/[^a-z\d]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '');
}

function teamInput(body: { name?: unknown; slug?: unknown }, current?: TeamRecord): { name: string; slug: string } | { error: string } {
  const name = body.name === undefined ? current?.name : typeof body.name === 'string' ? body.name.trim().slice(0, 100) : '';
  if (!name) return { error: 'name is required' };
  const slug = body.slug === undefined ? current?.slug ?? slugify(name) : typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : '';
  if (!SLUG.test(slug)) return { error: 'slug may only contain lowercase letters, digits, and dashes, and must start with a letter or digit (at most 50 characters)' };
  return { name, slug };
}

export function publicTeam(team: TeamRecord, users: UserRecord[], projectVisible: (projectId: string) => boolean) {
  return {
    id: team.id, slug: team.slug, name: team.name, createdAt: team.created_at,
    members: team.member_ids.map((id) => users.find((user) => user.id === id)).filter((user): user is UserRecord => Boolean(user))
      .map((user) => ({ id: user.id, name: user.name, email: user.email, disabled: Boolean(user.disabled_at) })),
    projectIds: team.project_ids.filter(projectVisible),
  };
}

/**
 * Teams group members. When project access is limited to teams, members and viewers see only the projects of their
 * teams; issues can be assigned to a team, and email alerts can go to a team's members.
 */
export function registerTeams(app: FastifyInstance, { auth, authStore, store }: { auth: Auth; authStore: AuthStore; store: Store }): void {
  const manage = auth.require('member:manage', { sessionOnly: true });
  const findTeam = async (request: FastifyRequest, reply: FastifyReply): Promise<TeamRecord | undefined> => {
    const team = await authStore.getTeam((request.params as { teamId: string }).teamId);
    if (!team) { await reply.code(404).send({ error: 'Team not found' }); return undefined; }
    return team;
  };
  const respond = async (request: FastifyRequest, id: string) => {
    const [team, users] = await Promise.all([authStore.getTeam(id), authStore.listUsers()]);
    return { team: publicTeam(team!, users, (projectId) => auth.canAccessProject(request.principal!, projectId)) };
  };

  app.get('/api/v1/teams', { preHandler: auth.require('project:read') }, async (request) => {
    const [teams, users] = await Promise.all([authStore.listTeams(), authStore.listUsers()]);
    return { teams: teams.map((team) => publicTeam(team, users, (projectId) => auth.canAccessProject(request.principal!, projectId))), projectAccess: await auth.projectAccess() };
  });

  app.post('/api/v1/teams', { preHandler: manage }, async (request, reply) => {
    const input = teamInput((request.body ?? {}) as { name?: unknown; slug?: unknown });
    if ('error' in input) return reply.code(400).send(input);
    const team = await authStore.createTeam(input);
    if (!team) return reply.code(409).send({ error: `A team with the slug "${input.slug}" already exists` });
    await auth.audit(request, 'team.created', team.slug, { teamId: team.id, name: team.name });
    return reply.code(201).send(await respond(request, team.id));
  });

  app.patch('/api/v1/teams/:teamId', { preHandler: manage }, async (request, reply) => {
    const team = await findTeam(request, reply); if (!team) return;
    const input = teamInput((request.body ?? {}) as { name?: unknown; slug?: unknown }, team);
    if ('error' in input) return reply.code(400).send(input);
    if (!await authStore.updateTeam(team.id, input)) return reply.code(409).send({ error: `A team with the slug "${input.slug}" already exists` });
    await auth.audit(request, 'team.updated', input.slug, { teamId: team.id, name: input.name, previousSlug: team.slug !== input.slug ? team.slug : undefined });
    return respond(request, team.id);
  });

  app.delete('/api/v1/teams/:teamId', { preHandler: manage }, async (request, reply) => {
    const team = await findTeam(request, reply); if (!team) return;
    await authStore.deleteTeam(team.id);
    await auth.audit(request, 'team.deleted', team.slug, { teamId: team.id, members: team.member_ids.length, projects: team.project_ids.length });
    return reply.code(204).send();
  });

  app.put('/api/v1/teams/:teamId/members/:userId', { preHandler: manage }, async (request, reply) => {
    const team = await findTeam(request, reply); if (!team) return;
    const user = await authStore.getUser((request.params as { userId: string }).userId);
    if (!user) return reply.code(404).send({ error: 'User not found' });
    if (await authStore.addTeamMember(team.id, user.id)) await auth.audit(request, 'team.member_added', team.slug, { teamId: team.id, user: user.email });
    return respond(request, team.id);
  });

  app.delete('/api/v1/teams/:teamId/members/:userId', { preHandler: manage }, async (request, reply) => {
    const team = await findTeam(request, reply); if (!team) return;
    const { userId } = request.params as { userId: string };
    if (!await authStore.removeTeamMember(team.id, userId)) return reply.code(404).send({ error: 'The account is not a member of this team' });
    await auth.audit(request, 'team.member_removed', team.slug, { teamId: team.id, user: (await authStore.getUser(userId))?.email ?? userId });
    return respond(request, team.id);
  });

  app.put('/api/v1/teams/:teamId/projects/:projectId', { preHandler: manage }, async (request, reply) => {
    const team = await findTeam(request, reply); if (!team) return;
    const project = await store.getProject((request.params as { projectId: string }).projectId);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    if (await authStore.addTeamProject(team.id, project.id)) await auth.audit(request, 'team.project_added', team.slug, { teamId: team.id, projectId: project.id, project: project.name });
    return respond(request, team.id);
  });

  app.delete('/api/v1/teams/:teamId/projects/:projectId', { preHandler: manage }, async (request, reply) => {
    const team = await findTeam(request, reply); if (!team) return;
    const { projectId } = request.params as { projectId: string };
    if (!await authStore.removeTeamProject(team.id, projectId)) return reply.code(404).send({ error: 'The team has no access to this project' });
    await auth.audit(request, 'team.project_removed', team.slug, { teamId: team.id, projectId });
    return respond(request, team.id);
  });
}
