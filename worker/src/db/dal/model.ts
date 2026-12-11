/**
 * Site-scoped content model: post types, taxonomies, field groups, terms, path moves and redirects.
 * Raw D1 statements (not Drizzle) so callers can put them in ONE batch together with the site's
 * version bump — atomic publish semantics on the v1 single-database layout.
 * Every statement binds site_id.
 */
import type { FieldDef, PostTypeInput, TaxonomyInput } from '@masterpress/shared/content';

export type D1Handle = D1Database | D1DatabaseSession;

export interface PostTypeRow {
  name: string;
  labelSingular: string;
  labelPlural: string;
  hierarchical: boolean;
  public: boolean;
  hasArchive: boolean;
  rewriteBase: string;
  supports: string[];
  icon: string | null;
}
export interface TaxonomyRow {
  name: string;
  labelSingular: string;
  labelPlural: string;
  hierarchical: boolean;
  public: boolean;
  rewriteBase: string;
  objectTypes: string[];
}
export interface FieldGroupRow {
  id: number;
  title: string;
  location: { postTypes: string[] };
  fields: FieldDef[];
  position: number;
  active: boolean;
}
export interface TermRow {
  id: number;
  taxonomy: string;
  name: string;
  slug: string;
  parentId: number | null;
  description: string | null;
  path: string;
  postCount: number;
}

const TYPE_COLS =
  'name, label_singular AS labelSingular, label_plural AS labelPlural, hierarchical, public, has_archive AS hasArchive, rewrite_base AS rewriteBase, supports, icon';
const TAX_COLS =
  'name, label_singular AS labelSingular, label_plural AS labelPlural, hierarchical, public, rewrite_base AS rewriteBase, object_types AS objectTypes';
export const TERM_COLS =
  'id, taxonomy, name, slug, parent_id AS parentId, description, path, post_count AS postCount';

type RawType = Omit<PostTypeRow, 'supports' | 'hierarchical' | 'public' | 'hasArchive'> & {
  supports: string;
  hierarchical: number;
  public: number;
  hasArchive: number;
};
const toType = (r: RawType): PostTypeRow => ({
  ...r,
  hierarchical: !!r.hierarchical,
  public: !!r.public,
  hasArchive: !!r.hasArchive,
  supports: JSON.parse(r.supports) as string[],
});
type RawTax = Omit<TaxonomyRow, 'objectTypes' | 'hierarchical' | 'public'> & {
  objectTypes: string;
  hierarchical: number;
  public: number;
};
const toTax = (r: RawTax): TaxonomyRow => ({
  ...r,
  hierarchical: !!r.hierarchical,
  public: !!r.public,
  objectTypes: JSON.parse(r.objectTypes) as string[],
});

/** Upper bound for a "starts with prefix + '/'" range scan that uses the (site_id, path) index. */
const after = (prefix: string) => `${prefix}0`; // '0' sorts right after '/'

