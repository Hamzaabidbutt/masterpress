/**
 * Indexes that may NOT start with site_id. Only cron/queue code may rely on them, via SYSTEM_SQL (dal/system.ts).
 * Enforced by tests/worker/schema.test.ts.
 */
export const CRON_INDEX_ALLOWLIST: ReadonlySet<string> = new Set([
  'posts_sched',
  'posts_trashed',
  'links_due',
  'render_queue_age',
  'backups_running',
]);
