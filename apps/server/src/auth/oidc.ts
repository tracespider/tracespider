import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as client from 'openid-client';
import type { SecretBox } from './crypto.js';
import { isRole, type Role } from './permissions.js';
import type { AuthInternals } from './routes.js';
import { normalizeEmail, validEmail } from './routes.js';
import type { AuthStore, UserRecord } from './store.js';

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  displayName: string;
  scopes: string;
  allowedDomains: string[];
  autoCreate: boolean;
  defaultRole: Exclude<Role, 'owner'>;
  allowUnverifiedEmail: boolean;
  roleClaim?: string;
  roleMap: Map<string, Exclude<Role, 'owner'>>;
  /** Group → team slugs. Memberships of these teams follow the groups claim on every sign-in. */
  teamMap?: Map<string, string[]>;
}

const ROLE_RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };
const FLOW_MS = 10 * 60_000;

/** Reads TRACESPIDER_OIDC_*; returns undefined when SSO is not configured. */
export function oidcConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OidcConfig | undefined {
  const issuer = env.TRACESPIDER_OIDC_ISSUER;
  if (!issuer) return undefined;
  const clientId = env.TRACESPIDER_OIDC_CLIENT_ID;
  if (!clientId) throw new Error('TRACESPIDER_OIDC_CLIENT_ID is required when TRACESPIDER_OIDC_ISSUER is set');
  const allowedDomains = list(env.TRACESPIDER_OIDC_ALLOWED_DOMAINS).map((domain) => domain.toLowerCase().replace(/^@/, ''));
  const defaultRole = env.TRACESPIDER_OIDC_DEFAULT_ROLE ?? 'viewer';
  if (!isRole(defaultRole) || defaultRole === 'owner') throw new Error('TRACESPIDER_OIDC_DEFAULT_ROLE must be admin, member or viewer');
  const roleMap = new Map<string, Exclude<Role, 'owner'>>();
  for (const pair of list(env.TRACESPIDER_OIDC_ROLE_MAP)) {
    const index = pair.lastIndexOf('=');
    const group = pair.slice(0, index).trim(); const role = pair.slice(index + 1).trim();
    if (index < 1 || !isRole(role) || role === 'owner') throw new Error(`TRACESPIDER_OIDC_ROLE_MAP entry "${pair}" must look like group=admin|member|viewer`);
    roleMap.set(group, role);
  }
  if (roleMap.size && !env.TRACESPIDER_OIDC_ROLE_CLAIM) throw new Error('TRACESPIDER_OIDC_ROLE_CLAIM is required with TRACESPIDER_OIDC_ROLE_MAP, e.g. "groups"');
  const teamMap = new Map<string, string[]>();
  for (const pair of list(env.TRACESPIDER_OIDC_TEAM_MAP)) {
    const index = pair.lastIndexOf('=');
    const group = pair.slice(0, index).trim(); const slug = pair.slice(index + 1).trim().toLowerCase();
    if (index < 1 || !/^[a-z\d][a-z\d-]{0,49}$/.test(slug)) throw new Error(`TRACESPIDER_OIDC_TEAM_MAP entry "${pair}" must look like group=team-slug`);
    teamMap.set(group, [...new Set([...teamMap.get(group) ?? [], slug])]);
  }
  if (teamMap.size && !env.TRACESPIDER_OIDC_ROLE_CLAIM) throw new Error('TRACESPIDER_OIDC_ROLE_CLAIM is required with TRACESPIDER_OIDC_TEAM_MAP, e.g. "groups"');
  return {
    issuer, clientId, clientSecret: env.TRACESPIDER_OIDC_CLIENT_SECRET || undefined,
    displayName: env.TRACESPIDER_OIDC_DISPLAY_NAME || 'SSO',
    scopes: env.TRACESPIDER_OIDC_SCOPES || 'openid email profile',
    allowedDomains,
    autoCreate: env.TRACESPIDER_OIDC_AUTO_CREATE ? env.TRACESPIDER_OIDC_AUTO_CREATE === 'true' : allowedDomains.length > 0,
    defaultRole,
    allowUnverifiedEmail: env.TRACESPIDER_OIDC_ALLOW_UNVERIFIED_EMAIL === 'true',
    roleClaim: env.TRACESPIDER_OIDC_ROLE_CLAIM || undefined,
    roleMap,
    teamMap,
  };
}

function list(value: string | undefined): string[] { return (value ?? '').split(',').map((item) => item.trim()).filter(Boolean); }

interface FlowState { state: string; nonce: string; verifier: string; expires: number }

