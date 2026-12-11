import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomToken, safeEqual, sha256 } from './crypto.js';
import { isRole, type Role } from './permissions.js';
import { normalizeEmail, validEmail, type Auth } from './routes.js';
import type { AuthStore, TeamRecord, UserRecord } from './store.js';
import { slugify } from './teams.js';

const TOKEN_HASH = 'scim_token_hash';
const TOKEN_CREATED = 'scim_token_created_at';
const USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
const GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const LIST_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error';
const MAX_RESULTS = 200;
const CONTENT_TYPE = 'application/scim+json; charset=utf-8';

class ScimError extends Error {
  constructor(readonly status: number, message: string, readonly scimType?: string) { super(message); }
}

type Json = Record<string, unknown>;
interface UserChange { userName?: string; email?: string; name?: string; active?: boolean; externalId?: string | null; role?: Exclude<Role, 'owner'> }
interface NameParts { formatted?: string; givenName?: string; familyName?: string; displayName?: string }

/**
 * SCIM 2.0 (RFC 7643/7644) provisioning at /scim/v2 for identity providers such as Okta and Microsoft Entra ID: Users
 * are accounts and Groups are teams. Requests authenticate with one instance-wide bearer token created by an owner.
 */
export function registerScim(app: FastifyInstance, { auth, authStore, publicUrl }: { auth: Auth; authStore: AuthStore; publicUrl?: string }): void {
  const publicBase = publicUrl?.replace(/\/+$/, '');
  const baseUrl = (request: FastifyRequest) => `${publicBase ?? `${request.protocol}://${request.host}`}/scim/v2`;
  const manageInstance = auth.require('instance:manage', { sessionOnly: true });

  // ---- Token management, for owners in the dashboard ----
  app.get('/api/v1/instance/scim', { preHandler: manageInstance }, async (request) => {
    const createdAt = await authStore.getSetting(TOKEN_CREATED);
    return { enabled: Boolean(await authStore.getSetting(TOKEN_HASH)), createdAt: createdAt || null, baseUrl: baseUrl(request) };
  });
  app.post('/api/v1/instance/scim/token', { preHandler: manageInstance }, async (request, reply) => {
    const token = `tss_${randomToken()}`;
    const createdAt = new Date().toISOString();
    const replaced = Boolean(await authStore.getSetting(TOKEN_HASH));
    await authStore.setSetting(TOKEN_HASH, sha256(token));
    await authStore.setSetting(TOKEN_CREATED, createdAt);
    await auth.audit(request, replaced ? 'scim.token_rotated' : 'scim.token_created', null);
    return reply.code(201).send({ token, createdAt, baseUrl: baseUrl(request) });
  });
  app.delete('/api/v1/instance/scim/token', { preHandler: manageInstance }, async (request, reply) => {
    if (!await authStore.getSetting(TOKEN_HASH)) return reply.code(404).send({ error: 'SCIM provisioning is not enabled' });
    await authStore.setSetting(TOKEN_HASH, '');
    await authStore.setSetting(TOKEN_CREATED, '');
    await auth.audit(request, 'scim.token_revoked', null);
    return reply.code(204).send();
  });

  // ---- The SCIM API ----
  void app.register(async (scim) => {
    // application/json bodies use the app's JSON parser.
    scim.addContentTypeParser('application/scim+json', { parseAs: 'string' }, (_request, body, done) => {
      try { done(null, body ? JSON.parse(String(body)) : {}); } catch { done(new ScimError(400, 'The request body is not valid JSON', 'invalidSyntax')); }
    });
    scim.addHook('onRequest', async (request) => {
      const match = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '');
      const stored = await authStore.getSetting(TOKEN_HASH);
      if (!stored || !match || !safeEqual(sha256(match[1]), stored)) throw new ScimError(401, 'A valid SCIM bearer token is required');
    });
    scim.addHook('onSend', async (_request, reply, payload) => {
      reply.header('cache-control', 'no-store');
      return payload;
    });
    scim.setErrorHandler(async (error, request, reply) => {
      const status = error instanceof ScimError ? error.status : (error as { statusCode?: number }).statusCode ?? 500;
      if (status >= 500) request.log.error(error);
      if (status === 401) reply.header('www-authenticate', 'Bearer realm="TraceSpider SCIM"');
      const detail = status >= 500 ? 'Internal server error' : (error as Error).message;
      return reply.code(status).type(CONTENT_TYPE).send({ schemas: [ERROR_SCHEMA], status: String(status), ...(error instanceof ScimError && error.scimType ? { scimType: error.scimType } : {}), detail });
    });
    scim.setNotFoundHandler(async (_request, reply) => reply.code(404).type(CONTENT_TYPE).send({ schemas: [ERROR_SCHEMA], status: '404', detail: 'Not found' }));

    const audit = (request: FastifyRequest, action: string, target: string | null, metadata?: Record<string, unknown>) =>
      authStore.audit({ actorUserId: null, actor: 'scim', action, target, ip: request.ip, metadata });
    const send = (reply: FastifyReply, body: unknown, status = 200) => reply.code(status).type(CONTENT_TYPE).send(body);

    scim.get('/ServiceProviderConfig', async (request, reply) => send(reply, serviceProviderConfig(baseUrl(request))));
    scim.get('/ResourceTypes', async (request, reply) => send(reply, list(resourceTypes(baseUrl(request)), 1)));
    scim.get('/ResourceTypes/:name', async (request, reply) => {
      const type = resourceTypes(baseUrl(request)).find((item) => item.id === (request.params as { name: string }).name);
      if (!type) throw new ScimError(404, 'Resource type not found');
      return send(reply, type);
    });
    scim.get('/Schemas', async (request, reply) => send(reply, list(schemas(baseUrl(request)), 1)));
    scim.get('/Schemas/:id', async (request, reply) => {
      const schema = schemas(baseUrl(request)).find((item) => item.id === (request.params as { id: string }).id);
      if (!schema) throw new ScimError(404, 'Schema not found');
      return send(reply, schema);
    });

    // ---- Users ----
    const userResource = async (request: FastifyRequest, user: UserRecord, teams?: TeamRecord[]) => scimUser(user, teams ?? await authStore.listTeams(), baseUrl(request));
    const findUser = async (request: FastifyRequest) => {
      const user = await authStore.getUser((request.params as { id: string }).id);
      if (!user) throw new ScimError(404, 'User not found');
      return user;
    };

    scim.get('/Users', async (request, reply) => {
      const query = request.query as Record<string, string | undefined>;
      const filter = parseFilter(query.filter);
      const [users, teams] = await Promise.all([authStore.listUsers(), authStore.listTeams()]);
      const matching = filter ? users.filter((user) => userMatches(user, filter)) : users;
      const { start, count } = paging(query);
      return send(reply, list(matching.slice(start - 1, start - 1 + count).map((user) => scimUser(user, teams, baseUrl(request))), start, matching.length));
    });

    scim.get('/Users/:id', async (request, reply) => send(reply, await userResource(request, await findUser(request))));

    scim.post('/Users', async (request, reply) => {
      const change = userChange(body(request), true);
      const email = change.email!;
      const existing = await authStore.getUserByEmail(email);
      let user: UserRecord;
      if (existing) {
        // An account that a person or an invite created is adopted; one that another SCIM identity manages is a conflict.
        if (existing.scim_external_id || existing.scim_user_name) throw new ScimError(409, `A user with the email ${email} already exists`, 'uniqueness');
        user = existing;
        await applyUserChange(user, { ...change, email: undefined }, request);
        await audit(request, 'scim.user_linked', user.email, { userId: user.id });
      } else {
        user = await authStore.createUser({ email, name: change.name ?? email.split('@')[0], passwordHash: null, role: change.role ?? 'viewer' });
        await authStore.updateUser(user.id, { scim_user_name: change.userName ?? null, scim_external_id: change.externalId ?? null, ...(change.active === false ? { disabled_at: new Date().toISOString() } : {}) });
        await audit(request, 'scim.user_created', user.email, { userId: user.id, role: user.role, active: change.active !== false });
      }
      const resource = await userResource(request, (await authStore.getUser(user.id))!);
      return reply.header('location', resource.meta.location).code(201).type(CONTENT_TYPE).send(resource);
    });

    scim.put('/Users/:id', async (request, reply) => {
      const user = await findUser(request);
      const change = userChange(body(request), true);
      if (change.externalId === undefined) change.externalId = null;
      await applyUserChange(user, change, request);
      return send(reply, await userResource(request, (await authStore.getUser(user.id))!));
    });

    scim.patch('/Users/:id', async (request, reply) => {
      const user = await findUser(request);
      await applyUserChange(user, userPatch(body(request), user), request);
      return send(reply, await userResource(request, (await authStore.getUser(user.id))!));
    });

    scim.delete('/Users/:id', async (request, reply) => {
      const user = await findUser(request);
      const result = await authStore.deleteUserKeepingOwner(user.id);
      if (result === 'last_owner') throw new ScimError(409, 'The last active owner cannot be deleted. Make another account an owner in TraceSpider first.');
      await audit(request, 'scim.user_deleted', user.email, { userId: user.id });
      return reply.code(204).send();
    });

    async function applyUserChange(user: UserRecord, change: UserChange, request: FastifyRequest): Promise<void> {
      const changed: string[] = [];
      if (change.email !== undefined && change.email !== user.email) {
        if (!await authStore.changeUserEmail(user.id, change.email)) throw new ScimError(409, `A user with the email ${change.email} already exists`, 'uniqueness');
        changed.push('email');
      }
      const update: Parameters<AuthStore['updateUser']>[1] = {};
      if (change.name !== undefined && change.name !== user.name) { update.name = change.name; changed.push('name'); }
      if (change.userName !== undefined && change.userName !== (user.scim_user_name ?? user.email)) { update.scim_user_name = change.userName; changed.push('userName'); }
      if (change.externalId !== undefined && change.externalId !== user.scim_external_id) { update.scim_external_id = change.externalId; changed.push('externalId'); }
      // Owners are managed in TraceSpider, so an identity provider can neither grant nor take away the owner role.
      if (change.role !== undefined && change.role !== user.role && user.role !== 'owner') { update.role = change.role; changed.push('role'); }
      const deactivate = change.active === false && !user.disabled_at;
      if (deactivate) update.disabled_at = new Date().toISOString();
      if (change.active === true && user.disabled_at) update.disabled_at = null;
      if (!await authStore.updateUserKeepingOwner(user.id, update)) throw new ScimError(409, 'The last active owner cannot be deactivated. Make another account an owner in TraceSpider first.');
      if (deactivate) {
        await authStore.deleteUserSessions(user.id);
        await audit(request, 'scim.user_deactivated', change.email ?? user.email, { userId: user.id });
      } else if (update.disabled_at === null) {
        await audit(request, 'scim.user_reactivated', change.email ?? user.email, { userId: user.id });
      }
      if (changed.length) await audit(request, 'scim.user_updated', change.email ?? user.email, { userId: user.id, changed, role: update.role });
    }

    // ---- Groups (teams) ----
    const groupResource = async (request: FastifyRequest, team: TeamRecord) => scimGroup(team, await authStore.listUsers(), baseUrl(request), false);
    const findTeam = async (request: FastifyRequest) => {
      const team = await authStore.getTeam((request.params as { id: string }).id);
      if (!team) throw new ScimError(404, 'Group not found');
      return team;
    };

    scim.get('/Groups', async (request, reply) => {
      const query = request.query as Record<string, string | undefined>;
      const filter = parseFilter(query.filter);
      const [teams, users] = await Promise.all([authStore.listTeams(), authStore.listUsers()]);
      const matching = filter ? teams.filter((team) => groupMatches(team, filter)) : teams;
      const { start, count } = paging(query);
      const withoutMembers = /(^|,)\s*members\s*(,|$)/i.test(query.excludedAttributes ?? '');
      return send(reply, list(matching.slice(start - 1, start - 1 + count).map((team) => scimGroup(team, users, baseUrl(request), withoutMembers)), start, matching.length));
    });

    scim.get('/Groups/:id', async (request, reply) => {
      const team = await findTeam(request);
      const withoutMembers = /(^|,)\s*members\s*(,|$)/i.test((request.query as { excludedAttributes?: string }).excludedAttributes ?? '');
      return send(reply, scimGroup(team, await authStore.listUsers(), baseUrl(request), withoutMembers));
    });

    scim.post('/Groups', async (request, reply) => {
      const input = body(request);
      const name = text(input.displayName, 'displayName', 100);
      if (!name) throw new ScimError(400, 'displayName is required', 'invalidValue');
      const teams = await authStore.listTeams();
      if (teams.some((team) => team.name.toLowerCase() === name.toLowerCase())) throw new ScimError(409, `A team named ${name} already exists`, 'uniqueness');
      const base = slugify(name) || 'team';
      let team: TeamRecord | null = null;
      for (let attempt = 1; !team && attempt <= 50; attempt++) {
        const suffix = attempt === 1 ? '' : `-${attempt}`;
        team = await authStore.createTeam({ name, slug: `${base.slice(0, 50 - suffix.length).replace(/-+$/, '')}${suffix}`, scimExternalId: text(input.externalId, 'externalId', 200) ?? null });
      }
      if (!team) throw new ScimError(409, `No free slug for the team ${name}`, 'uniqueness');
      const members = await existingUserIds(memberIds(input.members));
      if (members.length) await authStore.setTeamMembers(team.id, members);
      await audit(request, 'scim.group_created', team.slug, { teamId: team.id, name, members: members.length });
      const resource = await groupResource(request, (await authStore.getTeam(team.id))!);
      return reply.header('location', resource.meta.location).code(201).type(CONTENT_TYPE).send(resource);
    });

    scim.put('/Groups/:id', async (request, reply) => {
      const team = await findTeam(request);
      const input = body(request);
      const name = text(input.displayName, 'displayName', 100);
      if (!name) throw new ScimError(400, 'displayName is required', 'invalidValue');
      await updateGroup(request, team, { name, externalId: text(input.externalId, 'externalId', 200) ?? null, members: input.members === undefined ? undefined : { set: memberIds(input.members) } });
      return send(reply, await groupResource(request, (await authStore.getTeam(team.id))!));
    });

    scim.patch('/Groups/:id', async (request, reply) => {
      const team = await findTeam(request);
      await updateGroup(request, team, groupPatch(body(request)));
      return send(reply, await groupResource(request, (await authStore.getTeam(team.id))!));
    });

    scim.delete('/Groups/:id', async (request, reply) => {
      const team = await findTeam(request);
      await authStore.deleteTeam(team.id);
      await audit(request, 'scim.group_deleted', team.slug, { teamId: team.id, members: team.member_ids.length, projects: team.project_ids.length });
      return reply.code(204).send();
    });

    async function existingUserIds(ids: string[]): Promise<string[]> {
      const known = new Set((await authStore.listUsers()).map((user) => user.id));
      return [...new Set(ids)].filter((id) => known.has(id));
    }

    async function updateGroup(request: FastifyRequest, team: TeamRecord, change: GroupChange): Promise<void> {
      // The slug stays when the group is renamed: searches and links use it.
      if (change.name !== undefined && change.name !== team.name) {
        await authStore.updateTeam(team.id, { slug: team.slug, name: change.name });
        await audit(request, 'scim.group_updated', team.slug, { teamId: team.id, name: change.name });
      }
      if (change.externalId !== undefined && change.externalId !== team.scim_external_id) await authStore.setTeamExternalId(team.id, change.externalId);
      if (!change.members) return;
      let wanted = new Set(change.members.set ?? team.member_ids);
      for (const id of change.members.add ?? []) wanted.add(id);
      for (const id of change.members.remove ?? []) wanted.delete(id);
      if (change.members.removeAll) wanted = new Set(change.members.add ?? []);
      const { added, removed } = await authStore.setTeamMembers(team.id, await existingUserIds([...wanted]));
      if (added.length || removed.length) await audit(request, 'scim.group_members_changed', team.slug, { teamId: team.id, added: added.length, removed: removed.length });
    }
  }, { prefix: '/scim/v2' });
}

