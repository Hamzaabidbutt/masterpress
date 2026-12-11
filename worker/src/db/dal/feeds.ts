/**
 * Feed reads (public, cached documents only): the newest published items of a type, a term or an
 * author, each on the same index as the matching archive page. Site-scoped like every DAL.
 */
import type { D1Handle } from './model';

export interface FeedRow {
  id: number;
  title: string;
  path: string;
  excerpt: string | null;
  lead: string | null;
  html: string | null;
  publishedAt: number;
  updatedAt: number;
  authorName: string | null;
  authorSlug: string | null;
  mKey: string | null;
  /** JSON array of term names (every taxonomy). */
  terms: string | null;
}

/** `?` 1 = include the full HTML (1) or not (0), so summary feeds never read the large column. */
const COLS = `p.id, p.title, p.path, p.excerpt, substr(p.content_text, 1, 400) AS lead,
  CASE WHEN ? THEN p.content_html END AS html,
  p.published_at AS publishedAt, p.updated_at AS updatedAt,
  a.display_name AS authorName, a.author_slug AS authorSlug, m.storage_key AS mKey,
  (SELECT json_group_array(t.name) FROM post_terms pt JOIN terms t ON t.site_id = pt.site_id AND t.id = pt.term_id
    WHERE pt.site_id = p.site_id AND pt.post_id = p.id) AS terms`;

const JOINS = `LEFT JOIN authors a ON a.site_id = p.site_id AND a.user_id = p.author_id
  LEFT JOIN media m ON m.site_id = p.site_id AND m.id = p.featured_media_id`;

/** Feed SQL, exported for the query-plan tests. Params: full(0|1), siteId, filter, limit. */
export const FEED_SQL = {
  /** posts_public(site_id, type, status, published_at DESC) */
  byType: `SELECT ${COLS} FROM posts p ${JOINS}
    WHERE p.site_id = ? AND p.type = ? AND p.status = 'published' AND p.path IS NOT NULL
    ORDER BY p.published_at DESC, p.id DESC LIMIT ?`,
  /** post_terms(site_id, term_id, is_public, sort_at) */
  byTerm: `SELECT ${COLS} FROM post_terms x JOIN posts p ON p.site_id = x.site_id AND p.id = x.post_id ${JOINS}
    WHERE x.site_id = ? AND x.term_id = ? AND x.is_public = 1 AND p.path IS NOT NULL
    ORDER BY x.sort_at DESC, x.post_id DESC LIMIT ?`,
  /** posts_author(site_id, author_id, status, published_at DESC) */
  byAuthor: `SELECT ${COLS} FROM posts p ${JOINS}
    WHERE p.site_id = ? AND p.author_id = ? AND p.status = 'published' AND p.type = 'post' AND p.path IS NOT NULL
    ORDER BY p.published_at DESC, p.id DESC LIMIT ?`,
};

export function feedDal(d: D1Handle, siteId: number) {
  const run = (sql: string, filter: string | number, limit: number, full: boolean) =>
    d.prepare(sql).bind(full ? 1 : 0, siteId, filter, limit);
  return {
    byType: (type: string, limit: number, full: boolean) => run(FEED_SQL.byType, type, limit, full),
    byTerm: (termId: number, limit: number, full: boolean) => run(FEED_SQL.byTerm, termId, limit, full),
    byAuthor: (userId: number, limit: number, full: boolean) => run(FEED_SQL.byAuthor, userId, limit, full),
  };
}
