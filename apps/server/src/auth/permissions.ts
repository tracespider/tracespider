export const PERMISSIONS = [
  'project:read', 'project:write', 'issue:read', 'issue:write', 'artifact:write',
  'agent:run', 'agent:configure', 'member:manage', 'instance:manage',
] as const;
export type Permission = typeof PERMISSIONS[number];

export const ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
export type Role = typeof ROLES[number];

const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  // Only owners may set Agent commands: whoever controls them can run commands on the server.
  owner: PERMISSIONS,
  admin: ['project:read', 'project:write', 'issue:read', 'issue:write', 'artifact:write', 'agent:run', 'member:manage'],
  member: ['project:read', 'issue:read', 'issue:write', 'artifact:write', 'agent:run'],
  viewer: ['project:read', 'issue:read'],
};

// Member and instance management stay session-only so a leaked token cannot bypass two-factor protection.
export const TOKEN_SCOPES: readonly Permission[] = ['project:read', 'project:write', 'issue:read', 'issue:write', 'artifact:write', 'agent:run', 'agent:configure'];

export function isRole(value: unknown): value is Role { return typeof value === 'string' && (ROLES as readonly string[]).includes(value); }
export function rolePermissions(role: Role): Set<Permission> { return new Set(ROLE_PERMISSIONS[role] ?? []); }
