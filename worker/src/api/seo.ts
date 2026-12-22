/**
 * SEO admin API: site SEO settings, per-term SEO fields, the redirect manager, the 404 log and
 * internal link suggestions. Every change is one D1 batch with the right version bump (settings →
 * generation, term SEO → that term's listing scope, redirects → config) plus an audit row.
 */

import { RobotsDirectives } from '@masterpress/shared/schemas';
import { parseSeoSettings, robotsContent, SeoSettings } from '@masterpress/shared/seo';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import * as z from 'zod';
import { type BumpOpts, batchWithBump } from '../core/publish-versions';
import { appearanceDal } from '../db/dal/appearance';
import { type RedirectInput, type RedirectRow, seoDal } from '../db/dal/seo';
import { clock } from '../lib/time';
import { canonicalPath } from '../public/http';
import { ftsQuery } from '../public/render';
import {
  MAX_REDIRECTS,
  MAX_REGEX_RULES,
  normalizeTarget,
  REDIRECT_STATUSES,
  regexProblem,
} from '../seo/redirects';
import { type AppEnv, audit, type Ctx, contentDb, readJson, requireCap, sameDb } from './context';

export const seoRoutes = new Hono<AppEnv>();

const bad = (message: string, status: 400 | 404 | 409 | 422 = 400) => new HTTPException(status, { message });
const dal = (c: Ctx) => seoDal(contentDb(c), c.get('site').id);
const commit = (c: Ctx, statements: D1PreparedStatement[], bump: BumpOpts) =>
  batchWithBump(c.get('cdb'), contentDb(c), c.get('site').id, statements, bump, clock.now(), sameDb(c));
const idParam = (c: Ctx) => {
  const v = Number(c.req.param('id'));
  if (!Number.isSafeInteger(v) || v <= 0) throw bad('Not found', 404);
  return v;
};
const PAGE_SIZE = 50;
const pageParam = (c: Ctx) => Math.max(1, Math.min(10_000, Number(c.req.query('page') ?? 1) || 1));

seoRoutes.use('/seo/*', async (c, next) => {
  // Link suggestions serve the editor; everything else is site-wide SEO.
  if (c.req.path.endsWith('/seo/link-suggestions') || c.req.path.endsWith('/seo/snippet'))
    return requireCap('seo.edit_post')(c, next);
  return requireCap('seo.manage')(c, next);
});
seoRoutes.use('/redirects', requireCap('seo.manage'));
seoRoutes.use('/redirects/*', requireCap('seo.manage'));

// ── settings ─────────────────────────────────────────────────────────────────────────────

async function loadSettings(c: Ctx): Promise<SeoSettings> {
  const { results } = await appearanceDal(contentDb(c), c.get('site').id).getSettings(['seo']);
  let raw: unknown = {};
  try {
    raw = results[0] ? JSON.parse(results[0].value) : {};
  } catch {
    raw = {};
  }
  return parseSeoSettings(raw);
}

seoRoutes.get('/seo/settings', async (c) => {
  const db = contentDb(c);
  const siteId = c.get('site').id;
  const [settings, types, taxes] = await Promise.all([
    loadSettings(c),
    db
      .prepare('SELECT name, label_plural AS label, public FROM post_types WHERE site_id = ? ORDER BY name')
      .bind(siteId)
      .all<{ name: string; label: string; public: number }>(),
    db
      .prepare('SELECT name, label_plural AS label, public FROM taxonomies WHERE site_id = ? ORDER BY name')
      .bind(siteId)
      .all<{ name: string; label: string; public: number }>(),
  ]);
  return c.json({
    settings,
    types: types.results.filter((t) => t.public && t.name !== 'attachment'),
    taxonomies: taxes.results.filter((t) => t.public),
  });
});

seoRoutes.put('/seo/settings', async (c) => {
  const input = await readJson(c, SeoSettings, 64 * 1024);
  const current = await loadSettings(c);
  const siteId = c.get('site').id;
  // The IndexNow key is server-generated and never taken from the client.
  let key = current.indexNow.key;
  if (input.indexNow.enabled && !key) {
    const b = crypto.getRandomValues(new Uint8Array(16));
    key = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  }
  const settings: SeoSettings = { ...input, indexNow: { enabled: input.indexNow.enabled, key } };
  if (settings.social.imageId) {
    const m = await contentDb(c)
      .prepare('SELECT 1 AS x FROM media WHERE site_id = ? AND id = ?')
      .bind(siteId, settings.social.imageId)
      .first();
    if (!m) throw bad(`Media ${settings.social.imageId} not found`, 422);
  }
  await commit(c, [appearanceDal(contentDb(c), siteId).putSetting('seo', settings, clock.now())], {
    generation: true,
  });
  await audit(c, {
    siteId,
    action: 'seo.settings',
    entityType: 'setting',
    entityId: 'seo',
    meta: { indexNow: settings.indexNow.enabled, sitemap: settings.sitemap.enabled },
  });
  return c.json({ settings });
});

