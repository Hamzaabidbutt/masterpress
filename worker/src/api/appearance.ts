/**
 * Appearance API (site-scoped): customizer, site identity, reading settings, theme parts (header,
 * footer, sidebar, hook), menus, presets and a server-rendered draft preview.
 *
 * Every save is one D1 batch with ONE render-generation bump (every stored page re-renders lazily on
 * its next visit: stale copy served once, fresh one after) and one audit row. HTML blocks are never
 * taken from the client: the admin sends editor JSON (`doc`) and the server renders it with the
 * same walker as post content.
 */
import { ContentError, walkContent } from '@masterpress/shared/blocks';
import { MENU_LOCATIONS } from '@masterpress/theme-atlas';
import { PRESETS } from '@masterpress/theme-atlas/presets';
import {
  Conditions,
  Customizer,
  HOOKS,
  Identity,
  MAX_MENU_DEPTH,
  MAX_MENU_ITEMS,
  MenuInput,
  type MenuItemInput,
  menuStats,
  PART_KINDS,
  PartData,
  type PartKind,
  parseCustomizer,
  Reading,
} from '@masterpress/theme-atlas/schema';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import * as z from 'zod';
import { batchWithBump } from '../core/publish-versions';
import { appearanceDal, type MenuItemRow, type PartRow, presetStatements } from '../db/dal/appearance';
import { type MediaCols, publicDal } from '../db/dal/public';
import { mediaBase } from '../lib/media-url';
import { clock } from '../lib/time';
import { canonicalPath, normalizeQuery } from '../public/http';
import { renderPath } from '../public/render';
import { maxNeeds, toImg } from '../public/theme-data';
import { type AppEnv, audit, type Ctx, contentDb, readJson, requireCap, sameDb } from './context';

export const appearanceRoutes = new Hono<AppEnv>();

const MAX_PARTS = 60;
const PART_BYTES = 256 * 1024;
const bad = (message: string, status: 400 | 404 | 409 | 422 = 400) => new HTTPException(status, { message });
const dal = (c: Ctx) => appearanceDal(contentDb(c), c.get('site').id);
const commit = (c: Ctx, statements: D1PreparedStatement[]) =>
  batchWithBump(
    c.get('cdb'),
    contentDb(c),
    c.get('site').id,
    statements,
    { generation: true },
    clock.now(),
    sameDb(c),
  );
