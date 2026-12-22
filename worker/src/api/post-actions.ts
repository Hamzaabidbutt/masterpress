/**
 * Actions on whole posts: bulk changes, duplicate, translations. Bulk changes that need no new URL are
 * set-based (one D1 batch for up to 50 posts); publishing goes through the normal save, a few posts per
 * request (free-plan CPU and D1 limits), and the answer lists what is `remaining` for the next call.
 */
import { can, canOnPost } from '@masterpress/shared/auth';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import * as z from 'zod';
import { appearanceDal } from '../db/dal/appearance';
import type { PostRecord } from '../db/dal/posts';
import { clock } from '../lib/time';
import { dropStored } from '../public/invalidate';
import { type AppEnv, audit, type Ctx, contentDb, readJson } from './context';
import { commit, isMember, num, posts, prepare, savePost, siteHosts, visiblePost } from './posts';

export const postActionRoutes = new Hono<AppEnv>();

const bad = (message: string, status: 400 | 403 | 404 | 409 = 400) => new HTTPException(status, { message });

/** Full saves one request can afford. */
const SAVES_PER_REQUEST = 2;
const MAX_BULK = 50;

const Ids = z.array(z.number().int().positive()).min(1).max(MAX_BULK);
const Bulk = z.discriminatedUnion('action', [
  z.object({ ids: Ids, action: z.enum(['publish', 'draft', 'trash', 'restore', 'delete']) }),
  z.object({
    ids: Ids,
    action: z.literal('terms'),
    add: z.array(z.number().int().positive()).max(50).default([]),
    remove: z.array(z.number().int().positive()).max(50).default([]),
  }),
  z.object({ ids: Ids, action: z.literal('author'), authorId: z.number().int().positive() }),
  z.object({ ids: Ids, action: z.literal('comments'), status: z.enum(['open', 'closed']) }),
]);

interface Row {
  id: number;
  type: string;
  status: string;
  title: string;
  path: string | null;
  authorId: number;
}

/** The saved post as a save body, to run it through savePost with a few fields changed. */
export async function bodyOf(c: Ctx, post: PostRecord) {
  return {
    type: post.type,
    title: post.title,
    slug: post.slug,
    status: post.status === 'trash' ? 'draft' : post.status,
    excerpt: post.excerpt ?? undefined,
    content: JSON.parse(post.content) as unknown,
    menuOrder: post.menuOrder,
    commentStatus: post.commentStatus as 'open' | 'closed',
    publishedAt: post.publishedAt,
    scheduledFor: post.scheduledFor,
    termIds: await posts(c).termIds(post.id),
    baseUpdatedAt: post.updatedAt,
  };
}

