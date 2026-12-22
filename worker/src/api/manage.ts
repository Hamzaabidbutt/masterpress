/**
 * Site-wide switches that are neither content nor theme: clear the page cache, code on public pages
 * (analytics, ads, own scripts, ads.txt), discussion settings and comment moderation.
 */
import { COMMENT_LIMITS, Discussion, SiteCode, SiteUpdate } from '@masterpress/shared/schemas';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import * as z from 'zod';
import { type BumpOpts, batchWithBump } from '../core/publish-versions';
import { publishSiteConfig } from '../core/site';
import { appearanceDal } from '../db/dal/appearance';
import { COMMENT_STATUSES, commentsDal } from '../db/dal/comments';
import { clock } from '../lib/time';
import { dropStored } from '../public/invalidate';
import { type AppEnv, audit, type Ctx, contentDb, readJson, requireCap, sameDb } from './context';

export const manageRoutes = new Hono<AppEnv>();

const bad = (message: string, status: 400 | 404 | 409 = 400) => new HTTPException(status, { message });
const commit = (c: Ctx, statements: D1PreparedStatement[], bump: BumpOpts | null) =>
  batchWithBump(c.get('cdb'), contentDb(c), c.get('site').id, statements, bump, clock.now(), sameDb(c));

// ── cache ───────────────────────────────────────────────────────────────────────────────

/**
 * Makes every stored copy (edge and R2) of this site out of date at once. Nothing is deleted: pages are
 * rebuilt when next asked for, so a big site costs one D1 write here, not thousands of deletes.
 */
manageRoutes.post('/cache/clear', requireCap('seo.manage'), async (c) => {
  const site = c.get('site');
  await commit(c, [], { generation: true, config: true, scopes: ['_all'] });
  await dropStored(c.env, site.id, ['/']);
  await audit(c, { siteId: site.id, action: 'cache.clear', entityType: 'site', entityId: site.id });
  return c.json({ ok: true, clearedAt: clock.now() });
});

// ── general ─────────────────────────────────────────────────────────────────────────────

const General = SiteUpdate.pick({ name: true, locale: true, timezone: true });

/** Name, language and time zone, for the site's own admins (network owners also have /network/sites). */
manageRoutes.get('/settings/general', requireCap('settings.manage'), (c) => {
  const { name, locale, timezone } = c.get('site');
  return c.json({ general: { name, locale, timezone } });
});

manageRoutes.put('/settings/general', requireCap('settings.manage'), async (c) => {
  const input = await readJson(c, General);
  const site = c.get('site');
  const next = {
    name: input.name ?? site.name,
    locale: input.locale ?? site.locale,
    timezone: input.timezone ?? site.timezone,
  };
  const db = c.get('cdb');
  await db
    .prepare('UPDATE sites SET name = ?, locale = ?, timezone = ? WHERE id = ?')
    .bind(next.name, next.locale, next.timezone, site.id)
    .run();
  await commit(c, [], { generation: true, config: true });
  await publishSiteConfig(c.env, site.id);
  await audit(c, {
    siteId: site.id,
    action: 'settings.general',
    entityType: 'site',
    entityId: site.id,
    meta: next,
  });
  return c.json({ general: next });
});

// ── code and discussion settings ────────────────────────────────────────────────────────

async function setting<T>(c: Ctx, key: string, schema: z.ZodType<T>): Promise<T> {
  const { results } = await appearanceDal(contentDb(c), c.get('site').id).getSettings([key]);
  let raw: unknown = {};
  try {
    raw = JSON.parse(results[0]?.value ?? '{}');
  } catch {
    // Defaults below.
  }
  const r = schema.safeParse(raw);
  return r.success ? r.data : schema.parse({});
}

manageRoutes.get('/settings/code', requireCap('settings.manage'), async (c) =>
  c.json({ code: await setting(c, 'code', SiteCode) }),
);

manageRoutes.put('/settings/code', requireCap('settings.manage'), async (c) => {
  const code = await readJson(c, SiteCode, 256 * 1024);
  const d = appearanceDal(contentDb(c), c.get('site').id);
  await commit(c, [d.putSetting('code', code, clock.now())], { generation: true, config: true });
  await audit(c, {
    siteId: c.get('site').id,
    action: 'settings.code',
    entityType: 'setting',
    entityId: 'code',
    meta: {
      ga4: code.ga4,
      gtm: code.gtm,
      adsense: code.adsense,
      head: code.head.length,
      body: code.body.length,
      adsTxt: code.adsTxt.length,
      contentScripts: code.contentScripts,
    },
  });
  return c.json({ code });
});

manageRoutes.get('/settings/discussion', requireCap('comments.moderate'), async (c) =>
  c.json({ discussion: await setting(c, 'discussion', Discussion) }),
);

const DiscussionInput = Discussion.extend({
  /** Also open or close comments on every existing post. */
  allPosts: z.enum(['open', 'closed']).optional(),
});