interface GroupChange { name?: string; externalId?: string | null; members?: { set?: string[]; add?: string[]; remove?: string[]; removeAll?: boolean } }

function body(request: FastifyRequest): Json {
  const value = request.body;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ScimError(400, 'The request body must be a JSON object', 'invalidSyntax');
  return value as Json;
}

function text(value: unknown, attribute: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ScimError(400, `${attribute} must be a string`, 'invalidValue');
  return value.trim().slice(0, max) || undefined;
}

/** Identity providers send booleans as JSON booleans or as "True"/"False" strings (Entra ID). */
function bool(value: unknown, attribute: string): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' && /^(true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  throw new ScimError(400, `${attribute} must be true or false`, 'invalidValue');
}

function primaryValue(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const items = value.filter((item) => item && typeof item === 'object') as Json[];
  return (items.find((item) => item.primary === true || item.primary === 'True' || item.primary === 'true') ?? items.find((item) => item.type === 'work') ?? items[0])?.value;
}

function role(value: unknown): Exclude<Role, 'owner'> | undefined {
  const raw = primaryValue(value);
  if (raw === undefined || raw === null || raw === '') return undefined;
  const name = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
  if (name === 'owner') throw new ScimError(400, 'The owner role cannot be assigned through SCIM', 'invalidValue');
  if (!isRole(name)) throw new ScimError(400, 'roles must be admin, member, or viewer', 'invalidValue');
  return name as Exclude<Role, 'owner'>;
}

