/**
 * Posts API (site-scoped): list, read, save (create/update/publish/schedule), autosave, revisions, trash.
 *
 * Save path (ARCHITECTURE §1.4): validate the envelope + one walk over the content, a few indexed reads,
 * then ONE D1 batch with the row, revision, meta, terms, SEO, FTS, links, redirects and the version bump.
 * After the batch: the post's stored public page is deleted and a render is queued (public/invalidate.ts).
 */
import { type Actor, can, canOnPost } from '@masterpress/shared/auth';
import { ContentError, walkContent } from '@masterpress/shared/blocks';
import { buildPostPath, isReservedPath, referencedIds, validateMeta } from '@masterpress/shared/content';
import { MAX_BODY_BYTES, type PreparedSave, prepareSave } from '@masterpress/shared/publish';
import { type PostSave, PostStatus } from '@masterpress/shared/schemas';
import { slugify } from '@masterpress/shared/util';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import * as z from 'zod';
import { type BumpOpts, batchWithBump } from '../core/publish-versions';
import { scopesForPostChange } from '../core/versions';
import { appearanceDal } from '../db/dal/appearance';
import { modelDal } from '../db/dal/model';
import { type LinkRow, type PostRecord, type PostRef, postsDal, urlHash } from '../db/dal/posts';
import { clock } from '../lib/time';
import { dropStored, enqueueRender } from '../public/invalidate';
import { renderPath } from '../public/render';
import { type AppEnv, audit, type Ctx, contentDb, readJson, readText, sameDb } from './context';

export const postRoutes = new Hono<AppEnv>();

const REVISIONS_KEPT = 25;
/** Statuses that reserve a URL path (only `published` is served publicly). */
const PATHED = new Set(['published', 'scheduled', 'private']);

export const posts = (c: Ctx) => postsDal(contentDb(c), c.get('site').id);
const model = (c: Ctx) => modelDal(contentDb(c), c.get('site').id);
export const num = (v: string | undefined) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HTTPException(404, { message: 'Not found' });
  return n;
};
const bad = (message: string, status: 400 | 403 | 404 | 409 | 422 = 400) =>
  new HTTPException(status, { message });

function canRead(actor: Actor, post: { authorId: number }) {
  return post.authorId === actor.userId || can(actor, 'posts.read');
}

/** Loads a post the actor may see; 404 otherwise (ids of invisible posts are not confirmed). */
export async function visiblePost(c: Ctx, id: number): Promise<PostRecord> {
  const post = await posts(c).get(id);
  if (!post || !canRead(c.get('actor'), post)) throw bad('Post not found', 404);
  return post;
}

export async function commit(c: Ctx, statements: D1PreparedStatement[], bump: BumpOpts | null) {
  try {
    return await batchWithBump(
      c.get('cdb'),
      contentDb(c),
      c.get('site').id,
      statements,
      bump,
      clock.now(),
      sameDb(c),
    );
  } catch (e) {
    const msg = (e as Error).message ?? '';
    if (/CHECK constraint failed/.test(msg) && /status/.test(msg))
      throw bad('This post was changed by someone else. Reload to see their changes.', 409);
    if (/UNIQUE constraint failed: posts\.site_id, posts\.path/.test(msg) || /posts_path/.test(msg))
      throw bad('Another post already uses this URL', 409);
    throw e;
  }
}

export async function siteHosts(c: Ctx): Promise<string[]> {
  const { results } = await c
    .get('cdb')
    .prepare('SELECT hostname FROM domains WHERE site_id = ?')
    .bind(c.get('site').id)
    .all<{ hostname: string }>();
  return results.map((r) => r.hostname);
}

async function setting<T>(c: Ctx, key: string, fallback: T): Promise<T> {
  const r = await contentDb(c)
    .prepare('SELECT value FROM settings WHERE site_id = ? AND key = ?')
    .bind(c.get('site').id, key)
    .first<{ value: string }>();
  return r ? (JSON.parse(r.value) as T) : fallback;
}

/**
 * Public author record (name + URL slug) for the post's author, created on first publish. Returns
 * null when the row exists. Slugs are unique per site; a taken slug gets the user id appended.
 */
