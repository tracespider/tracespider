import { uuidV7 } from '@tracespider/core';
import type { DbAdapter } from '../store.js';
import { isRole, type Permission, type Role } from './permissions.js';

export interface UserRecord {
  id: string; email: string; name: string; password_hash: string | null; role: Role;
  totp_secret: string | null; totp_pending_secret: string | null; totp_enabled_at: string | null; totp_last_step: number | null;
  disabled_at: string | null; created_at: string; updated_at: string;
  /** Set for accounts managed by a SCIM identity provider. */
  scim_external_id: string | null; scim_user_name: string | null;
}
export type SessionMethod = 'password' | 'oidc' | 'passkey';
export interface SessionRecord { id: string; user_id: string; mfa_pending: boolean; method: SessionMethod; created_at: string; last_seen_at: string; expires_at: string }
export interface InviteRecord { id: string; email: string; role: Role; team_ids: string[]; created_by: string | null; created_at: string; expires_at: string; accepted_at: string | null; revoked_at: string | null }
export interface TeamRecord { id: string; slug: string; name: string; created_at: string; member_ids: string[]; project_ids: string[]; scim_external_id: string | null }
export interface ApiTokenRecord {
  id: string; user_id: string; name: string; token_prefix: string; scopes: Permission[]; project_ids: string[] | null;
  created_at: string; expires_at: string | null; last_used_at: string | null; revoked_at: string | null;
}
export interface IdentityRecord { id: string; user_id: string; issuer: string; subject: string; email: string | null; created_at: string; last_login_at: string | null }
export interface PasskeyRecord { id: string; user_id: string; public_key: string; counter: number; transports: string[]; name: string; device_type: string | null; backed_up: boolean; created_at: string; last_used_at: string | null }
export interface AuditEntry { id: string; actor_user_id: string | null; actor: string; action: string; target: string | null; ip: string | null; created_at: string; metadata: Record<string, unknown> | null }

type Row = Record<string, unknown>;
const USER_FIELDS = ['name', 'password_hash', 'role', 'totp_secret', 'totp_pending_secret', 'totp_enabled_at', 'totp_last_step', 'disabled_at', 'scim_external_id', 'scim_user_name'] as const;
type UserUpdate = Partial<Pick<UserRecord, typeof USER_FIELDS[number]>>;

export class AuthStore {
  constructor(readonly db: DbAdapter) {}

  async countUsers(): Promise<number> {
    const rows = await this.db.query<{ count: number }>('SELECT COUNT(*) count FROM users');
    return Number(rows[0]?.count ?? 0);
  }

  /** Creates the first owner only if no account exists yet; returns null when another request won the race. */
  async createFirstOwner(input: { email: string; name: string; passwordHash: string }): Promise<UserRecord | null> {
    return this.db.transaction(async () => {
      await this.lock();
      if (await this.countUsers()) return null;
      return this.insertUser({ ...input, role: 'owner' });
    });
  }

  async createUser(input: { email: string; name: string; passwordHash: string | null; role: Role }): Promise<UserRecord> {
    return this.insertUser(input);
  }

  private async insertUser(input: { email: string; name: string; passwordHash: string | null; role: Role }): Promise<UserRecord> {
    const now = new Date().toISOString();
    const id = uuidV7();
    await this.db.query('INSERT INTO users (id,email,name,password_hash,role,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', [id, input.email, input.name, input.passwordHash, input.role, now, now]);
    return (await this.getUser(id))!;
  }

  async getUser(id: string): Promise<UserRecord | null> {
    const rows = await this.db.query<Row>('SELECT * FROM users WHERE id=?', [id]);
    return rows[0] ? userFrom(rows[0]) : null;
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    const rows = await this.db.query<Row>('SELECT * FROM users WHERE email=?', [email]);
    return rows[0] ? userFrom(rows[0]) : null;
  }

  async listUsers(): Promise<UserRecord[]> {
    return (await this.db.query<Row>('SELECT * FROM users ORDER BY created_at')).map(userFrom);
  }

  async updateUser(id: string, update: UserUpdate): Promise<void> {
    const keys = USER_FIELDS.filter((key) => key in update);
    if (!keys.length) return;
    await this.db.query(`UPDATE users SET ${keys.map((key) => `${key}=?`).join(',')},updated_at=? WHERE id=?`, [...keys.map((key) => update[key] ?? null), new Date().toISOString(), id]);
  }