function fullName(parts: NameParts): string | undefined {
  const joined = [parts.givenName, parts.familyName].filter(Boolean).join(' ');
  return (parts.displayName || parts.formatted || joined || undefined)?.slice(0, 100);
}

function nameParts(value: unknown, parts: NameParts = {}): NameParts {
  if (!value || typeof value !== 'object') return parts;
  const name = value as Json;
  return {
    ...parts,
    formatted: text(name.formatted, 'name.formatted', 100) ?? parts.formatted,
    givenName: text(name.givenName, 'name.givenName', 100) ?? parts.givenName,
    familyName: text(name.familyName, 'name.familyName', 100) ?? parts.familyName,
  };
}

/** A full User resource, as POST and PUT send it. */
function userChange(input: Json, full: boolean): UserChange {
  const userName = text(input.userName, 'userName', 254);
  if (full && !userName) throw new ScimError(400, 'userName is required', 'invalidValue');
  const emails = primaryValue(input.emails);
  const email = normalizeEmail(typeof emails === 'string' && validEmail(normalizeEmail(emails)) ? emails : userName);
  if (full && !validEmail(email)) throw new ScimError(400, 'A work email address is required: set emails, or use an email address as userName', 'invalidValue');
  const change: UserChange = { userName, email: validEmail(email) ? email : undefined };
  const name = fullName({ ...nameParts(input.name), displayName: text(input.displayName, 'displayName', 100) });
  if (name) change.name = name;
  if (input.active !== undefined) change.active = bool(input.active, 'active');
  if (input.externalId !== undefined) change.externalId = text(input.externalId, 'externalId', 200) ?? null;
  if (input.roles !== undefined) change.role = role(input.roles);
  return change;
}

