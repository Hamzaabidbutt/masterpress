/**
 * Fixed-window rate limiting in D1 (auth_throttle). Backstop behind the WAF rate-limit rule, and the
 * only limiter on workers.dev. One atomic UPSERT … RETURNING per check.
 */
import { clock } from '../lib/time';

export interface ThrottleRule {
  limit: number;
  windowSec: number;
}

export const AUTH_RULES = {
  ip: { limit: 30, windowSec: 600 },
  invite: { limit: 10, windowSec: 3600 },
  /** Password guesses against one account, from anywhere (on top of the per-IP rule). */
  account: { limit: 10, windowSec: 900 },
  /** "Forgot password" emails, per visitor and per address. */
  forgot: { limit: 5, windowSec: 3600 },
  pwchange: { limit: 10, windowSec: 3600 },
} satisfies Record<string, ThrottleRule>;

const SQL = `INSERT INTO auth_throttle (key, window_start, attempts) VALUES (?1, ?2, 1)
ON CONFLICT (key) DO UPDATE SET
  attempts     = CASE WHEN window_start <= ?2 - ?3 THEN 1  ELSE attempts + 1 END,
  window_start = CASE WHEN window_start <= ?2 - ?3 THEN ?2 ELSE window_start END
RETURNING attempts, window_start`;

/** Counts one attempt; returns seconds to wait when over the limit, else 0. */
export async function hit(
  db: D1Database | D1DatabaseSession,
  key: string,
  rule: ThrottleRule,
): Promise<number> {
  const now = clock.now();
  const row = await db
    .prepare(SQL)
    .bind(key, now, rule.windowSec)
    .first<{ attempts: number; window_start: number }>();
  if (!row || row.attempts <= rule.limit) return 0;
  return Math.max(1, row.window_start + rule.windowSec - now);
}

/** Forgets the attempts counted for a key (a correct password clears its account's failures). */
export function clearHits(db: D1Database | D1DatabaseSession, key: string): D1PreparedStatement {
  return db.prepare('DELETE FROM auth_throttle WHERE key = ?').bind(key);
}