async function authorStatement(c: Ctx, userId: number, now: number): Promise<D1PreparedStatement | null> {
  const db = contentDb(c);
  const siteId = c.get('site').id;
  const have = await db
    .prepare('SELECT 1 AS x FROM authors WHERE site_id = ? AND user_id = ?')
    .bind(siteId, userId)
    .first();
  if (have) return null;
  const u = await c
    .get('cdb')
    .prepare('SELECT display_name AS name, email FROM users WHERE id = ?')
    .bind(userId)
    .first<{ name: string; email: string }>();
  const name = u?.name?.trim() || u?.email.split('@')[0] || `Author ${userId}`;
  let slug = slugify(name, 60) || `author-${userId}`;
  if (
    await db
      .prepare('SELECT 1 AS x FROM authors WHERE site_id = ? AND author_slug = ?')
      .bind(siteId, slug)
      .first()
  )
    slug = `${slug}-${userId}`;
  return db
    .prepare(
      'INSERT OR IGNORE INTO authors (site_id, user_id, author_slug, display_name, created_at) VALUES (?, ?, ?, ?, ?)',
    )
    .bind(siteId, userId, slug, name, now);
}

export async function isMember(c: Ctx, userId: number) {
  return !!(await c
    .get('cdb')
    .prepare('SELECT 1 AS x FROM memberships WHERE site_id = ? AND user_id = ?')
    .bind(c.get('site').id, userId)
    .first());
}

function walkOptions(actor: Actor, hosts: string[], featured: boolean) {
  return {
    // Raw HTML blocks pass through only for admins (WordPress `unfiltered_html`).
    allowRawHtml: actor.isSuperadmin || actor.role === 'admin',
    siteHosts: hosts,
    // The first content image is the LCP candidate unless a featured image heads the page.
    eagerImages: featured ? 0 : 1,
  };
}

export function prepare(bodyText: string, actor: Actor, hosts: string[]): PreparedSave {
  let featured = false;
  try {
    featured = /"featuredMediaId"\s*:\s*\d/.test(bodyText);
    return prepareSave(bodyText, walkOptions(actor, hosts, featured));
  } catch (e) {
    if (e instanceof SyntaxError) throw bad('Invalid JSON');
    if (e instanceof ContentError) throw bad(e.message, 422);
    throw e;
  }
}

interface SaveOutcome {
  post: {
    id: number;
    slug: string;
    path: string | null;
    status: string;
    publishedAt: number | null;
    scheduledFor: number | null;
    updatedAt: number;
  };
  warnings: string[];
}

/**
 * The save path shared by create, update and revision restore.
 * `existing` is null for a create. PUT is a full save of the envelope: nullable optional fields that are
 * absent keep their stored value; `meta` and `seo` are only replaced when present.
 */