/** PATCH operations on a user. Attributes that TraceSpider does not store (title, phone numbers, ...) are ignored. */
function userPatch(input: Json, user: UserRecord): UserChange {
  const change: UserChange = {};
  let parts: NameParts | undefined;
  const apply = (path: string, value: unknown, op: string) => {
    const key = path.toLowerCase();
    if (op === 'remove') {
      if (key === 'externalid') change.externalId = null;
      return;
    }
    if (key === 'active') change.active = bool(value, 'active');
    else if (key === 'username') change.userName = text(value, 'userName', 254);
    else if (key === 'externalid') change.externalId = text(value, 'externalId', 200) ?? null;
    else if (key === 'displayname') parts = { ...parts, displayName: text(value, 'displayName', 100) };
    else if (key === 'name') parts = nameParts(value, parts);
    else if (key === 'name.formatted' || key === 'name.givenname' || key === 'name.familyname') parts = nameParts({ [path.split('.')[1]]: value }, parts);
    else if (key === 'emails' || /^emails\[.*\]\.value$/.test(key) || key === 'emails.value') {
      const email = normalizeEmail(key === 'emails' ? primaryValue(value) : value);
      if (!validEmail(email)) throw new ScimError(400, 'emails must contain a valid email address', 'invalidValue');
      change.email = email;
    } else if (key === 'roles' || /^roles(\[.*\])?(\.value)?$/.test(key)) change.role = role(key === 'roles' ? value : [{ value, primary: true }]);
  };
  for (const operation of operations(input)) {
    if (operation.path) apply(operation.path, operation.value, operation.op);
    else if (operation.value && typeof operation.value === 'object' && !Array.isArray(operation.value)) {
      for (const [path, value] of Object.entries(operation.value as Json)) apply(path, value, operation.op);
    } else throw new ScimError(400, 'An operation without a path needs an object value', 'noTarget');
  }
  if (parts) {
    // Name parts that this request leaves out come from the current name, so "givenName" alone does not drop the family name.
    const [given, ...family] = user.name.split(' ');
    change.name = fullName(parts.displayName || parts.formatted ? parts : { givenName: parts.givenName ?? given, familyName: parts.familyName ?? family.join(' ') });
  }
  return change;
}

