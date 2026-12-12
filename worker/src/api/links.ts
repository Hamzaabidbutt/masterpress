/**
 * Link checker report (cap seo.manage): broken and unreachable links with the posts they are in, and
 * a "recheck" action that makes the next cron tick look at them again.
 */
import { Hono } from 'hono';
import * as z from 'zod';
import { clock } from '../lib/time';
import { type AppEnv, audit, contentDb, readJson, requireCap } from './context';

export const linkRoutes = new Hono<AppEnv>();
linkRoutes.use('/links', requireCap('seo.manage'));
linkRoutes.use('/links/*', requireCap('seo.manage'));

const REPORT_LIMIT = 500;
const COLS = `l.post_id AS postId, l.url_hash AS hash, l.url, l.is_internal AS internal, l.http_status AS status,
  l.error, l.checked_at AS checkedAt, p.title, p.type, p.status AS postStatus`;
const FROM = 'FROM links l JOIN posts p ON p.site_id = l.site_id AND p.id = l.post_id';

export const LINK_SQL = {
  /** links_broken: HTTP errors, worst status first. */
  broken: `SELECT ${COLS} ${FROM} WHERE l.site_id = ? AND l.http_status >= 400 ORDER BY l.http_status LIMIT ?`,
  /** links_broken (http_status IS NULL): network errors, timeouts, invalid links. */
  unreachable: `SELECT ${COLS} ${FROM} WHERE l.site_id = ? AND l.http_status IS NULL AND l.error IS NOT NULL LIMIT ?`,
  summary: `SELECT COUNT(*) AS total,
      COUNT(*) FILTER (WHERE http_status >= 400) AS broken,
      COUNT(*) FILTER (WHERE http_status IS NULL AND error IS NOT NULL) AS unreachable,
      COUNT(*) FILTER (WHERE checked_at IS NULL) AS pending
    FROM links WHERE site_id = ?`,
} as const;

linkRoutes.get('/links', async (c) => {
  const db = contentDb(c);
  const siteId = c.get('site').id;
  const [broken, unreachable, summary] = await db.batch([
    db.prepare(LINK_SQL.broken).bind(siteId, REPORT_LIMIT),
    db.prepare(LINK_SQL.unreachable).bind(siteId, REPORT_LIMIT),
    db.prepare(LINK_SQL.summary).bind(siteId),
  ]);
  const fix = (rows: unknown[] | undefined) =>
    ((rows ?? []) as Array<Record<string, unknown>>).map((r) => ({ ...r, internal: !!r.internal }));
  return c.json({
    broken: fix(broken?.results),
    unreachable: fix(unreachable?.results),
    summary: summary?.results[0] ?? { total: 0, broken: 0, unreachable: 0, pending: 0 },
  });
});

const Recheck = z.object({
  /** One link (post + hash), or every failing link of the site when omitted. */
  postId: z.number().int().positive().optional(),
  hash: z
    .string()
    .regex(/^[0-9a-f]{1,16}$/)
    .optional(),
});

linkRoutes.post('/links/recheck', async (c) => {
  const input = await readJson(c, Recheck);
  const siteId = c.get('site').id;
  const db = contentDb(c);
  const now = clock.now();
  const r =
    input.postId && input.hash
      ? await db
          .prepare('UPDATE links SET next_check_at = ? WHERE site_id = ? AND post_id = ? AND url_hash = ?')
          .bind(now, siteId, input.postId, input.hash)
          .run()
      : await db
          .prepare(
            'UPDATE links SET next_check_at = ? WHERE site_id = ? AND (http_status >= 400 OR (http_status IS NULL AND error IS NOT NULL))',
          )
          .bind(now, siteId)
          .run();
  await audit(c, { siteId, action: 'links.recheck', entityType: 'links', meta: { count: r.meta.changes } });
  return c.json({ queued: r.meta.changes });
});