  /** Applies a role/disable change unless it would leave the instance without an active owner. */
  async updateUserKeepingOwner(id: string, update: UserUpdate): Promise<boolean> {
    return this.db.transaction(async () => {
      await this.lock();
      const user = await this.getUser(id);
      if (!user) return false;
      const losesOwner = user.role === 'owner' && !user.disabled_at && ((update.role && update.role !== 'owner') || update.disabled_at);
      if (losesOwner) {
        const rows = await this.db.query<{ count: number }>(`SELECT COUNT(*) count FROM users WHERE role='owner' AND disabled_at IS NULL AND id!=?`, [id]);
        if (!Number(rows[0]?.count ?? 0)) return false;
      }
      await this.updateUser(id, update);
      return true;
    });
  }

  /** Changes an account's email address; false when another account uses it. */
  async changeUserEmail(id: string, email: string): Promise<boolean> {
    return this.db.transaction(async () => {
      if ((await this.db.query('SELECT id FROM users WHERE email=? AND id!=?', [email, id])).length) return false;
      await this.db.query('UPDATE users SET email=?,updated_at=? WHERE id=?', [email, new Date().toISOString(), id]);
      return true;
    });
  }

  /** Deletes an account with its sessions, tokens, and memberships, unless it is the last active owner. */
  async deleteUserKeepingOwner(id: string): Promise<'deleted' | 'missing' | 'last_owner'> {
    return this.db.transaction(async () => {
      await this.lock();
      const user = await this.getUser(id);
      if (!user) return 'missing';
      if (user.role === 'owner' && !user.disabled_at) {
        const rows = await this.db.query<{ count: number }>(`SELECT COUNT(*) count FROM users WHERE role='owner' AND disabled_at IS NULL AND id!=?`, [id]);
        if (!Number(rows[0]?.count ?? 0)) return 'last_owner';
      }
      await this.db.query('DELETE FROM users WHERE id=?', [id]);
      return 'deleted';
    });
  }

  async createSession(userId: string, input: { tokenHash: string; mfaPending: boolean; method: SessionMethod; expiresAt: string; ip?: string; userAgent?: string }): Promise<string> {
    const id = uuidV7(); const now = new Date().toISOString();
    await this.db.query('INSERT INTO auth_sessions (id,user_id,token_hash,mfa_pending,method,created_at,last_seen_at,expires_at,ip,user_agent) VALUES (?,?,?,?,?,?,?,?,?,?)', [
      id, userId, input.tokenHash, input.mfaPending ? 1 : 0, input.method, now, now, input.expiresAt, input.ip ?? null, input.userAgent?.slice(0, 256) ?? null,
    ]);
    return id;
  }

  async getSession(tokenHash: string): Promise<{ session: SessionRecord; user: UserRecord } | null> {
    const rows = await this.db.query<Row>(`SELECT s.id session_id,s.mfa_pending,s.method session_method,s.created_at session_created_at,s.last_seen_at,s.expires_at,u.* FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?`, [tokenHash]);
    const row = rows[0];
    if (!row) return null;
    return {
      session: { id: String(row.session_id), user_id: String(row.id), mfa_pending: Number(row.mfa_pending) === 1, method: (row.session_method ?? 'password') as SessionMethod, created_at: String(row.session_created_at), last_seen_at: String(row.last_seen_at), expires_at: String(row.expires_at) },
      user: userFrom(row),
    };
  }

  async touchSession(id: string): Promise<void> { await this.db.query('UPDATE auth_sessions SET last_seen_at=? WHERE id=?', [new Date().toISOString(), id]); }
  async deleteSession(id: string): Promise<void> { await this.db.query('DELETE FROM auth_sessions WHERE id=?', [id]); }
  async deleteUserSessions(userId: string): Promise<void> { await this.db.query('DELETE FROM auth_sessions WHERE user_id=?', [userId]); }

  async replaceRecoveryCodes(userId: string, hashes: string[]): Promise<void> {
    await this.db.transaction(async () => {
      await this.db.query('DELETE FROM recovery_codes WHERE user_id=?', [userId]);
      const now = new Date().toISOString();
      for (const hash of hashes) await this.db.query('INSERT INTO recovery_codes (id,user_id,code_hash,created_at) VALUES (?,?,?,?)', [uuidV7(), userId, hash, now]);
    });
  }

