/**
 * Read-only queries for public rendering (raw D1, site-scoped, every one on an index).
 * Only the render path (cache MISS or stale R2 copy) reaches these; cache hits never touch D1.
 * Statements are returned unexecuted so callers batch them into as few round trips as possible.
 */
import type { D1Handle } from './model';

export interface MediaCols {
  mKey: string | null;
  mW: number | null;
  mH: number | null;
  mAlt: string | null;
  mVariants: string | null;
  mLqip: string | null;
}

export interface CardRow extends MediaCols {
  id: number;
  type: string;
  title: string;
  path: string;
  excerpt: string | null;
  lead: string | null;
  publishedAt: number;
  updatedAt: number;
  wordCount: number;
  authorName: string | null;
  authorSlug: string | null;
  /** JSON array of {id,name,path} (categories). */
  cats: string | null;
}

export interface SingleRow extends CardRow {
  status: string;
  parentId: number | null;
  contentHtml: string | null;
  authorBio: string | null;
  locale: string | null;
  commentStatus: 'open' | 'closed';
  translationGroup: number | null;
  /** The author's user id (author archive URL / JSON-LD person). */
  authorId: number;
}

export interface TermRow {
  id: number;
  taxonomy: string;
  name: string;
  slug: string;
  description: string | null;
  path: string;
  parentId: number | null;
  postCount: number;
}

const MEDIA = `m.storage_key AS mKey, m.width AS mW, m.height AS mH, m.alt AS mAlt, m.variants AS mVariants, m.lqip AS mLqip`;

/** Card columns; `p` = posts, `a` = authors, `m` = featured media. */
const CARD = `p.id, p.type, p.title, p.path, p.excerpt, substr(p.content_text, 1, 600) AS lead,
  p.published_at AS publishedAt, p.updated_at AS updatedAt, p.word_count AS wordCount,
  a.display_name AS authorName, a.author_slug AS authorSlug, ${MEDIA},
  (SELECT json_group_array(json_object('id', t.id, 'name', t.name, 'path', t.path))
     FROM post_terms pt JOIN terms t ON t.site_id = pt.site_id AND t.id = pt.term_id
    WHERE pt.site_id = p.site_id AND pt.post_id = p.id AND t.taxonomy = 'category') AS cats`;

const SINGLE_EXTRA =
  'p.locale, p.translation_group AS translationGroup, p.author_id AS authorId, p.comment_status AS commentStatus';

const JOINS = `LEFT JOIN authors a ON a.site_id = p.site_id AND a.user_id = p.author_id
  LEFT JOIN media m ON m.site_id = p.site_id AND m.id = p.featured_media_id`;

/**
 * Public search. The FTS5 scope token pins the site; BM25 is computed and sorted inside FTS5 with a title
 * match worth ten body matches (`scope` carries no weight). CROSS JOIN keeps the ranked page as the outer
 * loop, so each post is reached by primary key (a plain JOIN lets SQLite walk every post of the site).
 */
export const SEARCH_SQL = {
  search: `SELECT ${CARD} FROM (
      SELECT rowid AS rid, rank FROM posts_fts
      WHERE posts_fts MATCH ? AND rank MATCH 'bm25(0.0, 10.0, 1.0)'
      ORDER BY rank LIMIT ? OFFSET ?
    ) f
    CROSS JOIN posts p ON p.site_id = ? AND p.id = f.rid ${JOINS}
    WHERE p.status = 'published' ORDER BY f.rank`,
  count: 'SELECT count(*) AS n FROM (SELECT 1 FROM posts_fts WHERE posts_fts MATCH ? LIMIT ?)',
} as const;