function groupPatch(input: Json): GroupChange {
  const change: GroupChange = {};
  const members: NonNullable<GroupChange['members']> = {};
  const memberFilter = (path: string) => /^members\[\s*value\s+eq\s+"([^"]+)"\s*\]$/i.exec(path)?.[1];
  for (const operation of operations(input)) {
    const path = operation.path?.trim();
    const key = path?.toLowerCase();
    if (!path) {
      if (!operation.value || typeof operation.value !== 'object' || Array.isArray(operation.value)) throw new ScimError(400, 'An operation without a path needs an object value', 'noTarget');
      const value = operation.value as Json;
      if (value.displayName !== undefined) change.name = text(value.displayName, 'displayName', 100);
      if (value.externalId !== undefined) change.externalId = text(value.externalId, 'externalId', 200) ?? null;
      if (value.members !== undefined) {
        if (operation.op === 'add') members.add = [...members.add ?? [], ...memberIds(value.members)];
        else members.set = memberIds(value.members);
      }
    } else if (key === 'displayname') {
      if (operation.op !== 'remove') change.name = text(operation.value, 'displayName', 100);
    } else if (key === 'externalid') {
      change.externalId = operation.op === 'remove' ? null : text(operation.value, 'externalId', 200) ?? null;
    } else if (key === 'members') {
      const ids = memberIds(operation.value);
      if (operation.op === 'add') members.add = [...members.add ?? [], ...ids];
      else if (operation.op === 'replace') { members.set = ids; members.add = []; members.remove = []; members.removeAll = false; }
      else if (ids.length) members.remove = [...members.remove ?? [], ...ids];
      else { members.removeAll = true; members.add = []; }
    } else if (memberFilter(path) && operation.op === 'remove') {
      members.remove = [...members.remove ?? [], memberFilter(path)!];
    } else {
      throw new ScimError(400, `Unsupported path: ${path}`, 'invalidPath');
    }
  }
  if (change.name === undefined) delete change.name;
  if (Object.keys(members).length) change.members = members;
  return change;
}