  async useRecoveryCode(userId: string, hash: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>('UPDATE recovery_codes SET used_at=? WHERE id=(SELECT id FROM recovery_codes WHERE user_id=? AND code_hash=? AND used_at IS NULL LIMIT 1) RETURNING id', [new Date().toISOString(), userId, hash]);
    return rows.length > 0;
  }

  async countRecoveryCodes(userId: string): Promise<number> {
    const rows = await this.db.query<{ count: number }>('SELECT COUNT(*) count FROM recovery_codes WHERE user_id=? AND used_at IS NULL', [userId]);
    return Number(rows[0]?.count ?? 0);
  }

  async deleteRecoveryCodes(userId: string): Promise<void> { await this.db.query('DELETE FROM recovery_codes WHERE user_id=?', [userId]); }

  async createPasswordReset(userId: string, input: { tokenHash: string; expiresAt: string; ip?: string }): Promise<void> {
    await this.db.transaction(async () => {
      // Only the newest link stays valid.
      await this.db.query('UPDATE password_resets SET used_at=? WHERE user_id=? AND used_at IS NULL', [new Date().toISOString(), userId]);
      await this.db.query('INSERT INTO password_resets (id,user_id,token_hash,created_at,expires_at,ip) VALUES (?,?,?,?,?,?)', [uuidV7(), userId, input.tokenHash, new Date().toISOString(), input.expiresAt, input.ip ?? null]);
    });
  }

  /** Marks the reset token used and returns its user id; null when unknown, expired, or already used. */
  async consumePasswordReset(tokenHash: string): Promise<string | null> {
    const now = new Date().toISOString();
    const rows = await this.db.query<{ user_id: string }>('UPDATE password_resets SET used_at=? WHERE token_hash=? AND used_at IS NULL AND expires_at>? RETURNING user_id', [now, tokenHash, now]);
    return rows[0] ? String(rows[0].user_id) : null;
  }

  async getPasswordResetUser(tokenHash: string): Promise<string | null> {
    const rows = await this.db.query<{ user_id: string }>('SELECT user_id FROM password_resets WHERE token_hash=? AND used_at IS NULL AND expires_at>?', [tokenHash, new Date().toISOString()]);
    return rows[0] ? String(rows[0].user_id) : null;
  }

  async createInvite(input: { email: string; role: Role; teamIds?: string[]; tokenHash: string; createdBy: string | null; expiresAt: string }): Promise<InviteRecord> {
    const id = uuidV7(); const now = new Date().toISOString();
    const teamIds = input.teamIds ?? [];
    await this.db.query('INSERT INTO invites (id,email,role,team_ids,token_hash,created_by,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)', [id, input.email, input.role, teamIds.length ? JSON.stringify(teamIds) : null, input.tokenHash, input.createdBy, now, input.expiresAt]);
    return { id, email: input.email, role: input.role, team_ids: teamIds, created_by: input.createdBy, created_at: now, expires_at: input.expiresAt, accepted_at: null, revoked_at: null };
  }

  async getInviteByHash(tokenHash: string): Promise<InviteRecord | null> {
    const rows = await this.db.query<Row>('SELECT * FROM invites WHERE token_hash=?', [tokenHash]);
    return rows[0] ? inviteFrom(rows[0]) : null;
  }

  async listPendingInvites(): Promise<InviteRecord[]> {
    return (await this.db.query<Row>('SELECT * FROM invites WHERE accepted_at IS NULL AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC', [new Date().toISOString()])).map(inviteFrom);
  }

  async revokeInvite(id: string): Promise<boolean> {
    return (await this.db.query<{ id: string }>('UPDATE invites SET revoked_at=? WHERE id=? AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id', [new Date().toISOString(), id])).length > 0;
  }

  async getPendingInviteByEmail(email: string): Promise<InviteRecord | null> {
    const rows = await this.db.query<Row>('SELECT * FROM invites WHERE email=? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC LIMIT 1', [email, new Date().toISOString()]);
    return rows[0] ? inviteFrom(rows[0]) : null;
  }

