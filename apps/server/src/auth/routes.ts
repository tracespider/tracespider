import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { renderSVG } from 'uqr';
import type { Mailer } from '../mailer.js';
import { FailureLimiter } from '../rate-limit.js';
import type { Store } from '../store.js';
import {
  generateRecoveryCodes, hashPassword, needsRehash, normalizeCode, randomToken, safeEqual, sha256, totpUri, verifyPassword, verifyTotp, SecretBox,
} from './crypto.js';
import { isRole, PERMISSIONS, rolePermissions, TOKEN_SCOPES, type Permission, type Role } from './permissions.js';
import type { ApiTokenRecord, AuthStore, InviteRecord, SessionMethod, UserRecord } from './store.js';

export interface Principal {
  kind: 'session' | 'token' | 'legacy';
  user?: UserRecord;
  permissions: Set<Permission>;
  /** Projects the token is restricted to and, when access is limited to teams, that the user's teams can see. undefined means every project. */
  projectIds?: string[];
  sessionId?: string;
  tokenId?: string;
  mfaPending?: boolean;
  mfaSetupRequired?: boolean;
  sessionMethod?: SessionMethod;
  sessionCreatedAt?: string;
  label: string;
}

declare module 'fastify' {
  interface FastifyRequest { principal?: Principal }
}

export interface AuthOptions {
  store: Store;
  authStore: AuthStore;
  secrets: SecretBox;
  legacyToken?: string;
  publicUrl?: string;
  mailer?: Mailer;
  /** False when only SSO / passkeys may be used to sign in. The first-run setup still uses a password. */
  passwordLogin?: boolean;
}

/** Helpers shared with the OIDC and passkey modules. */
export interface AuthInternals {
  startSession(request: FastifyRequest, reply: FastifyReply, user: UserRecord, options: { method: SessionMethod; mfaPending?: boolean }): Promise<string>;
  sessionPrincipal(request: FastifyRequest): Promise<Principal | null>;
  userCount(): Promise<number>;
  auditAs(request: FastifyRequest, user: UserRecord | null, action: string, target?: string | null, metadata?: Record<string, unknown>): Promise<void>;
  rejectCrossSite(request: FastifyRequest, reply: FastifyReply): boolean;
  limited(reply: FastifyReply, limiter: FailureLimiter, key: string): boolean;
  /** Session-only guard for changes to one's own account. */
  selfGuard: Guard;
  publicUser(user: UserRecord): ReturnType<typeof publicUser>;
  addSessionInfo(extend: () => Promise<Record<string, unknown>>): void;
}

export type Guard = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
/** `open`: everyone sees every project. `teams`: members and viewers see only the projects of their teams. */
export type ProjectAccess = 'open' | 'teams';
export interface Auth {
  require(permission?: Permission, options?: { allowIncompleteMfa?: boolean; sessionOnly?: boolean }): Guard;
  canAccessProject(principal: Principal, projectId: string): boolean;
  /** Whether an account could open the project, regardless of how it signs in. */
  userCanAccessProject(user: UserRecord, projectId: string): Promise<boolean>;
  projectAccess(): Promise<ProjectAccess>;
  audit(request: FastifyRequest, action: string, target?: string | null, metadata?: Record<string, unknown>): Promise<void>;
}

const SESSION_IDLE_MS = 7 * 86400_000;
const SESSION_MAX_MS = 30 * 86400_000;
const MFA_PENDING_MS = 10 * 60_000;
const INVITE_MS = 7 * 86400_000;
const PASSWORD_RESET_MS = 60 * 60_000;
const TOUCH_INTERVAL_MS = 60_000;
const REQUIRE_2FA = 'require_2fa';
const PROJECT_ACCESS = 'project_access';
const CSRF_ERROR = 'Cross-site request blocked. Behind a reverse proxy, set TRACESPIDER_PUBLIC_URL to the public address.';

