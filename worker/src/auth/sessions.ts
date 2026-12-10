/**
 * Server-side sessions in D1. The cookie holds a random token; D1 stores only SHA-256(token), so a
 * database export can't be replayed. Absolute lifetime 30 days, idle timeout 7 days.
 * last_seen_at is written at most once per hour per session (D1 write budget).
 */
import { clock } from '../lib/time';
import { randomToken, sha256Hex } from './crypto';

export const SESSION_COOKIE = '__Host-mp_sess';
export const SESSION_TTL = 30 * 86400;
export const SESSION_IDLE = 7 * 86400;
const TOUCH_EVERY = 3600;

export interface SessionUser {
  sessionId: string;
  userId: number;
  email: string;
  displayName: string;
  isSuperadmin: boolean;
}

type Db = D1Database | D1DatabaseSession;

export async function createSession(
  db: Db,
  userId: number,
  meta: { ipHash: string | null; userAgent: string | null },
) {
  const token = randomToken(32);
  const id = await sha256Hex(token);
  const now = clock.now();
  await db.batch([
    db
      .prepare(
        'INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at, ip_hash, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(id, userId, now, now + SESSION_TTL, now, meta.ipHash, meta.userAgent?.slice(0, 256) ?? null),
    db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(now, userId),
  ]);
  return { token, id };
}

export async function loadSession(
  db: Db,
  token: string | undefined,
  waitUntil: (p: Promise<unknown>) => void,
) {
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const id = await sha256Hex(token);
  const now = clock.now();
  const row = await db
    .prepare(
      `SELECT s.id, s.user_id, s.expires_at, s.last_seen_at, u.email, u.display_name, u.is_superadmin, u.status
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`,
    )
    .bind(id)
    .first<{
      id: string;
      user_id: number;
      expires_at: number;
      last_seen_at: number;
      email: string;
      display_name: string;
      is_superadmin: number;
      status: string;
    }>();
  if (!row) return null;
  if (row.expires_at <= now || row.last_seen_at + SESSION_IDLE <= now || row.status !== 'active') {
    waitUntil(db.prepare('DELETE FROM sessions WHERE id = ?').bind(id).run());
    return null;
  }
  if (now - row.last_seen_at >= TOUCH_EVERY) {
    waitUntil(db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').bind(now, id).run());
  }
  return {
    sessionId: row.id,
    userId: row.user_id,
    email: row.email,
    displayName: row.display_name,
    isSuperadmin: row.is_superadmin === 1,
  } satisfies SessionUser;
}

export function revokeSession(db: Db, sessionId: string) {
  return db.prepare('DELETE FROM sessions WHERE id = ?').bind(sessionId).run();
}

export function revokeAllSessions(db: Db, userId: number) {
  return db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run();
}