postActionRoutes.post('/posts/bulk', async (c) => {
  const input = await readJson(c, Bulk);
  const ids = [...new Set(input.ids)];
  const db = contentDb(c);
  const site = c.get('site');
  const actor = c.get('actor');
  const json = JSON.stringify(ids);
  const { results: rows } = await db
    .prepare(
      `SELECT id, type, status, title, path, author_id AS authorId FROM posts
       WHERE site_id = ? AND id IN (SELECT value FROM json_each(?))`,
    )
    .bind(site.id, json)
    .all<Row>();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const failed: Array<{ id: number; title: string; error: string }> = [];
  const ready: Row[] = [];
  const need = ['trash', 'restore', 'delete'].includes(input.action)
    ? 'delete'
    : input.action === 'publish'
      ? 'publish'
      : 'edit';
  for (const id of ids) {
    const r = byId.get(id);
    const visible = r && (r.authorId === actor.userId || can(actor, 'posts.read'));
    const problem = !visible
      ? 'Not found'
      : !canOnPost(actor, need, r)
        ? 'You are not allowed to do this'
        : input.action === 'restore' || input.action === 'delete'
          ? r.status !== 'trash' && 'Not in the trash'
          : r.status === 'trash'
            ? 'In the trash'
            : input.action === 'publish' && r.status === 'published' && 'Already published';
    if (problem) failed.push({ id, title: visible ? r.title : '', error: problem });
    else ready.push(r!);
  }

  if (input.action === 'publish') {
    const hosts = await siteHosts(c);
    const done: number[] = [];
    for (const r of ready.slice(0, SAVES_PER_REQUEST)) {
      try {
        const post = await visiblePost(c, r.id);
        const body = { ...(await bodyOf(c, post)), status: 'published', scheduledFor: null };
        // A date in the future belongs to a schedule; publishing now drops it.
        if (body.publishedAt && body.publishedAt > clock.now()) body.publishedAt = null;
        await savePost(c, prepare(JSON.stringify(body), actor, hosts), post);
        done.push(r.id);
      } catch (e) {
        if (!(e instanceof HTTPException)) throw e;
        failed.push({ id: r.id, title: r.title, error: e.message || 'Some fields need attention' });
      }
    }
    return c.json({ done, failed, remaining: ready.slice(SAVES_PER_REQUEST).map((r) => r.id) });
  }

  if (!ready.length) return c.json({ done: [], failed, remaining: [] });
  const target = JSON.stringify(ready.map((r) => r.id));
  const now = clock.now();
  const inIds = '(SELECT value FROM json_each(?2))';
  const touch = `updated_at = MAX(updated_at + 1, ?3)`;
  const own = (sql: string, ...more: unknown[]) => db.prepare(sql).bind(site.id, target, ...more);
  const { results: termRows } = await own(
    `SELECT DISTINCT term_id AS id FROM post_terms WHERE site_id = ?1 AND post_id IN ${inIds}`,
  ).all<{ id: number }>();
  let terms = termRows.map((t) => t.id);
  const stmts: D1PreparedStatement[] = [];
  const unlist = () => [
    own(`UPDATE post_terms SET is_public = 0 WHERE site_id = ?1 AND post_id IN ${inIds}`),
    own(`DELETE FROM posts_fts WHERE rowid IN (SELECT id FROM posts WHERE site_id = ?1 AND id IN ${inIds})`),
    own(`DELETE FROM links WHERE site_id = ?1 AND post_id IN ${inIds}`),
    own(
      `INSERT OR IGNORE INTO indexnow_queue (site_id, url, enqueued_at)
       SELECT site_id, path, ?3 FROM posts WHERE site_id = ?1 AND id IN ${inIds} AND status = 'published' AND path IS NOT NULL`,
      now,
    ),
  ];
  switch (input.action) {
    case 'draft':
      stmts.push(
        ...unlist(),
        own(
          `UPDATE posts SET status = 'draft', path = NULL, scheduled_for = NULL, ${touch} WHERE site_id = ?1 AND id IN ${inIds}`,
          now,
        ),
      );
      break;
    case 'trash':
      stmts.push(
        ...unlist(),
        own(
          `UPDATE posts SET status_before_trash = status, status = 'trash', trashed_at = ?3, path = NULL, scheduled_for = NULL, ${touch}
           WHERE site_id = ?1 AND id IN ${inIds}`,
          now,
        ),
      );
      break;
    case 'restore':
      stmts.push(
        own(
          `UPDATE posts SET status = 'draft', trashed_at = NULL, status_before_trash = NULL, ${touch} WHERE site_id = ?1 AND id IN ${inIds}`,
          now,
        ),
      );
      break;
    case 'delete':
      stmts.push(
        // Children move up a level, unless their new parent is deleted too.
        own(
          `UPDATE posts SET parent_id = (SELECT p.parent_id FROM posts p WHERE p.site_id = ?1 AND p.id = posts.parent_id
             AND (p.parent_id IS NULL OR p.parent_id NOT IN ${inIds}))
           WHERE site_id = ?1 AND parent_id IN ${inIds}`,
        ),
        ...['post_meta', 'post_terms', 'post_revisions', 'links', 'comments'].map((t) =>
          own(`DELETE FROM ${t} WHERE site_id = ?1 AND post_id IN ${inIds}`),
        ),
        own(`DELETE FROM seo_meta WHERE site_id = ?1 AND object_type = 'post' AND object_id IN ${inIds}`),
        own(
          `DELETE FROM posts_fts WHERE rowid IN (SELECT id FROM posts WHERE site_id = ?1 AND id IN ${inIds})`,
        ),
        own(`DELETE FROM posts WHERE site_id = ?1 AND id IN ${inIds} AND status = 'trash'`),
      );
      break;
    case 'terms': {
      if (!can(actor, 'terms.assign')) throw bad('Missing capability terms.assign', 403);
      if (!input.add.length && !input.remove.length) throw bad('Choose what to add or remove');
      const add = JSON.stringify(input.add);
      const { results: known } = await db
        .prepare('SELECT id FROM terms WHERE site_id = ? AND id IN (SELECT value FROM json_each(?))')
        .bind(site.id, add)
        .all<{ id: number }>();
      if (known.length !== new Set(input.add).size) throw bad('Unknown term id');
      if (input.remove.length)
        stmts.push(
          own(
            `DELETE FROM post_terms WHERE site_id = ?1 AND post_id IN ${inIds} AND term_id IN (SELECT value FROM json_each(?3))`,
            JSON.stringify(input.remove),
          ),
        );
      if (input.add.length)
        stmts.push(
          // Only where the taxonomy applies to the post's type.
          own(
            `INSERT OR IGNORE INTO post_terms (site_id, term_id, post_id, is_public, sort_at)
             SELECT p.site_id, t.id, p.id, p.status = 'published', p.published_at FROM posts p
             JOIN terms t ON t.site_id = p.site_id AND t.id IN (SELECT value FROM json_each(?3))
             JOIN taxonomies x ON x.site_id = t.site_id AND x.name = t.taxonomy
             WHERE p.site_id = ?1 AND p.id IN ${inIds}
               AND EXISTS (SELECT 1 FROM json_each(x.object_types) o WHERE o.value = p.type)`,
            add,
          ),
        );
      // A post never ends up without a category.
      stmts.push(
        own(
          `INSERT OR IGNORE INTO post_terms (site_id, term_id, post_id, is_public, sort_at)
           SELECT p.site_id, d.id, p.id, p.status = 'published', p.published_at FROM posts p
           JOIN terms d ON d.site_id = p.site_id AND d.taxonomy = 'category' AND d.slug = 'uncategorized'
           WHERE p.site_id = ?1 AND p.id IN ${inIds} AND p.type = 'post' AND NOT EXISTS (
             SELECT 1 FROM post_terms pt JOIN terms t ON t.site_id = pt.site_id AND t.id = pt.term_id
             WHERE pt.site_id = p.site_id AND pt.post_id = p.id AND t.taxonomy = 'category')`,
        ),
        own(`UPDATE posts SET ${touch} WHERE site_id = ?1 AND id IN ${inIds}`, now),
      );
      terms = [...new Set([...terms, ...input.add, ...input.remove])];
      break;
    }
    case 'author':
      if (!can(actor, 'posts.edit_others')) throw bad('You cannot change the author', 403);
      if (!(await isMember(c, input.authorId))) throw bad('The author must be a member of this site');
      stmts.push(
        own(
          `UPDATE posts SET author_id = ?4, ${touch} WHERE site_id = ?1 AND id IN ${inIds}`,
          now,
          input.authorId,
        ),
      );
      break;
    case 'comments':
      stmts.push(
        own(
          `UPDATE posts SET comment_status = ?4, ${touch} WHERE site_id = ?1 AND id IN ${inIds}`,
          now,
          input.status,
        ),
      );
      break;
  }
  if (terms.length && ['draft', 'trash', 'delete', 'terms'].includes(input.action))
    stmts.push(posts(c).recountTerms(terms));

  const live = ready.filter((r) => r.status === 'published');
  const inMenu =
    live.length > 0 &&
    ['draft', 'trash'].includes(input.action) &&
    (await appearanceDal(db, site.id).anyInMenu(live.map((r) => r.id)));
  await commit(
    c,
    stmts,
    live.length
      ? {
          scopes: [
            '_all',
            ...new Set(live.map((r) => `type:${r.type}`)),
            ...terms.slice(0, 200).map((t) => `term:${t}`),
          ],
          generation: inMenu,
        }
      : null,
  );
  if (live.length) await dropStored(c.env, site.id, [...live.map((r) => r.path), '/']);
  await audit(c, {
    siteId: site.id,
    action: `post.bulk_${input.action}`,
    entityType: 'post',
    entityId: undefined,
    meta: { count: ready.length, ids: ready.map((r) => r.id).slice(0, 50) },
  });
  return c.json({ done: ready.map((r) => r.id), failed, remaining: [] });
});