const idParam = (c: Ctx) => {
  const v = Number(c.req.param('id'));
  if (!Number.isSafeInteger(v) || v <= 0) throw bad('Not found', 404);
  return v;
};
const json = <T>(s: string, fallback: T): T => {
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

async function siteHosts(c: Ctx) {
  const { results } = await c
    .get('cdb')
    .prepare('SELECT hostname, is_primary AS isPrimary FROM domains WHERE site_id = ?')
    .bind(c.get('site').id)
    .all<{ hostname: string; isPrimary: number }>();
  return {
    hosts: results.map((r) => r.hostname),
    primary: results.find((r) => r.isPrimary)?.hostname ?? null,
  };
}

// ── parts ───────────────────────────────────────────────────────────────────────────────

const PartInput = z.object({
  kind: z.enum(PART_KINDS),
  name: z.string().trim().min(1).max(80),
  data: z.unknown(),
  conditions: Conditions.default({ all: true }),
  hook: z.enum(HOOKS).nullable().default(null),
  priority: z.number().int().min(0).max(1000).default(10),
  active: z.boolean().default(true),
});
type PartInput = z.infer<typeof PartInput>;

interface CleanPart {
  kind: PartKind;
  name: string;
  data: unknown;
  conditions: Conditions;
  hook: string | null;
  priority: number;
  active: boolean;
}

/**
 * Validates a part with its kind's schema, then renders every HTML block from its editor JSON.
 * Client-sent `html` is discarded. Raw-HTML blocks follow the post rule (admins only).
 */
function cleanPart(input: PartInput, hosts: string[], allowRawHtml: boolean): CleanPart {
  if (input.kind === 'hook' ? !input.hook : input.hook !== null)
    throw bad(input.kind === 'hook' ? 'Choose where the hook goes' : 'Only hooks have a hook position');
  const data = PartData[input.kind].parse(input.data) as Record<string, unknown>;
  const render = (node: Record<string, unknown>, max: number, where: string) => {
    let out = '';
    if (node.doc) {
      try {
        out = walkContent(node.doc, { allowRawHtml, siteHosts: hosts }).html;
      } catch (e) {
        if (e instanceof ContentError) throw bad(`${where}: ${e.message}`, 422);
        throw e;
      }
    }
    if (out.length > max) throw bad(`${where} is too long`, 422);
    node.html = out;
  };
  if (input.kind === 'hook') render(data, 50_000, 'Hook content');
  else {
    const visit = (v: unknown): void => {
      if (Array.isArray(v)) for (const x of v) visit(x);
      else if (v && typeof v === 'object') {
        const o = v as Record<string, unknown>;
        if (o.type === 'html' && 'html' in o) render(o, 20_000, 'HTML block');
        else for (const x of Object.values(o)) visit(x);
      }
    };
    visit(data);
  }
  return {
    kind: input.kind,
    name: input.name,
    data,
    conditions: input.conditions,
    hook: input.hook,
    priority: input.priority,
    active: input.active,
  };
}

const presentPart = (r: PartRow) => ({
  id: r.id,
  kind: r.kind,
  name: r.name,
  data: json<unknown>(r.data, {}),
  conditions: json<Conditions>(r.conditions, { all: true }),
  hook: r.hook,
  priority: r.priority,
  active: !!r.active,
  updatedAt: r.updatedAt,
});

/** Sidebar handles are how elements and widgets reference a sidebar: unique per site. */
function checkSidebarHandle(p: CleanPart, others: PartRow[]) {
  if (p.kind !== 'sidebar') return;
  const handle = (p.data as { handle: string }).handle;
  if (others.some((o) => o.kind === 'sidebar' && json<{ handle?: string }>(o.data, {}).handle === handle))
    throw bad(`A sidebar with the handle "${handle}" already exists`, 409);
}

const partRow = (p: CleanPart) => ({
  name: p.name,
  data: JSON.stringify(p.data),
  conditions: JSON.stringify(p.conditions),
  hook: p.hook,
  priority: p.priority,
  active: p.active ? 1 : 0,
});
const allowRaw = (c: Ctx) => {
  const a = c.get('actor');
  return a.isSuperadmin || a.role === 'admin';
};

appearanceRoutes.use('/appearance/*', requireCap('theme.manage'));
appearanceRoutes.use('/appearance', requireCap('theme.manage'));
appearanceRoutes.use('/menus/*', requireCap('theme.manage'));
appearanceRoutes.use('/menus', requireCap('theme.manage'));

appearanceRoutes.get('/appearance', async (c) => {
  const a = dal(c);
  const [settings, parts, menus, hosts] = await Promise.all([
    a.getSettings(['theme.atlas', 'site.identity', 'reading']),
    a.parts(),
    a.menus(),
    siteHosts(c),
  ]);
  const s = new Map(settings.results.map((r) => [r.key, json<unknown>(r.value, null)]));
  const identity = Identity.safeParse(s.get('site.identity') ?? {});
  const reading = Reading.safeParse(s.get('reading') ?? {});
  return c.json({
    customizer: parseCustomizer(s.get('theme.atlas')),
    identity: identity.success ? identity.data : Identity.parse({}),
    reading: reading.success ? reading.data : Reading.parse({}),
    parts: parts.results.map(presentPart),
    menus: menus.results,
    locations: MENU_LOCATIONS,
    hooks: HOOKS,
    presets: Object.values(PRESETS).map((p) => ({
      name: p.name,
      label: p.label,
      description: p.description,
    })),
    origin: hosts.primary ? `https://${hosts.primary}` : null,
  });
});

appearanceRoutes.put('/appearance/customizer', async (c) => {
  const input = await readJson(c, Customizer, PART_BYTES);
  await commit(c, [dal(c).putSetting('theme.atlas', input, clock.now())]);
  await audit(c, {
    siteId: c.get('site').id,
    action: 'theme.customizer',
    entityType: 'setting',
    entityId: 'theme.atlas',
  });
  return c.json({ customizer: input });
});

async function checkMedia(c: Ctx, ids: Array<number | null>) {
  const want = [...new Set(ids.filter((x): x is number => !!x))];
  if (!want.length) return;
  const { results } = await publicDal(contentDb(c), c.get('site').id).mediaByIds(want).all<{ id: number }>();
  if (results.length !== want.length) throw bad('Unknown media item');
}

appearanceRoutes.put('/appearance/identity', async (c) => {
  const input = await readJson(c, Identity);
  await checkMedia(c, [input.logoMediaId, input.iconMediaId]);
  await commit(c, [dal(c).putSetting('site.identity', input, clock.now())]);
  await audit(c, {
    siteId: c.get('site').id,
    action: 'theme.identity',
    entityType: 'setting',
    entityId: 'site.identity',
  });
  return c.json({ identity: input });
});

/** Front page / posts page must be published pages. */
async function checkReading(c: Ctx, r: Reading) {
  if (r.front === 'page' && !r.frontPageId) throw bad('Choose the page to show on the front page');
  if (r.frontPageId && r.frontPageId === r.postsPageId)
    throw bad('The front page and posts page must differ');
  const ids = [r.frontPageId, r.postsPageId].filter((x): x is number => !!x);
  if (!ids.length) return;
  const { results } = await contentDb(c)
    .prepare(
      `SELECT id FROM posts WHERE site_id = ? AND type = 'page' AND status = 'published' AND id IN (${ids.map(() => '?').join(',')})`,
    )
    .bind(c.get('site').id, ...ids)
    .all<{ id: number }>();
  if (results.length !== ids.length) throw bad('Choose a published page');
}

appearanceRoutes.get('/settings/reading', requireCap('settings.manage'), async (c) => {
  const { results } = await dal(c).getSettings(['reading']);
  const r = Reading.safeParse(results[0] ? json<unknown>(results[0].value, {}) : {});
  return c.json({ reading: r.success ? r.data : Reading.parse({}) });
});

appearanceRoutes.put('/settings/reading', requireCap('settings.manage'), async (c) => {
  const input = await readJson(c, Reading);
  await checkReading(c, input);
  await commit(c, [dal(c).putSetting('reading', input, clock.now())]);
  await audit(c, {
    siteId: c.get('site').id,
    action: 'settings.reading',
    entityType: 'setting',
    entityId: 'reading',
    meta: { front: input.front, frontPageId: input.frontPageId, postsPageId: input.postsPageId },
  });
  return c.json({ reading: input });
});

appearanceRoutes.post('/appearance/parts', async (c) => {
  const [input, { hosts }, existing] = await Promise.all([
    readJson(c, PartInput, PART_BYTES),
    siteHosts(c),
    dal(c).parts(),
  ]);
  if (existing.results.length >= MAX_PARTS) throw bad(`A site can have at most ${MAX_PARTS} parts`, 409);
  const p = cleanPart(input, hosts, allowRaw(c));
  checkSidebarHandle(p, existing.results);
  const { results } = await commit(c, [dal(c).insertPart({ kind: p.kind, ...partRow(p) }, clock.now())]);
  const row = results[0]?.results[0] as PartRow;
  await audit(c, {
    siteId: c.get('site').id,
    action: 'theme.part.create',
    entityType: 'theme_part',
    entityId: row.id,
    meta: { kind: p.kind, name: p.name },
  });
  return c.json({ part: presentPart(row) }, 201);
});

appearanceRoutes.put('/appearance/parts/:id', async (c) => {
  const id = idParam(c);
  const [input, { hosts }, existing] = await Promise.all([
    readJson(c, PartInput, PART_BYTES),
    siteHosts(c),
    dal(c).parts(),
  ]);
  const current = existing.results.find((r) => r.id === id);
  if (!current) throw bad('Part not found', 404);
  if (current.kind !== input.kind) throw bad('A part’s kind cannot change');
  const p = cleanPart(input, hosts, allowRaw(c));
  checkSidebarHandle(
    p,
    existing.results.filter((r) => r.id !== id),
  );
  const { results } = await commit(c, [dal(c).updatePart(id, partRow(p), clock.now())]);
  await audit(c, {
    siteId: c.get('site').id,
    action: 'theme.part.update',
    entityType: 'theme_part',
    entityId: id,
    meta: { kind: p.kind, name: p.name },
  });
  return c.json({ part: presentPart(results[0]?.results[0] as PartRow) });
});

appearanceRoutes.delete('/appearance/parts/:id', async (c) => {
  const id = idParam(c);
  const part = await dal(c).part(id);
  if (!part) throw bad('Part not found', 404);
  await commit(c, [dal(c).deletePart(id)]);
  await audit(c, {
    siteId: c.get('site').id,
    action: 'theme.part.delete',
    entityType: 'theme_part',
    entityId: id,
    meta: { kind: part.kind, name: part.name },
  });
  return c.json({ ok: true });
});

/** Replaces every part and the customizer with the preset's; menus are only created where none exist. */
appearanceRoutes.post('/appearance/presets/:name/apply', async (c) => {
  const preset = PRESETS[c.req.param('name')];
  if (!preset) throw bad('Unknown preset', 404);
  // The site's own CSS is content, not part of a preset: it survives the switch.
  const { results: saved } = await dal(c).getSettings(['theme.atlas']);
  const css = parseCustomizer(saved[0] ? json<unknown>(saved[0].value, null) : null).css;
  const stmts = presetStatements(contentDb(c), c.get('site').id, preset, clock.now(), true);
  if (css)
    stmts.push(dal(c).putSetting('theme.atlas', { ...parseCustomizer(preset.customizer), css }, clock.now()));
  await commit(c, stmts);
  await audit(c, {
    siteId: c.get('site').id,
    action: 'theme.preset',
    entityType: 'preset',
    entityId: preset.name,
  });
  return c.json({ ok: true });
});

// ── menus ───────────────────────────────────────────────────────────────────────────────

const LOCATION_HANDLES: readonly string[] = MENU_LOCATIONS.map((l) => l.handle);

/** Limits, location, and that every referenced post/term/type belongs to this site. */
async function checkMenu(c: Ctx, m: MenuInput) {
  const stats = menuStats(m.items);
  if (stats.count > MAX_MENU_ITEMS) throw bad(`A menu can have at most ${MAX_MENU_ITEMS} items`);
  if (stats.depth > MAX_MENU_DEPTH) throw bad(`Menus can nest at most ${MAX_MENU_DEPTH} levels`);
  if (m.location && !LOCATION_HANDLES.includes(m.location)) throw bad('Unknown menu location');
  const postIds = new Set<number>();
  const termIds = new Set<number>();
  const types = new Set<string>();
  const visit = (list: MenuItemInput[]) => {
    for (const it of list) {
      if (it.kind === 'post') postIds.add(it.objectId!);
      else if (it.kind === 'term') termIds.add(it.objectId!);
      else if (it.kind === 'archive') types.add(it.url!);
      visit(it.children);
    }
  };
  visit(m.items);
  const found = await dal(c).existingObjects([...postIds], [...termIds]);
  if (found.posts.size !== postIds.size || found.terms.size !== termIds.size)
    throw bad('A menu item links to something that no longer exists');
  if (types.size) {
    const { results } = await contentDb(c)
      .prepare(
        `SELECT name FROM post_types WHERE site_id = ? AND has_archive = 1 AND rewrite_base != '' AND name IN (${[...types].map(() => '?').join(',')})`,
      )
      .bind(c.get('site').id, ...types)
      .all<{ name: string }>();
    if (results.length !== types.size) throw bad('That post type has no archive page');
  }
}

/** Stored rows → nested items, with the referenced object's current title/path for the editor. */
function itemTree(rows: MenuItemRow[]) {
  type Node = Omit<MenuItemRow, 'parentId' | 'position'> & { children: Node[] };
  const byId = new Map<number, Node>();
  const roots: Node[] = [];
  for (const { parentId: _p, position: _pos, ...r } of rows) byId.set(r.id, { ...r, children: [] });
  for (const r of rows) {
    const n = byId.get(r.id)!;
    const parent = r.parentId ? byId.get(r.parentId) : undefined;
    (parent ? parent.children : roots).push(n);
  }
  return roots;
}

appearanceRoutes.get('/menus', async (c) => {
  const a = dal(c);
  const { results: menus } = await a.menus();
  // ?items=1: with their items, for AI apps.
  if (c.req.query('items') !== '1' || !menus.length) return c.json({ menus });
  const rows = await Promise.all(menus.slice(0, 20).map((m) => a.menuItems(m.id)));
  return c.json({
    menus: menus.map((m, i) => ({
      ...m,
      items: itemTree(rows[i]?.results ?? []),
    })),
  });
});

appearanceRoutes.get('/menus/:id', async (c) => {
  const id = idParam(c);
  const a = dal(c);
  const [menu, items] = await Promise.all([a.menu(id), a.menuItems(id)]);
  if (!menu) throw bad('Menu not found', 404);
  return c.json({ menu, items: itemTree(items.results) });
});

appearanceRoutes.post('/menus', async (c) => {
  const input = await readJson(c, MenuInput, PART_BYTES);
  await checkMenu(c, input);
  const a = dal(c);
  const now = clock.now();
  // The new id is needed for the items, so creating takes two batches; the bump comes with the second.
  const first = await contentDb(c).batch([
    ...(input.location ? [a.releaseLocation(input.location, 0)] : []),
    a.insertMenu(input.name, input.location, now),
  ]);
  const menu = first.at(-1)?.results[0] as { id: number; name: string; location: string | null };
  await commit(c, a.replaceItems(menu.id, input.items));
  await audit(c, {
    siteId: c.get('site').id,
    action: 'menu.create',
    entityType: 'menu',
    entityId: menu.id,
    meta: { name: input.name, location: input.location },
  });
  return c.json({ menu }, 201);
});

appearanceRoutes.put('/menus/:id', async (c) => {
  const id = idParam(c);
  const input = await readJson(c, MenuInput, PART_BYTES);
  const a = dal(c);
  if (!(await a.menu(id))) throw bad('Menu not found', 404);
  await checkMenu(c, input);
  const now = clock.now();
  const { results } = await commit(c, [
    ...(input.location ? [a.releaseLocation(input.location, id)] : []),
    a.updateMenu(id, input.name, input.location, now),
    ...a.replaceItems(id, input.items),
  ]);
  await audit(c, {
    siteId: c.get('site').id,
    action: 'menu.update',
    entityType: 'menu',
    entityId: id,
    meta: { name: input.name, location: input.location, items: menuStats(input.items).count },
  });
  return c.json({ menu: results[input.location ? 1 : 0]?.results[0] });
});

appearanceRoutes.delete('/menus/:id', async (c) => {
  const id = idParam(c);
  const a = dal(c);
  const menu = await a.menu(id);
  if (!menu) throw bad('Menu not found', 404);
  await commit(c, a.deleteMenu(id));
  await audit(c, {
    siteId: c.get('site').id,
    action: 'menu.delete',
    entityType: 'menu',
    entityId: id,
    meta: { name: menu.name },
  });
  return c.json({ ok: true });
});

// ── preview ─────────────────────────────────────────────────────────────────────────────

const PreviewInput = z.object({
  path: z.string().max(2048).default('/'),
  q: z.string().max(200).nullable().default(null),
  customizer: z.unknown().optional(),
  identity: Identity.optional(),
  reading: Reading.optional(),
  /** The full draft set of parts; omit to keep the saved ones. */
  parts: z.array(PartInput).max(MAX_PARTS).optional(),
});

/**
 * Renders one page of the live site with a draft theme. Nothing is stored or cached; the response is
 * the page HTML for the builder's sandboxed preview frame.
 */
appearanceRoutes.post('/appearance/preview', async (c) => {
  const input = await readJson(c, PreviewInput, 1024 * 1024);
  const path = canonicalPath(input.path);
  if (!path) throw bad('Invalid path');
  const site = c.get('site');
  const { hosts, primary } = await siteHosts(c);
  const parts = input.parts?.map((p) => cleanPart(p, hosts, allowRaw(c)));
  if (input.reading) await checkReading(c, input.reading);
  const customizer = input.customizer === undefined ? undefined : Customizer.parse(input.customizer);
  const identity = input.identity;
  const base = mediaBase(c.env);
  const media = new Map<number, MediaCols>();
  const mediaIds = [identity?.logoMediaId, identity?.iconMediaId].filter((x): x is number => !!x);
  if (mediaIds.length) {
    const { results } = await publicDal(contentDb(c), site.id)
      .mediaByIds(mediaIds)
      .all<MediaCols & { id: number }>();
    for (const m of results) media.set(m.id, m);
  }

  const origin = primary ? `https://${primary}` : new URL(c.req.url).origin;
  const out = await renderPath(
    c.env,
    site,
    origin,
    path,
    path === '/search' ? { q: normalizeQuery(input.q), type: null, page: 1 } : null,
    (st) => {
      const theme = { ...st.theme, site: { ...st.theme.site } };
      if (customizer) theme.customizer = customizer;
      if (identity) {
        const logo = identity.logoMediaId ? media.get(identity.logoMediaId) : undefined;
        const icon = identity.iconMediaId ? media.get(identity.iconMediaId) : undefined;
        theme.site.identity = identity;
        theme.site.logo = logo ? toImg(logo, base, site.name) : null;
        theme.site.icon = icon?.mKey ? base + icon.mKey : null;
      }
      let needs = st.maxNeeds;
      if (parts) {
        const live = parts.filter((p) => p.active);
        let n = 0;
        const of = <K extends PartKind>(k: K) =>
          live
            .filter((p) => p.kind === k)
            .map((p) => ({
              id: --n,
              name: p.name,
              conditions: p.conditions,
              priority: p.priority,
              hook: p.hook as never,
              data: p.data as never,
            }));
        theme.headers = of('header');
        theme.footers = of('footer');
        theme.sidebars = of('sidebar');
        theme.hooks = of('hook');
        needs = maxNeeds(theme.sidebars);
      }
      return { ...st, theme, reading: input.reading ?? st.reading, maxNeeds: needs };
    },
  );
  if (out.kind === 'redirect')
    return c.json({ kind: 'redirect', status: out.status, location: out.location });
  if (out.kind === 'gone') return c.json({ kind: 'gone', status: 410 });
  return c.json({ kind: 'page', status: out.status, html: out.html });
});