export function registerAuth(app: FastifyInstance, options: AuthOptions): Auth & { internals: AuthInternals } {
  const { authStore, secrets, legacyToken, publicUrl, store, mailer } = options;
  const passwordLogin = options.passwordLogin ?? true;
  const publicBase = publicUrl?.replace(/\/$/, '');
  // Emailed links must never be built from the request Host header, or an attacker could redirect reset tokens to their own domain.
  const emailLinks = Boolean(mailer && publicBase);
  const passwordReset = emailLinks && passwordLogin;
  const PASSWORD_DISABLED = 'Password sign-in is disabled on this instance. Use single sign-on.';
  const resetByIp = new FailureLimiter(10, 15 * 60_000);
  const resetByEmail = new FailureLimiter(3, 60 * 60_000);
  const sessionExtensions: Array<() => Promise<Record<string, unknown>>> = [];
  const publicOrigin = publicUrl ? new URL(publicUrl).origin : undefined;
  const loginByIp = new FailureLimiter(50, 15 * 60_000);
  const loginByAccountIp = new FailureLimiter(10, 15 * 60_000);
  const loginByAccount = new FailureLimiter(100, 15 * 60_000);
  const mfaByUser = new FailureLimiter(10, 15 * 60_000);
  const publicFormByIp = new FailureLimiter(20, 15 * 60_000);
  const bearerByIp = new FailureLimiter(30, 15 * 60_000);
  let hasUsers = false;
  let require2faCache: { value: boolean; expires: number } | undefined;
  let projectAccessCache: { value: ProjectAccess; expires: number } | undefined;
  let lastLegacyWarning = 0;
  // Verifying against a real hash when the account does not exist keeps response times uniform.
  const dummyHash = hashPassword(randomToken());

  const userCount = async () => {
    if (hasUsers) return 1;
    const count = await authStore.countUsers();
    hasUsers = count > 0;
    return count;
  };
  const require2fa = async () => {
    if (require2faCache && require2faCache.expires > Date.now()) return require2faCache.value;
    const value = (await authStore.getSetting(REQUIRE_2FA)) === 'true';
    require2faCache = { value, expires: Date.now() + 5000 };
    return value;
  };
  const projectAccess = async (): Promise<ProjectAccess> => {
    if (projectAccessCache && projectAccessCache.expires > Date.now()) return projectAccessCache.value;
    const value: ProjectAccess = (await authStore.getSetting(PROJECT_ACCESS)) === 'teams' ? 'teams' : 'open';
    projectAccessCache = { value, expires: Date.now() + 5000 };
    return value;
  };
  /** Owners and admins manage teams, so they always see every project. Team membership changes apply on the next request. */
  const teamScope = async (user: UserRecord): Promise<string[] | undefined> =>
    (user.role === 'member' || user.role === 'viewer') && await projectAccess() === 'teams' ? authStore.teamProjectIds(user.id) : undefined;

  const secureRequest = (request: FastifyRequest) => publicOrigin ? publicOrigin.startsWith('https://') : request.protocol === 'https';
  const cookieName = (request: FastifyRequest) => secureRequest(request) ? '__Host-tracespider_session' : 'tracespider_session';
  const readSessionCookie = (request: FastifyRequest) => {
    const name = cookieName(request);
    for (const part of (request.headers.cookie ?? '').split(';')) {
      const index = part.indexOf('=');
      if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
    }
    return undefined;
  };
  const setSessionCookie = (request: FastifyRequest, reply: FastifyReply, token: string, maxAgeMs: number) => {
    reply.header('set-cookie', `${cookieName(request)}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secureRequest(request) ? '; Secure' : ''}`);
  };
  const clearSessionCookie = (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('set-cookie', `${cookieName(request)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureRequest(request) ? '; Secure' : ''}`);
  };

  /** Cookie-authenticated writes must come from our own origin (CSRF protection on top of SameSite=Lax). */
  const sameOrigin = (request: FastifyRequest) => {
    const origin = request.headers.origin;
    if (origin) {
      if (origin === publicOrigin) return true;
      try { return new URL(origin).host === request.host; } catch { return false; }
    }
    return request.headers['sec-fetch-site'] === 'same-origin';
  };
  const unsafeMethod = (request: FastifyRequest) => !['GET', 'HEAD', 'OPTIONS'].includes(request.method);

  const startSession: AuthInternals['startSession'] = async (request, reply, user, { method, mfaPending = false }) => {
    const token = randomToken();
    const ttl = mfaPending ? MFA_PENDING_MS : SESSION_MAX_MS;
    const sessionId = await authStore.createSession(user.id, { tokenHash: sha256(token), mfaPending, method, expiresAt: new Date(Date.now() + ttl).toISOString(), ip: request.ip, userAgent: request.headers['user-agent'] });
    setSessionCookie(request, reply, token, ttl);
    return sessionId;
  };

  const sessionPrincipal = async (request: FastifyRequest): Promise<Principal | null> => {
    const cookie = readSessionCookie(request);
    if (!cookie) return null;
    const found = await authStore.getSession(sha256(cookie));
    if (!found) return null;
    const { session, user } = found;
    const now = Date.now();
    if (user.disabled_at || Date.parse(session.expires_at) <= now || now - Date.parse(session.last_seen_at) > SESSION_IDLE_MS) {
      await authStore.deleteSession(session.id);
      return null;
    }
    if (session.mfa_pending) return { kind: 'session', user, permissions: new Set(), sessionId: session.id, mfaPending: true, sessionMethod: session.method, label: user.email };
    if (now - Date.parse(session.last_seen_at) > TOUCH_INTERVAL_MS) await authStore.touchSession(session.id);
    // Local 2FA protects password sign-ins. SSO relies on the identity provider's MFA, and a passkey already is a second factor.
    const mfaSetupRequired = session.method === 'password' && !user.totp_enabled_at && await require2fa();
    return { kind: 'session', user, permissions: rolePermissions(user.role), projectIds: await teamScope(user), sessionId: session.id, mfaSetupRequired, sessionMethod: session.method, sessionCreatedAt: session.created_at, label: user.email };
  };

  const bearerPrincipal = async (token: string): Promise<Principal | null> => {
    if (token.startsWith('tsp_')) {
      const found = await authStore.getApiToken(sha256(token));
      if (!found) return null;
      const { token: record, user } = found;
      if (record.revoked_at || (record.expires_at && Date.parse(record.expires_at) <= Date.now()) || user.disabled_at) return null;
      if (!record.last_used_at || Date.now() - Date.parse(record.last_used_at) > TOUCH_INTERVAL_MS) await authStore.touchApiToken(record.id);
      // Effective scopes shrink automatically if the owner's role is later downgraded.
      const allowed = rolePermissions(user.role);
      // Like scopes, a token's projects shrink to what its owner can currently see.
      const teamProjects = await teamScope(user);
      const projectIds = record.project_ids && teamProjects ? record.project_ids.filter((id) => teamProjects.includes(id)) : record.project_ids ?? teamProjects;
      return { kind: 'token', user, permissions: new Set(record.scopes.filter((scope) => allowed.has(scope))), projectIds, tokenId: record.id, label: `${user.email} (${record.token_prefix}…)` };
    }
    if (legacyToken && safeEqual(token, legacyToken)) {
      if (Date.now() - lastLegacyWarning > 10 * 60_000) {
        lastLegacyWarning = Date.now();
        app.log.warn('TRACESPIDER_API_TOKEN is deprecated. Create scoped API tokens in Settings → API Tokens and remove the variable.');
      }
      return { kind: 'legacy', permissions: new Set(PERMISSIONS), label: 'legacy-api-token' };
    }
    return null;
  };

  const auth: Auth = {
    require(permission, guardOptions = {}) {
      return async (request, reply) => {
        const header = request.headers.authorization;
        let principal: Principal | null;
        if (header) {
          if (bearerByIp.blocked(request.ip)) return reply.code(429).header('retry-after', String(bearerByIp.retryAfterSeconds(request.ip))).send({ error: 'Too many failed attempts', code: 'rate_limited' });
          const match = /^Bearer\s+(\S+)$/i.exec(header);
          principal = match ? await bearerPrincipal(match[1]) : null;
          if (!principal) bearerByIp.hit(request.ip);
        } else {
          principal = await sessionPrincipal(request);
          if (principal && unsafeMethod(request) && !sameOrigin(request)) return reply.code(403).send({ error: CSRF_ERROR, code: 'csrf' });
        }
        if (!principal) return reply.code(401).send({ error: 'Unauthorized: sign in or use Authorization: Bearer <API token>', code: 'unauthenticated' });
        if (principal.mfaPending) return reply.code(401).send({ error: 'Two-factor verification required', code: 'mfa_required' });
        if (guardOptions.sessionOnly && principal.kind !== 'session') return reply.code(403).send({ error: 'This action requires a signed-in session', code: 'session_required' });
        if (principal.mfaSetupRequired && !guardOptions.allowIncompleteMfa) return reply.code(403).send({ error: 'Two-factor authentication must be enabled first', code: 'mfa_setup_required' });
        if (permission && !principal.permissions.has(permission)) return reply.code(403).send({ error: `Missing permission: ${permission}`, code: 'forbidden' });
        const projectId = (request.params as { projectId?: string } | undefined)?.projectId;
        if (projectId && !auth.canAccessProject(principal, projectId)) return reply.code(403).send({ error: principal.kind === 'token' ? 'This token cannot access the project' : 'You cannot access this project. Ask an admin to add you to one of its teams.', code: 'forbidden' });
        request.principal = principal;
      };
    },
    canAccessProject(principal, projectId) { return !principal.projectIds || principal.projectIds.includes(projectId); },
    async userCanAccessProject(user, projectId) {
      if (user.disabled_at) return false;
      const scope = await teamScope(user);
      return !scope || scope.includes(projectId);
    },
    projectAccess,
    async audit(request, action, target, metadata) {
      const principal = request.principal;
      await authStore.audit({ actorUserId: principal?.user?.id ?? null, actor: principal?.label ?? 'anonymous', action, target, ip: request.ip, metadata });
    },
  };

  const auditAs = (request: FastifyRequest, user: UserRecord | null, action: string, target?: string | null, metadata?: Record<string, unknown>) =>
    authStore.audit({ actorUserId: user?.id ?? null, actor: user?.email ?? 'anonymous', action, target, ip: request.ip, metadata });

  const rejectCrossSite = (request: FastifyRequest, reply: FastifyReply) => {
    if (sameOrigin(request)) return false;
    void reply.code(403).send({ error: CSRF_ERROR, code: 'csrf' });
    return true;
  };
  const limited = (reply: FastifyReply, limiter: FailureLimiter, key: string) => {
    if (!limiter.blocked(key)) return false;
    void reply.code(429).header('retry-after', String(limiter.retryAfterSeconds(key))).send({ error: 'Too many attempts. Try again later.', code: 'rate_limited' });
    return true;
  };

  const sessionPayload = async (principal: Principal | null) => ({
    setupRequired: (await userCount()) === 0,
    authenticated: Boolean(principal && !principal.mfaPending),
    mfaPending: Boolean(principal?.mfaPending),
    mfaSetupRequired: Boolean(principal?.mfaSetupRequired),
    require2fa: await require2fa(),
    user: principal?.user && !principal.mfaPending ? publicUser(principal.user) : null,
    permissions: principal && !principal.mfaPending ? [...principal.permissions] : [],
    sessionMethod: principal && !principal.mfaPending ? principal.sessionMethod ?? null : null,
    passwordReset,
    passwordLogin,
    inviteEmails: emailLinks,
    ...Object.assign({}, ...await Promise.all(sessionExtensions.map((extend) => extend()))),
  });

  // ---- Public authentication flow ----

  app.get('/api/v1/auth/session', async (request) => sessionPayload(await sessionPrincipal(request)));

  app.post('/api/v1/auth/setup', async (request, reply) => {
    if (rejectCrossSite(request, reply) || limited(reply, publicFormByIp, request.ip)) return;
    if (await userCount()) return reply.code(409).send({ error: 'Setup is already complete' });
    const body = (request.body ?? {}) as { setupCode?: string; email?: string; name?: string; password?: string };
    const code = String(body.setupCode ?? '').trim();
    const validCode = safeEqual(normalizeCode(code), normalizeCode(secrets.setupCode())) || Boolean(legacyToken && safeEqual(code, legacyToken));
    if (!validCode) { publicFormByIp.hit(request.ip); return reply.code(401).send({ error: 'Invalid setup code' }); }
    const input = validateAccount(body);
    if ('error' in input) return reply.code(400).send(input);
    const user = await authStore.createFirstOwner({ email: input.email, name: input.name, passwordHash: await hashPassword(input.password) });
    if (!user) return reply.code(409).send({ error: 'Setup is already complete' });
    hasUsers = true;
    await startSession(request, reply, user, { method: 'password' });
    await auditAs(request, user, 'user.setup', user.email);
    return reply.code(201).send(await sessionPayload({ kind: 'session', user, permissions: rolePermissions(user.role), sessionMethod: 'password', label: user.email }));
  });

  app.post('/api/v1/auth/login', async (request, reply) => {
    if (rejectCrossSite(request, reply)) return;
    if (!passwordLogin) return reply.code(403).send({ error: PASSWORD_DISABLED, code: 'password_disabled' });
    const body = (request.body ?? {}) as { email?: string; password?: string };
    const email = normalizeEmail(body.email);
    const password = typeof body.password === 'string' ? body.password : '';
    const accountIp = `${email}|${request.ip}`;
    if (limited(reply, loginByIp, request.ip) || limited(reply, loginByAccountIp, accountIp) || limited(reply, loginByAccount, email)) return;
    const user = email && password.length <= 256 ? await authStore.getUserByEmail(email) : null;
    const valid = user?.password_hash && !user.disabled_at
      ? await verifyPassword(password, user.password_hash)
      : (password.length <= 256 && await verifyPassword(password, await dummyHash), false);
    if (!valid || !user) {
      loginByIp.hit(request.ip); loginByAccountIp.hit(accountIp); loginByAccount.hit(email);
      await authStore.audit({ actorUserId: user?.id ?? null, actor: email.slice(0, 254) || 'anonymous', action: 'auth.login_failed', target: email.slice(0, 254), ip: request.ip });
      return reply.code(401).send({ error: 'Invalid email or password' });
    }
    loginByAccountIp.reset(accountIp);
    if (needsRehash(user.password_hash!)) await authStore.updateUser(user.id, { password_hash: await hashPassword(password) });
    const mfaRequired = Boolean(user.totp_enabled_at);
    await startSession(request, reply, user, { method: 'password', mfaPending: mfaRequired });
    if (!mfaRequired) await auditAs(request, user, 'auth.login', user.email, { method: 'password' });
    return { mfaRequired };
  });

  app.post('/api/v1/auth/mfa', async (request, reply) => {
    if (rejectCrossSite(request, reply)) return;
    const principal = await sessionPrincipal(request);
    if (!principal?.mfaPending || !principal.user) return reply.code(401).send({ error: 'Sign in with your password first', code: 'unauthenticated' });
    const user = principal.user;
    if (limited(reply, mfaByUser, user.id)) return;
    const code = String((request.body as { code?: string } | undefined)?.code ?? '').trim();
    const method = await verifySecondFactor(user, code);
    if (!method) {
      mfaByUser.hit(user.id);
      await auditAs(request, user, 'auth.mfa_failed', user.email);
      return reply.code(401).send({ error: 'Invalid verification code' });
    }
    mfaByUser.reset(user.id);
    await authStore.deleteSession(principal.sessionId!);
    await startSession(request, reply, user, { method: 'password' });
    await auditAs(request, user, 'auth.login', user.email, { method });
    return { ok: true, method, recoveryCodesRemaining: method === 'recovery_code' ? await authStore.countRecoveryCodes(user.id) : undefined };
  });

  app.post('/api/v1/auth/logout', async (request, reply) => {
    const principal = await sessionPrincipal(request);
    if (principal?.sessionId) {
      await authStore.deleteSession(principal.sessionId);
      if (!principal.mfaPending) await auditAs(request, principal.user ?? null, 'auth.logout', principal.user?.email);
    }
    clearSessionCookie(request, reply);
    return reply.code(204).send();
  });

  app.post('/api/v1/auth/invite/lookup', async (request, reply) => {
    if (limited(reply, publicFormByIp, request.ip)) return;
    const invite = await usableInvite(String((request.body as { token?: string } | undefined)?.token ?? ''));
    if (!invite) { publicFormByIp.hit(request.ip); return reply.code(404).send({ error: 'This invite link is invalid or has expired' }); }
    return { email: invite.email, role: invite.role, expiresAt: invite.expires_at };
  });

  app.post('/api/v1/auth/invite/accept', async (request, reply) => {
    if (rejectCrossSite(request, reply) || limited(reply, publicFormByIp, request.ip)) return;
    if (!passwordLogin) return reply.code(403).send({ error: PASSWORD_DISABLED, code: 'password_disabled' });
    const body = (request.body ?? {}) as { token?: string; name?: string; password?: string };
    const invite = await usableInvite(String(body.token ?? ''));
    if (!invite) { publicFormByIp.hit(request.ip); return reply.code(404).send({ error: 'This invite link is invalid or has expired' }); }
    const input = validateAccount({ email: invite.email, name: body.name, password: body.password });
    if ('error' in input) return reply.code(400).send(input);
    const user = await authStore.acceptInvite(invite, { name: input.name, passwordHash: await hashPassword(input.password) });
    if (!user) return reply.code(409).send({ error: 'This invite has already been used or the account already exists' });
    await startSession(request, reply, user, { method: 'password' });
    await auditAs(request, user, 'user.joined', user.email, { role: user.role, teamIds: invite.team_ids.length ? invite.team_ids : undefined, inviteId: invite.id });
    return reply.code(201).send(await sessionPayload({ kind: 'session', user, permissions: rolePermissions(user.role), sessionMethod: 'password', label: user.email, mfaSetupRequired: await require2fa() }));
  });

  // ---- Password reset by email ----

  app.post('/api/v1/auth/password-reset', async (request, reply) => {
    if (rejectCrossSite(request, reply)) return;
    if (!passwordReset) return reply.code(404).send({ error: 'Password reset by email is not available. Ask an administrator to run: tracespider user reset-password' });
    const email = normalizeEmail((request.body as { email?: string } | undefined)?.email);
    if (!validEmail(email)) return reply.code(400).send({ error: 'A valid email is required' });
    if (limited(reply, resetByIp, request.ip)) return;
    resetByIp.hit(request.ip);
    // Respond identically whether or not the account exists; send in the background so timing does not reveal it either.
    if (!resetByEmail.blocked(email)) {
      resetByEmail.hit(email);
      void (async () => {
        const user = await authStore.getUserByEmail(email);
        if (!user || user.disabled_at || !user.password_hash) return;
        const token = randomToken();
        await authStore.createPasswordReset(user.id, { tokenHash: sha256(token), expiresAt: new Date(Date.now() + PASSWORD_RESET_MS).toISOString(), ip: request.ip });
        await mailer!.send({
          to: user.email,
          subject: 'Reset your TraceSpider password',
          text: [
            `Hi ${user.name},`, '',
            'Someone asked to reset the password for your TraceSpider account.',
            `Open this link within 1 hour to choose a new password:`, '',
            `${publicBase}/reset-password#token=${token}`, '',
            `Request from IP ${request.ip}. If you did not ask for this, ignore this email; your password stays the same.`,
            user.totp_enabled_at ? 'Two-factor authentication stays enabled after the reset.' : '',
          ].join('\n'),
        });
        await auditAs(request, user, 'auth.password_reset_requested', user.email);
      })().catch((error) => request.log.warn({ error }, 'Password reset email failed'));
    }
    return reply.code(202).send({ ok: true });
  });

  app.post('/api/v1/auth/password-reset/confirm', async (request, reply) => {
    if (rejectCrossSite(request, reply) || limited(reply, publicFormByIp, request.ip)) return;
    if (!passwordLogin) return reply.code(403).send({ error: PASSWORD_DISABLED, code: 'password_disabled' });
    const body = (request.body ?? {}) as { token?: string; password?: string };
    const tokenHash = sha256(String(body.token ?? ''));
    const userId = body.token ? await authStore.getPasswordResetUser(tokenHash) : null;
    const user = userId ? await authStore.getUser(userId) : null;
    if (!user || user.disabled_at) { publicFormByIp.hit(request.ip); return reply.code(404).send({ error: 'This reset link is invalid or has expired' }); }
    const problem = passwordProblem(body.password, user.email);
    if (problem) return reply.code(400).send({ error: problem });
    if (await authStore.consumePasswordReset(tokenHash) !== user.id) return reply.code(404).send({ error: 'This reset link is invalid or has expired' });
    await authStore.updateUser(user.id, { password_hash: await hashPassword(body.password as string) });
    await authStore.deleteUserSessions(user.id);
    loginByAccount.reset(user.email);
    await auditAs(request, user, 'auth.password_reset', user.email, { via: 'email' });
    // No automatic sign-in: the user logs in again, so two-factor authentication still applies.
    return { ok: true };
  });

  // ---- Own account ----

  const selfGuard = auth.require(undefined, { allowIncompleteMfa: true, sessionOnly: true });

  app.post('/api/v1/auth/password', { preHandler: selfGuard }, async (request, reply) => {
    const user = request.principal!.user!;
    const body = (request.body ?? {}) as { currentPassword?: string; newPassword?: string };
    if (!user.password_hash || !await verifyPassword(String(body.currentPassword ?? ''), user.password_hash)) return reply.code(401).send({ error: 'Current password is incorrect' });
    const problem = passwordProblem(body.newPassword, user.email);
    if (problem) return reply.code(400).send({ error: problem });
    await authStore.updateUser(user.id, { password_hash: await hashPassword(body.newPassword!) });
    await authStore.deleteUserSessions(user.id);
    await startSession(request, reply, user, { method: request.principal!.sessionMethod ?? 'password' });
    await auth.audit(request, 'auth.password_changed', user.email);
    return { ok: true };
  });

  app.get('/api/v1/auth/2fa', { preHandler: selfGuard }, async (request) => {
    const user = request.principal!.user!;
    return { enabled: Boolean(user.totp_enabled_at), enabledAt: user.totp_enabled_at, recoveryCodesRemaining: user.totp_enabled_at ? await authStore.countRecoveryCodes(user.id) : 0, required: await require2fa() };
  });

  app.post('/api/v1/auth/2fa/setup', { preHandler: selfGuard }, async (request, reply) => {
    const user = request.principal!.user!;
    if (user.totp_enabled_at) return reply.code(409).send({ error: 'Two-factor authentication is already enabled' });
    const secret = randomBytes(20);
    await authStore.updateUser(user.id, { totp_pending_secret: secrets.encrypt(secret.toString('base64')) });
    const uri = totpUri(secret, user.email);
    return { secret: new URL(uri).searchParams.get('secret'), uri, qrSvg: renderSVG(uri, { border: 2 }) };
  });

  app.post('/api/v1/auth/2fa/enable', { preHandler: selfGuard }, async (request, reply) => {
    const user = request.principal!.user!;
    if (user.totp_enabled_at) return reply.code(409).send({ error: 'Two-factor authentication is already enabled' });
    if (!user.totp_pending_secret) return reply.code(400).send({ error: 'Start two-factor setup first' });
    if (limited(reply, mfaByUser, user.id)) return;
    const secret = Buffer.from(secrets.decrypt(user.totp_pending_secret), 'base64');
    const step = verifyTotp(secret, String((request.body as { code?: string } | undefined)?.code ?? '').trim(), null);
    if (step === null) { mfaByUser.hit(user.id); return reply.code(400).send({ error: 'Invalid verification code. Check the time on your device.' }); }
    const recoveryCodes = generateRecoveryCodes();
    await authStore.updateUser(user.id, { totp_secret: user.totp_pending_secret, totp_pending_secret: null, totp_enabled_at: new Date().toISOString(), totp_last_step: step });
    await authStore.replaceRecoveryCodes(user.id, recoveryCodes.map((code) => secrets.mac(normalizeCode(code))));
    await auth.audit(request, 'auth.2fa_enabled', user.email);
    return { recoveryCodes };
  });

  app.post('/api/v1/auth/2fa/disable', { preHandler: selfGuard }, async (request, reply) => {
    const user = request.principal!.user!;
    if (!user.totp_enabled_at) return reply.code(409).send({ error: 'Two-factor authentication is not enabled' });
    if (await require2fa()) return reply.code(403).send({ error: 'Two-factor authentication is required on this instance' });
    if (limited(reply, mfaByUser, user.id)) return;
    const body = (request.body ?? {}) as { password?: string; code?: string };
    // SSO-only accounts have no password; for them the second factor alone confirms the change.
    const passwordOk = user.password_hash ? await verifyPassword(String(body.password ?? ''), user.password_hash) : true;
    if (!passwordOk || !await verifySecondFactor(user, String(body.code ?? '').trim())) { mfaByUser.hit(user.id); return reply.code(401).send({ error: 'Password or verification code is incorrect' }); }
    await clearTwoFactor(user.id);
    await auth.audit(request, 'auth.2fa_disabled', user.email);
    return { ok: true };
  });

  app.post('/api/v1/auth/2fa/recovery-codes', { preHandler: selfGuard }, async (request, reply) => {
    const user = request.principal!.user!;
    if (!user.totp_enabled_at || !user.totp_secret) return reply.code(409).send({ error: 'Two-factor authentication is not enabled' });
    if (limited(reply, mfaByUser, user.id)) return;
    const code = String((request.body as { code?: string } | undefined)?.code ?? '').trim();
    if (!/^\d{6}$/.test(code) || await verifySecondFactor(user, code) !== 'totp') { mfaByUser.hit(user.id); return reply.code(401).send({ error: 'Invalid verification code' }); }
    const recoveryCodes = generateRecoveryCodes();
    await authStore.replaceRecoveryCodes(user.id, recoveryCodes.map((item) => secrets.mac(normalizeCode(item))));
    await auth.audit(request, 'auth.recovery_codes_regenerated', user.email);
    return { recoveryCodes };
  });

  // ---- API tokens ----

  app.get('/api/v1/tokens', { preHandler: auth.require(undefined, { sessionOnly: true }) }, async (request) => ({
    tokens: (await authStore.listApiTokens(request.principal!.user!.id)).map(publicToken),
    scopes: TOKEN_SCOPES.filter((scope) => request.principal!.permissions.has(scope)),
  }));

  app.post('/api/v1/tokens', { preHandler: auth.require(undefined, { sessionOnly: true }) }, async (request, reply) => {
    const principal = request.principal!;
    const body = (request.body ?? {}) as { name?: string; scopes?: unknown; projectIds?: unknown; expiresInDays?: unknown };
    const name = String(body.name ?? '').trim().slice(0, 100);
    if (!name) return reply.code(400).send({ error: 'name is required' });
    const scopes = Array.isArray(body.scopes) ? [...new Set(body.scopes.map(String))] : [];
    if (!scopes.length) return reply.code(400).send({ error: 'Select at least one scope' });
    const invalid = scopes.filter((scope) => !TOKEN_SCOPES.includes(scope as Permission) || !principal.permissions.has(scope as Permission));
    if (invalid.length) return reply.code(403).send({ error: `You cannot grant: ${invalid.join(', ')}` });
    let projectIds: string[] | null = null;
    if (Array.isArray(body.projectIds) && body.projectIds.length) {
      projectIds = [...new Set(body.projectIds.map(String))];
      for (const id of projectIds) if (!auth.canAccessProject(principal, id) || !await store.getProject(id)) return reply.code(400).send({ error: `Unknown project: ${id}` });
    }
    let expiresAt: string | null = null;
    if (body.expiresInDays != null) {
      const days = Number(body.expiresInDays);
      if (!Number.isInteger(days) || days < 1 || days > 365) return reply.code(400).send({ error: 'expiresInDays must be between 1 and 365, or null for no expiry' });
      expiresAt = new Date(Date.now() + days * 86400_000).toISOString();
    }
    const token = `tsp_${randomToken()}`;
    const record = await authStore.createApiToken({ userId: principal.user!.id, name, tokenPrefix: token.slice(0, 12), tokenHash: sha256(token), scopes: scopes as Permission[], projectIds, expiresAt });
    await auth.audit(request, 'token.created', record.token_prefix, { name, scopes, projectIds, expiresAt });
    return reply.code(201).send({ token, apiToken: publicToken(record) });
  });

  app.delete('/api/v1/tokens/:tokenId', { preHandler: auth.require(undefined, { sessionOnly: true }) }, async (request, reply) => {
    const { tokenId } = request.params as { tokenId: string };
    if (!await authStore.revokeApiToken(tokenId, request.principal!.user!.id)) return reply.code(404).send({ error: 'Token not found' });
    await auth.audit(request, 'token.revoked', tokenId);
    return reply.code(204).send();
  });

  // ---- Members, invites, audit and instance settings ----

  const manageMembers = auth.require('member:manage', { sessionOnly: true });
  const actorIsOwner = (request: FastifyRequest) => request.principal?.user?.role === 'owner';

  app.get('/api/v1/users', { preHandler: manageMembers }, async () => ({ users: (await authStore.listUsers()).map(publicUser) }));

  app.patch('/api/v1/users/:userId', { preHandler: manageMembers }, async (request, reply) => {
    const actor = request.principal!.user!;
    const { userId } = request.params as { userId: string };
    const body = (request.body ?? {}) as { role?: unknown; disabled?: unknown; resetTwoFactor?: unknown };
    const target = await authStore.getUser(userId);
    if (!target) return reply.code(404).send({ error: 'User not found' });
    if (target.id === actor.id) return reply.code(400).send({ error: 'Use account settings to change your own account' });
    if (!actorIsOwner(request) && (target.role === 'owner' || body.role === 'owner')) return reply.code(403).send({ error: 'Only owners can manage owners' });
    if (body.role !== undefined && !isRole(body.role)) return reply.code(400).send({ error: 'Invalid role' });
    const update: Parameters<AuthStore['updateUser']>[1] = {};
    if (body.role !== undefined) update.role = body.role as Role;
    if (body.disabled !== undefined) update.disabled_at = body.disabled ? new Date().toISOString() : null;
    if (Object.keys(update).length && !await authStore.updateUserKeepingOwner(target.id, update)) return reply.code(409).send({ error: 'The instance must keep at least one active owner' });
    if (update.disabled_at) await authStore.deleteUserSessions(target.id);
    // A lost device may hold passkeys too, so a reset removes them along with TOTP.
    if (body.resetTwoFactor === true) { await clearTwoFactor(target.id); await authStore.deleteUserPasskeys(target.id); await authStore.deleteUserSessions(target.id); }
    await auth.audit(request, 'user.updated', target.email, { role: body.role, disabled: body.disabled, resetTwoFactor: body.resetTwoFactor === true || undefined });
    return { user: publicUser((await authStore.getUser(target.id))!) };
  });

  app.get('/api/v1/invites', { preHandler: manageMembers }, async () => ({ invites: (await authStore.listPendingInvites()).map(publicInvite) }));

  app.post('/api/v1/invites', { preHandler: manageMembers }, async (request, reply) => {
    const body = (request.body ?? {}) as { email?: string; role?: unknown; teamIds?: unknown; sendEmail?: unknown };
    const email = normalizeEmail(body.email);
    if (!validEmail(email)) return reply.code(400).send({ error: 'A valid email is required' });
    const role = body.role ?? 'member';
    if (!isRole(role)) return reply.code(400).send({ error: 'Invalid role' });
    if (body.teamIds !== undefined && (!Array.isArray(body.teamIds) || body.teamIds.length > 50)) return reply.code(400).send({ error: 'teamIds must be a list of team IDs' });
    const teamIds = [...new Set((body.teamIds as unknown[] | undefined ?? []).map(String))];
    const teams = teamIds.length ? await authStore.listTeams() : [];
    const unknownTeam = teamIds.find((id) => !teams.some((team) => team.id === id));
    if (unknownTeam) return reply.code(400).send({ error: `Unknown team: ${unknownTeam}` });
    if (role === 'owner' && !actorIsOwner(request)) return reply.code(403).send({ error: 'Only owners can invite owners' });
    if (await authStore.getUserByEmail(email)) return reply.code(409).send({ error: 'An account with this email already exists' });
    const token = randomToken();
    const invite = await authStore.createInvite({ email, role, teamIds, tokenHash: sha256(token), createdBy: request.principal!.user!.id, expiresAt: new Date(Date.now() + INVITE_MS).toISOString() });
    await auth.audit(request, 'user.invited', email, { role, teamIds: teamIds.length ? teamIds : undefined, inviteId: invite.id });
    // The token lives in the URL fragment so it never reaches server logs or Referer headers.
    const base = publicBase ?? `${request.protocol}://${request.host}`;
    const url = `${base}/invite#token=${token}`;
    let emailed = false; let emailError: string | undefined;
    if (emailLinks && body.sendEmail !== false) {
      const inviter = request.principal!.user!;
      try {
        await mailer!.send({
          to: email,
          subject: `${headerName(inviter.name)} invited you to TraceSpider`,
          text: [
            `${inviter.name} (${inviter.email}) invited you to join TraceSpider as ${role}.`, '',
            'Open this link within 7 days to create your account:', '', url, '',
            'If you were not expecting this invitation, you can ignore this email.',
          ].join('\n'),
        });
        emailed = true;
      } catch (error) {
        emailError = error instanceof Error ? error.message : String(error);
        request.log.warn({ error }, 'Invite email failed');
      }
    }
    return reply.code(201).send({ invite: publicInvite(invite), url, emailed, emailError });
  });

  app.delete('/api/v1/invites/:inviteId', { preHandler: manageMembers }, async (request, reply) => {
    const { inviteId } = request.params as { inviteId: string };
    if (!await authStore.revokeInvite(inviteId)) return reply.code(404).send({ error: 'Invite not found' });
    await auth.audit(request, 'user.invite_revoked', inviteId);
    return reply.code(204).send();
  });

  app.get('/api/v1/audit-logs', { preHandler: manageMembers }, async (request) => {
    const query = request.query as { limit?: string; before?: string };
    return { entries: await authStore.listAudit(Math.min(Math.max(Number(query.limit) || 100, 1), 200), query.before) };
  });

  const manageInstance = auth.require('instance:manage', { sessionOnly: true });
  app.get('/api/v1/instance/settings', { preHandler: manageInstance }, async () => ({ require2fa: await require2fa(), projectAccess: await projectAccess(), email: { configured: Boolean(mailer), links: emailLinks } }));
  app.post('/api/v1/instance/email/test', { preHandler: manageInstance }, async (request, reply) => {
    if (!mailer) return reply.code(404).send({ error: 'SMTP is not configured. Set TRACESPIDER_SMTP_HOST and TRACESPIDER_SMTP_FROM.' });
    const user = request.principal!.user!;
    try {
      await mailer.send({ to: user.email, subject: 'TraceSpider test email', text: `SMTP is working. This test was sent to ${user.email}.${publicBase ? '' : '\n\nSet TRACESPIDER_PUBLIC_URL so password reset and invite emails can include links.'}` });
    } catch (error) {
      return reply.code(502).send({ error: `Sending failed: ${error instanceof Error ? error.message : String(error)}` });
    }
    await auth.audit(request, 'instance.email_tested', user.email);
    return { ok: true, to: user.email };
  });
  app.patch('/api/v1/instance/settings', { preHandler: manageInstance }, async (request, reply) => {
    const body = (request.body ?? {}) as { require2fa?: unknown; projectAccess?: unknown };
    if (body.require2fa === undefined && body.projectAccess === undefined) return reply.code(400).send({ error: 'Provide require2fa, projectAccess, or both' });
    if (body.require2fa !== undefined && typeof body.require2fa !== 'boolean') return reply.code(400).send({ error: 'require2fa must be a boolean' });
    if (body.projectAccess !== undefined && body.projectAccess !== 'open' && body.projectAccess !== 'teams') return reply.code(400).send({ error: 'projectAccess must be open or teams' });
    if (body.require2fa && !request.principal!.user!.totp_enabled_at) return reply.code(400).send({ error: 'Enable two-factor authentication on your own account first' });
    if (body.require2fa !== undefined) { await authStore.setSetting(REQUIRE_2FA, String(body.require2fa)); require2faCache = undefined; }
    if (body.projectAccess !== undefined) { await authStore.setSetting(PROJECT_ACCESS, body.projectAccess as ProjectAccess); projectAccessCache = undefined; }
    await auth.audit(request, 'instance.settings_updated', null, { require2fa: body.require2fa, projectAccess: body.projectAccess });
    return { require2fa: await require2fa(), projectAccess: await projectAccess() };
  });

  async function verifySecondFactor(user: UserRecord, code: string): Promise<'totp' | 'recovery_code' | null> {
    if (!user.totp_secret) return null;
    if (/^\d{6}$/.test(code)) {
      const step = verifyTotp(Buffer.from(secrets.decrypt(user.totp_secret), 'base64'), code, user.totp_last_step);
      if (step === null) return null;
      await authStore.updateUser(user.id, { totp_last_step: step });
      user.totp_last_step = step;
      return 'totp';
    }
    const normalized = normalizeCode(code);
    if (normalized.length !== 10) return null;
    if (!await authStore.useRecoveryCode(user.id, secrets.mac(normalized))) return null;
    await authStore.audit({ actorUserId: user.id, actor: user.email, action: 'auth.recovery_code_used', target: user.email });
    return 'recovery_code';
  }

  async function clearTwoFactor(userId: string) {
    await authStore.updateUser(userId, { totp_secret: null, totp_pending_secret: null, totp_enabled_at: null, totp_last_step: null });
    await authStore.deleteRecoveryCodes(userId);
  }

  async function usableInvite(token: string): Promise<InviteRecord | null> {
    if (!token) return null;
    const invite = await authStore.getInviteByHash(sha256(token));
    if (!invite || invite.accepted_at || invite.revoked_at || Date.parse(invite.expires_at) <= Date.now()) return null;
    return invite;
  }

  const internals: AuthInternals = {
    startSession, sessionPrincipal, userCount, auditAs, rejectCrossSite, limited, publicUser, selfGuard: auth.require(undefined, { sessionOnly: true }),
    addSessionInfo(extend) { sessionExtensions.push(extend); },
  };
  return { ...auth, internals };
}

