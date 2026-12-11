/**
 * SEO data access: sitemap/llms reads (public, cached documents only), the redirect manager, the
 * 404 log and per-term SEO fields. Site-scoped like every DAL: each statement binds site_id first.
 */
import type { D1Handle } from './model';

/** Sitemap chunk size: well under the protocol's 50,000 and small enough for one cheap D1 read. */
export const SITEMAP_CHUNK = 2000;

/** Published, indexable posts with their own canonical (params: siteId, type, origin). */
const INDEXABLE_POSTS = `FROM posts p
  LEFT JOIN seo_meta s ON s.site_id = p.site_id AND s.object_type = 'post' AND s.object_id = p.id
  WHERE p.site_id = ? AND p.type = ? AND p.status = 'published' AND p.path IS NOT NULL
    AND (s.robots IS NULL OR json_extract(s.robots, '$.index') IS NOT 0)
    AND (s.canonical IS NULL OR s.canonical = ? || p.path)`;

const INDEXABLE_TERMS = `FROM terms t
  LEFT JOIN seo_meta s ON s.site_id = t.site_id AND s.object_type = 'term' AND s.object_id = t.id
  WHERE t.site_id = ? AND t.taxonomy = ? AND t.post_count > 0
    AND (s.robots IS NULL OR json_extract(s.robots, '$.index') IS NOT 0)
    AND (s.canonical IS NULL OR s.canonical = ? || t.path)`;

export interface SitemapPostRow {
  id: number;
  path: string;
  updatedAt: number;
  mKey: string | null;
  mAlt: string | null;
  struct: string | null;
}

export function sitemapDal(d: D1Handle, siteId: number) {
  return {
    /** Per-chunk counts and lastmod for one post type (same filter and order as `postChunk`). */
    postChunks: (type: string, origin: string) =>
      d
        .prepare(
          `SELECT (rn - 1) / ${SITEMAP_CHUNK} + 1 AS chunk, count(*) AS n, max(updatedAt) AS lastmod FROM (
             SELECT p.updated_at AS updatedAt, row_number() OVER (ORDER BY p.id) AS rn ${INDEXABLE_POSTS}
           ) GROUP BY chunk ORDER BY chunk`,
        )
        .bind(siteId, type, origin),
    postChunk: (type: string, origin: string, chunk: number) =>
      d
        .prepare(
          `SELECT p.id, p.path, p.updated_at AS updatedAt, m.storage_key AS mKey, m.alt AS mAlt,
             (SELECT meta_value FROM post_meta pm WHERE pm.site_id = p.site_id AND pm.post_id = p.id
                AND pm.meta_key = '_mp_struct') AS struct
           ${INDEXABLE_POSTS.replace('FROM posts p', 'FROM posts p LEFT JOIN media m ON m.site_id = p.site_id AND m.id = p.featured_media_id')}
           ORDER BY p.id LIMIT ${SITEMAP_CHUNK} OFFSET ?`,
        )
        .bind(siteId, type, origin, (chunk - 1) * SITEMAP_CHUNK),
    lastModified: (type: string) =>
      d
        .prepare(
          "SELECT max(updated_at) AS lastmod FROM posts WHERE site_id = ? AND type = ? AND status = 'published'",
        )
        .bind(siteId, type),
    termCount: (taxonomy: string, origin: string) =>
      d.prepare(`SELECT count(*) AS n ${INDEXABLE_TERMS}`).bind(siteId, taxonomy, origin),
    termChunk: (taxonomy: string, origin: string, chunk: number) =>
      d
        .prepare(
          `SELECT t.path,
             (SELECT max(x.sort_at) FROM post_terms x WHERE x.site_id = t.site_id AND x.term_id = t.id
                AND x.is_public = 1) AS lastmod
           ${INDEXABLE_TERMS} ORDER BY t.id LIMIT ${SITEMAP_CHUNK} OFFSET ?`,
        )
        .bind(siteId, taxonomy, origin, (chunk - 1) * SITEMAP_CHUNK),
    authors: () =>
      d
        .prepare(
          `SELECT a.author_slug AS slug, max(p.updated_at) AS lastmod
           FROM posts p JOIN authors a ON a.site_id = p.site_id AND a.user_id = p.author_id
           WHERE p.site_id = ? AND p.status = 'published' AND p.type = 'post' AND a.author_slug IS NOT NULL
           GROUP BY a.author_slug ORDER BY a.author_slug LIMIT ${SITEMAP_CHUNK}`,
        )
        .bind(siteId),
    /** llms.txt: newest entries of one type with their SEO description. */
    llmsEntries: (type: string, origin: string, limit: number) =>
      d
        .prepare(
          `SELECT p.title, p.path, COALESCE(s.description, p.excerpt, substr(p.content_text, 1, 300)) AS summary
           ${INDEXABLE_POSTS} ORDER BY p.published_at DESC, p.id DESC LIMIT ?`,
        )
        .bind(siteId, type, origin, limit),
  };
}

