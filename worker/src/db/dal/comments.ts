/** Comments, site-scoped like every repository here. */
import type { D1Handle } from './model';

export const COMMENT_STATUSES = ['pending', 'approved', 'spam', 'trash'] as const;
export type CommentStatus = (typeof COMMENT_STATUSES)[number];
/** Approved comments shown under a post. */
export const MAX_SHOWN = 200;

export interface CommentRow {
  id: number;
  postId: number;
  parentId: number | null;
  author: string;
  url: string | null;
  userId: number | null;
  body: string;
  status: CommentStatus;
  createdAt: number;
}

const COLS =
  'c.id, c.post_id AS postId, c.parent_id AS parentId, c.author_name AS author, c.author_url AS url, c.user_id AS userId, c.body, c.status, c.created_at AS createdAt';

export function commentsDal(d: D1Handle, siteId: number) {
  return {
    /** The post a visitor comments on (published, with an address) and the discussion settings. */
    target: async (postId: number) => {
      const [p, s] = await d.batch([
        d
          .prepare(
            `SELECT path, comment_status AS commentStatus, published_at AS publishedAt FROM posts
             WHERE site_id = ? AND id = ? AND status = 'published' AND path IS NOT NULL`,
          )
          .bind(siteId, postId),
        d.prepare("SELECT value FROM settings WHERE site_id = ? AND key = 'discussion'").bind(siteId),
      ]);
      let discussion: unknown = {};
      try {
        discussion = JSON.parse((s?.results[0] as { value: string } | undefined)?.value ?? '{}');
      } catch {
        // Defaults: comments off.
      }
      return {
        post:
          (p?.results[0] as
            | { path: string; commentStatus: string; publishedAt: number | null }
            | undefined) ?? null,
        discussion,
      };
    },
    isDuplicate: async (postId: number, body: string, since: number) =>
      !!(await d
        .prepare(
          `SELECT 1 AS x FROM comments WHERE site_id = ? AND post_id = ? AND status IN ('pending','approved','spam')
             AND created_at > ? AND body = ? LIMIT 1`,
        )
        .bind(siteId, postId, since, body)
        .first()),
    /** Only onto a post of this site (INSERT … SELECT), and only below a comment on that post. */
    insert: (c: {
      postId: number;
      parentId: number | null;
      name: string;
      emailHash: string | null;
      url: string | null;
      userId: number | null;
      body: string;
      status: CommentStatus;
      ipHash: string | null;
      now: number;
    }) =>
      d
        .prepare(
          `INSERT INTO comments (site_id, post_id, parent_id, author_name, author_email_hash, author_url, user_id, body, status, ip_hash, created_at)
           SELECT p.site_id, p.id, (SELECT id FROM comments WHERE site_id = p.site_id AND post_id = p.id AND id = ?3),
             ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11
           FROM posts p WHERE p.site_id = ?1 AND p.id = ?2 RETURNING id`,
        )
        .bind(
          siteId,
          c.postId,
          c.parentId,
          c.name,
          c.emailHash,
          c.url,
          c.userId,
          c.body,
          c.status,
          c.ipHash,
          c.now,
        ),
    approvedFor: (postId: number) =>
      d
        .prepare(
          `SELECT ${COLS} FROM comments c WHERE c.site_id = ? AND c.post_id = ? AND c.status = 'approved'
           ORDER BY c.created_at LIMIT ${MAX_SHOWN}`,
        )
        .bind(siteId, postId),
    counts: async () => {
      const { results } = await d
        .prepare('SELECT status, count(*) AS n FROM comments WHERE site_id = ? GROUP BY status')
        .bind(siteId)
        .all<{ status: CommentStatus; n: number }>();
      const out: Record<CommentStatus, number> = { pending: 0, approved: 0, spam: 0, trash: 0 };
      for (const r of results) out[r.status] = r.n;
      return out;
    },
    list: (status: CommentStatus, limit: number, offset: number, postId: number | null) =>
      d
        .prepare(
          `SELECT ${COLS}, p.title AS postTitle, p.path AS postPath FROM comments c
           LEFT JOIN posts p ON p.site_id = c.site_id AND p.id = c.post_id
           WHERE c.site_id = ?1 AND c.status = ?2 AND (?5 IS NULL OR c.post_id = ?5)
           ORDER BY c.created_at DESC, c.id DESC LIMIT ?3 OFFSET ?4`,
        )
        .bind(siteId, status, limit, offset, postId)
        .all<CommentRow & { postTitle: string | null; postPath: string | null }>(),
    byIds: async (ids: number[]) =>
      (
        await d
          .prepare(
            `SELECT ${COLS}, p.path AS postPath FROM comments c LEFT JOIN posts p ON p.site_id = c.site_id AND p.id = c.post_id
             WHERE c.site_id = ? AND c.id IN (SELECT value FROM json_each(?))`,
          )
          .bind(siteId, JSON.stringify(ids))
          .all<CommentRow & { postPath: string | null }>()
      ).results,
    setStatus: (ids: number[], status: CommentStatus) =>
      d
        .prepare(
          'UPDATE comments SET status = ? WHERE site_id = ? AND id IN (SELECT value FROM json_each(?)) AND status != ?',
        )
        .bind(status, siteId, JSON.stringify(ids), status),
    updateBody: (id: number, body: string) =>
      d.prepare('UPDATE comments SET body = ? WHERE site_id = ? AND id = ?').bind(body, siteId, id),
    /** Deletes for good; replies to them go too. */
    remove: (ids: number[]) =>
      d
        .prepare(
          `DELETE FROM comments WHERE site_id = ?1 AND (id IN (SELECT value FROM json_each(?2))
             OR (post_id IN (SELECT post_id FROM comments WHERE site_id = ?1 AND id IN (SELECT value FROM json_each(?2)))
                 AND parent_id IN (SELECT value FROM json_each(?2))))`,
        )
        .bind(siteId, JSON.stringify(ids)),
  };
}
