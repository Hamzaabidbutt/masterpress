/**
 * Appearance data (raw D1, site-scoped): theme parts (header/footer/sidebar/hook), menus, settings,
 * and preset application. Every write here is followed by ONE render-generation bump by the caller.
 */
import type { Preset, PresetMenuItem } from '@masterpress/theme-atlas/presets';
import type { MenuItemInput } from '@masterpress/theme-atlas/schema';
import type { D1Handle } from './model';

export interface PartRow {
  id: number;
  kind: 'header' | 'footer' | 'sidebar' | 'hook';
  name: string;
  data: string;
  conditions: string;
  hook: string | null;
  priority: number;
  active: number;
  updatedAt: number;
}

export interface MenuItemRow {
  id: number;
  parentId: number | null;
  position: number;
  kind: MenuItemInput['kind'];
  objectId: number | null;
  label: string | null;
  url: string | null;
  target: string | null;
  rel: string | null;
  cls: string | null;
  /** Current title/path of the referenced post or term (null when missing or unpublished). */
  refTitle: string | null;
  refPath: string | null;
}

const PART_COLS = 'id, kind, name, data, conditions, hook, priority, active, updated_at AS updatedAt';

export function appearanceDal(d: D1Handle, siteId: number) {
  const menuIdSql = '(SELECT id FROM menus WHERE site_id = ? AND id = ?)';
  return {
    // ── theme parts ──
    parts: (kind?: string) =>
      (kind
        ? d
            .prepare(
              `SELECT ${PART_COLS} FROM theme_parts WHERE site_id = ? AND kind = ? ORDER BY priority, id`,
            )
            .bind(siteId, kind)
        : d
            .prepare(`SELECT ${PART_COLS} FROM theme_parts WHERE site_id = ? ORDER BY kind, priority, id`)
            .bind(siteId)
      ).all<PartRow>(),
    part: (id: number) =>
      d
        .prepare(`SELECT ${PART_COLS} FROM theme_parts WHERE site_id = ? AND id = ?`)
        .bind(siteId, id)
        .first<PartRow>(),
    insertPart: (p: Omit<PartRow, 'id' | 'updatedAt'>, now: number) =>
      d
        .prepare(
          `INSERT INTO theme_parts (site_id, kind, name, data, conditions, hook, priority, active, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${PART_COLS}`,
        )
        .bind(siteId, p.kind, p.name, p.data, p.conditions, p.hook, p.priority, p.active, now),
    updatePart: (id: number, p: Omit<PartRow, 'id' | 'updatedAt' | 'kind'>, now: number) =>
      d
        .prepare(
          `UPDATE theme_parts SET name = ?, data = ?, conditions = ?, hook = ?, priority = ?, active = ?, updated_at = ?
           WHERE site_id = ? AND id = ? RETURNING ${PART_COLS}`,
        )
        .bind(p.name, p.data, p.conditions, p.hook, p.priority, p.active, now, siteId, id),
    deletePart: (id: number) =>
      d.prepare('DELETE FROM theme_parts WHERE site_id = ? AND id = ?').bind(siteId, id),
    deleteAllParts: () => d.prepare('DELETE FROM theme_parts WHERE site_id = ?').bind(siteId),

    // ── menus ──
    menus: () =>
      d
        .prepare(
          `SELECT m.id, m.name, m.location, m.updated_at AS updatedAt,
             (SELECT count(*) FROM menu_items i WHERE i.site_id = m.site_id AND i.menu_id = m.id) AS items
           FROM menus m WHERE m.site_id = ? ORDER BY m.name`,
        )
        .bind(siteId)
        .all<{ id: number; name: string; location: string | null; updatedAt: number; items: number }>(),
    menu: (id: number) =>
      d
        .prepare('SELECT id, name, location, updated_at AS updatedAt FROM menus WHERE site_id = ? AND id = ?')
        .bind(siteId, id)
        .first<{ id: number; name: string; location: string | null; updatedAt: number }>(),
    menuItems: (menuId: number) =>
      d
        .prepare(
          `SELECT i.id, i.parent_id AS parentId, i.position, i.kind, i.object_id AS objectId, i.label, i.url, i.target,
             i.rel, i.css_class AS cls,
             CASE i.kind WHEN 'post' THEN (SELECT title FROM posts p WHERE p.site_id = i.site_id AND p.id = i.object_id)
                         WHEN 'term' THEN (SELECT name FROM terms t WHERE t.site_id = i.site_id AND t.id = i.object_id)
                         WHEN 'archive' THEN (SELECT label_plural FROM post_types pt WHERE pt.site_id = i.site_id AND pt.name = i.url) END AS refTitle,
             CASE i.kind WHEN 'post' THEN (SELECT path FROM posts p WHERE p.site_id = i.site_id AND p.id = i.object_id AND p.status = 'published')
                         WHEN 'term' THEN (SELECT path FROM terms t WHERE t.site_id = i.site_id AND t.id = i.object_id)
                         WHEN 'archive' THEN (SELECT '/' || rewrite_base FROM post_types pt WHERE pt.site_id = i.site_id AND pt.name = i.url
                                               AND pt.has_archive = 1 AND pt.public = 1 AND pt.rewrite_base != '') END AS refPath
           FROM menu_items i WHERE i.site_id = ? AND i.menu_id = ? ORDER BY i.position`,
        )
        .bind(siteId, menuId)
        .all<MenuItemRow>(),
    insertMenu: (name: string, location: string | null, now: number) =>
      d
        .prepare(
          'INSERT INTO menus (site_id, name, location, updated_at) VALUES (?, ?, ?, ?) RETURNING id, name, location',
        )
        .bind(siteId, name, location, now),
    updateMenu: (id: number, name: string, location: string | null, now: number) =>
      d
        .prepare(
          'UPDATE menus SET name = ?, location = ?, updated_at = ? WHERE site_id = ? AND id = ? RETURNING id, name, location',
        )
        .bind(name, location, now, siteId, id),
    /** Frees a location before another menu takes it (unique per site). */
    releaseLocation: (location: string, exceptId: number) =>
      d
        .prepare('UPDATE menus SET location = NULL WHERE site_id = ? AND location = ? AND id != ?')
        .bind(siteId, location, exceptId),
    deleteMenu: (id: number) => [
      d.prepare('DELETE FROM menu_items WHERE site_id = ? AND menu_id = ?').bind(siteId, id),
      d.prepare('DELETE FROM menus WHERE site_id = ? AND id = ?').bind(siteId, id),
    ],

    /**
     * Replaces a menu's items. Items are flattened depth-first; `position` is the item's index in that
     * order (unique per menu), so a child finds its parent by position inside the same batch.
     */
    replaceItems: (menuId: number, items: MenuItemInput[]) => {
      const out: D1PreparedStatement[] = [
        d
          .prepare(`DELETE FROM menu_items WHERE site_id = ? AND menu_id = ${menuIdSql}`)
          .bind(siteId, siteId, menuId),
      ];
      let pos = 0;
      const walk = (list: MenuItemInput[], parentPos: number | null) => {
        for (const it of list) {
          const my = pos++;
          out.push(
            d
              .prepare(
                `INSERT INTO menu_items (site_id, menu_id, parent_id, position, kind, object_id, label, url, target, rel, css_class)
                 SELECT ?, m.id, ${
                   parentPos === null
                     ? 'NULL'
                     : '(SELECT id FROM menu_items WHERE site_id = ? AND menu_id = m.id AND position = ?)'
                 }, ?, ?, ?, ?, ?, ?, ?, ? FROM menus m WHERE m.site_id = ? AND m.id = ?`,
              )
              .bind(
                siteId,
                ...(parentPos === null ? [] : [siteId, parentPos]),
                my,
                it.kind,
                it.objectId ?? null,
                it.label || null,
                it.url ?? null,
                it.target ?? null,
                it.rel ?? null,
                it.cls ?? null,
                siteId,
                menuId,
              ),
          );
          if (it.children.length) walk(it.children, my);
        }
      };
      walk(items, null);
      out.push(
        d
          .prepare('UPDATE menus SET updated_at = ? WHERE site_id = ? AND id = ?')
          .bind(Math.floor(Date.now() / 1000), siteId, menuId),
      );
      return out;
    },

    /** Ids among `ids` that are posts (any status) / terms of this site. */
    existingObjects: async (postIds: number[], termIds: number[]) => {
      const ph = (n: number) => Array(n).fill('?').join(',');
      const stmts: D1PreparedStatement[] = [];
      if (postIds.length)
        stmts.push(
          d
            .prepare(`SELECT id FROM posts WHERE site_id = ? AND id IN (${ph(postIds.length)})`)
            .bind(siteId, ...postIds),
        );
      if (termIds.length)
        stmts.push(
          d
            .prepare(`SELECT id FROM terms WHERE site_id = ? AND id IN (${ph(termIds.length)})`)
            .bind(siteId, ...termIds),
        );
      const res = stmts.length ? await d.batch(stmts) : [];
      let i = 0;
      const posts = new Set(
        postIds.length ? ((res[i++]?.results ?? []) as Array<{ id: number }>).map((r) => r.id) : [],
      );
      const terms = new Set(
        termIds.length ? ((res[i++]?.results ?? []) as Array<{ id: number }>).map((r) => r.id) : [],
      );
      return { posts, terms };
    },
    /** Is this post referenced by a menu (its URL change must re-render every page). */
    postInMenu: (postId: number) =>
      d
        .prepare(
          "SELECT 1 AS x FROM menu_items WHERE site_id = ? AND kind = 'post' AND object_id = ? LIMIT 1",
        )
        .bind(siteId, postId)
        .first(),

    anyInMenu: async (postIds: number[]) =>
      !!(await d
        .prepare(
          "SELECT 1 AS x FROM menu_items WHERE site_id = ? AND kind = 'post' AND object_id IN (SELECT value FROM json_each(?)) LIMIT 1",
        )
        .bind(siteId, JSON.stringify(postIds))
        .first()),

    // ── settings ──
    getSettings: (keys: string[]) =>
      d
        .prepare(
          `SELECT key, value FROM settings WHERE site_id = ? AND key IN (${keys.map(() => '?').join(',')})`,
        )
        .bind(siteId, ...keys)
        .all<{ key: string; value: string }>(),
    putSetting: (key: string, value: unknown, now: number) =>
      d
        .prepare(
          `INSERT INTO settings (site_id, key, value, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (site_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .bind(siteId, key, JSON.stringify(value), now),
  };
}

/**
 * Statements that apply a preset: replaces all theme parts and the customizer settings, and creates
 * the preset's menus for locations that have no menu yet (existing menus are never overwritten).
 */
export function presetStatements(
  d: D1Handle,
  siteId: number,
  preset: Preset,
  now: number,
  replaceParts: boolean,
) {
  const a = appearanceDal(d, siteId);
  const out: D1PreparedStatement[] = [];
  if (replaceParts) out.push(a.deleteAllParts());
  for (const p of preset.parts) {
    out.push(
      a.insertPart(
        {
          kind: p.kind,
          name: p.name,
          data: JSON.stringify(p.data),
          conditions: JSON.stringify(p.conditions),
          hook: p.hook ?? null,
          priority: p.priority,
          active: 1,
        },
        now,
      ),
    );
  }
  out.push(a.putSetting('theme.atlas', preset.customizer, now));
  for (const m of preset.menus) {
    out.push(
      d
        .prepare(
          `INSERT INTO menus (site_id, name, location, updated_at)
           SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM menus WHERE site_id = ? AND location = ?)`,
        )
        .bind(siteId, m.name, m.location, now, siteId, m.location),
    );
    // Items only for a menu created just now (a menu with no items at that location).
    let pos = 0;
    const walk = (items: PresetMenuItem[], parentPos: number | null) => {
      for (const it of items) {
        const my = pos++;
        out.push(
          d
            .prepare(
              `INSERT INTO menu_items (site_id, menu_id, parent_id, position, kind, label, url)
               SELECT ?, m.id, ${
                 parentPos === null
                   ? 'NULL'
                   : '(SELECT id FROM menu_items WHERE site_id = ? AND menu_id = m.id AND position = ?)'
               }, ?, ?, ?, ? FROM menus m WHERE m.site_id = ? AND m.location = ? AND m.updated_at = ?
                 AND NOT EXISTS (SELECT 1 FROM menu_items x WHERE x.site_id = m.site_id AND x.menu_id = m.id AND x.position = ?)`,
            )
            .bind(
              siteId,
              ...(parentPos === null ? [] : [siteId, parentPos]),
              my,
              it.kind,
              it.label,
              it.url ?? null,
              siteId,
              m.location,
              now,
              my,
            ),
        );
        if (it.children?.length) walk(it.children, my);
      }
    };
    walk(m.items, null);
  }
  return out;
}