export async function savePost(
  c: Ctx,
  prepared: PreparedSave,
  existing: PostRecord | null,
): Promise<SaveOutcome> {
  const site = c.get('site');
  const actor = c.get('actor');
  const userId = c.get('user')!.userId;
  const input: PostSave = prepared.input;
  const p = posts(c);
  const m = model(c);
  const now = clock.now();
  const warnings: string[] = [];
  if (prepared.walk.droppedRawHtml) warnings.push('raw_html_removed');

  const type = existing?.type ?? input.type;
  const status = input.status;
  if (status === 'trash') throw bad('Use the trash endpoint to trash a post');
  const { incomplete } = prepared.walk;
  if (incomplete.length && (status === 'published' || status === 'scheduled'))
    throw bad(`Finish or remove these blocks before publishing: ${incomplete.slice(0, 3).join('; ')}.`, 422);

  // ── permissions ──
  const subject = { authorId: existing?.authorId ?? userId, status: existing?.status ?? 'draft', type };
  if (!canOnPost(actor, 'edit', subject)) throw bad('You cannot edit this post', 403);
  if (existing?.status === 'trash') throw bad('Restore this post from the trash first', 409);
  const authorId = input.authorId ?? subject.authorId;
  if (authorId !== subject.authorId) {
    if (!can(actor, 'posts.edit_others')) throw bad('You cannot change the author', 403);
    if (!(await isMember(c, authorId))) throw bad('The author must be a member of this site');
  }
  if (PATHED.has(status) && !canOnPost(actor, 'publish', { ...subject, authorId })) {
    throw bad('You cannot publish; submit the post for review instead', 403);
  }
  if (input.seo && !can(actor, 'seo.edit_post')) throw bad('Missing capability seo.edit_post', 403);
  if (existing && input.baseUpdatedAt !== undefined && input.baseUpdatedAt !== existing.updatedAt) {
    throw bad('This post was changed by someone else. Reload to see their changes.', 409);
  }

  // ── reads (independent; one round trip each, in parallel) ──
  const termIdsIn = [...new Set(input.termIds)];
  const [typeRow, types, taxes, groups, structure, before, assigned, defaultCat] = await Promise.all([
    m.getType(type),
    m.listTypes(),
    m.listTaxonomies(),
    input.meta ? m.listFieldGroups(true) : Promise.resolve([]),
    setting(c, 'permalinks.post', '/%postname%/'),
    existing ? p.termIds(existing.id) : Promise.resolve([] as number[]),
    p.termsForAssign(termIdsIn),
    p.defaultCategory(),
  ]);
  if (!typeRow) throw bad(`Unknown post type "${type}"`);

  // ── fields carried over on a full save ──
  const keep = <K extends keyof PostSave & keyof PostRecord>(k: K) =>
    (input[k] === undefined ? (existing?.[k] ?? null) : input[k]) as NonNullable<PostSave[K]> | null;
  const parentId = typeRow.hierarchical ? keep('parentId') : null;
  if (!typeRow.hierarchical && input.parentId) throw bad('This post type is not hierarchical');
  const locale = keep('locale');
  const featuredMediaId = keep('featuredMediaId');
  const template = keep('template');
  const translationGroup = keep('translationGroup');

  // ── terms ──
  if (assigned.length !== termIdsIn.length) throw bad('Unknown term id');
  for (const t of assigned) {
    if (!(JSON.parse(t.objectTypes) as string[]).includes(type))
      throw bad(`Taxonomy "${t.taxonomy}" does not apply to ${type}`);
  }
  const termIds = [...termIdsIn];
  const categories = assigned.filter((t) => t.taxonomy === 'category');
  const catTax = taxes.find((t) => t.name === 'category');
  if (!categories.length && defaultCat && catTax?.objectTypes.includes(type)) {
    termIds.push(defaultCat.id);
    categories.push({ ...defaultCat, taxonomy: 'category', objectTypes: '[]' });
  }
  if (!sameSet(before, termIds) && !can(actor, 'terms.assign'))
    throw bad('Missing capability terms.assign', 403);
  if (input.seo?.primaryTermId && !termIds.includes(input.seo.primaryTermId))
    throw bad('The primary term must be one of the post’s terms');

  // ── parent chain (hierarchical types) ──
  let parentPath: string | null = null;
  if (parentId) {
    const chain = await p.ancestors(parentId);
    if (!chain.length || chain.at(-1)!.type !== type) throw bad('Parent not found');
    if (existing && chain.some((a) => a.id === existing.id)) throw bad('A post cannot be its own ancestor');
    if (chain.length > 20) throw bad('Too many levels of parents');
    parentPath = `${typeRow.rewriteBase ? `/${typeRow.rewriteBase}` : ''}/${chain.map((a) => a.slug).join('/')}`;
  }

  // ── dates ──
  let publishedAt = keep('publishedAt');
  let scheduledFor: number | null = null;
  if (status === 'scheduled') {
    const when = input.scheduledFor ?? input.publishedAt;
    if (!when || when <= now) throw bad('Scheduling needs a future date (scheduledFor)');
    publishedAt = when;
    scheduledFor = when;
  } else if (status === 'published' || status === 'private') {
    publishedAt = publishedAt ?? now;
    if (publishedAt > now + 60) throw bad('That date is in the future: schedule the post instead');
  }

  // ── slug + path ──
  const wantedSlug = input.slug ?? existing?.slug ?? prepared.slug;
  const slug = await p.freeSlug(type, parentId, locale, wantedSlug, existing?.id ?? 0);
  if (slug !== wantedSlug && input.slug) warnings.push('slug_changed');
  let path: string | null = null;
  if (PATHED.has(status)) {
    const primary =
      categories.find((t) => t.id === input.seo?.primaryTermId) ??
      [...categories].sort((a, b) => a.id - b.id)[0];
    path = buildPostPath({
      type,
      slug,
      rewriteBase: typeRow.rewriteBase,
      hierarchical: typeRow.hierarchical,
      parentPath,
      structure,
      publishedAt,
      timezone: site.timezone,
      categoryPath: primary ? primary.path.slice(primary.base.length + 2) : null,
      localePrefix: locale && locale !== site.locale ? locale.toLowerCase() : null,
    });
    if (isReservedPath(path)) throw bad(`The URL ${path} is reserved; choose another slug`);
    const first = path.split('/')[1] ?? '';
    const bases = [
      ...types.filter((t) => t.name !== type).map((t) => t.rewriteBase),
      ...taxes.map((t) => t.rewriteBase),
    ].filter(Boolean);
    if (!typeRow.rewriteBase && bases.includes(first) && path === `/${first}`)
      throw bad(`The URL ${path} is used by an archive; choose another slug`, 409);
    const owner = await p.pathOwner(path, existing?.id ?? 0);
    if (owner) throw bad(`Another ${owner.kind} already uses the URL ${path}`, 409);
  }

  // ── meta ──
  let metaValues: Record<string, string> | null = null;
  if (input.meta) {
    const fields = groups.filter((g) => g.location.postTypes.includes(type)).flatMap((g) => g.fields);
    const { values, errors } = validateMeta(fields, input.meta, { requireAll: PATHED.has(status) });
    if (Object.keys(errors).length) {
      throw new HTTPException(422, {
        res: Response.json({ error: 'Invalid fields', fields: errors }, { status: 422 }),
      });
    }
    metaValues = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== ''));
    const refs = referencedIds(fields, values);
    const mediaIds = featuredMediaId ? [...refs.media, featuredMediaId] : refs.media;
    const found = await p.existing(refs.posts, mediaIds);
    for (const id of mediaIds) if (!found.media.has(id)) throw bad(`Media ${id} not found`);
    for (const f of fields) {
      if (f.type !== 'relationship' || !values[f.name]) continue;
      for (const id of JSON.parse(values[f.name]!) as number[]) {
        const t = found.posts.get(id);
        if (!t || (f.postTypes.length && !f.postTypes.includes(t)))
          throw bad(`${f.label}: post ${id} not found`);
      }
    }
  } else if (featuredMediaId && featuredMediaId !== existing?.featuredMediaId) {
    const found = await p.existing([], [featuredMediaId]);
    if (!found.media.has(featuredMediaId)) throw bad(`Media ${featuredMediaId} not found`);
  }
  const socialIds = [input.seo?.og?.imageId].filter((x): x is number => !!x);
  if (socialIds.length) {
    const found = await p.existing([], socialIds);
    for (const id of socialIds) if (!found.media.has(id)) throw bad(`Media ${id} not found`);
  }

  // ── the batch ──
  const ref: PostRef = existing ? existing.id : 'new';
  const isPublic = status === 'published';
  const wasPublic = existing?.status === 'published';
  const excerpt = input.excerpt?.trim() || null;
  const row = {
    type,
    status,
    slug,
    path,
    parentId,
    menuOrder: input.menuOrder,
    title: input.title,
    excerpt,
    content: prepared.contentJson,
    contentHtml: prepared.walk.html,
    contentText: prepared.walk.text,
    wordCount: prepared.walk.wordCount,
    authorId,
    featuredMediaId,
    template,
    locale,
    translationGroup,
    // New posts take comments (when the site has them on), pages do not: like WordPress.
    commentStatus: input.commentStatus ?? existing?.commentStatus ?? (type === 'post' ? 'open' : 'closed'),
    publishedAt,
    scheduledFor,
  } as const;
  // Strictly increasing so second-granularity timestamps still work as a concurrency token.
  const updatedAt = existing ? Math.max(now, existing.updatedAt + 1) : now;
  const stmts: D1PreparedStatement[] = [];
  if (existing) stmts.push(p.guard(existing.id, existing.updatedAt), p.update(existing.id, row, updatedAt));
  else stmts.push(p.insert(row, now));
  const rowIndex = stmts.length - 1;

  const changed =
    !existing ||
    existing.content !== row.content ||
    existing.title !== row.title ||
    (existing.excerpt ?? null) !== excerpt ||
    metaValues !== null ||
    input.seo !== undefined;
  if (changed && typeRow.supports.includes('revisions')) {
    stmts.push(
      p.insertRevision(
        ref,
        'revision',
        {
          authorId: userId,
          title: row.title,
          excerpt,
          content: row.content,
          seo: input.seo ? JSON.stringify(input.seo) : null,
          meta: metaValues ? JSON.stringify(metaValues) : null,
        },
        now,
      ),
    );
    if (existing) stmts.push(p.pruneRevisions(existing.id, REVISIONS_KEPT));
  }
  if (existing) stmts.push(p.deleteAutosave(existing.id, userId));
  if (metaValues) stmts.push(...p.replaceMeta(ref, metaValues));
  stmts.push(...p.replaceTerms(ref, termIds, isPublic, publishedAt));
  const touchedTerms = [...new Set([...before, ...termIds])];
  if (touchedTerms.length) stmts.push(p.recountTerms(touchedTerms));
  if (input.seo) stmts.push(p.upsertSeo(ref, input.seo, now));
  stmts.push(p.setStructured(ref, structuredJson(prepared)));
  stmts.push(...p.fts(ref, isPublic ? { type, title: row.title, body: row.contentText } : null));
  stmts.push(...p.syncLinks(ref, isPublic || status === 'scheduled' ? linkRows(prepared) : [], now));

  let redirected = false;
  const oldPath = existing?.path ?? null;
  if (existing && oldPath && path && oldPath !== path) {
    if (wasPublic) {
      stmts.push(...m.redirectStatements(oldPath, path, 'exact', now, userId));
      redirected = true;
    }
    if (typeRow.hierarchical && (await p.hasChildren(existing.id))) {
      stmts.push(
        m.movePostPaths(oldPath, path, type),
        ...m.redirectStatements(oldPath, path, 'prefix', now, userId),
      );
      redirected = true;
    }
  }
  if (isPublic && path) stmts.push(p.indexNow(path, now));
  else if (wasPublic && oldPath) stmts.push(p.indexNow(oldPath, now));
  if (isPublic || status === 'scheduled') {
    const a = await authorStatement(c, authorId, now);
    if (a) stmts.push(a);
  }

  // Menus show live titles/URLs and hierarchical moves rewrite descendants' paths: those changes
  // re-render every page (generation bump) instead of tracking menu membership per page.
  const movedTree = redirected && !!typeRow.hierarchical && oldPath !== path;
  const visibleChange =
    existing &&
    (wasPublic || isPublic) &&
    (wasPublic !== isPublic || oldPath !== path || existing.title !== row.title);
  const inMenu = visibleChange
    ? !!(await appearanceDal(contentDb(c), site.id).postInMenu(existing.id))
    : false;
  const bump: BumpOpts | null =
    isPublic || wasPublic
      ? {
          scopes: scopesForPostChange(type, wasPublic ? before : [], isPublic ? termIds : []),
          config: redirected,
          generation: inMenu || movedTree,
        }
      : redirected
        ? { config: true }
        : null;

  const { results } = await commit(c, stmts, bump);
  const saved = results[rowIndex]?.results[0] as SaveOutcome['post'] | undefined;
  if (!saved) throw bad('Post not found', 404);
  if (wasPublic || isPublic) {
    // "/" too: this may be the page shown there.
    await dropStored(c.env, site.id, [wasPublic ? oldPath : null, isPublic ? saved.path : null, '/']);
    if (isPublic) c.executionCtx.waitUntil(enqueueRender(c.env, contentDb(c), site.id, saved.id, now));
  }

  await audit(c, {
    siteId: site.id,
    action: !existing ? 'post.create' : existing.status !== status ? `post.${status}` : 'post.update',
    entityType: type,
    entityId: saved.id,
    meta: existing && existing.status !== status ? { from: existing.status, to: status } : { status },
  });
  return { post: saved, warnings };
}