  /** Consumes the invite and creates its account, in the invite's teams, atomically; returns null if the invite was already used. */
  async acceptInvite(invite: InviteRecord, input: { name: string; passwordHash: string | null }): Promise<UserRecord | null> {
    return this.db.transaction(async () => {
      if (await this.getUserByEmail(invite.email)) return null;
      const claimed = await this.db.query<{ id: string }>('UPDATE invites SET accepted_at=? WHERE id=? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>? RETURNING id', [new Date().toISOString(), invite.id, new Date().toISOString()]);
      if (!claimed.length) return null;
      const user = await this.insertUser({ email: invite.email, name: input.name, passwordHash: input.passwordHash, role: invite.role });
      // Teams deleted since the invite was sent are skipped.
      for (const teamId of invite.team_ids) {
        await this.db.query('INSERT INTO team_members (team_id,user_id,created_at) SELECT id,?,? FROM teams WHERE id=? ON CONFLICT(team_id,user_id) DO NOTHING', [user.id, new Date().toISOString(), teamId]);
      }
      return user;
    });
  }

  async listTeams(): Promise<TeamRecord[]> {
    const [teams, members, projects] = await Promise.all([
      this.db.query<Row>('SELECT * FROM teams ORDER BY name,slug'),
      this.db.query<{ team_id: string; user_id: string }>('SELECT team_id,user_id FROM team_members ORDER BY created_at'),
      this.db.query<{ team_id: string; project_id: string }>('SELECT team_id,project_id FROM project_teams ORDER BY created_at'),
    ]);
    return teams.map((row) => ({
      id: String(row.id), slug: String(row.slug), name: String(row.name), created_at: String(row.created_at), scim_external_id: optional(row.scim_external_id),
      member_ids: members.filter((item) => String(item.team_id) === String(row.id)).map((item) => String(item.user_id)),
      project_ids: projects.filter((item) => String(item.team_id) === String(row.id)).map((item) => String(item.project_id)),
    }));
  }

  async getTeam(id: string): Promise<TeamRecord | null> {
    return (await this.listTeams()).find((team) => team.id === id) ?? null;
  }

  /** Creates a team; returns null when the slug is taken. */
  async createTeam(input: { slug: string; name: string; scimExternalId?: string | null }): Promise<TeamRecord | null> {
    const id = uuidV7(); const now = new Date().toISOString();
    const rows = await this.db.query<{ id: string }>('INSERT INTO teams (id,slug,name,created_at,scim_external_id) VALUES (?,?,?,?,?) ON CONFLICT(slug) DO NOTHING RETURNING id', [id, input.slug, input.name, now, input.scimExternalId ?? null]);
    return rows.length ? { id, slug: input.slug, name: input.name, created_at: now, member_ids: [], project_ids: [], scim_external_id: input.scimExternalId ?? null } : null;
  }

  async setTeamExternalId(id: string, externalId: string | null): Promise<void> {
    await this.db.query('UPDATE teams SET scim_external_id=? WHERE id=?', [externalId, id]);
  }

  /** Makes `userIds` the team's members; returns who was added and removed. */
  async setTeamMembers(teamId: string, userIds: string[]): Promise<{ added: string[]; removed: string[] }> {
    return this.db.transaction(async () => {
      const current = new Set((await this.db.query<{ user_id: string }>('SELECT user_id FROM team_members WHERE team_id=?', [teamId])).map((row) => String(row.user_id)));
      const wanted = new Set(userIds);
      const added = [...wanted].filter((id) => !current.has(id));
      const removed = [...current].filter((id) => !wanted.has(id));
      for (const id of removed) await this.removeTeamMember(teamId, id);
      for (const id of added) await this.addTeamMember(teamId, id);
      return { added, removed };
    });
  }

  /** Renames a team; returns false when the new slug is taken. */
  async updateTeam(id: string, input: { slug: string; name: string }): Promise<boolean> {
    const taken = await this.db.query<{ id: string }>('SELECT id FROM teams WHERE slug=? AND id!=?', [input.slug, id]);
    if (taken.length) return false;
    await this.db.query('UPDATE teams SET slug=?,name=? WHERE id=?', [input.slug, input.name, id]);
    return true;
  }