/** What the editor's SERP preview needs (title templates, origin, tagline) for anyone who edits SEO. */
seoRoutes.get('/seo/snippet', async (c) => {
  const site = c.get('site');
  const [settings, identity, host] = await Promise.all([
    loadSettings(c),
    appearanceDal(contentDb(c), site.id).getSettings(['site.identity']),
    c
      .get('cdb')
      .prepare('SELECT hostname FROM domains WHERE site_id = ? AND is_primary = 1')
      .bind(site.id)
      .first<{ hostname: string }>(),
  ]);
  let tagline = '';
  try {
    tagline = String((JSON.parse(identity.results[0]?.value ?? '{}') as { tagline?: string }).tagline ?? '');
  } catch {
    tagline = '';
  }
  return c.json({
    siteName: site.name,
    locale: site.locale,
    tagline,
    host: host?.hostname ?? null,
    separator: settings.separator,
    titles: settings.titles,
    types: Object.fromEntries(
      Object.entries(settings.types).map(([k, v]) => [k, { title: v.title ?? null, noindex: v.noindex }]),
    ),
  });
});

// ── term SEO ─────────────────────────────────────────────────────────────────────────────

const TermSeo = z.object({
  title: z.string().trim().max(300).default(''),
  description: z.string().trim().max(500).default(''),
  canonical: z.union([z.url().max(2048), z.literal('')]).default(''),
  robots: RobotsDirectives.default({ index: true, follow: true }),
});

seoRoutes.get('/seo/terms/:id', async (c) => {
  const id = idParam(c);
  const term = await contentDb(c)
    .prepare('SELECT id, name, path FROM terms WHERE site_id = ? AND id = ?')
    .bind(c.get('site').id, id)
    .first<{ id: number; name: string; path: string }>();
  if (!term) throw bad('Not found', 404);
  const row = await dal(c).termSeo(id);
  let robots: unknown = { index: true, follow: true };
  try {
    if (row?.robots) robots = JSON.parse(row.robots);
  } catch {
    /* defaults */
  }
  return c.json({
    term,
    seo: {
      title: row?.title ?? '',
      description: row?.description ?? '',
      canonical: row?.canonical ?? '',
      robots,
    },
  });
});

seoRoutes.put('/seo/terms/:id', async (c) => {
  const id = idParam(c);
  const input = await readJson(c, TermSeo);
  const exists = await contentDb(c)
    .prepare('SELECT taxonomy FROM terms WHERE site_id = ? AND id = ?')
    .bind(c.get('site').id, id)
    .first<{ taxonomy: string }>();
  if (!exists) throw bad('Not found', 404);
  const robots =
    input.robots.index && input.robots.follow && robotsContent(input.robots) === robotsContent(null);
  await commit(
    c,
    [
      dal(c).upsertTermSeo(
        id,
        {
          title: input.title || null,
          description: input.description || null,
          canonical: input.canonical || null,
          robots: robots ? null : JSON.stringify(input.robots),
        },
        clock.now(),
      ),
    ],
    // The term page, and the taxonomy's sitemap (indexability may have changed).
    { scopes: [`term:${id}`, `tax:${exists.taxonomy}`] },
  );
  await audit(c, { siteId: c.get('site').id, action: 'seo.term', entityType: 'term', entityId: id });
  return c.json({ seo: input });
});

// ── redirects ────────────────────────────────────────────────────────────────────────────

const RedirectBody = z.object({
  source: z.string().trim().min(1).max(1024),
  match: z.enum(['exact', 'prefix', 'regex']).default('exact'),
  target: z.string().trim().max(2048).nullable().default(null),
  status: z
    .number()
    .int()
    .refine(
      (s) => (REDIRECT_STATUSES as readonly number[]).includes(s),
      'Status must be 301, 302, 307, 308 or 410',
    )
    .default(301),
  active: z.boolean().default(true),
  note: z.string().trim().max(300).nullable().default(null),
});