function operations(input: Json): Array<{ op: string; path?: string; value?: unknown }> {
  const items = input.Operations ?? input.operations;
  if (!Array.isArray(items) || !items.length) throw new ScimError(400, 'Operations must be a non-empty list', 'invalidSyntax');
  return items.map((item) => {
    const op = String((item as Json)?.op ?? '').toLowerCase();
    if (op !== 'add' && op !== 'replace' && op !== 'remove') throw new ScimError(400, 'op must be add, replace, or remove', 'invalidSyntax');
    const path = (item as Json).path;
    return { op, path: typeof path === 'string' && path ? path : undefined, value: (item as Json).value };
  });
}

function memberIds(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ScimError(400, 'members must be a list', 'invalidValue');
  return value.map((item) => (item && typeof item === 'object' ? (item as Json).value : item)).filter((id): id is string => typeof id === 'string' && Boolean(id));
}

interface Filter { attribute: string; value: string }

/** Supports `attribute eq "value"`, the filter identity providers use to look up a user or group before creating it. */
function parseFilter(filter: string | undefined): Filter | null {
  if (!filter?.trim()) return null;
  const match = /^\s*([A-Za-z][\w.]*)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(filter);
  if (!match) throw new ScimError(400, 'Only filters of the form attribute eq "value" are supported', 'invalidFilter');
  let value: string;
  try { value = JSON.parse(`"${match[2]}"`) as string; } catch { throw new ScimError(400, 'The filter value is not a valid string', 'invalidFilter'); }
  return { attribute: match[1].toLowerCase(), value };
}

