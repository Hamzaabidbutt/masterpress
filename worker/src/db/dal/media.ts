/** Media rows (raw D1, site-scoped). R2 objects are handled by the API layer via @masterpress/shared/media. */
import type { D1Handle } from './model';

export interface MediaVariant {
  w: number;
  h: number | null;
  fmt: string;
  key: string;
  bytes: number;
}
export interface MediaRecord {
  id: number;
  storageKey: string;
  filename: string;
  mime: string;
  kind: 'image' | 'video' | 'audio' | 'file';
  width: number | null;
  height: number | null;
  bytes: number;
  variants: MediaVariant[];
  lqip: string | null;
  alt: string | null;
  caption: string | null;
  title: string | null;
  credit: string | null;
  uploadedBy: number | null;
  createdAt: number;
  updatedAt: number;
}

const COLS = `id, storage_key AS storageKey, filename, mime, kind, width, height, bytes, variants, lqip, alt, caption,
  title, credit, uploaded_by AS uploadedBy, created_at AS createdAt, updated_at AS updatedAt`;

type Raw = Omit<MediaRecord, 'variants'> & { variants: string };
const toRecord = (r: Raw): MediaRecord => ({ ...r, variants: JSON.parse(r.variants) as MediaVariant[] });

export function mediaDal(d: D1Handle, siteId: number) {
  if (!Number.isSafeInteger(siteId) || siteId <= 0) throw new Error('mediaDal: invalid site id');
  return {
    get: async (id: number) => {
      const r = await d
        .prepare(`SELECT ${COLS} FROM media WHERE site_id = ? AND id = ?`)
        .bind(siteId, id)
        .first<Raw>();
      return r ? toRecord(r) : null;
    },

    /** media_recent / media_kind, keyset on (created_at, id) DESC. */
    list: async (o: {
      kind?: string;
      search?: string;
      cursor?: { createdAt: number; id: number };
      limit: number;
    }) => {
      const where = ['site_id = ?'];
      const params: unknown[] = [siteId];
      if (o.kind) {
        where.push('kind = ?');
        params.push(o.kind);
      }
      if (o.search) {
        const pat = `%${o.search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
        where.push("(filename LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR alt LIKE ? ESCAPE '\\')");
        params.push(pat, pat, pat);
      }
      if (o.cursor) {
        where.push('(created_at < ? OR (created_at = ? AND id < ?))');
        params.push(o.cursor.createdAt, o.cursor.createdAt, o.cursor.id);
      }
      const { results } = await d
        .prepare(
          `SELECT ${COLS} FROM media WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .bind(...params, o.limit)
        .all<Raw>();
      return results.map(toRecord);
    },

    insert: async (m: Omit<MediaRecord, 'id' | 'createdAt' | 'updatedAt'>, now: number) => {
      const r = await d
        .prepare(
          `INSERT INTO media (site_id, storage_key, filename, mime, kind, width, height, bytes, variants, lqip, alt,
             caption, title, credit, uploaded_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COLS}`,
        )
        .bind(
          siteId,
          m.storageKey,
          m.filename,
          m.mime,
          m.kind,
          m.width,
          m.height,
          m.bytes,
          JSON.stringify(m.variants),
          m.lqip,
          m.alt,
          m.caption,
          m.title,
          m.credit,
          m.uploadedBy,
          now,
          now,
        )
        .first<Raw>();
      return toRecord(r!);
    },

    update: async (
      id: number,
      p: { alt?: string | null; caption?: string | null; title?: string | null; credit?: string | null },
      now: number,
    ) => {
      const sets: string[] = [];
      const params: unknown[] = [];
      for (const k of ['alt', 'caption', 'title', 'credit'] as const) {
        if (p[k] === undefined) continue;
        sets.push(`${k} = ?`);
        params.push(p[k] || null);
      }
      if (!sets.length) return null;
      const r = await d
        .prepare(
          `UPDATE media SET ${sets.join(', ')}, updated_at = ? WHERE site_id = ? AND id = ? RETURNING ${COLS}`,
        )
        .bind(...params, now, siteId, id)
        .first<Raw>();
      return r ? toRecord(r) : null;
    },

    /**
     * Where a media item shows on public pages: site-wide (logo, icon, default share image), as the
     * featured image of published posts (+ their terms, for listing cards), or as a post's own share image.
     * One D1 batch; at most `limit` posts.
     */
    publicUsage: async (id: number, limit: number) => {
      const [site, featured, terms, og] = await d.batch([
        d
          .prepare(
            `SELECT 1 AS x FROM settings WHERE site_id = ?1 AND (
               (key = 'site.identity' AND (json_extract(value, '$.logoMediaId') = ?2 OR json_extract(value, '$.iconMediaId') = ?2))
               OR (key = 'seo' AND json_extract(value, '$.social.imageId') = ?2))`,
          )
          .bind(siteId, id),
        d
          .prepare(
            "SELECT id, type, path FROM posts WHERE site_id = ? AND featured_media_id = ? AND status = 'published' LIMIT ?",
          )
          .bind(siteId, id, limit + 1),
        d
          .prepare(
            `SELECT DISTINCT term_id AS termId FROM post_terms WHERE site_id = ?1 AND post_id IN
               (SELECT id FROM posts WHERE site_id = ?1 AND featured_media_id = ?2 AND status = 'published' LIMIT ?3)`,
          )
          .bind(siteId, id, limit + 1),
        d
          .prepare(
            `SELECT p.id, p.type, p.path FROM seo_meta s JOIN posts p ON p.site_id = s.site_id AND p.id = s.object_id
             WHERE s.site_id = ?1 AND s.object_type = 'post' AND json_extract(s.og, '$.imageId') = ?2
               AND p.status = 'published' LIMIT ?3`,
          )
          .bind(siteId, id, limit + 1),
      ]);
      type P = { id: number; type: string; path: string | null };
      const posts = new Map<number, P>();
      for (const p of [...(featured?.results ?? []), ...(og?.results ?? [])] as P[]) posts.set(p.id, p);
      return {
        siteWide: !!site?.results.length,
        posts: [...posts.values()],
        /** More users than `limit`: callers fall back to a generation bump. */
        many: (featured?.results.length ?? 0) > limit || (og?.results.length ?? 0) > limit,
        featuredTypes: [...new Set(((featured?.results ?? []) as P[]).map((p) => p.type))],
        termIds: ((terms?.results ?? []) as Array<{ termId: number }>).map((t) => t.termId),
      };
    },

    usedAsFeaturedOnPublished: async (id: number) =>
      !!(await d
        .prepare(
          "SELECT 1 AS x FROM posts WHERE site_id = ? AND featured_media_id = ? AND status = 'published' LIMIT 1",
        )
        .bind(siteId, id)
        .first()),

    deleteStatements: (id: number) => [
      d
        .prepare('UPDATE posts SET featured_media_id = NULL WHERE site_id = ? AND featured_media_id = ?')
        .bind(siteId, id),
      d.prepare('DELETE FROM media WHERE site_id = ? AND id = ?').bind(siteId, id),
    ],
  };
}