function headerName(name: string): string { return name.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 60); }

/** Creates the owner from TRACESPIDER_ADMIN_EMAIL / TRACESPIDER_ADMIN_PASSWORD when the instance has no accounts. */
export async function bootstrapAdmin(authStore: AuthStore, input: { email?: string; password?: string; name?: string }): Promise<UserRecord | null> {
  if (!input.email && !input.password) return null;
  const account = validateAccount({ email: input.email, name: input.name ?? 'Owner', password: input.password });
  if ('error' in account) throw new Error(`TRACESPIDER_ADMIN_EMAIL/TRACESPIDER_ADMIN_PASSWORD: ${account.error}`);
  const user = await authStore.createFirstOwner({ email: account.email, name: account.name, passwordHash: await hashPassword(account.password) });
  if (user) await authStore.audit({ actorUserId: user.id, actor: 'bootstrap', action: 'user.setup', target: user.email, metadata: { source: 'environment' } });
  return user;
}

export function normalizeEmail(value: unknown): string { return typeof value === 'string' ? value.trim().toLowerCase() : ''; }
export function validEmail(email: string): boolean { return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email); }

/** NIST SP 800-63B style: length limits only, no composition rules. */
export function passwordProblem(password: unknown, email?: string): string | null {
  if (typeof password !== 'string') return 'Password is required';
  const length = [...password].length;
  if (length < 8) return 'Password must be at least 8 characters';
  if (length > 128) return 'Password must be at most 128 characters';
  if (email && password.trim().toLowerCase() === email) return 'Password must not be your email address';
  return null;
}