function userMatches(user: UserRecord, filter: Filter): boolean {
  const value = filter.value.toLowerCase();
  switch (filter.attribute) {
    case 'username': return (user.scim_user_name ?? user.email).toLowerCase() === value;
    case 'externalid': return user.scim_external_id === filter.value;
    case 'emails': case 'emails.value': return user.email === value;
    case 'id': return user.id === filter.value;
    default: throw new ScimError(400, `Filtering users by ${filter.attribute} is not supported; use userName, externalId, emails.value, or id`, 'invalidFilter');
  }
}

function groupMatches(team: TeamRecord, filter: Filter): boolean {
  switch (filter.attribute) {
    case 'displayname': return team.name.toLowerCase() === filter.value.toLowerCase();
    case 'externalid': return team.scim_external_id === filter.value;
    case 'id': return team.id === filter.value;
    default: throw new ScimError(400, `Filtering groups by ${filter.attribute} is not supported; use displayName, externalId, or id`, 'invalidFilter');
  }
}

function paging(query: Record<string, string | undefined>): { start: number; count: number } {
  const start = Math.max(1, Math.floor(Number(query.startIndex) || 1));
  const count = query.count === undefined ? 100 : Math.min(MAX_RESULTS, Math.max(0, Math.floor(Number(query.count) || 0)));
  return { start, count };
}

function list(resources: unknown[], start: number, total = resources.length) {
  return { schemas: [LIST_SCHEMA], totalResults: total, startIndex: start, itemsPerPage: resources.length, Resources: resources };
}