// ── duplicate and translations ──────────────────────────────────────────────────────────

const LocaleIn = z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/, 'Use a language code like es or pt-BR');

async function copyPost(
  c: Ctx,
  post: PostRecord,
  over: { title: string; slug?: string; locale: string | null; translationGroup: number | null },
) {
  if (!canOnPost(c.get('actor'), 'edit', { ...post, authorId: c.get('user')!.userId, status: 'draft' }))
    throw bad('You cannot create this kind of post', 403);
  const [base, meta, hosts] = await Promise.all([bodyOf(c, post), posts(c).meta(post.id), siteHosts(c)]);
  const body = {
    ...base,
    ...over,
    slug: over.slug,
    status: 'draft',
    publishedAt: null,
    scheduledFor: null,
    baseUpdatedAt: undefined,
    parentId: post.parentId ?? undefined,
    featuredMediaId: post.featuredMediaId,
    template: post.template,
    meta: Object.keys(meta).length ? meta : undefined,
  };
  return savePost(c, prepare(JSON.stringify(body), c.get('actor'), hosts), null);
}

postActionRoutes.post('/posts/:id/duplicate', async (c) => {
  const post = await visiblePost(c, num(c.req.param('id')));
  const out = await copyPost(c, post, {
    title: `${post.title} (copy)`.slice(0, 500),
    locale: post.locale,
    translationGroup: null,
  });
  return c.json(out, 201);
});