/** Normalizes and checks one rule; returns the stored shape. */
async function cleanRedirect(c: Ctx, body: z.infer<typeof RedirectBody>, id: number): Promise<RedirectInput> {
  let source = body.source;
  if (body.match === 'regex') {
    const problem = regexProblem(source);
    if (problem) throw bad(problem, 422);
  } else {
    let raw = source;
    if (/^https?:\/\//i.test(raw)) {
      try {
        raw = new URL(raw).pathname; // a pasted full URL: only the path matters
      } catch {
        throw bad('Source must be a path like /old-page', 422);
      }
    }
    if (!raw.startsWith('/')) throw bad('Source must be a path like /old-page', 422);
    const p = canonicalPath(raw);
    if (!p) throw bad('Source path is not valid', 422);
    if (p === '/') throw bad('The home page cannot be redirected', 422);
    source = p;
  }
  const status = body.status as RedirectInput['status'];
  let target: string | null = null;
  if (status !== 410) {
    if (!body.target) throw bad('Enter where the redirect goes', 422);
    const t = normalizeTarget(body.target);
    if ('error' in t) throw bad(t.error, 422);
    target = t.ok;
    const tPath = target.startsWith('/') ? target.split(/[?#]/)[0]! : null;
    if (tPath && body.match === 'exact' && tPath === source)
      throw bad('A redirect cannot point to itself', 422);
    if (tPath && body.match === 'prefix' && (tPath === source || tPath.startsWith(`${source}/`)))
      throw bad('A prefix redirect cannot point inside its own prefix (it would loop)', 422);
  }

  const d = dal(c);
  const [dup, live, loop, regexCount, total] = await Promise.all([
    d.duplicate(source, body.match, id),
    body.match === 'regex' ? Promise.resolve(null) : d.liveAt(source),
    target?.startsWith('/') && body.match === 'exact'
      ? contentDb(c)
          .prepare(
            "SELECT id FROM redirects WHERE site_id = ? AND match = 'exact' AND active = 1 AND source = ? AND target = ?",
          )
          .bind(c.get('site').id, target.split(/[?#]/)[0], source)
          .first<{ id: number }>()
      : Promise.resolve(null),
    body.match === 'regex' ? d.countRegex() : Promise.resolve(null),
    id ? Promise.resolve(null) : d.countAll(),
  ]);
  if (dup) throw bad(`A redirect from ${source} already exists`, 409);
  if (live)
    throw bad(
      `A published ${live.kind} uses ${source}; change its URL first or the redirect never fires`,
      409,
    );
  if (loop && loop.id !== id) throw bad(`${target} already redirects back to ${source} (loop)`, 409);
  if (regexCount && regexCount.n >= MAX_REGEX_RULES && !id)
    throw bad(`At most ${MAX_REGEX_RULES} regex redirects per site`, 409);
  if (total && total.n >= MAX_REDIRECTS) throw bad(`At most ${MAX_REDIRECTS} redirects per site`, 409);
  return { source, match: body.match, target, status, active: body.active, note: body.note || null };
}

const presentRedirect = (r: RedirectRow) => ({ ...r, active: !!r.active });

seoRoutes.get('/redirects', async (c) => {
  const page = pageParam(c);
  const q = (c.req.query('q') ?? '').trim().slice(0, 200);
  const m = c.req.query('match');
  const match = m === 'exact' || m === 'prefix' || m === 'regex' ? m : null;
  const [list, count] = dal(c).listRedirects(q, match, PAGE_SIZE, (page - 1) * PAGE_SIZE);
  const [l, n] = await contentDb(c).batch([list, count]);
  const total = ((n?.results[0] as { n: number } | undefined)?.n ?? 0) as number;
  return c.json({
    redirects: ((l?.results ?? []) as unknown as RedirectRow[]).map(presentRedirect),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
  });
});

seoRoutes.post('/redirects', async (c) => {
  const body = await readJson(c, RedirectBody);
  const r = await cleanRedirect(c, body, 0);
  const d = dal(c);
  const stmts = [d.insertRedirect(r, 'manual', c.get('actor').userId, clock.now())];
  if (r.match === 'exact') stmts.push(d.resolveNotFound(r.source));
  const { results } = await commit(c, stmts, { config: true });
  const row = results[0]?.results[0] as RedirectRow;
  await audit(c, {
    siteId: c.get('site').id,
    action: 'redirect.create',
    entityType: 'redirect',
    entityId: row.id,
    meta: { source: r.source, target: r.target, status: r.status, match: r.match },
  });
  return c.json({ redirect: presentRedirect(row) }, 201);
});

seoRoutes.get('/redirects/:id', async (c) => {
  const row = await dal(c).getRedirect(idParam(c));
  if (!row) throw bad('Not found', 404);
  return c.json({ redirect: presentRedirect(row) });
});

seoRoutes.put('/redirects/:id', async (c) => {
  const id = idParam(c);
  const existing = await dal(c).getRedirect(id);
  if (!existing) throw bad('Not found', 404);
  const body = await readJson(c, RedirectBody);
  const r = await cleanRedirect(c, body, id);
  const { results } = await commit(c, [dal(c).updateRedirect(id, r)], { config: true });
  const row = results[0]?.results[0] as RedirectRow;
  await audit(c, {
    siteId: c.get('site').id,
    action: 'redirect.update',
    entityType: 'redirect',
    entityId: id,
    meta: { source: r.source, target: r.target, status: r.status, match: r.match, active: r.active },
  });
  return c.json({ redirect: presentRedirect(row) });
});

const Ids = z.object({ ids: z.array(z.number().int().positive()).min(1).max(500) });

seoRoutes.delete('/redirects/:id', async (c) => {
  const id = idParam(c);
  const existing = await dal(c).getRedirect(id);
  if (!existing) throw bad('Not found', 404);
  await commit(c, [dal(c).deleteRedirects([id])], { config: true });
  await audit(c, {
    siteId: c.get('site').id,
    action: 'redirect.delete',
    entityType: 'redirect',
    entityId: id,
    meta: { source: existing.source },
  });
  return c.json({ ok: true });
});

seoRoutes.post('/redirects/delete', async (c) => {
  const { ids } = await readJson(c, Ids);
  const { results } = await commit(c, [dal(c).deleteRedirects(ids)], { config: true });
  const removed = results[0]?.meta.changes ?? 0;
  await audit(c, {
    siteId: c.get('site').id,
    action: 'redirect.delete',
    entityType: 'redirect',
    entityId: undefined,
    meta: { count: removed },
  });
  return c.json({ removed });
});

// ── 404 log ──────────────────────────────────────────────────────────────────────────────

seoRoutes.get('/seo/404s', async (c) => {
  const page = pageParam(c);
  const order = c.req.query('order') === 'recent' ? 'recent' : 'hits';
  const [list, count] = dal(c).listNotFound(order, PAGE_SIZE, (page - 1) * PAGE_SIZE);
  const [l, n] = await contentDb(c).batch([list!, count!]);
  const total = ((n?.results[0] as { n: number } | undefined)?.n ?? 0) as number;
  return c.json({ items: l?.results ?? [], total, page, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)) });
});

const Paths = z.object({
  paths: z.array(z.string().max(1024)).max(500).optional(),
  all: z.boolean().optional(),
});

seoRoutes.post('/seo/404s/delete', async (c) => {
  const input = await readJson(c, Paths);
  if (!input.all && !input.paths?.length) throw bad('Nothing to delete');
  const stmt = input.all ? dal(c).clearNotFound() : dal(c).deleteNotFound(input.paths!);
  const res = await stmt.run();
  await audit(c, {
    siteId: c.get('site').id,
    action: 'seo.404.clear',
    entityType: 'not_found_log',
    entityId: undefined,
    meta: { all: !!input.all, count: res.meta.changes },
  });
  return c.json({ removed: res.meta.changes });
});

// ── internal link suggestions (one FTS query, on demand) ─────────────────────────────────

seoRoutes.get('/seo/link-suggestions', async (c) => {
  const site = c.get('site');
  const q = (c.req.query('q') ?? '').trim().slice(0, 200);
  const exclude = Number(c.req.query('exclude') ?? 0) || 0;
  const m = ftsQuery(site.id, q.split(/\s+/).slice(0, 4).join(' '));
  if (!m) return c.json({ suggestions: [] });
  const { results } = await contentDb(c)
    .prepare(
      `SELECT p.id, p.title, p.path, p.type FROM (SELECT rowid AS rid, rank FROM posts_fts WHERE posts_fts MATCH ? ORDER BY rank LIMIT 12) f
       CROSS JOIN posts p ON p.site_id = ? AND p.id = f.rid
       WHERE p.status = 'published' AND p.path IS NOT NULL AND p.id != ? ORDER BY f.rank LIMIT 8`,
    )
    .bind(m, site.id, exclude)
    .all<{ id: number; title: string; path: string; type: string }>();
  return c.json({ suggestions: results });
});
