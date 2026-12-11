/**
 * Posts data access for the save path (raw D1, site-scoped).
 *
 * A save is ONE atomic D1 batch (ARCHITECTURE §1.4): the post row, revision, meta, terms, SEO, FTS row,
 * links, redirects and the version bump. Statements that touch related tables never take a post id on
 * trust: they select it from `posts WHERE site_id = ? AND id = …`, so an id from another site matches
 * nothing. For a new post the id is not known before the batch runs; dependent statements use
 * `(SELECT MAX(id) FROM posts)`, which is the row inserted by the batch's first statement because a D1
 * batch is a single serialized transaction and SQLite assigns max(rowid)+1 (no AUTOINCREMENT gaps
 * matter here, only "largest").
 */
import type { SeoInput } from '@masterpress/shared/schemas';
import type { D1Handle } from './model';

export type PostStatus = 'draft' | 'pending' | 'scheduled' | 'published' | 'private' | 'trash';

export interface PostRecord {
  id: number;
  type: string;
  status: PostStatus;
  slug: string;
  path: string | null;
  parentId: number | null;
  menuOrder: number;
  title: string;
  excerpt: string | null;
  content: string;
  wordCount: number;
  authorId: number;
  featuredMediaId: number | null;
  template: string | null;
  locale: string | null;
  translationGroup: number | null;
  commentStatus: 'open' | 'closed';
  commentCount: number;
  publishedAt: number | null;
  scheduledFor: number | null;
  trashedAt: number | null;
  statusBeforeTrash: string | null;
  createdAt: number;
  updatedAt: number;
}

const POST_COLS = `id, type, status, slug, path, parent_id AS parentId, menu_order AS menuOrder, title, excerpt,
  content, word_count AS wordCount, author_id AS authorId, featured_media_id AS featuredMediaId, template, locale,
  translation_group AS translationGroup, comment_status AS commentStatus, comment_count AS commentCount,
  published_at AS publishedAt, scheduled_for AS scheduledFor, trashed_at AS trashedAt,
  status_before_trash AS statusBeforeTrash, created_at AS createdAt, updated_at AS updatedAt`;

export const LIST_COLS = `id, type, status, slug, path, parent_id AS parentId, title, author_id AS authorId,
  featured_media_id AS featuredMediaId, word_count AS wordCount, published_at AS publishedAt,
  scheduled_for AS scheduledFor, updated_at AS updatedAt`;

const SAVED_COLS =
  'id, slug, path, status, published_at AS publishedAt, scheduled_for AS scheduledFor, updated_at AS updatedAt';

/** Everything the save path writes to the posts row. */
export interface PostRowInput {
  type: string;
  status: Exclude<PostStatus, 'trash'>;
  slug: string;
  path: string | null;
  parentId: number | null;
  menuOrder: number;
  title: string;
  excerpt: string | null;
  content: string;
  contentHtml: string;
  contentText: string;
  wordCount: number;
  authorId: number;
  featuredMediaId: number | null;
  template: string | null;
  locale: string | null;
  translationGroup: number | null;
  commentStatus: 'open' | 'closed';
  publishedAt: number | null;
  scheduledFor: number | null;
}

/** A post in the batch: an existing id, or the row the batch inserts. */
export type PostRef = number | 'new';
const idSql = (ref: PostRef) => {
  if (ref === 'new') return '(SELECT MAX(id) FROM posts)';
  if (!Number.isSafeInteger(ref) || ref <= 0) throw new Error('invalid post id');
  return String(ref);
};

export interface LinkRow {
  /** Stable hash of the URL (primary-key component). */
  h: string;
  u: string;
  i: 0 | 1;
}

export interface RevisionSummary {
  id: number;
  kind: 'revision' | 'autosave';
  authorId: number;
  title: string | null;
  createdAt: number;
}
export interface RevisionRecord extends RevisionSummary {
  excerpt: string | null;
  content: string;
  seo: string | null;
  meta: string | null;
}

/** FNV-1a (52-bit) hex: cheap, stable dedupe key for links (not a security boundary). */
export function urlHash(url: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x01000193) ^ (h1 >>> 13);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + ((h2 >>> 0) & 0xfffff).toString(16).padStart(5, '0');
}