const translationsOf = (c: Ctx, group: number | null, id: number) =>
  contentDb(c)
    .prepare(
      `SELECT id, title, status, path, locale FROM posts
       WHERE site_id = ?1 AND status != 'trash' AND (id = ?2 OR (?3 IS NOT NULL AND translation_group = ?3)) ORDER BY id`,
    )
    .bind(c.get('site').id, id, group)
    .all<{ id: number; title: string; status: string; path: string | null; locale: string | null }>();

postActionRoutes.get('/posts/:id/translations', async (c) => {
  const post = await visiblePost(c, num(c.req.param('id')));
  const { results } = await translationsOf(c, post.translationGroup, post.id);
  return c.json({ siteLocale: c.get('site').locale, translations: results });
});

const TranslationInput = z.union([
  /** Start a draft in another language from this post. */
  z.object({ locale: LocaleIn }),
  /** Connect a post that already exists. */
  z.object({ postId: z.number().int().positive() }),
  z.object({ unlink: z.literal(true) }),
]);

postActionRoutes.post('/posts/:id/translations', async (c) => {
  const post = await visiblePost(c, num(c.req.param('id')));
  if (!canOnPost(c.get('actor'), 'edit', post)) throw bad('You cannot edit this post', 403);
  const input = await readJson(c, TranslationInput);
  const site = c.get('site');
  const db = contentDb(c);
  const setGroup = (id: number, group: number | null) =>
    db
      .prepare('UPDATE posts SET translation_group = ? WHERE site_id = ? AND id = ?')
      .bind(group, site.id, id);
  const own = post.locale ?? site.locale;
  const group = post.translationGroup ?? post.id;
  const bump = { scopes: [`type:${post.type}`], generation: true };

  if ('unlink' in input) {
    await commit(c, [setGroup(post.id, null)], bump);
  } else {
    const { results: linked } = await translationsOf(c, post.translationGroup, post.id);
    const taken = (locale: string) => linked.some((t) => (t.locale ?? site.locale) === locale);
    if ('locale' in input) {
      if (input.locale === own || taken(input.locale))
        throw bad(`There is already a version in ${input.locale}`, 409);
      if (!post.translationGroup) await setGroup(post.id, group).run();
      const out = await copyPost(c, post, {
        title: post.title,
        slug: post.slug,
        locale: input.locale === site.locale ? null : input.locale,
        translationGroup: group,
      });
      return c.json(out, 201);
    }
    const other = await visiblePost(c, input.postId);
    if (!canOnPost(c.get('actor'), 'edit', other)) throw bad('You cannot edit that post', 403);
    if (other.id === post.id || other.type !== post.type) throw bad('Choose another item of the same type');
    if (taken(other.locale ?? site.locale))
      throw bad('Set the language of that post first: this language is already connected', 409);
    await commit(c, [setGroup(post.id, group), setGroup(other.id, group)], bump);
  }
  await audit(c, {
    siteId: site.id,
    action: 'post.translations',
    entityType: post.type,
    entityId: post.id,
    meta: input,
  });
  const fresh = await visiblePost(c, post.id);
  const { results } = await translationsOf(c, fresh.translationGroup, post.id);
  return c.json({ siteLocale: site.locale, translations: results });
});