export function publicDal(d: D1Handle, siteId: number) {
  return {
    /** Versions as of this read (stamps are taken from D1, never from the isolate's copy). */
    versions: (control: D1Handle) =>
      control
        .prepare(
          'SELECT content_version AS cv, listing_versions AS lv, render_generation AS gen, config_version AS cfg FROM sites WHERE id = ?',
        )
        .bind(siteId),

    // ── theme data (per render generation) ──
    settings: (keys: string[]) =>
      d
        .prepare(
          `SELECT key, value FROM settings WHERE site_id = ? AND key IN (${keys.map(() => '?').join(',')})`,
        )
        .bind(siteId, ...keys),
    parts: () =>
      d
        .prepare(
          'SELECT id, kind, name, data, conditions, hook, priority FROM theme_parts WHERE site_id = ? AND active = 1 ORDER BY kind, priority, id',
        )
        .bind(siteId),
    /** Menu items with live URLs: items pointing at unpublished posts resolve to NULL and are skipped. */
    menuItems: () =>
      d
        .prepare(
          `SELECT i.id, i.menu_id AS menuId, m.location, i.parent_id AS parentId, i.kind, i.label, i.url, i.target, i.rel,
             i.css_class AS cls,
             CASE i.kind
               WHEN 'post' THEN (SELECT json_array(p.path, p.title) FROM posts p
                                  WHERE p.site_id = i.site_id AND p.id = i.object_id AND p.status = 'published')
               WHEN 'term' THEN (SELECT json_array(t.path, t.name) FROM terms t WHERE t.site_id = i.site_id AND t.id = i.object_id)
               WHEN 'archive' THEN (SELECT json_array('/' || pt.rewrite_base, pt.label_plural) FROM post_types pt
                                     WHERE pt.site_id = i.site_id AND pt.name = i.url AND pt.has_archive = 1
                                       AND pt.public = 1 AND pt.rewrite_base != '')
             END AS ref
           FROM menu_items i JOIN menus m ON m.site_id = i.site_id AND m.id = i.menu_id
           WHERE i.site_id = ? ORDER BY i.menu_id, i.parent_id, i.position, i.id`,
        )
        .bind(siteId),
    types: () =>
      d
        .prepare(
          'SELECT name, label_plural AS label, has_archive AS hasArchive, public, rewrite_base AS base, hierarchical FROM post_types WHERE site_id = ?',
        )
        .bind(siteId),
    taxonomies: () =>
      d
        .prepare(
          'SELECT name, label_plural AS label, public, hierarchical, object_types AS objectTypes FROM taxonomies WHERE site_id = ?',
        )
        .bind(siteId),
    mediaByIds: (ids: number[]) =>
      d
        .prepare(
          `SELECT m.id, ${MEDIA} FROM media m WHERE m.site_id = ? AND m.id IN (${ids.map(() => '?').join(',')})`,
        )
        .bind(siteId, ...ids),

    // ── route resolution (one batch) ──
    postByPath: (path: string) =>
      d
        .prepare(
          `SELECT ${CARD}, p.status, p.parent_id AS parentId, p.content_html AS contentHtml, a.bio AS authorBio,
             p.comment_status AS commentStatus, ${SINGLE_EXTRA}
           FROM posts p ${JOINS} WHERE p.site_id = ? AND p.path = ? AND p.status = 'published'`,
        )
        .bind(siteId, path),
    postById: (id: number) =>
      d
        .prepare(
          `SELECT ${CARD}, p.status, p.parent_id AS parentId, p.content_html AS contentHtml, a.bio AS authorBio,
             p.comment_status AS commentStatus, ${SINGLE_EXTRA}
           FROM posts p ${JOINS} WHERE p.site_id = ? AND p.id = ? AND p.status = 'published'`,
        )
        .bind(siteId, id),
    /** Admin preview: any status except trash. Never used by the public pipeline. */
    postAnyById: (id: number) =>
      d
        .prepare(
          `SELECT ${CARD}, p.status, p.parent_id AS parentId, p.content_html AS contentHtml, a.bio AS authorBio,
             p.comment_status AS commentStatus, ${SINGLE_EXTRA}
           FROM posts p ${JOINS} WHERE p.site_id = ? AND p.id = ? AND p.status <> 'trash'`,
        )
        .bind(siteId, id),
    termByPath: (path: string) =>
      d
        .prepare(
          `SELECT id, taxonomy, name, slug, description, path, parent_id AS parentId, post_count AS postCount
           FROM terms WHERE site_id = ? AND path = ?`,
        )
        .bind(siteId, path),
    authorBySlug: (slug: string) =>
      d
        .prepare(
          'SELECT user_id AS userId, display_name AS name, author_slug AS slug, bio FROM authors WHERE site_id = ? AND author_slug = ?',
        )
        .bind(siteId, slug),
    redirectExact: (path: string) =>
      d
        .prepare(
          "SELECT id, source, target, status FROM redirects WHERE site_id = ? AND source = ? AND match = 'exact' AND active = 1",
        )
        .bind(siteId, path),
    /** Longest matching prefix redirect (`/old` covers `/old/child`). Prefix rows are few per site. */
    redirectPrefix: (path: string) =>
      d
        .prepare(
          `SELECT id, source, target, status FROM redirects WHERE site_id = ? AND active = 1 AND match = 'prefix'
             AND substr(?, 1, length(source) + 1) = source || '/' ORDER BY length(source) DESC LIMIT 1`,
        )
        .bind(siteId, path),

    // ── single post details ──
    postTerms: (postId: number) =>
      d
        .prepare(
          `SELECT t.id, t.taxonomy, t.name, t.path FROM post_terms pt JOIN terms t ON t.site_id = pt.site_id AND t.id = pt.term_id
           WHERE pt.site_id = ? AND pt.post_id = ? ORDER BY t.taxonomy, t.name`,
        )
        .bind(siteId, postId),
    /** Layout overrides and structured facts (FAQ, videos, images) stored at save time. */
    specialMeta: (postId: number) =>
      d
        .prepare(
          "SELECT meta_key AS k, meta_value AS v FROM post_meta WHERE site_id = ? AND post_id = ? AND meta_key IN ('_mp_layout', '_mp_struct')",
        )
        .bind(siteId, postId),
    /** Per-object SEO fields, with the social image override's media row joined in. */
    seo: (objectType: 'post' | 'term' | 'home', objectId: number) =>
      d
        .prepare(
          `SELECT s.title, s.description, s.canonical, s.robots, s.primary_term_id AS primaryTermId,
             s.schema_type AS schemaType, s.breadcrumb_title AS breadcrumbTitle, s.og, s.twitter,
             m.storage_key AS oKey, m.width AS oW, m.height AS oH, m.alt AS oAlt, m.variants AS oVariants
           FROM seo_meta s LEFT JOIN media m ON m.site_id = s.site_id AND m.id = json_extract(s.og, '$.imageId')
           WHERE s.site_id = ? AND s.object_type = ? AND s.object_id = ?`,
        )
        .bind(siteId, objectType, objectId),
    /** Published translations of a post (hreflang). */
    translations: (group: number) =>
      d
        .prepare(
          `SELECT id, locale, path FROM posts WHERE site_id = ? AND translation_group = ? AND status = 'published'
             AND path IS NOT NULL ORDER BY locale LIMIT 30`,
        )
        .bind(siteId, group),
    ancestors: (parentId: number) =>
      d
        .prepare(
          `WITH RECURSIVE up(id, parent_id, title, path, depth) AS (
             SELECT id, parent_id, title, path, 0 FROM posts WHERE site_id = ? AND id = ?
             UNION ALL
             SELECT p.id, p.parent_id, p.title, p.path, up.depth + 1 FROM posts p JOIN up ON p.site_id = ? AND p.id = up.parent_id
             WHERE up.depth < 20)
           SELECT title, path FROM up ORDER BY depth DESC`,
        )
        .bind(siteId, parentId, siteId),
    /** Older (prev) / newer (next) neighbour of the same type. */
    neighbour: (type: string, publishedAt: number, id: number, dir: 'prev' | 'next') =>
      d
        .prepare(
          dir === 'prev'
            ? `SELECT id, title, path FROM posts WHERE site_id = ? AND type = ? AND status = 'published'
                 AND (published_at < ? OR (published_at = ? AND id < ?)) ORDER BY published_at DESC, id DESC LIMIT 1`
            : `SELECT id, title, path FROM posts WHERE site_id = ? AND type = ? AND status = 'published'
                 AND (published_at > ? OR (published_at = ? AND id > ?)) ORDER BY published_at ASC, id ASC LIMIT 1`,
        )
        .bind(siteId, type, publishedAt, publishedAt, id),
    /** Posts sharing the most terms with `postId`, newest first among equals. */
    related: (postId: number, limit: number) =>
      d
        .prepare(
          `SELECT ${CARD} FROM posts p ${JOINS}
           JOIN (SELECT pt.post_id AS pid, count(*) AS shared, max(pt.sort_at) AS s FROM post_terms pt
                  WHERE pt.site_id = ? AND pt.is_public = 1 AND pt.post_id != ?
                    AND pt.term_id IN (SELECT term_id FROM post_terms WHERE site_id = ? AND post_id = ?)
                  GROUP BY pt.post_id ORDER BY shared DESC, s DESC LIMIT ?) r ON r.pid = p.id
           WHERE p.site_id = ? AND p.status = 'published' ORDER BY r.shared DESC, r.s DESC`,
        )
        .bind(siteId, postId, siteId, postId, limit, siteId),

    // ── listings ──
    latest: (type: string, limit: number, offset = 0) =>
      d
        .prepare(
          `SELECT ${CARD} FROM posts p ${JOINS} WHERE p.site_id = ? AND p.type = ? AND p.status = 'published'
           ORDER BY p.published_at DESC, p.id DESC LIMIT ? OFFSET ?`,
        )
        .bind(siteId, type, limit, offset),
    countType: (type: string) =>
      d
        .prepare("SELECT count(*) AS n FROM posts WHERE site_id = ? AND type = ? AND status = 'published'")
        .bind(siteId, type),
    byTerm: (termId: number, limit: number, offset: number) =>
      d
        .prepare(
          `SELECT ${CARD} FROM post_terms x JOIN posts p ON p.site_id = x.site_id AND p.id = x.post_id ${JOINS}
           WHERE x.site_id = ? AND x.term_id = ? AND x.is_public = 1
           ORDER BY x.sort_at DESC, x.post_id DESC LIMIT ? OFFSET ?`,
        )
        .bind(siteId, termId, limit, offset),
    byAuthor: (userId: number, limit: number, offset: number) =>
      d
        .prepare(
          `SELECT ${CARD} FROM posts p ${JOINS} WHERE p.site_id = ? AND p.author_id = ? AND p.status = 'published' AND p.type = 'post'
           ORDER BY p.published_at DESC, p.id DESC LIMIT ? OFFSET ?`,
        )
        .bind(siteId, userId, limit, offset),
    countAuthor: (userId: number) =>
      d
        .prepare(
          "SELECT count(*) AS n FROM posts WHERE site_id = ? AND author_id = ? AND status = 'published' AND type = 'post'",
        )
        .bind(siteId, userId),
    termList: (taxonomy: string) =>
      d
        .prepare(
          `SELECT id, taxonomy, name, slug, NULL AS description, path, parent_id AS parentId, post_count AS postCount
           FROM terms WHERE site_id = ? AND taxonomy = ? AND post_count > 0 ORDER BY name LIMIT 200`,
        )
        .bind(siteId, taxonomy),
    /** Full-text search over published posts of this site (see SEARCH_SQL). */
    search: (match: string, limit: number, offset = 0) =>
      d.prepare(SEARCH_SQL.search).bind(match, limit, offset, siteId),
    /** How many items match, counted up to `cap` (paging needs a bound, not an exact figure). */
    searchCount: (match: string, cap: number) => d.prepare(SEARCH_SQL.count).bind(match, cap),
  };
}

export type PublicDal = ReturnType<typeof publicDal>;