export function validateAccount(input: { email?: unknown; name?: unknown; password?: unknown }): { email: string; name: string; password: string } | { error: string } {
  const email = normalizeEmail(input.email);
  if (!validEmail(email)) return { error: 'A valid email is required' };
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 100) : '';
  if (!name) return { error: 'Name is required' };
  const problem = passwordProblem(input.password, email);
  if (problem) return { error: problem };
  return { email, name, password: input.password as string };
}

function publicUser(user: UserRecord) {
  return { id: user.id, email: user.email, name: user.name, role: user.role, twoFactorEnabled: Boolean(user.totp_enabled_at), hasPassword: Boolean(user.password_hash), disabled: Boolean(user.disabled_at), provisioned: Boolean(user.scim_external_id || user.scim_user_name), createdAt: user.created_at };
}
function publicInvite(invite: InviteRecord) {
  return { id: invite.id, email: invite.email, role: invite.role, teamIds: invite.team_ids, createdAt: invite.created_at, expiresAt: invite.expires_at };
}
function publicToken(token: ApiTokenRecord) {
  return { id: token.id, name: token.name, prefix: token.token_prefix, scopes: token.scopes, projectIds: token.project_ids, createdAt: token.created_at, expiresAt: token.expires_at, lastUsedAt: token.last_used_at };
}
