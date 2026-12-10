/**
 * Cross-site queries for cron/queue code ONLY. Each uses one of the allowlisted cron indexes
 * (CRON_INDEX_ALLOWLIST) and returns site_id with every row so callers immediately re-scope via forSite().
 */
import { and, asc, eq, lte } from 'drizzle-orm';
import type { Db } from '../client';
import { posts } from '../schema';

export function systemDal(db: Db) {
  return {
    /** posts_sched */
    dueScheduled: (now: number, limit = 50) =>
      db
        .select({ siteId: posts.siteId, id: posts.id, type: posts.type })
        .from(posts)
        .where(and(eq(posts.status, 'scheduled'), lte(posts.scheduledFor, now)))
        .orderBy(asc(posts.scheduledFor))
        .limit(limit),

    /** posts_trashed */
    expiredTrash: (before: number, limit = 50) =>
      db
        .select({ siteId: posts.siteId, id: posts.id, parentId: posts.parentId })
        .from(posts)
        .where(and(eq(posts.status, 'trash'), lte(posts.trashedAt, before)))
        .orderBy(asc(posts.trashedAt))
        .limit(limit),
  };
}