export function modelDal(d: D1Handle, siteId: number) {
  return {
    // ───────────── post types ─────────────
    listTypes: async () =>
      (
        await d
          .prepare(`SELECT ${TYPE_COLS} FROM post_types WHERE site_id = ? ORDER BY name`)
          .bind(siteId)
          .all<RawType>()
      ).results.map(toType),

    getType: async (name: string) => {
      const r = await d
        .prepare(`SELECT ${TYPE_COLS} FROM post_types WHERE site_id = ? AND name = ?`)
        .bind(siteId, name)
        .first<RawType>();
      return r ? toType(r) : null;
    },

    upsertType: (t: PostTypeInput) =>
      d
        .prepare(
          `INSERT INTO post_types (site_id, name, label_singular, label_plural, hierarchical, public, has_archive, rewrite_base, supports, icon)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (site_id, name) DO UPDATE SET label_singular = excluded.label_singular, label_plural = excluded.label_plural,
             hierarchical = excluded.hierarchical, public = excluded.public, has_archive = excluded.has_archive,
             rewrite_base = excluded.rewrite_base, supports = excluded.supports, icon = excluded.icon`,
        )
        .bind(
          siteId,
          t.name,
          t.labelSingular,
          t.labelPlural,
          +t.hierarchical,
          +t.public,
          +t.hasArchive,
          t.rewriteBase,
          JSON.stringify(t.supports),
          t.icon ?? null,
        ),

    deleteType: (name: string) =>
      d.prepare('DELETE FROM post_types WHERE site_id = ? AND name = ?').bind(siteId, name),

    typeHasPosts: async (name: string) =>
      !!(await d
        .prepare('SELECT 1 FROM posts WHERE site_id = ? AND type = ? LIMIT 1')
        .bind(siteId, name)
        .first()),

    // ───────────── taxonomies ─────────────
    listTaxonomies: async () =>
      (
        await d
          .prepare(`SELECT ${TAX_COLS} FROM taxonomies WHERE site_id = ? ORDER BY name`)
          .bind(siteId)
          .all<RawTax>()
      ).results.map(toTax),

    getTaxonomy: async (name: string) => {
      const r = await d
        .prepare(`SELECT ${TAX_COLS} FROM taxonomies WHERE site_id = ? AND name = ?`)
        .bind(siteId, name)
        .first<RawTax>();
      return r ? toTax(r) : null;
    },

    upsertTaxonomy: (t: TaxonomyInput) =>
      d
        .prepare(
          `INSERT INTO taxonomies (site_id, name, label_singular, label_plural, hierarchical, public, rewrite_base, object_types)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (site_id, name) DO UPDATE SET label_singular = excluded.label_singular, label_plural = excluded.label_plural,
             hierarchical = excluded.hierarchical, public = excluded.public, rewrite_base = excluded.rewrite_base,
             object_types = excluded.object_types`,
        )
        .bind(
          siteId,
          t.name,
          t.labelSingular,
          t.labelPlural,
          +t.hierarchical,
          +t.public,
          t.rewriteBase,
          JSON.stringify(t.objectTypes),
        ),

    deleteTaxonomy: (name: string) =>
      d.prepare('DELETE FROM taxonomies WHERE site_id = ? AND name = ?').bind(siteId, name),

    taxonomyHasTerms: async (name: string) =>
      !!(await d
        .prepare('SELECT 1 FROM terms WHERE site_id = ? AND taxonomy = ? LIMIT 1')
        .bind(siteId, name)
        .first()),

    // ───────────── field groups ─────────────
    listFieldGroups: async (activeOnly = false) => {
      const { results } = await d
        .prepare(
          `SELECT id, title, location, fields, position, active FROM field_groups WHERE site_id = ?${activeOnly ? ' AND active = 1' : ''} ORDER BY active DESC, position, id`,
        )
        .bind(siteId)
        .all<{
          id: number;
          title: string;
          location: string;
          fields: string;
          position: number;
          active: number;
        }>();
      return results.map(
        (r): FieldGroupRow => ({
          ...r,
          active: !!r.active,
          location: JSON.parse(r.location) as FieldGroupRow['location'],
          fields: JSON.parse(r.fields) as FieldDef[],
        }),
      );
    },

    insertFieldGroup: (g: Omit<FieldGroupRow, 'id'>) =>
      d
        .prepare(
          'INSERT INTO field_groups (site_id, title, location, fields, position, active) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
        )
        .bind(siteId, g.title, JSON.stringify(g.location), JSON.stringify(g.fields), g.position, +g.active),

    updateFieldGroup: (id: number, g: Omit<FieldGroupRow, 'id'>) =>
      d
        .prepare(
          'UPDATE field_groups SET title = ?, location = ?, fields = ?, position = ?, active = ? WHERE site_id = ? AND id = ? RETURNING id',
        )
        .bind(
          g.title,
          JSON.stringify(g.location),
          JSON.stringify(g.fields),
          g.position,
          +g.active,
          siteId,
          id,
        ),

    deleteFieldGroup: (id: number) =>
      d.prepare('DELETE FROM field_groups WHERE site_id = ? AND id = ? RETURNING id').bind(siteId, id),

    // ───────────── terms ─────────────
    getTerm: (id: number) =>
      d
        .prepare(`SELECT ${TERM_COLS} FROM terms WHERE site_id = ? AND id = ?`)
        .bind(siteId, id)
        .first<TermRow>(),

    getTerms: async (ids: number[]) =>
      ids.length
        ? (
            await d
              .prepare(
                `SELECT ${TERM_COLS} FROM terms WHERE site_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
              )
              .bind(siteId, ...ids.slice(0, 90))
              .all<TermRow>()
          ).results
        : [],

    listTerms: async (taxonomy: string, opts: { search?: string; limit?: number } = {}) => {
      const limit = Math.min(Math.max(opts.limit ?? 500, 1), 1000);
      if (opts.search) {
        const s = opts.search.toLowerCase().slice(0, 100);
        return (
          await d
            .prepare(
              `SELECT ${TERM_COLS} FROM terms WHERE site_id = ? AND taxonomy = ? AND slug >= ? AND slug < ? ORDER BY slug LIMIT ?`,
            )
            .bind(siteId, taxonomy, s, `${s}￿`, limit)
            .all<TermRow>()
        ).results;
      }
      return (
        await d
          .prepare(`SELECT ${TERM_COLS} FROM terms WHERE site_id = ? AND taxonomy = ? ORDER BY slug LIMIT ?`)
          .bind(siteId, taxonomy, limit)
          .all<TermRow>()
      ).results;
    },

    /** First free slug: "news", "news-2", … (per taxonomy). */
    freeTermSlug: async (taxonomy: string, slug: string, exceptId = 0) => {
      const { results } = await d
        .prepare(
          'SELECT slug FROM terms WHERE site_id = ? AND taxonomy = ? AND slug >= ? AND slug < ? AND id != ? LIMIT 200',
        )
        .bind(siteId, taxonomy, slug, `${slug}.`, exceptId) // '.' sorts after '-'
        .all<{ slug: string }>();
      const taken = new Set(results.map((r) => r.slug));
      if (!taken.has(slug)) return slug;
      for (let i = 2; i < 1000; i++) if (!taken.has(`${slug}-${i}`)) return `${slug}-${i}`;
      return `${slug}-${crypto.randomUUID().slice(0, 8)}`;
    },

    insertTerm: (
      t: {
        taxonomy: string;
        name: string;
        slug: string;
        parentId: number | null;
        description: string | null;
        path: string;
      },
      now: number,
    ) =>
      d
        .prepare(
          `INSERT INTO terms (site_id, taxonomy, name, slug, parent_id, description, path, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${TERM_COLS}`,
        )
        .bind(siteId, t.taxonomy, t.name, t.slug, t.parentId, t.description, t.path, now, now),

    updateTerm: (
      id: number,
      t: { name: string; slug: string; parentId: number | null; description: string | null; path: string },
      now: number,
    ) =>
      d
        .prepare(
          `UPDATE terms SET name = ?, slug = ?, parent_id = ?, description = ?, path = ?, updated_at = ? WHERE site_id = ? AND id = ? RETURNING ${TERM_COLS}`,
        )
        .bind(t.name, t.slug, t.parentId, t.description, t.path, now, siteId, id),

    /** Delete a term: its children move up to its parent; links to posts are removed. */
    deleteTermStatements: (term: TermRow, newChildPrefix: string) => [
      d
        .prepare('UPDATE terms SET parent_id = ? WHERE site_id = ? AND parent_id = ?')
        .bind(term.parentId, siteId, term.id),
      moveTermPaths(d, siteId, term.path, newChildPrefix),
      d.prepare('DELETE FROM post_terms WHERE site_id = ? AND term_id = ?').bind(siteId, term.id),
      d.prepare('DELETE FROM terms WHERE site_id = ? AND id = ?').bind(siteId, term.id),
    ],

    /** Rewrite descendant term paths "<old>/…" → "<new>/…" (index range scan on terms_path). */
    moveTermPaths: (oldPrefix: string, newPrefix: string) => moveTermPaths(d, siteId, oldPrefix, newPrefix),

    /** Rewrite post paths under a prefix (CPT base change, %category% permalinks). */
    movePostPaths: (oldPrefix: string, newPrefix: string, type: string) =>
      d
        .prepare(
          `UPDATE posts SET path = ?1 || substr(path, length(?2) + 1)
           WHERE site_id = ?3 AND path >= ?2 || '/' AND path < ?4 AND type = ?5`,
        )
        .bind(newPrefix, oldPrefix, siteId, after(oldPrefix), type),

    recountTerms: (ids: number[]) =>
      d
        .prepare(
          `UPDATE terms SET post_count = (SELECT COUNT(*) FROM post_terms pt WHERE pt.site_id = terms.site_id AND pt.term_id = terms.id AND pt.is_public = 1)
           WHERE site_id = ? AND id IN (${ids.map(() => '?').join(',') || 'NULL'})`,
        )
        .bind(siteId, ...ids.slice(0, 90)),

    /**
     * Redirect old → new (301). Collapses chains (anything pointing at `from` now points at `to`) and
     * removes a redirect whose source is the new live URL (it would shadow the content).
     */
    redirectStatements: (
      from: string,
      to: string,
      match: 'exact' | 'prefix',
      now: number,
      userId: number | null,
    ) =>
      from === to
        ? []
        : [
            d
              .prepare('UPDATE redirects SET target = ? WHERE site_id = ? AND target = ?')
              .bind(to, siteId, from),
            d
              .prepare("DELETE FROM redirects WHERE site_id = ? AND source = ? AND match = 'exact'")
              .bind(siteId, to),
            // A path can be renamed away from more than once (A→B, new post at A, A→C): newest wins.
            d
              .prepare('DELETE FROM redirects WHERE site_id = ? AND source = ? AND match = ?')
              .bind(siteId, from, match),
            d
              .prepare(
                `INSERT INTO redirects (site_id, source, match, target, status, origin, created_by, created_at)
                 VALUES (?, ?, ?, ?, 301, 'slug_change', ?, ?)`,
              )
              .bind(siteId, from, match, to, userId, now),
          ],
  };
}

function moveTermPaths(d: D1Handle, siteId: number, oldPrefix: string, newPrefix: string) {
  return d
    .prepare(
      `UPDATE terms SET path = ?1 || substr(path, length(?2) + 1)
       WHERE site_id = ?3 AND path >= ?2 || '/' AND path < ?4`,
    )
    .bind(newPrefix, oldPrefix, siteId, after(oldPrefix));
}

export type ModelDal = ReturnType<typeof modelDal>;
