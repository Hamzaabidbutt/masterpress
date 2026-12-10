import { createHash, randomBytes } from 'node:crypto';

export const EMAIL_RE = /^[^\s@'";]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,}$/i;
export const ROLES = ['admin', 'editor', 'author', 'contributor'] as const;

export interface InviteArgs {
  email: string;
  superadmin: boolean;
  siteHandle?: string;
  role?: (typeof ROLES)[number];
  ttlDays?: number;
  now?: number;
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** Same token format and hash as worker/src/auth/invites.ts (43-char base64url, SHA-256 hex). */
export function buildInvite(a: InviteArgs) {
  const email = a.email.trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw new Error(`Invalid email: ${a.email}`);
  if (!a.superadmin && (!a.siteHandle || !a.role))
    throw new Error('Non-superadmin invites need --site and --role');
  if (a.role && !ROLES.includes(a.role)) throw new Error(`Role must be one of ${ROLES.join(', ')}`);
  if (a.siteHandle && !/^[a-z][a-z0-9-]{1,30}$/.test(a.siteHandle)) throw new Error('Invalid site handle');
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest('hex');
  const expires = (a.now ?? Math.floor(Date.now() / 1000)) + (a.ttlDays ?? 7) * 86400;
  const site = a.siteHandle
    ? `(SELECT id FROM sites WHERE handle = ${lit(a.siteHandle)} AND deleted_at IS NULL)`
    : 'NULL';
  const sql =
    'INSERT INTO invites (token_hash, email, site_id, role, is_superadmin, expires_at) VALUES ' +
    `(${lit(hash)}, ${lit(email)}, ${site}, ${a.role ? lit(a.role) : 'NULL'}, ${a.superadmin ? 1 : 0}, ${expires});`;
  return { token, hash, sql, expires };
}

export function inviteLink(adminHost: string, token: string, local: boolean) {
  return local
    ? `http://${adminHost}:8787/admin/invite#${token}`
    : `https://${adminHost}/admin/invite#${token}`;
}
