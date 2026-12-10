import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { hashPassword } from './auth/crypto.js';
import { isRole, ROLES } from './auth/permissions.js';
import { normalizeEmail, passwordProblem, validateAccount } from './auth/routes.js';
import { AuthStore } from './auth/store.js';
import { createStore } from './storage.js';

const USAGE = `Usage: tracespider user <command> [options]

Commands:
  list                                   List accounts
  create --email <email> --name <name> [--role owner|admin|member|viewer] [--password-stdin]
  reset-password --email <email> [--password-stdin]
  reset-2fa --email <email>              Remove two-factor authentication and passkeys (lost device)

Without --password-stdin a strong random password is generated and printed once.
Uses TRACESPIDER_DATABASE_URL like the server.`;

export async function runUserCommand(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({ args: rest, options: { email: { type: 'string' }, name: { type: 'string' }, role: { type: 'string' }, 'password-stdin': { type: 'boolean' } }, strict: true });
  if (!command || command === 'help' || command === '--help') { console.log(USAGE); return command ? 0 : 1; }
  const store = createStore(process.env.TRACESPIDER_DATABASE_URL);
  await store.init();
  const auth = new AuthStore(store.db);
  try {
    if (command === 'list') {
      for (const user of await auth.listUsers()) console.log([user.email, user.role, user.totp_enabled_at ? '2fa' : 'no-2fa', user.disabled_at ? 'disabled' : 'active'].join('\t'));
      return 0;
    }
    const email = normalizeEmail(values.email);
    if (!email) { console.error('--email is required'); return 1; }
    if (command === 'create') {
      const role = values.role ?? 'member';
      if (!isRole(role)) { console.error(`--role must be one of ${ROLES.join(', ')}`); return 1; }
      if (await auth.getUserByEmail(email)) { console.error('An account with this email already exists'); return 1; }
      const { password, generated } = await readPassword(Boolean(values['password-stdin']));
      const account = validateAccount({ email, name: values.name, password });
      if ('error' in account) { console.error(account.error); return 1; }
      await auth.createUser({ email, name: account.name, passwordHash: await hashPassword(password), role });
      await auth.audit({ actorUserId: null, actor: 'cli', action: 'user.created', target: email, metadata: { role } });
      console.log(`Created ${role} ${email}`);
      if (generated) console.log(`Password: ${password}`);
      return 0;
    }
    const user = await auth.getUserByEmail(email);
    if (!user) { console.error('No account with this email'); return 1; }
    if (command === 'reset-password') {
      const { password, generated } = await readPassword(Boolean(values['password-stdin']));
      const problem = passwordProblem(password, email);
      if (problem) { console.error(problem); return 1; }
      await auth.updateUser(user.id, { password_hash: await hashPassword(password), disabled_at: null });
      await auth.deleteUserSessions(user.id);
      await auth.audit({ actorUserId: null, actor: 'cli', action: 'auth.password_reset', target: email });
      console.log(`Password reset for ${email}; existing sessions were signed out.`);
      if (generated) console.log(`Password: ${password}`);
      return 0;
    }
    if (command === 'reset-2fa') {
      await auth.updateUser(user.id, { totp_secret: null, totp_pending_secret: null, totp_enabled_at: null, totp_last_step: null });
      await auth.deleteRecoveryCodes(user.id);
      await auth.deleteUserPasskeys(user.id);
      await auth.deleteUserSessions(user.id);
      await auth.audit({ actorUserId: null, actor: 'cli', action: 'auth.2fa_reset', target: email });
      console.log(`Two-factor authentication and passkeys removed for ${email}.`);
      return 0;
    }
    console.error(USAGE);
    return 1;
  } finally {
    await store.close();
  }
}

async function readPassword(fromStdin: boolean): Promise<{ password: string; generated: boolean }> {
  if (!fromStdin) return { password: randomBytes(18).toString('base64url'), generated: true };
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return { password: Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, ''), generated: false };
}