export function registerOidc(app: FastifyInstance, input: { config: OidcConfig; authStore: AuthStore; internals: AuthInternals; secrets: SecretBox; publicUrl: string }): void {
  const { config, authStore, internals, secrets } = input;
  const publicBase = input.publicUrl.replace(/\/$/, '');
  const secure = publicBase.startsWith('https://');
  const flowCookie = secure ? '__Host-tracespider_oidc' : 'tracespider_oidc';
  const redirectUri = `${publicBase}/api/v1/auth/oidc/callback`;
  const issuerUrl = new URL(config.issuer);
  const insecureIssuer = issuerUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(issuerUrl.hostname);
  if (issuerUrl.protocol !== 'https:' && !insecureIssuer) throw new Error('TRACESPIDER_OIDC_ISSUER must use https://');
  let discovered: Promise<client.Configuration> | undefined;

  const configuration = () => {
    discovered ??= client.discovery(issuerUrl, config.clientId, config.clientSecret, config.clientSecret ? undefined : client.None(), insecureIssuer ? { execute: [client.allowInsecureRequests] } : undefined)
      .catch((error) => { discovered = undefined; throw error; });
    return discovered;
  };

  const setFlowCookie = (reply: FastifyReply, value: string, maxAge: number) => {
    reply.header('set-cookie', `${flowCookie}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
  };
  const readFlowCookie = (request: FastifyRequest): FlowState | null => {
    for (const part of (request.headers.cookie ?? '').split(';')) {
      const index = part.indexOf('=');
      if (index > 0 && part.slice(0, index).trim() === flowCookie) {
        try {
          const flow = JSON.parse(secrets.decrypt(part.slice(index + 1).trim())) as FlowState;
          return flow.expires > Date.now() ? flow : null;
        } catch { return null; }
      }
    }
    return null;
  };
  const fail = (reply: FastifyReply, code: string) => reply.redirect(`/?sso_error=${encodeURIComponent(code)}`, 302);

  internals.addSessionInfo(async () => ({ oidc: { enabled: true, name: config.displayName } }));

  app.get('/api/v1/auth/oidc/start', async (request, reply) => {
    // Before setup the first owner must be created with the setup code; SSO must not claim the instance.
    if (!await internals.userCount()) return fail(reply, 'setup_required');
    let oidc: client.Configuration;
    try { oidc = await configuration(); } catch (error) { request.log.warn({ error }, 'OIDC discovery failed'); return fail(reply, 'provider_unavailable'); }
    const flow: FlowState = { state: client.randomState(), nonce: client.randomNonce(), verifier: client.randomPKCECodeVerifier(), expires: Date.now() + FLOW_MS };
    setFlowCookie(reply, secrets.encrypt(JSON.stringify(flow)), FLOW_MS / 1000);
    const url = client.buildAuthorizationUrl(oidc, {
      redirect_uri: redirectUri, scope: config.scopes, state: flow.state, nonce: flow.nonce,
      code_challenge: await client.calculatePKCECodeChallenge(flow.verifier), code_challenge_method: 'S256',
    });
    return reply.redirect(url.href, 302);
  });

  app.get('/api/v1/auth/oidc/callback', async (request, reply) => {
    const flow = readFlowCookie(request);
    setFlowCookie(reply, '', 0);
    const query = request.query as { error?: string };
    if (query.error) return fail(reply, 'denied');
    if (!flow) return fail(reply, 'expired');
    let claims: client.IDToken | undefined;
    try {
      const search = request.url.includes('?') ? request.url.slice(request.url.indexOf('?')) : '';
      const tokens = await client.authorizationCodeGrant(await configuration(), new URL(`${redirectUri}${search}`), {
        pkceCodeVerifier: flow.verifier, expectedState: flow.state, expectedNonce: flow.nonce, idTokenExpected: true,
      });
      claims = tokens.claims();
    } catch (error) {
      request.log.warn({ error }, 'OIDC callback failed');
      return fail(reply, 'failed');
    }
    if (!claims?.sub) return fail(reply, 'failed');
    const result = await resolveUser(claims);
    if ('error' in result) {
      await authStore.audit({ actorUserId: null, actor: String(claims.email ?? claims.sub).slice(0, 254), action: 'auth.login_failed', target: String(claims.email ?? '').slice(0, 254), ip: request.ip, metadata: { method: 'oidc', reason: result.error } });
      return fail(reply, result.error);
    }
    const { user, created } = result;
    const teams = await syncTeams(user, claims);
    await internals.startSession(request, reply, user, { method: 'oidc' });
    if (created) await internals.auditAs(request, user, 'user.joined', user.email, { role: user.role, via: 'oidc' });
    if (teams) await internals.auditAs(request, user, 'team.synced', user.email, { ...teams, via: 'oidc' });
    await internals.auditAs(request, user, 'auth.login', user.email, { method: 'oidc' });
    return reply.redirect('/', 302);
  });

  async function resolveUser(claims: client.IDToken): Promise<{ user: UserRecord; created: boolean } | { error: string }> {
    const issuer = String(claims.iss);
    const subject = String(claims.sub);
    const email = normalizeEmail(claims.email);
    const emailTrusted = validEmail(email) && (claims.email_verified === true || config.allowUnverifiedEmail);
    const mappedRole = roleFromClaims(claims);

    let user = await authStore.getUserByIdentity(issuer, subject);
    let created = false;
    if (user) {
      await authStore.touchIdentity(issuer, subject, emailTrusted ? email : null);
    } else {
      // Linking or creating by email is only safe when the identity provider vouches for the address.
      if (!emailTrusted) return { error: 'email_unverified' };
      user = await authStore.getUserByEmail(email);
      if (!user) {
        const invite = await authStore.getPendingInviteByEmail(email);
        if (invite) {
          user = await authStore.acceptInvite(invite, { name: displayName(claims, email), passwordHash: null });
        } else {
          if (!config.autoCreate) return { error: 'no_account' };
          if (config.allowedDomains.length && !config.allowedDomains.includes(email.split('@')[1])) return { error: 'domain_not_allowed' };
          user = await authStore.createUser({ email, name: displayName(claims, email), passwordHash: null, role: mappedRole ?? config.defaultRole });
        }
        if (!user) return { error: 'failed' };
        created = true;
      }
      await authStore.linkIdentity(user.id, { issuer, subject, email });
    }
    if (user.disabled_at) return { error: 'disabled' };
    // Keep the role in sync with identity-provider groups, but never touch owners (they are managed in TraceSpider).
    if (!created && mappedRole && user.role !== 'owner' && user.role !== mappedRole) {
      await authStore.updateUserKeepingOwner(user.id, { role: mappedRole });
      user = (await authStore.getUser(user.id))!;
    }
    return { user, created };
  }

  /** The groups claim, or undefined when the provider didn't send it. */
  function groupsFromClaims(claims: client.IDToken): string[] | undefined {
    if (!config.roleClaim) return undefined;
    const raw = claims[config.roleClaim];
    if (raw === undefined || raw === null) return undefined;
    return Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? raw.split(/[\s,]+/) : [];
  }

  /**
   * Adds the user to the mapped teams of their groups and removes them from mapped teams of groups they left. Teams
   * that aren't in TRACESPIDER_OIDC_TEAM_MAP keep their members. Returns the changed team slugs, if any.
   */
  async function syncTeams(user: UserRecord, claims: client.IDToken): Promise<{ added: string[]; removed: string[] } | undefined> {
    const groups = groupsFromClaims(claims);
    // As with roles, a missing claim leaves memberships unchanged.
    const teamMap = config.teamMap;
    if (!teamMap?.size || !groups) return undefined;
    const wanted = new Set(groups.flatMap((group) => teamMap.get(group) ?? []));
    const mapped = new Set([...teamMap.values()].flat());
    const added: string[] = []; const removed: string[] = [];
    for (const team of await authStore.listTeams()) {
      if (!mapped.has(team.slug)) continue;
      if (wanted.has(team.slug)) { if (await authStore.addTeamMember(team.id, user.id)) added.push(team.slug); }
      else if (await authStore.removeTeamMember(team.id, user.id)) removed.push(team.slug);
    }
    return added.length || removed.length ? { added, removed } : undefined;
  }

  function roleFromClaims(claims: client.IDToken): Exclude<Role, 'owner'> | undefined {
    if (!config.roleMap.size) return undefined;
    // A provider that does not send the claim at all leaves roles unchanged instead of demoting everyone.
    const values = groupsFromClaims(claims);
    if (!values) return undefined;
    let best: Exclude<Role, 'owner'> | undefined;
    for (const value of values) {
      const role = config.roleMap.get(value);
      if (role && (!best || ROLE_RANK[role] > ROLE_RANK[best])) best = role;
    }
    return best ?? config.defaultRole;
  }
}

function displayName(claims: client.IDToken, email: string): string {
  const name = [claims.name, claims.preferred_username, [claims.given_name, claims.family_name].filter(Boolean).join(' ')].find((value) => typeof value === 'string' && value.trim());
  return String(name ?? email.split('@')[0]).trim().slice(0, 100);
}