manageRoutes.put('/settings/discussion', requireCap('settings.manage'), async (c) => {
  const { allPosts, ...discussion } = await readJson(c, DiscussionInput);
  const siteId = c.get('site').id;
  const db = contentDb(c);
  const stmts = [appearanceDal(db, siteId).putSetting('discussion', discussion, clock.now())];
  if (allPosts)
    stmts.push(
      db
        .prepare(
          "UPDATE posts SET comment_status = ?1 WHERE site_id = ?2 AND type = 'post' AND comment_status != ?1",
        )
        .bind(allPosts, siteId),
    );
  await commit(c, stmts, { generation: true });
  await audit(c, {
    siteId,
    action: 'settings.discussion',
    entityType: 'setting',
    entityId: 'discussion',
    meta: { ...discussion, allPosts },
  });
  return c.json({ discussion });
});

// ── comments ────────────────────────────────────────────────────────────────────────────

const PAGE = 30;
const CommentQuery = z.object({
  status: z.enum(COMMENT_STATUSES).default('pending'),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  post: z.coerce.number().int().positive().optional(),
});
const comments = (c: Ctx) => commentsDal(contentDb(c), c.get('site').id);

/** Pages showing these comments are rendered again. */
async function commitShown(c: Ctx, stmts: D1PreparedStatement[], paths: Array<string | null>) {
  const out = await commit(c, stmts, paths.length ? {} : null);
  if (paths.length) await dropStored(c.env, c.get('site').id, [...paths, '/']);
  return out;
}

manageRoutes.get('/comments', requireCap('comments.moderate'), async (c) => {
  const q = CommentQuery.parse(c.req.query());
  const d = comments(c);
  const [rows, counts] = await Promise.all([
    d.list(q.status, PAGE + 1, (q.page - 1) * PAGE, q.post ?? null),
    d.counts(),
  ]);
  return c.json({
    comments: rows.results.slice(0, PAGE),
    more: rows.results.length > PAGE,
    page: q.page,
    counts,
  });
});

const CommentAction = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(200),
  action: z.enum(['approve', 'pending', 'spam', 'trash', 'delete']),
});

manageRoutes.post('/comments/bulk', requireCap('comments.moderate'), async (c) => {
  const { ids, action } = await readJson(c, CommentAction);
  const d = comments(c);
  const rows = await d.byIds(ids);
  if (!rows.length) throw bad('Comment not found', 404);
  const found = rows.map((r) => r.id);
  const status = action === 'approve' ? 'approved' : action;
  if (status === 'delete' && rows.some((r) => r.status !== 'trash' && r.status !== 'spam'))
    throw bad('Move comments to the trash or spam before deleting them for good', 409);
  // Only a change to or from "approved" alters a public page.
  const shown = rows.filter((r) => (r.status === 'approved') !== (status === 'approved'));
  await commitShown(
    c,
    [status === 'delete' ? d.remove(found) : d.setStatus(found, status)],
    [...new Set(shown.map((r) => r.postPath).filter((p): p is string => !!p))],
  );
  await audit(c, {
    siteId: c.get('site').id,
    action: `comment.${action}`,
    entityType: 'comment',
    entityId: found.length === 1 ? found[0] : undefined,
    meta: { count: found.length },
  });
  return c.json({ changed: found.length, counts: await d.counts() });
});

const Body = z.object({ body: z.string().trim().min(1).max(COMMENT_LIMITS.body) });
const idOf = (c: Ctx) => {
  const n = Number(c.req.param('id'));
  if (!Number.isSafeInteger(n) || n <= 0) throw bad('Comment not found', 404);
  return n;
};

/** Edits a comment's text. */
manageRoutes.put('/comments/:id', requireCap('comments.moderate'), async (c) => {
  const id = idOf(c);
  const { body } = await readJson(c, Body);
  const d = comments(c);
  const [row] = await d.byIds([id]);
  if (!row) throw bad('Comment not found', 404);
  await commitShown(
    c,
    [d.updateBody(id, body)],
    row.status === 'approved' && row.postPath ? [row.postPath] : [],
  );
  await audit(c, { siteId: c.get('site').id, action: 'comment.edit', entityType: 'comment', entityId: id });
  return c.json({ ok: true });
});

/** A reply from the site, published at once; the comment it answers is approved with it. */
manageRoutes.post('/comments/:id/reply', requireCap('comments.moderate'), async (c) => {
  const id = idOf(c);
  const { body } = await readJson(c, Body);
  const d = comments(c);
  const [row] = await d.byIds([id]);
  if (!row) throw bad('Comment not found', 404);
  if (!row.postPath) throw bad('The post is not published', 409);
  const user = c.get('user')!;
  const name = user.displayName || c.get('site').name;
  const { results } = await commitShown(
    c,
    [
      d.setStatus([id], 'approved'),
      d.insert({
        postId: row.postId,
        // One level of replies: an answer to a reply joins the same thread.
        parentId: row.parentId ?? id,
        name,
        emailHash: null,
        url: null,
        userId: user.userId,
        body,
        status: 'approved',
        ipHash: null,
        now: clock.now(),
      }),
    ],
    [row.postPath],
  );
  await audit(c, { siteId: c.get('site').id, action: 'comment.reply', entityType: 'comment', entityId: id });
  return c.json({ id: (results[1]?.results[0] as { id: number } | undefined)?.id }, 201);
});