  /** Deletes a team, its memberships and project access, and unassigns its issues. */
  async deleteTeam(id: string): Promise<boolean> {
    return this.db.transaction(async () => {
      await this.db.query('UPDATE issues SET assignee_team_id=NULL WHERE assignee_team_id=?', [id]);
      await this.db.query('DELETE FROM team_members WHERE team_id=?', [id]);
      await this.db.query('DELETE FROM project_teams WHERE team_id=?', [id]);
      return (await this.db.query<{ id: string }>('DELETE FROM teams WHERE id=? RETURNING id', [id])).length > 0;
    });
  }

  async addTeamMember(teamId: string, userId: string): Promise<boolean> {
    return (await this.db.query<{ team_id: string }>('INSERT INTO team_members (team_id,user_id,created_at) VALUES (?,?,?) ON CONFLICT(team_id,user_id) DO NOTHING RETURNING team_id', [teamId, userId, new Date().toISOString()])).length > 0;
  }

  async removeTeamMember(teamId: string, userId: string): Promise<boolean> {
    return (await this.db.query<{ team_id: string }>('DELETE FROM team_members WHERE team_id=? AND user_id=? RETURNING team_id', [teamId, userId])).length > 0;
  }

  async addTeamProject(teamId: string, projectId: string): Promise<boolean> {
    return (await this.db.query<{ team_id: string }>('INSERT INTO project_teams (project_id,team_id,created_at) VALUES (?,?,?) ON CONFLICT(project_id,team_id) DO NOTHING RETURNING team_id', [projectId, teamId, new Date().toISOString()])).length > 0;
  }

  async removeTeamProject(teamId: string, projectId: string): Promise<boolean> {
    return (await this.db.query<{ team_id: string }>('DELETE FROM project_teams WHERE team_id=? AND project_id=? RETURNING team_id', [teamId, projectId])).length > 0;
  }

  /** Projects that the user's teams can access. */
  async teamProjectIds(userId: string): Promise<string[]> {
    const rows = await this.db.query<{ project_id: string }>('SELECT DISTINCT p.project_id FROM project_teams p JOIN team_members m ON m.team_id=p.team_id WHERE m.user_id=?', [userId]);
    return rows.map((row) => String(row.project_id));
  }

  async userTeamIds(userId: string): Promise<string[]> {
    return (await this.db.query<{ team_id: string }>('SELECT team_id FROM team_members WHERE user_id=?', [userId])).map((row) => String(row.team_id));
  }

  /** Email addresses of the active members of these teams. */
  async teamMemberEmails(teamIds: string[]): Promise<string[]> {
    if (!teamIds.length) return [];
    const rows = await this.db.query<{ email: string }>(`SELECT DISTINCT u.email FROM team_members m JOIN users u ON u.id=m.user_id WHERE m.team_id IN (${teamIds.map(() => '?').join(',')}) AND u.disabled_at IS NULL ORDER BY u.email`, teamIds);
    return rows.map((row) => String(row.email));
  }

  async getUserByIdentity(issuer: string, subject: string): Promise<UserRecord | null> {
    const rows = await this.db.query<Row>('SELECT u.* FROM user_identities i JOIN users u ON u.id=i.user_id WHERE i.issuer=? AND i.subject=?', [issuer, subject]);
    return rows[0] ? userFrom(rows[0]) : null;
  }

  async linkIdentity(userId: string, input: { issuer: string; subject: string; email: string | null }): Promise<void> {
    await this.db.query('INSERT INTO user_identities (id,user_id,issuer,subject,email,created_at,last_login_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(issuer,subject) DO NOTHING', [uuidV7(), userId, input.issuer, input.subject, input.email, new Date().toISOString(), new Date().toISOString()]);
  }

  async touchIdentity(issuer: string, subject: string, email: string | null): Promise<void> {
    await this.db.query('UPDATE user_identities SET last_login_at=?,email=COALESCE(?,email) WHERE issuer=? AND subject=?', [new Date().toISOString(), email, issuer, subject]);
  }

  async listIdentities(userId: string): Promise<IdentityRecord[]> {
    return (await this.db.query<Row>('SELECT * FROM user_identities WHERE user_id=? ORDER BY created_at', [userId])).map((row) => ({
      id: String(row.id), user_id: String(row.user_id), issuer: String(row.issuer), subject: String(row.subject), email: optional(row.email), created_at: String(row.created_at), last_login_at: optional(row.last_login_at),
    }));
  }

