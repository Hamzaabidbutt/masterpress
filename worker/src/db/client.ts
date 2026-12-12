import { drizzle } from 'drizzle-orm/d1';
import type { Env, ShardName } from '../env';
import { schema } from './schema';

export type Db = ReturnType<typeof makeDb>;

function makeDb(d1: D1Database | D1DatabaseSession) {
  // Drizzle only needs prepare() and batch(), which D1DatabaseSession provides.
  return drizzle(d1 as unknown as D1Database, { schema });
}

/** Content shards bound to this Worker: DB plus any DB_n. */
export function shardNames(env: Env): string[] {
  return ['DB', ...Object.keys(env).filter((k) => /^DB_\d+$/.test(k))];
}

export function shardBinding(env: Env, shard: string): D1Database {
  if (shard !== 'DB' && !/^DB_\d+$/.test(shard)) throw new Error(`Invalid shard name ${shard}`);
  const db = (env as unknown as Record<string, D1Database | undefined>)[shard as ShardName];
  if (!db) throw new Error(`Shard ${shard} is not bound in wrangler.jsonc`);
  return db;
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
