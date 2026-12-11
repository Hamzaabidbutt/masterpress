/**
 * Cross-site queries for cron/queue code ONLY. Each uses one of the allowlisted cron indexes
 * (CRON_INDEX_ALLOWLIST) and returns site_id with every row so callers immediately re-scope to one site.
 * Raw SQL so the cron dispatcher can probe a shard for every kind of work in a single D1 batch.
 */
export const SYSTEM_SQL = {
  /** posts_sched — params (now, limit) */
  dueScheduled:
    "SELECT site_id AS siteId, id, type FROM posts WHERE status = 'scheduled' AND scheduled_for <= ? ORDER BY scheduled_for LIMIT ?",
  /** posts_trashed — params (before, limit) */
  expiredTrash:
    "SELECT site_id AS siteId, id, parent_id AS parentId FROM posts WHERE status = 'trash' AND trashed_at <= ? ORDER BY trashed_at LIMIT ?",
  /** render_queue_age — params (limit) */
  renderQueue: 'SELECT site_id AS siteId, task, attempts FROM render_queue ORDER BY enqueued_at LIMIT ?',
  /** links_due — params (now, limit) */
  linksDue: `SELECT site_id AS siteId, post_id AS postId, url_hash AS hash, url, is_internal AS internal
    FROM links WHERE next_check_at <= ? ORDER BY next_check_at LIMIT ?`,
  /** backups_running — the oldest unfinished backup */
  runningBackup: `SELECT id, site_id AS siteId, r2_prefix AS prefix, status, cursor, bytes, started_at AS startedAt,
    finished_at AS finishedAt FROM backups WHERE status = 'running' ORDER BY started_at LIMIT 1`,
} as const;