/** Escapes LIKE wildcards for `LIKE ? ESCAPE '\\'`. */
export const likeEscape = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

export function postsDal(d: D1Handle, siteId: number) {
  if (!Number.isSafeInteger(siteId) || siteId <= 0) throw new Error('postsDal: invalid site id');

  return {
    // ───────────── reads ─────────────
    get: (id: number) =>
      d
        .prepare(`SELECT ${POST_COLS} FROM posts WHERE site_id = ? AND id = ?`)
        .bind(siteId, id)
        .first<PostRecord>(),

    termIds: async (postId: number) =>
      (
        await d
          .prepare('SELECT term_id AS id FROM post_terms WHERE site_id = ? AND post_id = ?')
          .bind(siteId, postId)
          .all<{ id: number }>()
      ).results.map((r) => r.id),

    /** Editable meta only: `_`-prefixed keys are internal (layout overrides, structured data). */
    meta: async (postId: number) => {
      const { results } = await d
        .prepare(
          "SELECT meta_key AS k, meta_value AS v FROM post_meta WHERE site_id = ? AND post_id = ? AND meta_key NOT LIKE '\\_%' ESCAPE '\\'",
        )
        .bind(siteId, postId)
        .all<{ k: string; v: string | null }>();
      return Object.fromEntries(results.map((r) => [r.k, r.v ?? '']));
    },

    seo: (postId: number) =>
      d
        .prepare(
          `SELECT title, description, focus_keywords AS focusKeywords, canonical, robots, schema_type AS schemaType,
                  cornerstone, primary_term_id AS primaryTermId, analysis, og, twitter, breadcrumb_title AS breadcrumbTitle
           FROM seo_meta WHERE site_id = ? AND object_type = 'post' AND object_id = ?`,
        )
        .bind(siteId, postId)
        .first<Record<string, unknown>>(),

    /** Terms by id with their taxonomy's object types (unknown / other-site ids are simply absent). */
    termsForAssign: async (ids: number[]) =>
      ids.length
        ? (
            await d
              .prepare(
                `SELECT t.id, t.taxonomy, t.path, x.rewrite_base AS base, x.object_types AS objectTypes
                 FROM terms t JOIN taxonomies x ON x.site_id = t.site_id AND x.name = t.taxonomy
                 WHERE t.site_id = ? AND t.id IN (SELECT value FROM json_each(?))`,
              )
              .bind(siteId, JSON.stringify(ids))
              .all<{ id: number; taxonomy: string; path: string; base: string; objectTypes: string }>()
          ).results
        : [],

    defaultCategory: () =>
      d
        .prepare(
          `SELECT t.id, t.path, x.rewrite_base AS base FROM terms t
           JOIN taxonomies x ON x.site_id = t.site_id AND x.name = t.taxonomy
           WHERE t.site_id = ? AND t.taxonomy = 'category' AND t.slug = 'uncategorized'`,
        )
        .bind(siteId)
        .first<{ id: number; path: string; base: string }>(),

    /** Ancestor chain of `id` (root first), including `id` itself. Bounded depth; cycles stop at the bound. */
    ancestors: async (id: number) =>
      (
        await d
          .prepare(
            `WITH RECURSIVE anc(id, parent_id, slug, type, depth) AS (
               SELECT id, parent_id, slug, type, 0 FROM posts WHERE site_id = ?1 AND id = ?2
               UNION ALL
               SELECT p.id, p.parent_id, p.slug, p.type, anc.depth + 1 FROM posts p
               JOIN anc ON p.site_id = ?1 AND p.id = anc.parent_id WHERE anc.depth < 20
             ) SELECT id, slug, type FROM anc ORDER BY depth DESC`,
          )
          .bind(siteId, id)
          .all<{ id: number; slug: string; type: string }>()
      ).results,

    hasChildren: async (id: number) =>
      !!(await d
        .prepare('SELECT 1 AS x FROM posts WHERE site_id = ? AND parent_id = ? LIMIT 1')
        .bind(siteId, id)
        .first()),

    /** `slug`, or `slug-N` with the smallest free N, among siblings (posts_slug index). */
    freeSlug: async (
      type: string,
      parentId: number | null,
      locale: string | null,
      slug: string,
      excludeId: number,
    ) => {
      const { results } = await d
        .prepare(
          `SELECT slug FROM posts WHERE site_id = ? AND type = ? AND IFNULL(parent_id, 0) = ? AND IFNULL(locale, '') = ?
             AND (slug = ? OR (slug >= ? AND slug < ?)) AND id != ?`,
        )
        .bind(siteId, type, parentId ?? 0, locale ?? '', slug, `${slug}-`, `${slug}.`, excludeId)
        .all<{ slug: string }>();
      const taken = new Set(results.map((r) => r.slug));
      if (!taken.has(slug)) return slug;
      for (let n = 2; ; n++) {
        const s = `${slug.slice(0, 190)}-${n}`;
        if (!taken.has(s)) return s;
      }
    },

    /** Who else owns a URL path: another post or a term archive. */
    pathOwner: (path: string, excludeId: number) =>
      d
        .prepare(
          `SELECT 'post' AS kind, id FROM posts WHERE site_id = ?1 AND path = ?2 AND id != ?3
           UNION ALL SELECT 'term', id FROM terms WHERE site_id = ?1 AND path = ?2 LIMIT 1`,
        )
        .bind(siteId, path, excludeId)
        .first<{ kind: 'post' | 'term'; id: number }>(),

    /** Same-site existence check for referenced posts (with their type) and media. */
    existing: async (postIds: number[], mediaIds: number[]) => {
      const [p, m] = await Promise.all([
        postIds.length
          ? d
              .prepare(
                'SELECT id, type FROM posts WHERE site_id = ? AND id IN (SELECT value FROM json_each(?))',
              )
              .bind(siteId, JSON.stringify(postIds))
              .all<{ id: number; type: string }>()
          : { results: [] },
        mediaIds.length
          ? d
              .prepare('SELECT id FROM media WHERE site_id = ? AND id IN (SELECT value FROM json_each(?))')
              .bind(siteId, JSON.stringify(mediaIds))
              .all<{ id: number }>()
          : { results: [] },
      ]);
      return {
        posts: new Map(p.results.map((r) => [r.id, r.type])),
        media: new Set(m.results.map((r) => r.id)),
      };
    },

    /**
     * Admin list. Keyset pagination on (updated_at, id) DESC.
     * - one status: posts_admin(site_id, type, status, updated_at DESC)
     * - all but trash: posts_recent(site_id, type, updated_at DESC)
     */
    list: async (o: {
      type: string;
      status?: PostStatus;
      authorId?: number;
      search?: string;
      cursor?: { updatedAt: number; id: number };
      limit: number;
    }) => {
      const where = ['site_id = ?', 'type = ?'];
      const params: unknown[] = [siteId, o.type];
      if (o.status) {
        where.push('status = ?');
        params.push(o.status);
      } else where.push("status != 'trash'");
      if (o.authorId) {
        where.push('author_id = ?');
        params.push(o.authorId);
      }
      if (o.search) {
        where.push("title LIKE ? ESCAPE '\\'");
        params.push(`%${likeEscape(o.search)}%`);
      }
      if (o.cursor) {
        where.push('(updated_at < ? OR (updated_at = ? AND id < ?))');
        params.push(o.cursor.updatedAt, o.cursor.updatedAt, o.cursor.id);
      }
      const { results } = await d
        .prepare(
          `SELECT ${LIST_COLS} FROM posts WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT ?`,
        )
        .bind(...params, o.limit)
        .all<Omit<PostRecord, 'content' | 'excerpt'>>();
      return results;
    },

    counts: async (type: string, authorId?: number) => {
      const { results } = await d
        .prepare(
          `SELECT status, COUNT(*) AS n FROM posts WHERE site_id = ? AND type = ?${authorId ? ' AND author_id = ?' : ''} GROUP BY status`,
        )
        .bind(...(authorId ? [siteId, type, authorId] : [siteId, type]))
        .all<{ status: PostStatus; n: number }>();
      return Object.fromEntries(results.map((r) => [r.status, r.n])) as Partial<Record<PostStatus, number>>;
    },

    revisions: async (postId: number) =>
      (
        await d
          .prepare(
            `SELECT id, kind, author_id AS authorId, title, created_at AS createdAt FROM post_revisions
             WHERE site_id = ? AND post_id = ? ORDER BY created_at DESC, id DESC LIMIT 100`,
          )
          .bind(siteId, postId)
          .all<RevisionSummary>()
      ).results,

    revision: (postId: number, id: number) =>
      d
        .prepare(
          `SELECT id, kind, author_id AS authorId, title, excerpt, content, seo, meta, created_at AS createdAt
           FROM post_revisions WHERE site_id = ? AND post_id = ? AND id = ?`,
        )
        .bind(siteId, postId, id)
        .first<RevisionRecord>(),

    autosave: (postId: number, userId: number) =>
      d
        .prepare(
          `SELECT id, kind, author_id AS authorId, title, excerpt, content, seo, meta, created_at AS createdAt
           FROM post_revisions WHERE site_id = ? AND post_id = ? AND author_id = ? AND kind = 'autosave'`,
        )
        .bind(siteId, postId, userId)
        .first<RevisionRecord>(),

    // ───────────── statements (for one batch) ─────────────

    /**
     * Optimistic-concurrency guard, first in the batch. If the row changed since it was read, this
     * UPDATE matches it and violates the status CHECK, which aborts the whole batch (mapped to 409).
     */
    guard: (id: number, updatedAt: number) =>
      d
        .prepare("UPDATE posts SET status = 'stale-write' WHERE site_id = ? AND id = ? AND updated_at != ?")
        .bind(siteId, id, updatedAt),

    insert: (r: PostRowInput, now: number) =>
      d
        .prepare(
          `INSERT INTO posts (site_id, type, status, slug, path, parent_id, menu_order, title, excerpt, content,
             content_html, content_text, word_count, author_id, featured_media_id, template, locale, translation_group,
             comment_status, published_at, scheduled_for, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${SAVED_COLS}`,
        )
        .bind(siteId, ...rowValues(r), now, now),

    update: (id: number, r: PostRowInput, updatedAt: number) =>
      d
        .prepare(
          `UPDATE posts SET type = ?, status = ?, slug = ?, path = ?, parent_id = ?, menu_order = ?, title = ?,
             excerpt = ?, content = ?, content_html = ?, content_text = ?, word_count = ?, author_id = ?,
             featured_media_id = ?, template = ?, locale = ?, translation_group = ?, comment_status = ?,
             published_at = ?, scheduled_for = ?, updated_at = ?
           WHERE site_id = ? AND id = ? RETURNING ${SAVED_COLS}`,
        )
        .bind(...rowValues(r), updatedAt, siteId, id),

    insertRevision: (
      ref: PostRef,
      kind: 'revision' | 'autosave',
      rev: {
        authorId: number;
        title: string;
        excerpt: string | null;
        content: string;
        seo: string | null;
        meta: string | null;
      },
      now: number,
    ) =>
      d
        .prepare(
          `INSERT INTO post_revisions (site_id, post_id, kind, author_id, title, excerpt, content, seo, meta, created_at)
           SELECT site_id, id, ?, ?, ?, ?, ?, ?, ?, ? FROM posts WHERE site_id = ? AND id = ${idSql(ref)}
           ON CONFLICT (site_id, post_id, author_id) WHERE kind = 'autosave' DO UPDATE SET
             title = excluded.title, excerpt = excluded.excerpt, content = excluded.content,
             seo = excluded.seo, meta = excluded.meta, created_at = excluded.created_at`,
        )
        .bind(kind, rev.authorId, rev.title, rev.excerpt, rev.content, rev.seo, rev.meta, now, siteId),

    /** Keeps the newest `keep` revisions of a post. */
    pruneRevisions: (id: number, keep: number) =>
      d
        .prepare(
          `DELETE FROM post_revisions WHERE site_id = ?1 AND post_id = ?2 AND kind = 'revision' AND id NOT IN (
             SELECT id FROM post_revisions WHERE site_id = ?1 AND post_id = ?2 AND kind = 'revision'
             ORDER BY created_at DESC, id DESC LIMIT ?3)`,
        )
        .bind(siteId, id, keep),

    deleteAutosave: (id: number, userId: number) =>
      d
        .prepare(
          "DELETE FROM post_revisions WHERE site_id = ? AND post_id = ? AND author_id = ? AND kind = 'autosave'",
        )
        .bind(siteId, id, userId),

    /** Replaces the post's public meta keys ("_"-prefixed internal keys are kept). */
    replaceMeta: (ref: PostRef, values: Record<string, string>) => [
      d
        .prepare(
          `DELETE FROM post_meta WHERE site_id = ? AND post_id = ${idSql(ref)} AND meta_key NOT LIKE '\\_%' ESCAPE '\\'`,
        )
        .bind(siteId),
      d
        .prepare(
          `INSERT INTO post_meta (site_id, post_id, meta_key, meta_value)
           SELECT p.site_id, p.id, j.key, j.value FROM posts p, json_each(?) j WHERE p.site_id = ? AND p.id = ${idSql(ref)}`,
        )
        .bind(JSON.stringify(values), siteId),
    ],

    /** Replaces term assignments; only terms of this site are linked (JOIN on site_id). */
    replaceTerms: (ref: PostRef, termIds: number[], isPublic: boolean, sortAt: number | null) => [
      d.prepare(`DELETE FROM post_terms WHERE site_id = ? AND post_id = ${idSql(ref)}`).bind(siteId),
      d
        .prepare(
          `INSERT INTO post_terms (site_id, term_id, post_id, is_public, sort_at)
           SELECT t.site_id, t.id, p.id, ?, ? FROM terms t JOIN posts p ON p.site_id = t.site_id AND p.id = ${idSql(ref)}
           WHERE t.site_id = ? AND t.id IN (SELECT value FROM json_each(?))`,
        )
        .bind(isPublic ? 1 : 0, sortAt, siteId, JSON.stringify(termIds)),
    ],

    recountTerms: (ids: number[]) =>
      d
        .prepare(
          `UPDATE terms SET post_count = (SELECT COUNT(*) FROM post_terms pt
             WHERE pt.site_id = terms.site_id AND pt.term_id = terms.id AND pt.is_public = 1)
           WHERE site_id = ? AND id IN (SELECT value FROM json_each(?))`,
        )
        .bind(siteId, JSON.stringify(ids)),

    upsertSeo: (ref: PostRef, s: SeoInput, now: number) =>
      d
        .prepare(
          `INSERT INTO seo_meta (site_id, object_type, object_id, title, description, focus_keywords, canonical, robots,
             schema_type, cornerstone, primary_term_id, analysis, og, twitter, breadcrumb_title, updated_at)
           SELECT site_id, 'post', id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM posts WHERE site_id = ? AND id = ${idSql(ref)}
           ON CONFLICT (site_id, object_type, object_id) DO UPDATE SET title = excluded.title,
             description = excluded.description, focus_keywords = excluded.focus_keywords,
             canonical = excluded.canonical, robots = excluded.robots, schema_type = excluded.schema_type,
             cornerstone = excluded.cornerstone, primary_term_id = excluded.primary_term_id,
             analysis = excluded.analysis, og = excluded.og, twitter = excluded.twitter,
             breadcrumb_title = excluded.breadcrumb_title, updated_at = excluded.updated_at`,
        )
        .bind(
          s.title || null,
          s.description || null,
          s.focusKeywords?.length ? JSON.stringify(s.focusKeywords) : null,
          s.canonical ?? null,
          s.robots ? JSON.stringify(s.robots) : null,
          s.schemaType ?? null,
          s.cornerstone ? 1 : 0,
          s.primaryTermId ?? null,
          s.analysis ? JSON.stringify(s.analysis) : null,
          socialJson(s.og),
          socialJson(s.twitter),
          s.breadcrumbTitle || null,
          now,
          siteId,
        ),

    /**
     * Structured facts from the content walk (FAQ pairs, video embeds, images) kept for JSON-LD and
     * image sitemaps, so the render path never re-walks the document. Underscore keys survive
     * replaceMeta.
     */
    setStructured: (ref: PostRef, value: string | null) =>
      value
        ? d
            .prepare(
              `INSERT INTO post_meta (site_id, post_id, meta_key, meta_value)
               SELECT site_id, id, '_mp_struct', ? FROM posts WHERE site_id = ? AND id = ${idSql(ref)}
               ON CONFLICT (site_id, post_id, meta_key) DO UPDATE SET meta_value = excluded.meta_value`,
            )
            .bind(value, siteId)
        : d
            .prepare(
              `DELETE FROM post_meta WHERE site_id = ? AND post_id = ${idSql(ref)} AND meta_key = '_mp_struct'`,
            )
            .bind(siteId),

    /**
     * Full-text row (published posts only). The `scope` column carries "s<site> t<type>" tokens so every
     * query is constrained to one site (migrations/0003_fts.sql).
     */
    fts: (ref: PostRef, doc: { type: string; title: string; body: string } | null) => {
      const out: D1PreparedStatement[] = [];
      if (ref !== 'new')
        out.push(
          d
            .prepare(
              `DELETE FROM posts_fts WHERE rowid = (SELECT id FROM posts WHERE site_id = ? AND id = ?)`,
            )
            .bind(siteId, ref),
        );
      if (doc)
        out.push(
          d
            .prepare(
              `INSERT INTO posts_fts (rowid, scope, title, body)
               SELECT id, ?, ?, ? FROM posts WHERE site_id = ? AND id = ${idSql(ref)}`,
            )
            .bind(`s${siteId} t${doc.type}`, doc.title, doc.body, siteId),
        );
      return out;
    },

    /** Syncs the link inventory: drops links no longer present, adds new ones (keeps check results). */
    syncLinks: (ref: PostRef, links: LinkRow[], now: number) => {
      const json = JSON.stringify(links);
      const out: D1PreparedStatement[] = [];
      if (ref !== 'new')
        out.push(
          d
            .prepare(
              `DELETE FROM links WHERE site_id = ? AND post_id = ? AND url_hash NOT IN (SELECT json_extract(value, '$.h') FROM json_each(?))`,
            )
            .bind(siteId, ref, json),
        );
      if (links.length)
        out.push(
          d
            .prepare(
              `INSERT OR IGNORE INTO links (site_id, post_id, url_hash, url, is_internal, next_check_at)
               SELECT p.site_id, p.id, json_extract(j.value, '$.h'), json_extract(j.value, '$.u'), json_extract(j.value, '$.i'), ?
               FROM posts p, json_each(?) j WHERE p.site_id = ? AND p.id = ${idSql(ref)}`,
            )
            .bind(now, json, siteId),
        );
      return out;
    },

    indexNow: (path: string, now: number) =>
      d
        .prepare('INSERT OR IGNORE INTO indexnow_queue (site_id, url, enqueued_at) VALUES (?, ?, ?)')
        .bind(siteId, path, now),

    // ───────────── trash ─────────────
    trash: (id: number, now: number) =>
      d
        .prepare(
          `UPDATE posts SET status_before_trash = status, status = 'trash', trashed_at = ?, path = NULL,
             scheduled_for = NULL, updated_at = MAX(updated_at + 1, ?)
           WHERE site_id = ? AND id = ? AND status != 'trash' RETURNING ${SAVED_COLS}`,
        )
        .bind(now, now, siteId, id),

    /** WordPress 5.6+ parity: restored posts come back as drafts. */
    untrash: (id: number, now: number) =>
      d
        .prepare(
          `UPDATE posts SET status = 'draft', trashed_at = NULL, status_before_trash = NULL,
             updated_at = MAX(updated_at + 1, ?)
           WHERE site_id = ? AND id = ? AND status = 'trash' RETURNING ${SAVED_COLS}`,
        )
        .bind(now, siteId, id),

    setTermsPublic: (id: number, isPublic: boolean) =>
      d
        .prepare('UPDATE post_terms SET is_public = ? WHERE site_id = ? AND post_id = ?')
        .bind(isPublic ? 1 : 0, siteId, id),

    clearLinks: (id: number) =>
      d.prepare('DELETE FROM links WHERE site_id = ? AND post_id = ?').bind(siteId, id),

    /**
     * Scheduled → published (cron). Every statement re-checks the post's state inside the batch, so a
     * post rescheduled or edited between selection and commit is left alone.
     */
    publishDueStatements: (id: number, now: number) => {
      const isPub = `EXISTS (SELECT 1 FROM posts WHERE site_id = ?1 AND id = ?2 AND status = 'published')`;
      return [
        d
          .prepare(
            `UPDATE posts SET status = 'published', scheduled_for = NULL, updated_at = MAX(updated_at + 1, ?3)
             WHERE site_id = ?1 AND id = ?2 AND status = 'scheduled' AND scheduled_for <= ?3`,
          )
          .bind(siteId, id, now),
        d
          .prepare(`UPDATE post_terms SET is_public = 1 WHERE site_id = ?1 AND post_id = ?2 AND ${isPub}`)
          .bind(siteId, id),
        d
          .prepare(
            `UPDATE terms SET post_count = (SELECT COUNT(*) FROM post_terms pt
               WHERE pt.site_id = terms.site_id AND pt.term_id = terms.id AND pt.is_public = 1)
             WHERE site_id = ?1 AND id IN (SELECT term_id FROM post_terms WHERE site_id = ?1 AND post_id = ?2)`,
          )
          .bind(siteId, id),
        d
          .prepare(
            `DELETE FROM posts_fts WHERE rowid = (SELECT id FROM posts WHERE site_id = ?1 AND id = ?2)`,
          )
          .bind(siteId, id),
        d
          .prepare(
            `INSERT INTO posts_fts (rowid, scope, title, body)
             SELECT id, 's' || site_id || ' t' || type, title, IFNULL(content_text, '') FROM posts
             WHERE site_id = ?1 AND id = ?2 AND status = 'published'`,
          )
          .bind(siteId, id),
        d
          .prepare(
            `INSERT OR IGNORE INTO indexnow_queue (site_id, url, enqueued_at)
             SELECT site_id, path, ?3 FROM posts WHERE site_id = ?1 AND id = ?2 AND status = 'published' AND path IS NOT NULL`,
          )
          .bind(siteId, id, now),
      ];
    },

    /** Permanent delete of a trashed post and everything that hangs off it. Children move up a level. */
    destroyStatements: (post: { id: number; parentId: number | null }) => [
      d
        .prepare('UPDATE posts SET parent_id = ? WHERE site_id = ? AND parent_id = ?')
        .bind(post.parentId, siteId, post.id),
      d.prepare('DELETE FROM post_meta WHERE site_id = ? AND post_id = ?').bind(siteId, post.id),
      d.prepare('DELETE FROM post_terms WHERE site_id = ? AND post_id = ?').bind(siteId, post.id),
      d.prepare('DELETE FROM post_revisions WHERE site_id = ? AND post_id = ?').bind(siteId, post.id),
      d
        .prepare("DELETE FROM seo_meta WHERE site_id = ? AND object_type = 'post' AND object_id = ?")
        .bind(siteId, post.id),
      d.prepare('DELETE FROM links WHERE site_id = ? AND post_id = ?').bind(siteId, post.id),
      d.prepare('DELETE FROM comments WHERE site_id = ? AND post_id = ?').bind(siteId, post.id),
      d
        .prepare(`DELETE FROM posts_fts WHERE rowid = (SELECT id FROM posts WHERE site_id = ? AND id = ?)`)
        .bind(siteId, post.id),
      d
        .prepare("DELETE FROM posts WHERE site_id = ? AND id = ? AND status = 'trash' RETURNING id")
        .bind(siteId, post.id),
    ],
  };
}

function rowValues(r: PostRowInput): unknown[] {
  return [
    r.type,
    r.status,
    r.slug,
    r.path,
    r.parentId,
    r.menuOrder,
    r.title,
    r.excerpt,
    r.content,
    r.contentHtml,
    r.contentText,
    r.wordCount,
    r.authorId,
    r.featuredMediaId,
    r.template,
    r.locale,
    r.translationGroup,
    r.commentStatus,
    r.publishedAt,
    r.scheduledFor,
  ];
}

export type PostsDal = ReturnType<typeof postsDal>;

function socialJson(o: SeoInput['og'] | SeoInput['twitter']): string | null {
  if (!o) return null;
  const v = {
    title: o.title || undefined,
    description: o.description || undefined,
    imageId: (o as SeoInput['og'])?.imageId ?? undefined,
  };
  return v.title || v.description || v.imageId ? JSON.stringify(v) : null;
}
