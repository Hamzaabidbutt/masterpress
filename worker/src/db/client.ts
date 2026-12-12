/** Drizzle handles for the site-scoped DAL (db/dal/site.ts). Production code uses ./shards and raw SQL. */
import { drizzle } from 'drizzle-orm/d1';
import type { Env } from '../env';
import { schema } from './schema';

export { shardBinding, shardNames } from './shards';

export type Db = ReturnType<typeof makeDb>;

function makeDb(d1: D1Database | D1DatabaseSession) {
  // Drizzle only needs prepare() and batch(), which D1DatabaseSession provides.
  return drizzle(d1 as unknown as D1Database, { schema });
}

/**
 * Read-replica aware handle (D1 Sessions API).
 * - Public reads: 'first-unconstrained' → nearest replica, may lag the primary by a moment.
 * - Admin: pass the bookmark from the previous response for read-your-writes, or 'first-primary'.
 */
export function openDb(
  binding: D1Database,
  constraint: D1SessionConstraint | D1SessionBookmark = 'first-unconstrained',
) {
  const session = typeof binding.withSession === 'function' ? binding.withSession(constraint) : null;
  return {
    db: makeDb(session ?? binding),
    raw: (session ?? binding) as D1Database | D1DatabaseSession,
    bookmark: () => session?.getBookmark() ?? null,
  };
}

export function controlDb(env: Env, constraint?: D1SessionConstraint | D1SessionBookmark) {
  return openDb(env.DB, constraint);
}
