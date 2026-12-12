/** Content databases (shards) bound to this Worker. No ORM here: production code imports only this. */
import type { Env, ShardName } from '../env';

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
