/**
 * Default content model for a new site (WordPress-like): post + page types, category + tag
 * taxonomies, "Uncategorized", baseline settings and the Atlas "Blog" preset (header, footer,
 * sidebars, menus). Idempotent for the model (INSERT OR IGNORE), one D1 batch.
 */
import { PRESETS } from '@masterpress/theme-atlas/presets';
import { Identity, Reading } from '@masterpress/theme-atlas/schema';
import { presetStatements } from '../db/dal/appearance';

export const DEFAULT_SETTINGS: Record<string, unknown> = {
  'permalinks.post': '/%postname%/',
  reading: Reading.parse({}),
  'site.identity': Identity.parse({}),
  'discussion.defaultCommentStatus': 'closed',
  'seo.titleTemplate': '%title% %sep% %site%',
  'seo.separator': '–',
  'seo.indexnow': false,
  'i18n.locales': [],
};

export function bootstrapStatements(
  db: D1Database | D1DatabaseSession,
  siteId: number,
  now: number,
): D1PreparedStatement[] {
  const s: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT OR IGNORE INTO post_types (site_id, name, label_singular, label_plural, hierarchical, public, has_archive, rewrite_base, supports)
         VALUES (?1, 'post', 'Post', 'Posts', 0, 1, 1, '', '["title","editor","excerpt","thumbnail","comments","revisions","author"]'),
                (?1, 'page', 'Page', 'Pages', 1, 1, 0, '', '["title","editor","thumbnail","revisions","page-attributes"]')`,
      )
      .bind(siteId),
    db
      .prepare(
        `INSERT OR IGNORE INTO taxonomies (site_id, name, label_singular, label_plural, hierarchical, public, rewrite_base, object_types)
         VALUES (?1, 'category', 'Category', 'Categories', 1, 1, 'category', '["post"]'),
                (?1, 'post_tag', 'Tag', 'Tags', 0, 1, 'tag', '["post"]')`,
      )
      .bind(siteId),
    db
      .prepare(
        `INSERT OR IGNORE INTO terms (site_id, taxonomy, name, slug, path, created_at, updated_at)
         VALUES (?, 'category', 'Uncategorized', 'uncategorized', '/category/uncategorized', ?, ?)`,
      )
      .bind(siteId, now, now),
  ];
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    s.push(
      db
        .prepare('INSERT OR IGNORE INTO settings (site_id, key, value, updated_at) VALUES (?, ?, ?, ?)')
        .bind(siteId, key, JSON.stringify(value), now),
    );
  }
  s.push(...presetStatements(db, siteId, PRESETS.blog!, now, false));
  return s;
}