// ── admin: redirects ─────────────────────────────────────────────────────────────────────

export interface RedirectRow {
  id: number;
  source: string;
  match: 'exact' | 'prefix' | 'regex';
  target: string | null;
  status: number;
  origin: string;
  active: number;
  hits: number;
  lastHitAt: number | null;
  note: string | null;
  createdAt: number;
}

const REDIRECT_COLS = `id, source, match, target, status, origin, active, hits, last_hit_at AS lastHitAt, note,
  created_at AS createdAt`;

export interface RedirectInput {
  source: string;
  match: 'exact' | 'prefix' | 'regex';
  target: string | null;
  status: 301 | 302 | 307 | 308 | 410;
  active: boolean;
  note: string | null;
}

export function seoDal(d: D1Handle, siteId: number) {
  return {
    listRedirects: (q: string, match: string | null, limit: number, offset: number) => {
      const like = q ? `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
      const where = `site_id = ?${like ? " AND (source LIKE ? ESCAPE '\\' OR target LIKE ? ESCAPE '\\')" : ''}${
        match ? ' AND match = ?' : ''
      }`;
      const params = [siteId, ...(like ? [like, like] : []), ...(match ? [match] : [])];
      return [
        d
          .prepare(`SELECT ${REDIRECT_COLS} FROM redirects WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
          .bind(...params, limit, offset),
        d.prepare(`SELECT count(*) AS n FROM redirects WHERE ${where}`).bind(...params),
      ] as const;
    },
    getRedirect: (id: number) =>
      d
        .prepare(`SELECT ${REDIRECT_COLS} FROM redirects WHERE site_id = ? AND id = ?`)
        .bind(siteId, id)
        .first<RedirectRow>(),
    /** Another active rule with the same source + match (exact sources are also unique-indexed). */
    duplicate: (source: string, match: string, exceptId: number) =>
      d
        .prepare('SELECT id FROM redirects WHERE site_id = ? AND source = ? AND match = ? AND id != ?')
        .bind(siteId, source, match, exceptId)
        .first<{ id: number }>(),
    countRegex: () =>
      d
        .prepare("SELECT count(*) AS n FROM redirects WHERE site_id = ? AND match = 'regex'")
        .bind(siteId)
        .first<{ n: number }>(),
    countAll: () =>
      d.prepare('SELECT count(*) AS n FROM redirects WHERE site_id = ?').bind(siteId).first<{ n: number }>(),
    insertRedirect: (r: RedirectInput, origin: string, userId: number | null, now: number) =>
      d
        .prepare(
          `INSERT INTO redirects (site_id, source, match, target, status, origin, active, note, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${REDIRECT_COLS}`,
        )
        .bind(siteId, r.source, r.match, r.target, r.status, origin, r.active ? 1 : 0, r.note, userId, now),
    updateRedirect: (id: number, r: RedirectInput) =>
      d
        .prepare(
          `UPDATE redirects SET source = ?, match = ?, target = ?, status = ?, active = ?, note = ?
           WHERE site_id = ? AND id = ? RETURNING ${REDIRECT_COLS}`,
        )
        .bind(r.source, r.match, r.target, r.status, r.active ? 1 : 0, r.note, siteId, id),
    deleteRedirects: (ids: number[]) =>
      d
        .prepare('DELETE FROM redirects WHERE site_id = ? AND id IN (SELECT value FROM json_each(?))')
        .bind(siteId, JSON.stringify(ids)),
    /** The 404 a new redirect answers is no longer a 404. */
    resolveNotFound: (path: string) =>
      d.prepare('DELETE FROM not_found_log WHERE site_id = ? AND path = ?').bind(siteId, path),
    /** Published post or term at a path (a redirect from a live URL would never fire). */
    liveAt: (path: string) =>
      d
        .prepare(
          `SELECT 'post' AS kind FROM posts WHERE site_id = ? AND path = ? AND status = 'published'
           UNION ALL SELECT 'term' FROM terms WHERE site_id = ? AND path = ? LIMIT 1`,
        )
        .bind(siteId, path, siteId, path)
        .first<{ kind: string }>(),

    // ── 404 log ──
    listNotFound: (order: 'hits' | 'recent', limit: number, offset: number) => [
      d
        .prepare(
          `SELECT path, hits, first_seen AS firstSeen, last_seen AS lastSeen, last_referrer AS referrer
           FROM not_found_log WHERE site_id = ? ORDER BY ${order === 'hits' ? 'hits DESC' : 'last_seen DESC'}
           LIMIT ? OFFSET ?`,
        )
        .bind(siteId, limit, offset),
      d.prepare('SELECT count(*) AS n FROM not_found_log WHERE site_id = ?').bind(siteId),
    ],
    deleteNotFound: (paths: string[]) =>
      d
        .prepare('DELETE FROM not_found_log WHERE site_id = ? AND path IN (SELECT value FROM json_each(?))')
        .bind(siteId, JSON.stringify(paths)),
    clearNotFound: () => d.prepare('DELETE FROM not_found_log WHERE site_id = ?').bind(siteId),

    // ── term SEO ──
    termSeo: (termId: number) =>
      d
        .prepare(
          `SELECT title, description, canonical, robots FROM seo_meta
           WHERE site_id = ? AND object_type = 'term' AND object_id = ?`,
        )
        .bind(siteId, termId)
        .first<{
          title: string | null;
          description: string | null;
          canonical: string | null;
          robots: string | null;
        }>(),
    upsertTermSeo: (
      termId: number,
      s: {
        title: string | null;
        description: string | null;
        canonical: string | null;
        robots: string | null;
      },
      now: number,
    ) =>
      d
        .prepare(
          `INSERT INTO seo_meta (site_id, object_type, object_id, title, description, canonical, robots, updated_at)
           SELECT site_id, 'term', id, ?, ?, ?, ?, ? FROM terms WHERE site_id = ? AND id = ?
           ON CONFLICT (site_id, object_type, object_id) DO UPDATE SET title = excluded.title,
             description = excluded.description, canonical = excluded.canonical, robots = excluded.robots,
             updated_at = excluded.updated_at`,
        )
        .bind(s.title, s.description, s.canonical, s.robots, now, siteId, termId),
  };
}

// ── public: regex redirects and the batched counters ─────────────────────────────────────

export function redirectRuntimeDal(d: D1Handle, siteId: number) {
  return {
    regexRules: () =>
      d
        .prepare(
          `SELECT id, source, target, status FROM redirects WHERE site_id = ? AND active = 1 AND match = 'regex'
           ORDER BY id LIMIT 500`,
        )
        .bind(siteId),
    /** One upsert per path; `hits = hits + n` so a flush of many requests is one write. */
    notFoundUpsert: (path: string, n: number, at: number, referrer: string | null) =>
      d
        .prepare(
          `INSERT INTO not_found_log (site_id, path, hits, first_seen, last_seen, last_referrer) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (site_id, path) DO UPDATE SET hits = hits + excluded.hits, last_seen = excluded.last_seen,
             last_referrer = COALESCE(excluded.last_referrer, last_referrer)`,
        )
        .bind(siteId, path, n, at, at, referrer),
    redirectHits: (id: number, n: number, at: number) =>
      d
        .prepare('UPDATE redirects SET hits = hits + ?, last_hit_at = ? WHERE site_id = ? AND id = ?')
        .bind(n, at, siteId, id),
  };
}