  async deleteIdentities(userId: string): Promise<void> { await this.db.query('DELETE FROM user_identities WHERE user_id=?', [userId]); }

  async createPasskey(input: Omit<PasskeyRecord, 'created_at' | 'last_used_at'>): Promise<void> {
    await this.db.query('INSERT INTO passkeys (id,user_id,public_key,counter,transports,name,device_type,backed_up,created_at) VALUES (?,?,?,?,?,?,?,?,?)', [
      input.id, input.user_id, input.public_key, input.counter, JSON.stringify(input.transports), input.name, input.device_type, input.backed_up ? 1 : 0, new Date().toISOString(),
    ]);
  }

  async getPasskey(id: string): Promise<PasskeyRecord | null> {
    const rows = await this.db.query<Row>('SELECT * FROM passkeys WHERE id=?', [id]);
    return rows[0] ? passkeyFrom(rows[0]) : null;
  }

  async listPasskeys(userId: string): Promise<PasskeyRecord[]> {
    return (await this.db.query<Row>('SELECT * FROM passkeys WHERE user_id=? ORDER BY created_at', [userId])).map(passkeyFrom);
  }

  async usePasskey(id: string, counter: number): Promise<void> {
    await this.db.query('UPDATE passkeys SET counter=?,last_used_at=? WHERE id=?', [counter, new Date().toISOString(), id]);
  }

  async deletePasskey(id: string, userId: string): Promise<boolean> {
    return (await this.db.query<{ id: string }>('DELETE FROM passkeys WHERE id=? AND user_id=? RETURNING id', [id, userId])).length > 0;
  }

  async deleteUserPasskeys(userId: string): Promise<void> { await this.db.query('DELETE FROM passkeys WHERE user_id=?', [userId]); }

  async createApiToken(input: { userId: string; name: string; tokenPrefix: string; tokenHash: string; scopes: Permission[]; projectIds: string[] | null; expiresAt: string | null }): Promise<ApiTokenRecord> {
    const id = uuidV7(); const now = new Date().toISOString();
    await this.db.query('INSERT INTO api_tokens (id,user_id,name,token_prefix,token_hash,scopes,project_ids,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)', [
      id, input.userId, input.name, input.tokenPrefix, input.tokenHash, JSON.stringify(input.scopes), input.projectIds ? JSON.stringify(input.projectIds) : null, now, input.expiresAt,
    ]);
    return { id, user_id: input.userId, name: input.name, token_prefix: input.tokenPrefix, scopes: input.scopes, project_ids: input.projectIds, created_at: now, expires_at: input.expiresAt, last_used_at: null, revoked_at: null };
  }

  async getApiToken(tokenHash: string): Promise<{ token: ApiTokenRecord; user: UserRecord } | null> {
    const rows = await this.db.query<Row>(`SELECT t.id token_id,t.name token_name,t.token_prefix,t.scopes,t.project_ids,t.created_at token_created_at,t.expires_at,t.last_used_at,t.revoked_at,u.* FROM api_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=?`, [tokenHash]);
    const row = rows[0];
    if (!row) return null;
    return {
      token: tokenFrom({ ...row, id: row.token_id, user_id: row.id, name: row.token_name, created_at: row.token_created_at }),
      user: userFrom(row),
    };
  }

  async listApiTokens(userId: string): Promise<ApiTokenRecord[]> {
    return (await this.db.query<Row>('SELECT * FROM api_tokens WHERE user_id=? AND revoked_at IS NULL ORDER BY created_at DESC', [userId])).map(tokenFrom);
  }

  async revokeApiToken(id: string, userId: string): Promise<boolean> {
    return (await this.db.query<{ id: string }>('UPDATE api_tokens SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL RETURNING id', [new Date().toISOString(), id, userId])).length > 0;
  }

  async touchApiToken(id: string): Promise<void> { await this.db.query('UPDATE api_tokens SET last_used_at=? WHERE id=?', [new Date().toISOString(), id]); }

