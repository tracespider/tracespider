import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { FailureLimiter } from '../rate-limit.js';
import type { SecretBox } from './crypto.js';
import type { AuthInternals } from './routes.js';
import type { AuthStore, PasskeyRecord } from './store.js';

interface Challenge { challenge: string; purpose: 'register' | 'login'; userId?: string; expires: number }

const CHALLENGE_MS = 5 * 60_000;
// Adding a passkey creates a credential that bypasses password and 2FA, so it requires a fresh sign-in.
const RECENT_LOGIN_MS = 30 * 60_000;

export function registerPasskeys(app: FastifyInstance, input: { authStore: AuthStore; internals: AuthInternals; secrets: SecretBox; publicUrl?: string }): void {
  const { authStore, internals, secrets } = input;
  const publicOrigin = input.publicUrl ? new URL(input.publicUrl) : undefined;
  const byIp = new FailureLimiter(30, 15 * 60_000);
  // Synced passkeys always report a signature counter of 0, so replay protection relies on single-use challenges.
  const usedChallenges = new Map<string, number>();
  const consume = (challenge: Challenge) => {
    const now = Date.now();
    for (const [key, expires] of usedChallenges) if (expires <= now) usedChallenges.delete(key);
    if (usedChallenges.has(challenge.challenge)) return false;
    usedChallenges.set(challenge.challenge, challenge.expires);
    return true;
  };
  const secure = (request: FastifyRequest) => publicOrigin ? publicOrigin.protocol === 'https:' : request.protocol === 'https';
  const cookieName = (request: FastifyRequest) => secure(request) ? '__Host-tracespider_webauthn' : 'tracespider_webauthn';
  const rp = (request: FastifyRequest) => publicOrigin
    ? { id: publicOrigin.hostname, origin: publicOrigin.origin }
    : { id: request.hostname, origin: `${request.protocol}://${request.host}` };

  const setChallenge = (request: FastifyRequest, reply: FastifyReply, challenge: Challenge | null) => {
    const value = challenge ? secrets.encrypt(JSON.stringify(challenge)) : '';
    reply.header('set-cookie', `${cookieName(request)}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${challenge ? CHALLENGE_MS / 1000 : 0}${secure(request) ? '; Secure' : ''}`);
  };
  const takeChallenge = (request: FastifyRequest, reply: FastifyReply, purpose: Challenge['purpose']): Challenge | null => {
    setChallenge(request, reply, null);
    for (const part of (request.headers.cookie ?? '').split(';')) {
      const index = part.indexOf('=');
      if (index > 0 && part.slice(0, index).trim() === cookieName(request)) {
        try {
          const challenge = JSON.parse(secrets.decrypt(part.slice(index + 1).trim())) as Challenge;
          return challenge.purpose === purpose && challenge.expires > Date.now() && consume(challenge) ? challenge : null;
        } catch { return null; }
      }
    }
    return null;
  };

  internals.addSessionInfo(async () => ({ passkeys: true }));

  // ---- Sign in ----

  app.post('/api/v1/auth/passkey/options', async (request, reply) => {
    if (internals.rejectCrossSite(request, reply) || internals.limited(reply, byIp, request.ip)) return;
    const options = await generateAuthenticationOptions({ rpID: rp(request).id, userVerification: 'required' });
    setChallenge(request, reply, { challenge: options.challenge, purpose: 'login', expires: Date.now() + CHALLENGE_MS });
    return options;
  });

  app.post('/api/v1/auth/passkey/verify', async (request, reply) => {
    if (internals.rejectCrossSite(request, reply) || internals.limited(reply, byIp, request.ip)) return;
    const response = (request.body as { response?: AuthenticationResponseJSON } | undefined)?.response;
    const challenge = takeChallenge(request, reply, 'login');
    const failed = async (reason: string) => {
      byIp.hit(request.ip);
      await authStore.audit({ actorUserId: null, actor: 'anonymous', action: 'auth.login_failed', ip: request.ip, metadata: { method: 'passkey', reason } });
      return reply.code(401).send({ error: 'Passkey sign-in failed. Try again or use another sign-in method.' });
    };
    if (!challenge) return failed('expired_challenge');
    if (!response?.id) return failed('missing_response');
    const passkey = await authStore.getPasskey(response.id);
    if (!passkey) return failed('unknown_credential');
    const user = await authStore.getUser(passkey.user_id);
    if (!user || user.disabled_at) return failed('disabled');
    const { id: rpID, origin } = rp(request);
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response, expectedChallenge: challenge.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
        credential: { id: passkey.id, publicKey: Buffer.from(passkey.public_key, 'base64url'), counter: passkey.counter, transports: passkey.transports },
      });
    } catch (error) {
      request.log.info({ error }, 'Passkey verification failed');
      return failed('invalid_assertion');
    }
    if (!verification.verified) return failed('invalid_assertion');
    await authStore.usePasskey(passkey.id, verification.authenticationInfo.newCounter);
    await internals.startSession(request, reply, user, { method: 'passkey' });
    await internals.auditAs(request, user, 'auth.login', user.email, { method: 'passkey', passkey: passkey.name });
    return { ok: true };
  });

  // ---- Manage own passkeys ----

  app.get('/api/v1/auth/passkeys', { preHandler: internals.selfGuard }, async (request) => ({
    passkeys: (await authStore.listPasskeys(request.principal!.user!.id)).map(publicPasskey),
  }));

  app.post('/api/v1/auth/passkeys/options', { preHandler: internals.selfGuard }, async (request, reply) => {
    const principal = request.principal!;
    if (!principal.sessionCreatedAt || Date.now() - Date.parse(principal.sessionCreatedAt) > RECENT_LOGIN_MS) {
      return reply.code(403).send({ error: 'For security, sign out and sign in again before adding a passkey.', code: 'reauth_required' });
    }
    const user = principal.user!;
    const existing = await authStore.listPasskeys(user.id);
    if (existing.length >= 20) return reply.code(400).send({ error: 'You can register at most 20 passkeys' });
    const options = await generateRegistrationOptions({
      rpName: 'TraceSpider', rpID: rp(request).id, userName: user.email, userDisplayName: user.name,
      userID: new TextEncoder().encode(user.id), attestationType: 'none',
      excludeCredentials: existing.map((item) => ({ id: item.id, transports: item.transports })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    setChallenge(request, reply, { challenge: options.challenge, purpose: 'register', userId: user.id, expires: Date.now() + CHALLENGE_MS });
    return options;
  });

  app.post('/api/v1/auth/passkeys', { preHandler: internals.selfGuard }, async (request, reply) => {
    const user = request.principal!.user!;
    const body = (request.body ?? {}) as { response?: RegistrationResponseJSON; name?: string };
    const challenge = takeChallenge(request, reply, 'register');
    if (!challenge || challenge.userId !== user.id) return reply.code(400).send({ error: 'The passkey request expired. Try again.' });
    if (!body.response) return reply.code(400).send({ error: 'response is required' });
    const { id: rpID, origin } = rp(request);
    let verification;
    try {
      verification = await verifyRegistrationResponse({ response: body.response, expectedChallenge: challenge.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true });
    } catch (error) {
      return reply.code(400).send({ error: `Passkey could not be verified: ${error instanceof Error ? error.message : String(error)}` });
    }
    if (!verification.verified) return reply.code(400).send({ error: 'Passkey could not be verified' });
    const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
    if (await authStore.getPasskey(credential.id)) return reply.code(409).send({ error: 'This passkey is already registered' });
    const name = String(body.name ?? '').trim().slice(0, 60) || 'Passkey';
    await authStore.createPasskey({
      id: credential.id, user_id: user.id, public_key: Buffer.from(credential.publicKey).toString('base64url'), counter: credential.counter,
      transports: credential.transports ?? [], name, device_type: credentialDeviceType, backed_up: credentialBackedUp,
    });
    await internals.auditAs(request, user, 'auth.passkey_added', user.email, { name });
    return reply.code(201).send({ passkey: publicPasskey((await authStore.getPasskey(credential.id))!) });
  });

  app.delete('/api/v1/auth/passkeys/:passkeyId', { preHandler: internals.selfGuard }, async (request, reply) => {
    const user = request.principal!.user!;
    const { passkeyId } = request.params as { passkeyId: string };
    if (!await authStore.deletePasskey(passkeyId, user.id)) return reply.code(404).send({ error: 'Passkey not found' });
    await internals.auditAs(request, user, 'auth.passkey_removed', user.email, { id: passkeyId });
    return reply.code(204).send();
  });
}

function publicPasskey(passkey: PasskeyRecord) {
  return { id: passkey.id, name: passkey.name, synced: passkey.backed_up, createdAt: passkey.created_at, lastUsedAt: passkey.last_used_at };
}