function scimUser(user: UserRecord, teams: TeamRecord[], base: string) {
  return {
    schemas: [USER_SCHEMA], id: user.id, ...(user.scim_external_id ? { externalId: user.scim_external_id } : {}),
    userName: user.scim_user_name ?? user.email, displayName: user.name, name: { formatted: user.name },
    emails: [{ value: user.email, type: 'work', primary: true }], active: !user.disabled_at, roles: [{ value: user.role, primary: true }],
    groups: teams.filter((team) => team.member_ids.includes(user.id)).map((team) => ({ value: team.id, display: team.name, $ref: `${base}/Groups/${team.id}` })),
    meta: { resourceType: 'User', created: user.created_at, lastModified: user.updated_at, location: `${base}/Users/${user.id}` },
  };
}

function scimGroup(team: TeamRecord, users: UserRecord[], base: string, withoutMembers: boolean) {
  const emails = new Map(users.map((user) => [user.id, user.email]));
  return {
    schemas: [GROUP_SCHEMA], id: team.id, ...(team.scim_external_id ? { externalId: team.scim_external_id } : {}), displayName: team.name,
    ...(withoutMembers ? {} : { members: team.member_ids.map((id) => ({ value: id, display: emails.get(id), $ref: `${base}/Users/${id}`, type: 'User' })) }),
    meta: { resourceType: 'Group', created: team.created_at, lastModified: team.created_at, location: `${base}/Groups/${team.id}` },
  };
}

function serviceProviderConfig(base: string) {
  return {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
    patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 }, filter: { supported: true, maxResults: MAX_RESULTS },
    changePassword: { supported: false }, sort: { supported: false }, etag: { supported: false },
    authenticationSchemes: [{ type: 'oauthbearertoken', name: 'Bearer token', description: 'The SCIM token from Members and teams in the TraceSpider dashboard', primary: true }],
    meta: { resourceType: 'ServiceProviderConfig', location: `${base}/ServiceProviderConfig` },
  };
}

function resourceTypes(base: string) {
  return [
    { schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'User', name: 'User', endpoint: '/Users', schema: USER_SCHEMA, meta: { resourceType: 'ResourceType', location: `${base}/ResourceTypes/User` } },
    { schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'Group', name: 'Group', endpoint: '/Groups', schema: GROUP_SCHEMA, meta: { resourceType: 'ResourceType', location: `${base}/ResourceTypes/Group` } },
  ];
}

function schemas(base: string) {
  const attribute = (name: string, extra: Record<string, unknown> = {}) => ({ name, type: 'string', multiValued: false, required: false, caseExact: false, mutability: 'readWrite', returned: 'default', uniqueness: 'none', ...extra });
  const multi = (name: string, subAttributes: unknown[], extra: Record<string, unknown> = {}) => attribute(name, { type: 'complex', multiValued: true, subAttributes, ...extra });
  return [
    {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'], id: USER_SCHEMA, name: 'User', description: 'A TraceSpider account',
      attributes: [
        attribute('userName', { required: true, uniqueness: 'server' }), attribute('externalId', { caseExact: true }), attribute('displayName'),
        attribute('name', { type: 'complex', subAttributes: [attribute('formatted'), attribute('givenName'), attribute('familyName')] }),
        multi('emails', [attribute('value'), attribute('type'), attribute('primary', { type: 'boolean' })]),
        attribute('active', { type: 'boolean' }),
        multi('roles', [attribute('value', { canonicalValues: ['admin', 'member', 'viewer'] }), attribute('primary', { type: 'boolean' })]),
        multi('groups', [attribute('value', { mutability: 'readOnly' }), attribute('display', { mutability: 'readOnly' })], { mutability: 'readOnly' }),
      ],
      meta: { resourceType: 'Schema', location: `${base}/Schemas/${USER_SCHEMA}` },
    },
    {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'], id: GROUP_SCHEMA, name: 'Group', description: 'A TraceSpider team',
      attributes: [attribute('displayName', { required: true }), attribute('externalId', { caseExact: true }), multi('members', [attribute('value', { mutability: 'immutable' }), attribute('display', { mutability: 'readOnly' })])],
      meta: { resourceType: 'Schema', location: `${base}/Schemas/${GROUP_SCHEMA}` },
    },
  ];
}