  async audit(entry: { actorUserId: string | null; actor: string; action: string; target?: string | null; ip?: string | null; metadata?: Record<string, unknown> }): Promise<void> {
    await this.db.query('INSERT INTO audit_logs (id,actor_user_id,actor,action,target,ip,created_at,metadata_json) VALUES (?,?,?,?,?,?,?,?)', [
      uuidV7(), entry.actorUserId, entry.actor.slice(0, 320), entry.action, entry.target?.slice(0, 320) ?? null, entry.ip ?? null, new Date().toISOString(), entry.metadata ? JSON.stringify(entry.metadata) : null,
    ]);
  }

  async listAudit(limit: number, before?: string): Promise<AuditEntry[]> {
    const rows = before
      ? await this.db.query<Row>('SELECT * FROM audit_logs WHERE created_at<? ORDER BY created_at DESC LIMIT ?', [before, limit])
      : await this.db.query<Row>('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?', [limit]);
    return rows.map((row) => ({
      id: String(row.id), actor_user_id: optional(row.actor_user_id), actor: String(row.actor), action: String(row.action), target: optional(row.target),
      ip: optional(row.ip), created_at: String(row.created_at), metadata: row.metadata_json ? JSON.parse(String(row.metadata_json)) : null,
    }));
  }

  async getSetting(key: string): Promise<string | null> {
    const rows = await this.db.query<{ value: string }>('SELECT value FROM instance_settings WHERE key=?', [key]);
    return rows[0]?.value ?? null;
  }

  async setSetting(key: string, value: string): Promise<void> {
    await this.db.query('INSERT INTO instance_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, value]);
  }

  async prune(): Promise<void> {
    const now = new Date().toISOString();
    await this.db.query('DELETE FROM auth_sessions WHERE expires_at<?', [now]);
    await this.db.query('DELETE FROM invites WHERE expires_at<? AND accepted_at IS NULL', [new Date(Date.now() - 30 * 86400_000).toISOString()]);
    await this.db.query('DELETE FROM password_resets WHERE expires_at<?', [new Date(Date.now() - 86400_000).toISOString()]);
  }

  private async lock(): Promise<void> {
    // SQLite transactions already run under BEGIN IMMEDIATE; Postgres needs an explicit lock for check-then-write.
    if (this.db.kind === 'postgres') await this.db.query('SELECT pg_advisory_xact_lock(724502)');
  }
}

function optional(value: unknown): string | null { return value == null ? null : String(value); }

function userFrom(row: Row): UserRecord {
  const role = isRole(row.role) ? row.role : 'viewer';
  return {
    id: String(row.id), email: String(row.email), name: String(row.name), password_hash: optional(row.password_hash), role,
    totp_secret: optional(row.totp_secret), totp_pending_secret: optional(row.totp_pending_secret), totp_enabled_at: optional(row.totp_enabled_at),
    totp_last_step: row.totp_last_step == null ? null : Number(row.totp_last_step), disabled_at: optional(row.disabled_at),
    created_at: String(row.created_at), updated_at: String(row.updated_at), scim_external_id: optional(row.scim_external_id), scim_user_name: optional(row.scim_user_name),
  };
}

function inviteFrom(row: Row): InviteRecord {
  return {
    id: String(row.id), email: String(row.email), role: isRole(row.role) ? row.role : 'viewer', team_ids: row.team_ids ? JSON.parse(String(row.team_ids)) : [], created_by: optional(row.created_by), created_at: String(row.created_at),
    expires_at: String(row.expires_at), accepted_at: optional(row.accepted_at), revoked_at: optional(row.revoked_at),
  };
}

function passkeyFrom(row: Row): PasskeyRecord {
  return {
    id: String(row.id), user_id: String(row.user_id), public_key: String(row.public_key), counter: Number(row.counter), transports: row.transports ? JSON.parse(String(row.transports)) : [],
    name: String(row.name), device_type: optional(row.device_type), backed_up: Number(row.backed_up) === 1, created_at: String(row.created_at), last_used_at: optional(row.last_used_at),
  };
}

function tokenFrom(row: Row): ApiTokenRecord {
  return {
    id: String(row.id), user_id: String(row.user_id), name: String(row.name), token_prefix: String(row.token_prefix), scopes: JSON.parse(String(row.scopes)),
    project_ids: row.project_ids ? JSON.parse(String(row.project_ids)) : null, created_at: String(row.created_at), expires_at: optional(row.expires_at),
    last_used_at: optional(row.last_used_at), revoked_at: optional(row.revoked_at),
  };
}
