/**
 * Usage API. Account-wide figures (requests, D1, KV, R2 against the free plan) are for superadmins only:
 * on a shared account they describe every site. Site admins (usage.view) get their own site's share.
 */
import { Hono } from 'hono';
import { cloudflareUsage, databaseSizes, FREE_LIMITS, usageHistory } from '../core/usage';
import { clock } from '../lib/time';
import { type AppEnv, contentDb, requireCap, requireSuperadmin } from './context';

export const networkUsageRoutes = new Hono<AppEnv>();
networkUsageRoutes.use('*', requireSuperadmin);

networkUsageRoutes.get('/usage', async (c) => {
  const now = clock.now();
  const [history, databases, cloudflare] = await Promise.all([
    usageHistory(c.env.DB, now),
    databaseSizes(c.env),
    cloudflareUsage(c.env, now),
  ]);
  return c.json({ limits: FREE_LIMITS, history, databases, cloudflare });
});

export const siteUsageRoutes = new Hono<AppEnv>();
siteUsageRoutes.use('/usage', requireCap('usage.view'));

export const SITE_USAGE_SQL = {
  posts: "SELECT COUNT(*) AS n FROM posts WHERE site_id = ? AND status = 'published'",
  media: 'SELECT COUNT(*) AS n, IFNULL(SUM(bytes), 0) AS bytes FROM media WHERE site_id = ?',
  backups:
    "SELECT COUNT(*) AS n, IFNULL(SUM(bytes), 0) AS bytes FROM backups WHERE site_id = ? AND status = 'done'",
  links:
    'SELECT COUNT(*) AS n, COUNT(*) FILTER (WHERE http_status >= 400) AS broken FROM links WHERE site_id = ?',
  notFound: 'SELECT COUNT(*) AS n FROM not_found_log WHERE site_id = ?',
} as const;

siteUsageRoutes.get('/usage', async (c) => {
  const db = contentDb(c);
  const id = c.get('site').id;
  const [posts, media, backups, links, nf] = await db.batch(
    Object.values(SITE_USAGE_SQL).map((sql) => db.prepare(sql).bind(id)),
  );
  const row = (r: D1Result | undefined) => (r?.results[0] ?? {}) as Record<string, number>;
  return c.json({
    posts: row(posts).n ?? 0,
    media: { count: row(media).n ?? 0, bytes: row(media).bytes ?? 0 },
    backups: { count: row(backups).n ?? 0, bytes: row(backups).bytes ?? 0 },
    links: { total: row(links).n ?? 0, broken: row(links).broken ?? 0 },
    notFound: row(nf).n ?? 0,
  });
});
