/**
 * Site-scoped data access (ARCHITECTURE §3, tenancy rule).
 * Every statement binds site_id; inserts take siteId from the repository, never from input; any
 * statement that relates two rows (post↔term, post↔meta, revision→post) uses INSERT … SELECT … JOIN on
 * site_id, so an id belonging to another site matches nothing and is silently skipped.
 * Nothing outside src/db/** may import drizzle (biome rule), so this is the only way to reach content.
 */
import { and, asc, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import type { Db } from '../client';
import { authors, media, postMeta, postRevisions, posts, postTerms, settings, terms } from '../schema';

export type PostRow = typeof posts.$inferSelect;
export type PostInsert = Omit<typeof posts.$inferInsert, 'id' | 'siteId'>;
export type PostPatch = Partial<Omit<PostInsert, 'createdAt'>>;
export type TermRow = typeof terms.$inferSelect;
export type TermInsert = Omit<typeof terms.$inferInsert, 'id' | 'siteId'>;
export type MediaRow = typeof media.$inferSelect;
export type MediaInsert = Omit<typeof media.$inferInsert, 'id' | 'siteId'>;
export type AuthorRow = typeof authors.$inferSelect;
export type RevisionRow = typeof postRevisions.$inferSelect;

/** Drops keys that must never come from callers, even if a cast smuggles them in. */
function scrub<T extends object>(input: T): T {
  const out = { ...input } as Record<string, unknown>;
  delete out.id;
  delete out.siteId;
  return out as T;
}

const MAX_PAGE = 100;
const clampLimit = (n: number | undefined) => Math.min(Math.max(n ?? 20, 1), MAX_PAGE);

export function forSite(db: Db, siteId: number) {
  if (!Number.isSafeInteger(siteId) || siteId <= 0) throw new Error('forSite: invalid site id');

  const posts_ = {
    get: (id: number) =>
      db.query.posts
        .findFirst({ where: and(eq(posts.siteId, siteId), eq(posts.id, id)) })
        .then((r) => r ?? null),

    byPath: (path: string) =>
      db.query.posts
        .findFirst({ where: and(eq(posts.siteId, siteId), eq(posts.path, path)) })
        .then((r) => r ?? null),

    /** Keyset pagination on (updated_at, id) via posts_admin. */
    listAdmin: (opts: {
      type: string;
      status: PostRow['status'];
      limit?: number;
      beforeUpdatedAt?: number;
    }) =>
      db
        .select({
          id: posts.id,
          title: posts.title,
          slug: posts.slug,
          status: posts.status,
          authorId: posts.authorId,
          updatedAt: posts.updatedAt,
          publishedAt: posts.publishedAt,
        })
        .from(posts)
        .where(
          and(
            eq(posts.siteId, siteId),
            eq(posts.type, opts.type),
            eq(posts.status, opts.status),
            opts.beforeUpdatedAt !== undefined ? lt(posts.updatedAt, opts.beforeUpdatedAt) : undefined,
          ),
        )
        .orderBy(desc(posts.updatedAt))
        .limit(clampLimit(opts.limit)),

    /** Public listing via posts_public. */
    listPublished: (opts: { type: string; limit?: number; beforePublishedAt?: number }) =>
      db
        .select()
        .from(posts)
        .where(
          and(
            eq(posts.siteId, siteId),
            eq(posts.type, opts.type),
            eq(posts.status, 'published'),
            opts.beforePublishedAt !== undefined ? lt(posts.publishedAt, opts.beforePublishedAt) : undefined,
          ),
        )
        .orderBy(desc(posts.publishedAt))
        .limit(clampLimit(opts.limit)),

    create: async (input: PostInsert) => {
      const [row] = await db
        .insert(posts)
        .values({ ...scrub(input), siteId })
        .returning();
      if (!row) throw new Error('insert failed');
      return row;
    },

    update: async (id: number, patch: PostPatch) => {
      const clean = scrub(patch) as Record<string, unknown>;
      delete clean.createdAt;
      const [row] = await db
        .update(posts)
        .set(clean)
        .where(and(eq(posts.siteId, siteId), eq(posts.id, id)))
        .returning();
      return row ?? null;
    },

    /** Hard delete (empty trash). Removes dependent rows of THIS site only. */
    destroy: async (id: number) => {
      const res = await db.batch([
        db.delete(postTerms).where(and(eq(postTerms.siteId, siteId), eq(postTerms.postId, id))),
        db.delete(postMeta).where(and(eq(postMeta.siteId, siteId), eq(postMeta.postId, id))),
        db.delete(postRevisions).where(and(eq(postRevisions.siteId, siteId), eq(postRevisions.postId, id))),
        db
          .delete(posts)
          .where(and(eq(posts.siteId, siteId), eq(posts.id, id)))
          .returning({ id: posts.id }),
      ]);
      return res[3].length > 0;
    },
  };

  const meta = {
    all: (postId: number) =>
      db
        .select({ key: postMeta.metaKey, value: postMeta.metaValue })
        .from(postMeta)
        .where(and(eq(postMeta.siteId, siteId), eq(postMeta.postId, postId))),

    /** Upsert; skipped when postId isn't a post of this site. */
    set: (postId: number, key: string, value: string | null) =>
      db.run(sql`INSERT INTO post_meta (site_id, post_id, meta_key, meta_value)
        SELECT site_id, id, ${key}, ${value} FROM posts WHERE site_id = ${siteId} AND id = ${postId}
        ON CONFLICT (site_id, post_id, meta_key) DO UPDATE SET meta_value = excluded.meta_value`),

    delete: (postId: number, key: string) =>
      db
        .delete(postMeta)
        .where(and(eq(postMeta.siteId, siteId), eq(postMeta.postId, postId), eq(postMeta.metaKey, key))),
  };

  const terms_ = {
    get: (id: number) =>
      db.query.terms
        .findFirst({ where: and(eq(terms.siteId, siteId), eq(terms.id, id)) })
        .then((r) => r ?? null),

    bySlug: (taxonomy: string, slug: string) =>
      db.query.terms
        .findFirst({
          where: and(eq(terms.siteId, siteId), eq(terms.taxonomy, taxonomy), eq(terms.slug, slug)),
        })
        .then((r) => r ?? null),

    list: (taxonomy: string) =>
      db
        .select()
        .from(terms)
        .where(and(eq(terms.siteId, siteId), eq(terms.taxonomy, taxonomy)))
        .orderBy(asc(terms.parentId), asc(terms.name))
        .limit(1000),

    create: async (input: TermInsert) => {
      const [row] = await db
        .insert(terms)
        .values({ ...scrub(input), siteId })
        .returning();
      if (!row) throw new Error('insert failed');
      return row;
    },

    update: async (id: number, patch: Partial<TermInsert>) => {
      const [row] = await db
        .update(terms)
        .set(scrub(patch))
        .where(and(eq(terms.siteId, siteId), eq(terms.id, id)))
        .returning();
      return row ?? null;
    },

    delete: async (id: number) => {
      const res = await db.batch([
        db.delete(postTerms).where(and(eq(postTerms.siteId, siteId), eq(postTerms.termId, id))),
        db
          .delete(terms)
          .where(and(eq(terms.siteId, siteId), eq(terms.id, id)))
          .returning({ id: terms.id }),
      ]);
      return res[1].length > 0;
    },
  };

  const postTerms_ = {
    termIds: async (postId: number) =>
      (
        await db
          .select({ termId: postTerms.termId })
          .from(postTerms)
          .where(and(eq(postTerms.siteId, siteId), eq(postTerms.postId, postId)))
      ).map((r) => r.termId),

    /**
     * Replace a post's terms. Only (post, term) pairs that BOTH belong to this site are inserted.
     * Returns the term ids actually linked.
     */
    set: async (postId: number, termIds: number[]) => {
      const ids = [...new Set(termIds.filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 90);
      const ops: BatchItem<'sqlite'>[] = [
        db.delete(postTerms).where(and(eq(postTerms.siteId, siteId), eq(postTerms.postId, postId))),
      ];
      if (ids.length) {
        ops.push(
          db.insert(postTerms).select(
            db
              .select({
                siteId: terms.siteId,
                termId: terms.id,
                postId: posts.id,
                isPublic: sql<boolean>`${posts.status} = 'published'`.as('is_public'),
                sortAt: posts.publishedAt,
              })
              .from(terms)
              .innerJoin(posts, eq(posts.siteId, terms.siteId))
              .where(and(eq(terms.siteId, siteId), eq(posts.id, postId), inArray(terms.id, ids))),
          ),
        );
      }
      await db.batch(ops as [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]]);
      return postTerms_.termIds(postId);
    },

    /** Re-derive denormalized visibility after a status / published_at change. */
    syncVisibility: (postId: number) =>
      db.run(sql`UPDATE post_terms SET
          is_public = (SELECT p.status = 'published' FROM posts p WHERE p.site_id = ${siteId} AND p.id = ${postId}),
          sort_at   = (SELECT p.published_at FROM posts p WHERE p.site_id = ${siteId} AND p.id = ${postId})
        WHERE site_id = ${siteId} AND post_id = ${postId}`),

    /** Term archive page via post_terms_archive. */
    publicPostIds: (termId: number, limit?: number, beforeSortAt?: number) =>
      db
        .select({ postId: postTerms.postId, sortAt: postTerms.sortAt })
        .from(postTerms)
        .where(
          and(
            eq(postTerms.siteId, siteId),
            eq(postTerms.termId, termId),
            eq(postTerms.isPublic, true),
            beforeSortAt !== undefined ? lt(postTerms.sortAt, beforeSortAt) : undefined,
          ),
        )
        .orderBy(desc(postTerms.sortAt))
        .limit(clampLimit(limit)),
  };

  const revisions = {
    list: (postId: number, limit = 50) =>
      db
        .select({
          id: postRevisions.id,
          kind: postRevisions.kind,
          authorId: postRevisions.authorId,
          title: postRevisions.title,
          createdAt: postRevisions.createdAt,
        })
        .from(postRevisions)
        .where(and(eq(postRevisions.siteId, siteId), eq(postRevisions.postId, postId)))
        .orderBy(desc(postRevisions.createdAt))
        .limit(clampLimit(limit)),

    get: (id: number) =>
      db.query.postRevisions
        .findFirst({ where: and(eq(postRevisions.siteId, siteId), eq(postRevisions.id, id)) })
        .then((r) => r ?? null),

    /** Snapshot the post's current stored state. Skipped when postId isn't this site's. */
    snapshot: (postId: number, authorId: number, now: number) =>
      db.run(sql`INSERT INTO post_revisions (site_id, post_id, kind, author_id, title, excerpt, content, created_at)
        SELECT site_id, id, 'revision', ${authorId}, title, excerpt, content, ${now}
        FROM posts WHERE site_id = ${siteId} AND id = ${postId}`),

    /** One autosave per (post, author), overwritten in place. */
    autosave: (
      postId: number,
      authorId: number,
      data: { title: string; excerpt: string | null; content: string },
      now: number,
    ) =>
      db.run(sql`INSERT INTO post_revisions (site_id, post_id, kind, author_id, title, excerpt, content, created_at)
        SELECT site_id, id, 'autosave', ${authorId}, ${data.title}, ${data.excerpt}, ${data.content}, ${now}
        FROM posts WHERE site_id = ${siteId} AND id = ${postId}
        ON CONFLICT (site_id, post_id, author_id) WHERE kind = 'autosave'
        DO UPDATE SET title = excluded.title, excerpt = excluded.excerpt, content = excluded.content,
                      created_at = excluded.created_at`),

    /** Keep the newest `keep` revisions of a post. */
    prune: (postId: number, keep: number) =>
      db.run(sql`DELETE FROM post_revisions WHERE site_id = ${siteId} AND post_id = ${postId} AND kind = 'revision'
        AND id NOT IN (SELECT id FROM post_revisions WHERE site_id = ${siteId} AND post_id = ${postId}
                       AND kind = 'revision' ORDER BY created_at DESC LIMIT ${keep})`),
  };

  const media_ = {
    get: (id: number) =>
      db.query.media
        .findFirst({ where: and(eq(media.siteId, siteId), eq(media.id, id)) })
        .then((r) => r ?? null),

    getMany: (ids: number[]) =>
      ids.length
        ? db
            .select()
            .from(media)
            .where(and(eq(media.siteId, siteId), inArray(media.id, ids.slice(0, 90))))
        : Promise.resolve([] as MediaRow[]),

    list: (opts: { kind?: MediaRow['kind']; limit?: number; beforeCreatedAt?: number } = {}) =>
      db
        .select()
        .from(media)
        .where(
          and(
            eq(media.siteId, siteId),
            opts.kind ? eq(media.kind, opts.kind) : undefined,
            opts.beforeCreatedAt !== undefined ? lt(media.createdAt, opts.beforeCreatedAt) : undefined,
          ),
        )
        .orderBy(desc(media.createdAt))
        .limit(clampLimit(opts.limit)),

    create: async (input: MediaInsert) => {
      const [row] = await db
        .insert(media)
        .values({ ...scrub(input), siteId })
        .returning();
      if (!row) throw new Error('insert failed');
      return row;
    },

    update: async (
      id: number,
      patch: Partial<Pick<MediaInsert, 'alt' | 'caption' | 'title' | 'credit' | 'updatedAt'>>,
    ) => {
      const [row] = await db
        .update(media)
        .set(scrub(patch))
        .where(and(eq(media.siteId, siteId), eq(media.id, id)))
        .returning();
      return row ?? null;
    },

    delete: async (id: number) => {
      const [row] = await db
        .delete(media)
        .where(and(eq(media.siteId, siteId), eq(media.id, id)))
        .returning({ storageKey: media.storageKey });
      return row ?? null;
    },
  };

  const settings_ = {
    get: async <T = unknown>(key: string): Promise<T | null> => {
      const row = await db.query.settings.findFirst({
        where: and(eq(settings.siteId, siteId), eq(settings.key, key)),
      });
      return row ? (JSON.parse(row.value) as T) : null;
    },
    getMany: async (keys: string[]) => {
      const rows = keys.length
        ? await db
            .select()
            .from(settings)
            .where(and(eq(settings.siteId, siteId), inArray(settings.key, keys.slice(0, 90))))
        : [];
      return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value) as unknown]));
    },
    set: (key: string, value: unknown, now: number) =>
      db
        .insert(settings)
        .values({ siteId, key, value: JSON.stringify(value), updatedAt: now })
        .onConflictDoUpdate({
          target: [settings.siteId, settings.key],
          set: { value: JSON.stringify(value), updatedAt: now },
        }),
  };

  const authors_ = {
    get: (userId: number) =>
      db.query.authors
        .findFirst({ where: and(eq(authors.siteId, siteId), eq(authors.userId, userId)) })
        .then((r) => r ?? null),
    bySlug: (slug: string) =>
      db.query.authors
        .findFirst({ where: and(eq(authors.siteId, siteId), eq(authors.authorSlug, slug)) })
        .then((r) => r ?? null),
    upsert: (input: Omit<typeof authors.$inferInsert, 'siteId'>) => {
      const clean = { ...input } as Record<string, unknown>;
      delete clean.siteId;
      const v = clean as Omit<typeof authors.$inferInsert, 'siteId'>;
      return db
        .insert(authors)
        .values({ ...v, siteId })
        .onConflictDoUpdate({
          target: [authors.siteId, authors.userId],
          set: {
            displayName: v.displayName,
            authorSlug: v.authorSlug,
            bio: v.bio,
            avatarMediaId: v.avatarMediaId,
            social: v.social,
          },
        });
    },
  };

  return {
    siteId,
    posts: posts_,
    meta,
    terms: terms_,
    postTerms: postTerms_,
    revisions,
    media: media_,
    settings: settings_,
    authors: authors_,
  };
}

export type SiteDal = ReturnType<typeof forSite>;