/** FAQ pairs, video embeds and images for JSON-LD and the image sitemap (null when there are none). */
export function structuredJson(prepared: Pick<PreparedSave, 'walk'>): string | null {
  const w = prepared.walk;
  const v = {
    faq: w.faq.slice(0, 50).map((f) => ({ q: f.question.slice(0, 500), a: f.answer.slice(0, 2000) })),
    videos: w.videos.slice(0, 10),
    images: w.images
      .filter((i) => /^(https?:)?\/\//.test(i.src) || i.src.startsWith('/'))
      .slice(0, 50)
      .map((i) => ({ src: i.src, alt: i.alt.slice(0, 300), w: i.width, h: i.height })),
  };
  return v.faq.length || v.videos.length || v.images.length ? JSON.stringify(v) : null;
}

export function linkRows(prepared: Pick<PreparedSave, 'walk'>): LinkRow[] {
  const seen = new Set<string>();
  const out: LinkRow[] = [];
  for (const l of prepared.walk.links) {
    if (out.length >= 200) break;
    // Absolute http(s) links, and root-relative paths (internal; checked against the database).
    const rooted = l.href.startsWith('/') && !l.href.startsWith('//');
    if (!rooted && !/^https?:\/\//i.test(l.href)) continue;
    const u = rooted ? (l.href.split('#', 1)[0] ?? '') : l.href;
    if (!u) continue;
    const h = urlHash(u);
    if (seen.has(h)) continue;
    seen.add(h);
    out.push({ h, u: u.slice(0, 2048), i: rooted || l.internal ? 1 : 0 });
  }
  return out;
}

function sameSet(a: number[], b: number[]) {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((x) => s.has(x));
}

// ───────────── routes ─────────────
const ListQuery = z.object({
  type: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,31}$/)
    .default('post'),
  status: PostStatus.optional(),
  author: z.coerce.number().int().positive().optional(),
  q: z.string().trim().max(100).optional(),
  cursor: z
    .string()
    .regex(/^\d{1,12}:\d{1,15}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

postRoutes.get('/posts', async (c) => {
  const q = ListQuery.parse(c.req.query());
  const actor = c.get('actor');
  // Without posts.read (authors, contributors) the list is limited to the user's own posts.
  const authorId = can(actor, 'posts.read') ? q.author : actor.userId;
  const [u, i] = q.cursor ? q.cursor.split(':').map(Number) : [];
  const items = await posts(c).list({
    type: q.type,
    status: q.status,
    authorId,
    search: q.q || undefined,
    cursor: u !== undefined && i !== undefined ? { updatedAt: u, id: i } : undefined,
    limit: q.limit + 1,
  });
  const more = items.length > q.limit;
  const page = more ? items.slice(0, q.limit) : items;
  const last = page.at(-1);
  return c.json({ posts: page, nextCursor: more && last ? `${last.updatedAt}:${last.id}` : null });
});

postRoutes.get('/posts/counts', async (c) => {
  const { type } = ListQuery.pick({ type: true }).parse(c.req.query());
  const actor = c.get('actor');
  return c.json({
    counts: await posts(c).counts(type, can(actor, 'posts.read') ? undefined : actor.userId),
  });
});

postRoutes.get('/posts/:id', async (c) => {
  const post = await visiblePost(c, num(c.req.param('id')));
  const p = posts(c);
  const [termIds, meta, seo, autosave] = await Promise.all([
    p.termIds(post.id),
    p.meta(post.id),
    p.seo(post.id),
    p.autosave(post.id, c.get('user')!.userId),
  ]);
  return c.json({
    post: { ...post, content: JSON.parse(post.content) as unknown },
    termIds,
    meta,
    seo: seo ? parseSeo(seo) : null,
    // Offer the autosave only when it is newer than the saved post.
    autosave:
      autosave && autosave.createdAt >= post.updatedAt
        ? {
            title: autosave.title,
            excerpt: autosave.excerpt,
            content: JSON.parse(autosave.content) as unknown,
            createdAt: autosave.createdAt,
          }
        : null,
    can: {
      edit: canOnPost(c.get('actor'), 'edit', post),
      publish: canOnPost(c.get('actor'), 'publish', post),
      delete: canOnPost(c.get('actor'), 'delete', post),
    },
  });
});

const PreviewInput = z.object({
  /** Unsaved edits from the editor; each one falls back to the saved value when absent. */
  title: z.string().max(500).optional(),
  excerpt: z.string().max(2000).optional(),
  content: z.unknown().optional(),
});

/**
 * Renders the post as visitors would see it, in the site's theme, whatever its status (draft, pending,
 * scheduled, private, published), optionally with the editor's unsaved title/excerpt/content. Nothing is
 * saved, stored or cached. The admin shows it in a script-less sandboxed frame; the page's own HTML
 * is already sanitised by the walker, like on the public site.
 */
postRoutes.post('/posts/:id/preview', async (c) => {
  const post = await visiblePost(c, num(c.req.param('id')));
  const input = await readJson(c, PreviewInput, MAX_BODY_BYTES);
  const actor = c.get('actor');
  const hosts = await siteHosts(c);
  let contentHtml: string | undefined;
  if (input.content !== undefined) {
    try {
      contentHtml = walkContent(input.content, walkOptions(actor, hosts, !!post.featuredMediaId)).html;
    } catch (e) {
      if (e instanceof ContentError) throw bad(e.message, 422);
      throw e;
    }
  }
  const out = await renderPath(
    c.env,
    c.get('site'),
    hosts[0] ? `https://${hosts[0]}` : new URL(c.req.url).origin,
    '/',
    null,
    undefined,
    { postId: post.id, title: input.title, excerpt: input.excerpt, contentHtml },
  );
  // A trashed post renders as a 404 page: say so instead of previewing the theme's "not found" screen.
  if (out.kind !== 'page' || out.status !== 200)
    throw bad('Nothing to preview: restore this post from the trash first', 404);
  return c.json({ kind: 'page', status: out.status, html: out.html, postStatus: post.status });
});

function parseSeo(r: Record<string, unknown>) {
  const j = (v: unknown) => (typeof v === 'string' ? (JSON.parse(v) as unknown) : undefined);
  return {
    title: r.title ?? undefined,
    description: r.description ?? undefined,
    focusKeywords: j(r.focusKeywords),
    canonical: r.canonical ?? undefined,
    robots: j(r.robots),
    schemaType: r.schemaType ?? undefined,
    cornerstone: !!r.cornerstone,
    primaryTermId: r.primaryTermId ?? undefined,
    analysis: j(r.analysis),
    og: j(r.og),
    twitter: j(r.twitter),
    breadcrumbTitle: r.breadcrumbTitle ?? undefined,
  };
}

postRoutes.post('/posts', async (c) => {
  const [text, hosts] = await Promise.all([readText(c, MAX_BODY_BYTES), siteHosts(c)]);
  const out = await savePost(c, prepare(text, c.get('actor'), hosts), null);
  return c.json(out, 201);
});

postRoutes.put('/posts/:id', async (c) => {
  const id = num(c.req.param('id'));
  const [text, hosts, existing] = await Promise.all([
    readText(c, MAX_BODY_BYTES),
    siteHosts(c),
    visiblePost(c, id),
  ]);
  return c.json(await savePost(c, prepare(text, c.get('actor'), hosts), existing));
});

const AutosaveInput = z.object({
  title: z.string().max(500),
  excerpt: z.string().max(2000).nullable().optional(),
  content: z.object({ type: z.literal('doc') }).passthrough(),
});

/** Server autosave: one row per post+user, upserted (ARCHITECTURE §6.2). Never touches the post. */
postRoutes.post('/posts/:id/autosave', async (c) => {
  const post = await visiblePost(c, num(c.req.param('id')));
  if (!canOnPost(c.get('actor'), 'edit', post)) throw bad('You cannot edit this post', 403);
  const input = await readJson(c, AutosaveInput, MAX_BODY_BYTES);
  const now = clock.now();
  await posts(c)
    .insertRevision(
      post.id,
      'autosave',
      {
        authorId: c.get('user')!.userId,
        title: input.title,
        excerpt: input.excerpt ?? null,
        content: JSON.stringify(input.content),
        seo: null,
        meta: null,
      },
      now,
    )
    .run();
  return c.json({ savedAt: now });
});

postRoutes.get('/posts/:id/revisions', async (c) => {
  const post = await visiblePost(c, num(c.req.param('id')));
  return c.json({ revisions: await posts(c).revisions(post.id) });
});

postRoutes.get('/posts/:id/revisions/:rid', async (c) => {
  const post = await visiblePost(c, num(c.req.param('id')));
  const rev = await posts(c).revision(post.id, num(c.req.param('rid')));
  if (!rev) throw bad('Revision not found', 404);
  return c.json({
    revision: {
      ...rev,
      content: JSON.parse(rev.content) as unknown,
      seo: rev.seo ? (JSON.parse(rev.seo) as unknown) : null,
      meta: rev.meta ? (JSON.parse(rev.meta) as unknown) : null,
    },
  });
});

/** Restores a revision's title/excerpt/content (+ SEO and fields when the revision captured them). */
postRoutes.post('/posts/:id/revisions/:rid/restore', async (c) => {
  const post = await visiblePost(c, num(c.req.param('id')));
  const p = posts(c);
  const [rev, termIds, hosts] = await Promise.all([
    p.revision(post.id, num(c.req.param('rid'))),
    p.termIds(post.id),
    siteHosts(c),
  ]);
  if (!rev) throw bad('Revision not found', 404);
  const body = {
    type: post.type,
    title: rev.title ?? '',
    slug: post.slug,
    status: post.status === 'trash' ? 'draft' : post.status,
    excerpt: rev.excerpt ?? undefined,
    content: JSON.parse(rev.content) as unknown,
    menuOrder: post.menuOrder,
    commentStatus: post.commentStatus,
    publishedAt: post.publishedAt,
    scheduledFor: post.scheduledFor,
    termIds,
    meta: rev.meta ? (JSON.parse(rev.meta) as unknown) : undefined,
    seo: rev.seo ? (JSON.parse(rev.seo) as unknown) : undefined,
    baseUpdatedAt: post.updatedAt,
  };
  const out = await savePost(c, prepare(JSON.stringify(body), c.get('actor'), hosts), post);
  await audit(c, {
    siteId: c.get('site').id,
    action: 'post.revision_restore',
    entityType: post.type,
    entityId: post.id,
    meta: { revision: rev.id },
  });
  return c.json(out);
});

postRoutes.post('/posts/:id/trash', async (c) => {
  const post = await visiblePost(c, num(c.req.param('id')));
  if (!canOnPost(c.get('actor'), 'delete', post)) throw bad('You cannot delete this post', 403);
  if (post.status === 'trash') throw bad('Already in the trash', 409);
  const p = posts(c);
  const now = clock.now();
  const wasPublic = post.status === 'published';
  const termIds = await p.termIds(post.id);
  const stmts = [p.trash(post.id, now), p.setTermsPublic(post.id, false), ...p.fts(post.id, null)];
  stmts.push(p.clearLinks(post.id), p.deleteAutosave(post.id, c.get('user')!.userId));
  if (termIds.length) stmts.push(p.recountTerms(termIds));
  if (wasPublic && post.path) stmts.push(p.indexNow(post.path, now));
  const inMenu = wasPublic && !!(await appearanceDal(contentDb(c), c.get('site').id).postInMenu(post.id));
  const { results } = await commit(
    c,
    stmts,
    wasPublic ? { scopes: scopesForPostChange(post.type, termIds, []), generation: inMenu } : null,
  );
  if (wasPublic) await dropStored(c.env, c.get('site').id, [post.path, '/']);
  await audit(c, {
    siteId: c.get('site').id,
    action: 'post.trash',
    entityType: post.type,
    entityId: post.id,
    meta: { from: post.status, path: post.path },
  });
  return c.json({ post: results[0]?.results[0] });
});

postRoutes.post('/posts/:id/restore', async (c) => {
  const post = await visiblePost(c, num(c.req.param('id')));
  if (!canOnPost(c.get('actor'), 'delete', post)) throw bad('You cannot restore this post', 403);
  if (post.status !== 'trash') throw bad('This post is not in the trash', 409);
  const { results } = await commit(c, [posts(c).untrash(post.id, clock.now())], null);
  await audit(c, {
    siteId: c.get('site').id,
    action: 'post.untrash',
    entityType: post.type,
    entityId: post.id,
  });
  return c.json({ post: results[0]?.results[0] });
});

/** Permanent delete; only from the trash. */
postRoutes.delete('/posts/:id', async (c) => {
  const post = await visiblePost(c, num(c.req.param('id')));
  if (!canOnPost(c.get('actor'), 'delete', post)) throw bad('You cannot delete this post', 403);
  if (post.status !== 'trash') throw bad('Move the post to the trash first', 409);
  await commit(c, posts(c).destroyStatements(post), null);
  await audit(c, {
    siteId: c.get('site').id,
    action: 'post.delete',
    entityType: post.type,
    entityId: post.id,
    meta: { title: post.title },
  });
  return c.json({ ok: true });
});
