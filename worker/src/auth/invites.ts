import { clock } from '../lib/time';
import { randomToken, sha256Hex } from './crypto';

export const INVITE_TTL = 7 * 86400;

export interface InviteSpec {
  email: string;
  siteId?: number | null;
  role?: 'admin' | 'editor' | 'author' | 'contributor' | null;
  isSuperadmin?: boolean;
  createdBy?: number | null;
}

/** Creates a one-time invite. Only the hash is stored; the token is shown once (link fragment). */
export async function createInvite(db: D1Database | D1DatabaseSession, spec: InviteSpec, ttl = INVITE_TTL) {
  const token = randomToken(32);
  const hash = await sha256Hex(token);
  const expiresAt = clock.now() + ttl;
  await db
    .prepare(
      'INSERT INTO invites (token_hash, email, site_id, role, is_superadmin, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(
      hash,
      spec.email.trim().toLowerCase(),
      spec.siteId ?? null,
      spec.role ?? null,
      spec.isSuperadmin ? 1 : 0,
      spec.createdBy ?? null,
      expiresAt,
    )
    .run();
  return { token, hash, expiresAt };
}

export function inviteUrl(adminHost: string, token: string) {
  return `https://${adminHost}/admin/invite#${token}`;
}
