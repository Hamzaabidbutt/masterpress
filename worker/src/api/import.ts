/**
 * WordPress import API (cap `import.run`).
 *
 * The browser reads the export and converts post HTML (packages/shared/src/import); these endpoints only
 * write, in bulk: a few indexed reads and ONE write batch per request — no per-post version bump, render
 * queueing or IndexNow ping. `finish` bumps the site's generation once, so every page re-renders on its
 * next view. Re-running an export is safe: import_map records what each source object became, so terms,
 * media, posts and menus that already exist are reported, not duplicated.
 *
 * CPU: a posts request walks at most MAX_BODY_BYTES of content (the single-post publish budget). A post
 * larger than that is stored as a draft without its derived HTML (the publish limit says "split this
 * post") and reported.
 */
import { ContentError, walkContent } from '@masterpress/shared/blocks';
import { buildPostPath, isReservedPath, termPath } from '@masterpress/shared/content';
import { oldPath, sourceKey } from '@masterpress/shared/import';
import { MAX_ORIGINAL_BYTES } from '@masterpress/shared/media';
import { MAX_BODY_BYTES } from '@masterpress/shared/publish';
import { SeoInput } from '@masterpress/shared/schemas';
import { slugify } from '@masterpress/shared/util';
import {
  MAX_MENU_DEPTH,
  MAX_MENU_ITEMS,
  MenuInput,
  type MenuItemInput,
} from '@masterpress/theme-atlas/schema';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import * as z from 'zod';
import { blockedHost } from '../core/links';
import { batchWithBump } from '../core/publish-versions';
import { appearanceDal } from '../db/dal/appearance';
import { type PostRowInput, postsDal } from '../db/dal/posts';
import { mediaBase } from '../lib/media-url';
import { clock } from '../lib/time';
import { canonicalPath } from '../public/http';
import { type AppEnv, audit, type Ctx, contentDb, readJson, requireCap, sameDb } from './context';
import { linkRows, structuredJson } from './posts';

export const importRoutes = new Hono<AppEnv>();
importRoutes.use('/imports', requireCap('import.run'));
importRoutes.use('/imports/*', requireCap('import.run'));

export const IMPORT_UA = 'masterPress-Importer/1.0';
export const MAX_TERMS_PER_BATCH = 200;
export const MAX_POSTS_PER_BATCH = 25;
export const MAX_MEDIA_PER_BATCH = 50;
/** Request body cap for a posts batch (one oversize post plus envelope). */
const POSTS_REQUEST_BYTES = 1024 * 1024;
const PATHED = new Set(['published', 'scheduled', 'private']);

const bad = (message: string, status: ContentfulStatusCode = 400) => new HTTPException(status, { message });

/** Every SQL statement the import endpoints read with (checked by tests/worker/schema.test.ts). */
export const IMPORT_SQL = {
  get: 'SELECT id, status, stats FROM imports WHERE site_id = ? AND id = ?',
  list: `SELECT id, status, stats, created_at AS createdAt, finished_at AS finishedAt
         FROM imports WHERE site_id = ? ORDER BY created_at DESC LIMIT 20`,
  mappedPosts: `SELECT m.src, p.id, p.type, p.slug, p.path, p.status FROM import_map m
                JOIN posts p ON p.site_id = m.site_id AND p.id = m.object_id
                WHERE m.site_id = ? AND m.src IN (SELECT value FROM json_each(?))`,
  mappedMedia: `SELECT m.src, x.id, x.storage_key AS storageKey, x.width, x.height, x.alt, x.variants
                FROM import_map m JOIN media x ON x.site_id = m.site_id AND x.id = m.object_id
                WHERE m.site_id = ? AND m.src IN (SELECT value FROM json_each(?))`,
  mappedMenus: `SELECT m.src, m.object_id AS id FROM import_map m
                JOIN menus x ON x.site_id = m.site_id AND x.id = m.object_id
                WHERE m.site_id = ? AND m.src IN (SELECT value FROM json_each(?))`,
  types: 'SELECT name, hierarchical, rewrite_base AS base FROM post_types WHERE site_id = ?',
  taxonomies:
    'SELECT name, hierarchical, rewrite_base AS base, object_types AS objectTypes FROM taxonomies WHERE site_id = ?',
  termsById:
    'SELECT id, taxonomy, path FROM terms WHERE site_id = ? AND id IN (SELECT value FROM json_each(?))',
  termsBySlug:
    'SELECT id, slug, path FROM terms WHERE site_id = ? AND taxonomy = ? AND slug IN (SELECT value FROM json_each(?))',
  permalinks: "SELECT value FROM settings WHERE site_id = ? AND key = 'permalinks.post'",
  authors:
    'SELECT user_id AS id FROM authors WHERE site_id = ? AND user_id IN (SELECT value FROM json_each(?))',
  slugs: `SELECT slug FROM posts WHERE site_id = ? AND type = ? AND IFNULL(parent_id, 0) = ? AND IFNULL(locale, '') = ''
          AND (slug = ? OR (slug >= ? AND slug < ?))`,
  pathsTaken: `SELECT path FROM posts WHERE site_id = ?1 AND path IN (SELECT value FROM json_each(?2))
               UNION ALL SELECT path FROM terms WHERE site_id = ?1 AND path IN (SELECT value FROM json_each(?2))`,
  mediaById:
    'SELECT id, storage_key AS storageKey FROM media WHERE site_id = ? AND id IN (SELECT value FROM json_each(?))',
} as const;

/** Control-DB reads (members with their names; the site's hostnames for link classification). */
export const IMPORT_CONTROL_SQL = {
  /** Who may author imported posts: the site's members, and the importing user (a superadmin need not be one). */
  members: `SELECT u.id, u.display_name AS name, u.email FROM users u
            WHERE u.id IN (SELECT value FROM json_each(?2))
              AND (u.id = ?3 OR EXISTS (SELECT 1 FROM memberships m WHERE m.site_id = ?1 AND m.user_id = u.id))`,
  hosts: 'SELECT hostname FROM domains WHERE site_id = ?',
} as const;

interface ImportRow {
  id: number;
  status: string;
  source: string;
  base: string;
}
type Counts = Partial<
  Record<'terms' | 'media' | 'posts' | 'menus' | 'redirects' | 'errors' | 'drafts', number>
>;

const idOf = (c: Ctx) => {
  const n = Number(c.req.param('id'));
  if (!Number.isSafeInteger(n) || n <= 0) throw bad('Not found', 404);
  return n;
};

function readImport(row: { id: number; status: string; stats: string | null } | undefined): ImportRow {
  if (!row) throw bad('Import not found', 404);
  if (row.status !== 'running') throw bad('This import has finished; start a new one', 409);
  const stats = JSON.parse(row.stats ?? '{}') as { source?: string; base?: string };
  return { id: row.id, status: row.status, source: stats.source ?? '', base: stats.base ?? '' };
}

const first = <T>(r: D1Result | undefined) => (r?.results[0] as T | undefined) ?? undefined;
const rows = <T>(r: D1Result | undefined) => (r?.results ?? []) as T[];

/** Adds to the import's counters (one statement, part of the write batch). */
function countStatement(db: D1Database | D1DatabaseSession, siteId: number, id: number, counts: Counts) {
  const entries = Object.entries(counts).filter(([, v]) => v);
  let expr = "IFNULL(stats, '{}')";
  const params: unknown[] = [];
  for (const [k, v] of entries) {
    expr = `json_set(${expr}, '$.counts.${k}', IFNULL(json_extract(stats, '$.counts.${k}'), 0) + ?)`;
    params.push(v);
  }
  return db
    .prepare(`UPDATE imports SET stats = ${expr} WHERE site_id = ? AND id = ?`)
    .bind(...params, siteId, id);
}

function redirectStatement(
  db: D1Database | D1DatabaseSession,
  siteId: number,
  source: string,
  target: string,
  userId: number | null,
  now: number,
) {
  return db
    .prepare(
      `INSERT OR IGNORE INTO redirects (site_id, source, match, target, status, origin, created_by, created_at)
       VALUES (?, ?, 'exact', ?, 301, 'import', ?, ?)`,
    )
    .bind(siteId, source, target, userId, now);
}

/** The old URL's path on the new site, if it is a path worth redirecting. */
function redirectSource(url: string, base: string): string | null {
  if (!url || !base) return null;
  const p = oldPath(url, base);
  if (!p || p === '/') return null;
  return canonicalPath(p);
}

// ── runs ────────────────────────────────────────────────────────────────────────────────

importRoutes.get('/imports', async (c) => {
  const { results } = await contentDb(c).prepare(IMPORT_SQL.list).bind(c.get('site').id).all<{
    id: number;
    status: string;
    stats: string | null;
    createdAt: number;
    finishedAt: number | null;
  }>();
  return c.json({ imports: results.map(({ stats, ...r }) => ({ ...r, stats: JSON.parse(stats ?? '{}') })) });
});

const StartInput = z.object({
  base: z.url({ protocol: /^https?$/ }).max(500),
  title: z.string().max(200).default(''),
  file: z.string().max(200).default(''),
});

importRoutes.post('/imports', async (c) => {
  const input = await readJson(c, StartInput, 4096);
  const siteId = c.get('site').id;
  const stats = {
    source: sourceKey(input.base),
    base: input.base.replace(/\/+$/, ''),
    title: input.title,
    file: input.file,
    counts: {},
  };
  const row = await contentDb(c)
    .prepare(
      `INSERT INTO imports (site_id, source, status, stats, created_by, created_at) VALUES (?, 'wxr', 'running', ?, ?, ?)
       RETURNING id`,
    )
    .bind(siteId, JSON.stringify(stats), c.get('user')!.userId, clock.now())
    .first<{ id: number }>();
  await audit(c, {
    siteId,
    action: 'import.start',
    entityType: 'import',
    entityId: row!.id,
    meta: { source: stats.source, file: input.file },
  });
  return c.json({ import: { id: row!.id, source: stats.source } }, 201);
});

// ── media proxy: the old site's files, fetched server-side (browsers block cross-origin reads) ──

const PROXY_MAX_HOPS = 4;

importRoutes.get('/imports/fetch', requireCap('media.upload'), async (c) => {
  let url: URL;
  try {
    url = new URL(c.req.query('url') ?? '');
  } catch {
    throw bad('Invalid URL');
  }
  for (let hop = 0; ; hop++) {
    if (
      !/^https?:$/.test(url.protocol) ||
      url.username ||
      url.password ||
      (url.port && url.port !== '80' && url.port !== '443') ||
      blockedHost(url.href)
    )
      throw bad('That address cannot be fetched');
    const res = await fetch(url.href, {
      redirect: 'manual',
      headers: { 'user-agent': IMPORT_UA, accept: 'image/*,video/*,audio/*,application/pdf;q=0.9,*/*;q=0.1' },
      signal: AbortSignal.timeout(30_000),
    });
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel();
      if (hop >= PROXY_MAX_HOPS) throw bad('Too many redirects', 502);
      url = new URL(location, url);
      continue;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw bad(`The old site answered ${res.status}`, 502);
    }
    if (Number(res.headers.get('content-length') ?? 0) > MAX_ORIGINAL_BYTES) {
      await res.body.cancel();
      throw bad('File is larger than 20 MB', 413);
    }
    const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    // SVG can carry script: it goes through as bytes, and the upload's own sniffing decides.
    const safeType =
      /^(?:image|video|audio)\/[\w.+-]+$|^application\/pdf$/.test(type) && !type.includes('svg')
        ? type
        : 'application/octet-stream';
    // Content-Length can be absent or wrong: the cap holds while streaming too.
    let seen = 0;
    const cap = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        seen += chunk.byteLength;
        if (seen > MAX_ORIGINAL_BYTES) ctl.error(new Error('File is larger than 20 MB'));
        else ctl.enqueue(chunk);
      },
    });
    return new Response(res.body.pipeThrough(cap), {
      headers: {
        'content-type': safeType,
        'cache-control': 'no-store',
        'content-disposition': 'attachment',
        'x-content-type-options': 'nosniff',
      },
    });
  }
});

// ── terms ───────────────────────────────────────────────────────────────────────────────

const TermItem = z.object({
  taxonomy: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  slug: z.string().min(1).max(200),
  name: z.string().max(500),
  parent: z.string().max(200).nullable().default(null),
  description: z.string().max(5000).default(''),
});
const TermsInput = z.object({ terms: z.array(TermItem).max(MAX_TERMS_PER_BATCH) });

importRoutes.post('/imports/:id/terms', async (c) => {
  const id = idOf(c);
  const input = await readJson(c, TermsInput, 512 * 1024);
  const db = contentDb(c);
  const siteId = c.get('site').id;
  const now = clock.now();
  const norm = (s: string) => slugify(s, 190);
  const byTax = new Map<string, Set<string>>();
  for (const t of input.terms) {
    const set = byTax.get(t.taxonomy) ?? new Set<string>();
    set.add(norm(t.slug));
    if (t.parent) set.add(norm(t.parent));
    byTax.set(t.taxonomy, set);
  }
  const taxList = [...byTax.keys()];
  const read = await db.batch([
    db.prepare(IMPORT_SQL.get).bind(siteId, id),
    db.prepare(IMPORT_SQL.taxonomies).bind(siteId),
    ...taxList.map((t) =>
      db.prepare(IMPORT_SQL.termsBySlug).bind(siteId, t, JSON.stringify([...byTax.get(t)!])),
    ),
  ]);
  readImport(first(read[0]));
  const taxes = new Map(
    rows<{ name: string; hierarchical: number; base: string }>(read[1]).map((t) => [t.name, t]),
  );
  const known = new Map<string, { id: number | null; path: string }>();
  taxList.forEach((t, i) => {
    for (const r of rows<{ id: number; slug: string; path: string }>(read[i + 2]))
      known.set(`${t}/${r.slug}`, r);
  });

  const stmts: D1PreparedStatement[] = [];
  const errors: Record<string, string> = {};
  let created = 0;
  // Parents first: a parent later in the list is resolved on a later pass.
  let pending = input.terms;
  for (let pass = 0; pending.length && pass < 20; pass++) {
    const next: typeof pending = [];
    for (const t of pending) {
      const tax = taxes.get(t.taxonomy);
      const key = `${t.taxonomy}/${t.slug}`;
      const slug = norm(t.slug) || norm(t.name);
      if (!tax || !slug) {
        errors[key] = tax ? 'Invalid slug' : `Unknown taxonomy ${t.taxonomy}`;
        continue;
      }
      if (known.has(`${t.taxonomy}/${slug}`)) continue;
      const parentKey = tax.hierarchical && t.parent ? `${t.taxonomy}/${norm(t.parent)}` : null;
      const parent = parentKey ? known.get(parentKey) : undefined;
      const parentQueued =
        parentKey && !parent && input.terms.some((o) => `${o.taxonomy}/${norm(o.slug)}` === parentKey);
      if (parentQueued && pass < 19) {
        next.push(t);
        continue;
      }
      const path = parent ? `${parent.path}/${slug}` : termPath(tax.base, [slug]);
      stmts.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO terms (site_id, taxonomy, name, slug, parent_id, description, path, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, (SELECT id FROM terms WHERE site_id = ?1 AND taxonomy = ?2 AND slug = ?5), ?6, ?7, ?8, ?8)`,
          )
          .bind(
            siteId,
            t.taxonomy,
            (t.name.trim() || slug).slice(0, 200),
            slug,
            parent ? parentKey!.slice(t.taxonomy.length + 1) : null,
            t.description.trim() || null,
            path,
            now,
          ),
      );
      known.set(`${t.taxonomy}/${slug}`, { id: null, path });
      created++;
    }
    pending = next;
  }
  if (created) stmts.push(countStatement(db, siteId, id, { terms: created }));
  const selectsFrom = stmts.length;
  for (const t of taxList)
    stmts.push(db.prepare(IMPORT_SQL.termsBySlug).bind(siteId, t, JSON.stringify([...byTax.get(t)!])));
  const res = await db.batch(stmts);
  const ids = new Map<string, number>();
  taxList.forEach((t, i) => {
    for (const r of rows<{ id: number; slug: string }>(res[selectsFrom + i])) ids.set(`${t}/${r.slug}`, r.id);
  });
  const terms: Record<string, number> = {};
  for (const t of input.terms) {
    const key = `${t.taxonomy}/${t.slug}`;
    const got = ids.get(`${t.taxonomy}/${norm(t.slug) || norm(t.name)}`);
    if (got) terms[key] = got;
    else errors[key] ??= 'Could not create (its URL is taken)';
  }
  return c.json({ terms, created, errors });
});

// ── media ───────────────────────────────────────────────────────────────────────────────

interface MappedMedia {
  src: string;
  id: number;
  storageKey: string;
  width: number | null;
  height: number | null;
  alt: string | null;
  variants: string;
}

const presentMedia = (c: Ctx, m: MappedMedia) => {
  const base = mediaBase(c.env);
  return {
    id: m.id,
    url: base + m.storageKey,
    width: m.width,
    height: m.height,
    alt: m.alt,
    variants: (
      JSON.parse(m.variants) as Array<{ w: number; h: number | null; fmt: string; key: string }>
    ).map((v) => ({ w: v.w, h: v.h, fmt: v.fmt, url: base + v.key })),
  };
};

const LookupInput = z.object({ ids: z.array(z.number().int().positive()).max(500) });

importRoutes.post('/imports/:id/media/lookup', async (c) => {
  const id = idOf(c);
  const { ids } = await readJson(c, LookupInput, 32 * 1024);
  const db = contentDb(c);
  const siteId = c.get('site').id;
  const imp = readImport(first(await db.prepare(IMPORT_SQL.get).bind(siteId, id).all()));
  const { results } = await db
    .prepare(IMPORT_SQL.mappedMedia)
    .bind(siteId, JSON.stringify(ids.map((w) => `${imp.source}#a${w}`)))
    .all<MappedMedia>();
  const media: Record<string, ReturnType<typeof presentMedia>> = {};
  for (const r of results) media[r.src.slice(r.src.lastIndexOf('#a') + 2)] = presentMedia(c, r);
  return c.json({ media });
});

const MediaInput = z.object({
  items: z
    .array(
      z.object({
        wpId: z.number().int().positive(),
        mediaId: z.number().int().positive(),
        urls: z.array(z.string().max(2048)).max(40).default([]),
      }),
    )
    .max(MAX_MEDIA_PER_BATCH),
});

importRoutes.post('/imports/:id/media', async (c) => {
  const id = idOf(c);
  const { items } = await readJson(c, MediaInput, 512 * 1024);
  const db = contentDb(c);
  const siteId = c.get('site').id;
  const now = clock.now();
  const userId = c.get('user')!.userId;
  const read = await db.batch([
    db.prepare(IMPORT_SQL.get).bind(siteId, id),
    db.prepare(IMPORT_SQL.mediaById).bind(siteId, JSON.stringify(items.map((i) => i.mediaId))),
  ]);
  const imp = readImport(first(read[0]));
  const found = new Map(rows<{ id: number; storageKey: string }>(read[1]).map((m) => [m.id, m.storageKey]));
  const base = mediaBase(c.env);
  const stmts: D1PreparedStatement[] = [];
  let mapped = 0;
  let redirects = 0;
  const missing: number[] = [];
  for (const it of items) {
    const key = found.get(it.mediaId);
    if (!key) {
      missing.push(it.wpId);
      continue;
    }
    stmts.push(
      db
        .prepare(
          `INSERT INTO import_map (site_id, src, kind, object_id, import_id) VALUES (?, ?, 'media', ?, ?)
           ON CONFLICT (site_id, src) DO UPDATE SET object_id = excluded.object_id, import_id = excluded.import_id`,
        )
        .bind(siteId, `${imp.source}#a${it.wpId}`, it.mediaId, id),
    );
    mapped++;
    // Old file URLs (original and every generated size) keep working on the new site.
    for (const u of new Set(it.urls)) {
      const src = redirectSource(u, imp.base);
      if (!src) continue;
      stmts.push(redirectStatement(db, siteId, src, base + key, userId, now));
      redirects++;
    }
  }
  if (mapped) stmts.push(countStatement(db, siteId, id, { media: mapped, redirects }));
  if (stmts.length) await db.batch(stmts);
  return c.json({ mapped, redirects, missing });
});

// ── posts ───────────────────────────────────────────────────────────────────────────────

const PostItem = z.object({
  wpId: z.number().int().positive(),
  type: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  status: z.enum(['published', 'draft', 'pending', 'private', 'scheduled']),
  title: z.string().max(500),
  slug: z.string().max(400).default(''),
  excerpt: z.string().max(2000).default(''),
  content: z.unknown(),
  date: z.number().int().positive().nullable().default(null),
  modified: z.number().int().positive().nullable().default(null),
  parentWpId: z.number().int().nonnegative().default(0),
  menuOrder: z.number().int().min(-1_000_000).max(1_000_000).default(0),
  authorId: z.number().int().positive(),
  termIds: z.array(z.number().int().positive()).max(200).default([]),
  featuredWpId: z.number().int().nonnegative().default(0),
  commentStatus: z.enum(['open', 'closed']).default('closed'),
  seo: SeoInput.optional(),
  oldUrl: z.string().max(2048).default(''),
});
type PostItem = z.infer<typeof PostItem>;
const PostsInput = z.object({ items: z.array(PostItem).min(1).max(MAX_POSTS_PER_BATCH) });

export interface PostResult {
  wpId: number;
  status: 'created' | 'exists' | 'error';
  id?: number;
  path?: string | null;
  error?: string;
  /** Stored, with a caveat: "too_long" (kept as a draft without derived HTML). */
  warning?: string;
}

interface Plan {
  item: PostItem;
  status: PostRowInput['status'];
  parentId: number | null;
  parentPath: string | null;
  typeRow: { name: string; hierarchical: number; base: string };
  termIds: number[];
  category: { path: string; base: string } | null;
  walk: ReturnType<typeof walkContent> | null;
  contentJson: string;
  featuredId: number | null;
  publishedAt: number | null;
  scheduledFor: number | null;
  candidates: string[];
  slug?: string;
  path?: string | null;
}

importRoutes.post('/imports/:id/posts', async (c) => {
  const id = idOf(c);
  const { items } = await readJson(c, PostsInput, POSTS_REQUEST_BYTES);
  const db = contentDb(c);
  const site = c.get('site');
  const siteId = site.id;
  const userId = c.get('user')!.userId;
  const now = clock.now();
  const results = new Map<number, PostResult>();
  const fail = (wpId: number, error: string) => results.set(wpId, { wpId, status: 'error', error });

  // ── read 1: the run, what exists already, parents, featured images, the content model ──
  const importRow = first<{ id: number; status: string; stats: string | null }>(
    await db.prepare(IMPORT_SQL.get).bind(siteId, id).all(),
  );
  const imp = readImport(importRow);
  const src = (wpId: number) => `${imp.source}#p${wpId}`;
  const termIds = [...new Set(items.flatMap((i) => i.termIds))];
  const authorIds = [...new Set(items.map((i) => i.authorId))];
  const read = await db.batch([
    db
      .prepare(IMPORT_SQL.mappedPosts)
      .bind(
        siteId,
        JSON.stringify([
          ...new Set(items.flatMap((i) => [src(i.wpId), ...(i.parentWpId ? [src(i.parentWpId)] : [])])),
        ]),
      ),
    db
      .prepare(IMPORT_SQL.mappedMedia)
      .bind(
        siteId,
        JSON.stringify([
          ...new Set(items.filter((i) => i.featuredWpId).map((i) => `${imp.source}#a${i.featuredWpId}`)),
        ]),
      ),
    db.prepare(IMPORT_SQL.types).bind(siteId),
    db.prepare(IMPORT_SQL.taxonomies).bind(siteId),
    db.prepare(IMPORT_SQL.termsById).bind(siteId, JSON.stringify(termIds)),
    db.prepare(IMPORT_SQL.permalinks).bind(siteId),
    db.prepare(IMPORT_SQL.authors).bind(siteId, JSON.stringify(authorIds)),
  ]);
  const cdb = c.get('cdb');
  const control = await cdb.batch([
    cdb.prepare(IMPORT_CONTROL_SQL.members).bind(siteId, JSON.stringify(authorIds), userId),
    cdb.prepare(IMPORT_CONTROL_SQL.hosts).bind(siteId),
  ]);
  const mapped = new Map(
    rows<{ src: string; id: number; type: string; slug: string; path: string | null; status: string }>(
      read[0],
    ).map((r) => [r.src, r]),
  );
  const featured = new Map(rows<MappedMedia>(read[1]).map((m) => [m.src, m.id]));
  const types = new Map(
    rows<{ name: string; hierarchical: number; base: string }>(read[2]).map((t) => [t.name, t]),
  );
  const taxes = new Map(
    rows<{ name: string; base: string; objectTypes: string }>(read[3]).map((t) => [t.name, t]),
  );
  const terms = new Map(rows<{ id: number; taxonomy: string; path: string }>(read[4]).map((t) => [t.id, t]));
  const permalinkRow = first<{ value: string }>(read[5]);
  const structure = permalinkRow ? (JSON.parse(permalinkRow.value) as string) : '/%postname%/';
  const haveAuthor = new Set(rows<{ id: number }>(read[6]).map((a) => a.id));
  const members = new Map(
    rows<{ id: number; name: string | null; email: string }>(control[0]).map((m) => [m.id, m]),
  );
  const hosts = rows<{ hostname: string }>(control[1]).map((h) => h.hostname);

  // ── validate + walk ──
  const plans: Plan[] = [];
  let walked = 0;
  for (const item of items) {
    const existing = mapped.get(src(item.wpId));
    if (existing) {
      results.set(item.wpId, { wpId: item.wpId, status: 'exists', id: existing.id, path: existing.path });
      continue;
    }
    const typeRow = types.get(item.type);
    if (!typeRow) {
      fail(item.wpId, `Unknown post type "${item.type}"`);
      continue;
    }
    if (!members.has(item.authorId)) {
      fail(item.wpId, 'The author must be a member of this site');
      continue;
    }
    // Terms of taxonomies that do not apply to this type are left off (WordPress allows more).
    const ids = item.termIds.filter((t) => {
      const term = terms.get(t);
      const tax = term && taxes.get(term.taxonomy);
      return !!tax && (JSON.parse(tax.objectTypes) as string[]).includes(item.type);
    });
    const cats = ids
      .map((t) => terms.get(t)!)
      .filter((t) => t.taxonomy === 'category')
      .sort((a, b) => a.id - b.id);
    const contentJson = JSON.stringify(item.content ?? { type: 'doc', content: [] });
    let status: PostRowInput['status'] = item.status;
    let walk: Plan['walk'] = null;
    let warning: string | undefined;
    if (contentJson.length > MAX_BODY_BYTES) {
      // Too long to publish in one piece (same rule as the editor): kept as a draft to split.
      status = 'draft';
      warning = 'too_long';
    } else {
      if (walked + contentJson.length > MAX_BODY_BYTES && plans.some((p) => p.walk))
        throw bad(`A batch may carry at most ${MAX_BODY_BYTES} bytes of content; send fewer posts`, 413);
      try {
        walk = walkContent(item.content, {
          allowRawHtml: false,
          siteHosts: hosts,
          eagerImages: item.featuredWpId ? 0 : 1,
        });
      } catch (e) {
        if (e instanceof ContentError) {
          fail(item.wpId, e.message);
          continue;
        }
        throw e;
      }
      walked += contentJson.length;
    }
    let publishedAt: number | null = null;
    let scheduledFor: number | null = null;
    if (
      status === 'scheduled' ||
      ((status === 'published' || status === 'private') && item.date && item.date > now + 60)
    ) {
      if (item.date && item.date > now + 60) {
        status = status === 'private' ? 'private' : 'scheduled';
        publishedAt = item.date;
        scheduledFor = status === 'scheduled' ? item.date : null;
      } else {
        status = 'published';
        publishedAt = item.date ?? now;
      }
    } else if (status === 'published' || status === 'private') publishedAt = item.date ?? now;
    const parent = typeRow.hierarchical && item.parentWpId ? mapped.get(src(item.parentWpId)) : undefined;
    const parentOk = parent && parent.type === item.type;
    const base = slugify(item.slug, 190) || slugify(item.title, 190) || 'untitled';
    plans.push({
      item,
      status,
      parentId: parentOk ? parent.id : null,
      parentPath: parentOk
        ? (parent.path ?? `${typeRow.base ? `/${typeRow.base}` : ''}/${parent.slug}`)
        : null,
      typeRow,
      termIds: ids,
      category: cats[0] ? { path: cats[0].path, base: taxes.get('category')!.base } : null,
      walk,
      contentJson,
      featuredId: item.featuredWpId ? (featured.get(`${imp.source}#a${item.featuredWpId}`) ?? null) : null,
      publishedAt,
      scheduledFor,
      candidates: [base],
    });
    if (warning) results.set(item.wpId, { wpId: item.wpId, status: 'created', warning });
  }

  if (plans.length) {
    // ── read 2: free slugs (same type + parent) ──
    const slugRows = await db.batch(
      plans.map((p) => {
        const s = p.candidates[0]!;
        return db.prepare(IMPORT_SQL.slugs).bind(siteId, p.item.type, p.parentId ?? 0, s, `${s}-`, `${s}.`);
      }),
    );
    const chosen = new Map<string, Set<string>>();
    plans.forEach((p, i) => {
      const group = `${p.item.type}/${p.parentId ?? 0}`;
      const taken = new Set([
        ...rows<{ slug: string }>(slugRows[i]).map((r) => r.slug),
        ...(chosen.get(group) ?? []),
      ]);
      const base = p.candidates[0]!;
      const free: string[] = [];
      for (let n = 1; free.length < 4 && n < 1000; n++) {
        const s = n === 1 ? base : `${base}-${n}`;
        if (!taken.has(s)) free.push(s);
      }
      p.candidates = free;
      // Reserve the first choice now so two posts in this batch never pick the same slug.
      chosen.set(group, new Set([...(chosen.get(group) ?? []), free[0]!]));
    });

    // ── read 3: who owns the candidate URLs ──
    const archiveBases = new Set(
      [...[...types.values()].map((t) => t.base), ...[...taxes.values()].map((t) => t.base)].filter(Boolean),
    );
    const pathFor = (p: Plan, slug: string) =>
      buildPostPath({
        type: p.item.type,
        slug,
        rewriteBase: p.typeRow.base,
        hierarchical: !!p.typeRow.hierarchical,
        parentPath: p.parentPath,
        structure,
        publishedAt: p.publishedAt,
        timezone: site.timezone,
        categoryPath: p.category ? p.category.path.slice(p.category.base.length + 2) : null,
        localePrefix: null,
      });
    const candidatePaths = plans
      .filter((p) => PATHED.has(p.status))
      .flatMap((p) => p.candidates.map((s) => pathFor(p, s)));
    const owned = candidatePaths.length
      ? new Set(
          rows<{ path: string }>(
            (await db
              .prepare(IMPORT_SQL.pathsTaken)
              .bind(siteId, JSON.stringify([...new Set(candidatePaths)]))
              .all()) as D1Result,
          ).map((r) => r.path),
        )
      : new Set<string>();
    const usedPaths = new Set<string>();
    for (const p of plans) {
      if (!PATHED.has(p.status)) {
        p.slug = p.candidates[0]!;
        p.path = null;
        continue;
      }
      for (const s of p.candidates) {
        const path = pathFor(p, s);
        const first = path.split('/')[1] ?? '';
        const archive = !p.typeRow.base && archiveBases.has(first) && path === `/${first}`;
        if (owned.has(path) || usedPaths.has(path) || isReservedPath(path) || archive) continue;
        p.slug = s;
        p.path = path;
        usedPaths.add(path);
        break;
      }
      if (!p.slug) fail(p.item.wpId, 'Its URL is taken by other content');
    }
  }

  // ── the write batch ──
  const posts = postsDal(db, siteId);
  const stmts: D1PreparedStatement[] = [];
  const rowIndex = new Map<number, number>();
  const touched = new Set<number>();
  let redirects = 0;
  let created = 0;
  const authorRows = new Set<number>();
  for (const p of plans) {
    if (!p.slug) continue;
    const it = p.item;
    const isPublic = p.status === 'published';
    const stamp = it.modified ?? it.date ?? now;
    const row: PostRowInput = {
      type: it.type,
      status: p.status,
      slug: p.slug,
      path: p.path ?? null,
      parentId: p.parentId,
      menuOrder: it.menuOrder,
      title: it.title,
      excerpt: it.excerpt.trim() || null,
      content: p.contentJson,
      contentHtml: p.walk?.html ?? '',
      contentText: p.walk?.text ?? '',
      wordCount: p.walk?.wordCount ?? 0,
      authorId: it.authorId,
      featuredMediaId: p.featuredId,
      template: null,
      locale: null,
      translationGroup: null,
      commentStatus: it.commentStatus,
      publishedAt: p.publishedAt,
      scheduledFor: p.scheduledFor,
    };
    rowIndex.set(it.wpId, stmts.length);
    stmts.push(posts.insert(row, stamp));
    stmts.push(...posts.replaceTerms('new', p.termIds, isPublic, p.publishedAt));
    for (const t of p.termIds) touched.add(t);
    if (it.seo) stmts.push(posts.upsertSeo('new', it.seo, now));
    if (p.walk) {
      stmts.push(posts.setStructured('new', structuredJson({ walk: p.walk })));
      if (isPublic) stmts.push(...posts.fts('new', { type: it.type, title: it.title, body: p.walk.text }));
      if (isPublic || p.status === 'scheduled')
        stmts.push(...posts.syncLinks('new', linkRows({ walk: p.walk }), now));
    }
    stmts.push(
      db
        .prepare(
          `INSERT INTO import_map (site_id, src, kind, object_id, import_id) VALUES (?, ?, 'post', (SELECT MAX(id) FROM posts), ?)`,
        )
        .bind(siteId, src(it.wpId), id),
    );
    const from = isPublic && p.path ? redirectSource(it.oldUrl, imp.base) : null;
    if (from && from !== p.path) {
      stmts.push(redirectStatement(db, siteId, from, p.path!, userId, now));
      redirects++;
    }
    if (
      (isPublic || p.status === 'scheduled') &&
      !haveAuthor.has(it.authorId) &&
      !authorRows.has(it.authorId)
    ) {
      authorRows.add(it.authorId);
      stmts.push(authorStatement(db, siteId, members.get(it.authorId)!, now));
    }
    created++;
  }
  if (touched.size) stmts.push(posts.recountTerms([...touched]));
  const drafts = [...results.values()].filter((r) => r.warning === 'too_long').length;
  const errors = [...results.values()].filter((r) => r.status === 'error').length;
  if (created || errors)
    stmts.push(countStatement(db, siteId, id, { posts: created, redirects, errors, drafts }));

  if (stmts.length) {
    let res: D1Result[];
    try {
      res = await db.batch(stmts);
    } catch (e) {
      const msg = (e as Error).message ?? '';
      if (/UNIQUE constraint failed/.test(msg))
        throw bad('Another change took one of these URLs; retry this batch', 409);
      throw e;
    }
    for (const [wpId, i] of rowIndex) {
      const saved = res[i]?.results[0] as { id: number; path: string | null } | undefined;
      const prior = results.get(wpId);
      if (saved)
        results.set(wpId, {
          wpId,
          status: 'created',
          id: saved.id,
          path: saved.path,
          ...(prior?.warning ? { warning: prior.warning } : {}),
        });
    }
  }
  return c.json({
    results: items.map(
      (i) => results.get(i.wpId) ?? { wpId: i.wpId, status: 'error' as const, error: 'Not imported' },
    ),
  });
});

/** Public author record for a member (name + unique URL slug), created on their first public post. */
function authorStatement(
  db: D1Database | D1DatabaseSession,
  siteId: number,
  m: { id: number; name: string | null; email: string },
  now: number,
) {
  const name = m.name?.trim() || m.email.split('@')[0] || `Author ${m.id}`;
  const slug = slugify(name, 60) || `author-${m.id}`;
  return db
    .prepare(
      `INSERT OR IGNORE INTO authors (site_id, user_id, author_slug, display_name, created_at)
       VALUES (?1, ?2, CASE WHEN EXISTS (SELECT 1 FROM authors WHERE site_id = ?1 AND author_slug = ?3) THEN ?4 ELSE ?3 END, ?5, ?6)`,
    )
    .bind(siteId, m.id, slug, `${slug}-${m.id}`, name, now);
}

// ── menus ───────────────────────────────────────────────────────────────────────────────

const MenuItemIn = z.object({
  wpId: z.number().int().nonnegative(),
  parentWpId: z.number().int().nonnegative().default(0),
  label: z.string().max(500).default(''),
  kind: z.enum(['post', 'term', 'custom']),
  ref: z.string().max(2048),
  target: z.literal('_blank').nullable().default(null),
});
const MenusInput = z.object({
  menus: z
    .array(
      z.object({
        slug: z.string().min(1).max(200),
        name: z.string().trim().min(1).max(200),
        items: z.array(MenuItemIn).max(500),
      }),
    )
    .max(10),
});

importRoutes.post('/imports/:id/menus', async (c) => {
  const id = idOf(c);
  const { menus } = await readJson(c, MenusInput, 512 * 1024);
  const db = contentDb(c);
  const siteId = c.get('site').id;
  const now = clock.now();
  const imp = readImport(first(await db.prepare(IMPORT_SQL.get).bind(siteId, id).all()));
  const menuSrc = (slug: string) => `${imp.source}#m${slug}`;
  const postRefs = [
    ...new Set(
      menus.flatMap((m) => m.items.filter((i) => i.kind === 'post').map((i) => `${imp.source}#p${i.ref}`)),
    ),
  ];
  const termRefs = new Map<string, Set<string>>();
  for (const m of menus)
    for (const i of m.items)
      if (i.kind === 'term') {
        const [tax, slug] = i.ref.split('/', 2);
        if (tax && slug) termRefs.set(tax, new Set([...(termRefs.get(tax) ?? []), slug]));
      }
  const taxList = [...termRefs.keys()];
  const read = await db.batch([
    db.prepare(IMPORT_SQL.mappedMenus).bind(siteId, JSON.stringify(menus.map((m) => menuSrc(m.slug)))),
    db.prepare(IMPORT_SQL.mappedPosts).bind(siteId, JSON.stringify(postRefs)),
    ...taxList.map((t) =>
      db.prepare(IMPORT_SQL.termsBySlug).bind(siteId, t, JSON.stringify([...termRefs.get(t)!])),
    ),
  ]);
  const doneMenus = new Set(rows<{ src: string }>(read[0]).map((r) => r.src));
  const postIds = new Map(rows<{ src: string; id: number }>(read[1]).map((r) => [r.src, r.id]));
  const termIds = new Map<string, number>();
  taxList.forEach((t, i) => {
    for (const r of rows<{ id: number; slug: string }>(read[i + 2])) termIds.set(`${t}/${r.slug}`, r.id);
  });

  const a = appearanceDal(db, siteId);
  const out: Array<{
    slug: string;
    status: 'created' | 'exists';
    id?: number;
    items?: number;
    dropped?: number;
  }> = [];
  let createdMenus = 0;
  for (const m of menus) {
    if (doneMenus.has(menuSrc(m.slug))) {
      out.push({ slug: m.slug, status: 'exists' });
      continue;
    }
    const { items, dropped } = menuTree(m.items, imp, postIds, termIds);
    const input = MenuInput.parse({ name: m.name.slice(0, 80), location: null, items });
    const [created] = (await db.batch([a.insertMenu(input.name, null, now)])).map(
      (r) => r.results[0] as { id: number },
    );
    await db.batch([
      ...a.replaceItems(created!.id, input.items),
      db
        .prepare(
          `INSERT OR IGNORE INTO import_map (site_id, src, kind, object_id, import_id) VALUES (?, ?, 'menu', ?, ?)`,
        )
        .bind(siteId, menuSrc(m.slug), created!.id, id),
      countStatement(db, siteId, id, { menus: 1 }),
    ]);
    createdMenus++;
    out.push({ slug: m.slug, status: 'created', id: created!.id, items: countItems(input.items), dropped });
  }
  return c.json({ menus: out, created: createdMenus });
});

const countItems = (items: MenuItemInput[]): number =>
  items.reduce((n, i) => n + 1 + countItems(i.children), 0);

/** Flat WordPress menu items → our nested items: references resolved, depth and size limits applied. */
function menuTree(
  flat: z.infer<typeof MenuItemIn>[],
  imp: ImportRow,
  postIds: Map<string, number>,
  termIds: Map<string, number>,
): { items: MenuItemInput[]; dropped: number } {
  const node = new Map<number, MenuItemInput>();
  const parentOf = new Map<number, number>();
  let dropped = 0;
  for (const i of flat) {
    let objectId: number | null = null;
    let url: string | null = null;
    if (i.kind === 'post') objectId = postIds.get(`${imp.source}#p${i.ref}`) ?? null;
    else if (i.kind === 'term') objectId = termIds.get(i.ref) ?? null;
    else {
      const ref = i.ref.trim();
      const path = /^(https?:)?\/\//i.test(ref) ? oldPath(ref, imp.base) : null;
      url = path !== null ? path : ref;
    }
    parentOf.set(i.wpId, i.parentWpId);
    if ((i.kind !== 'custom' && !objectId) || (i.kind === 'custom' && !url)) {
      dropped++;
      continue;
    }
    node.set(i.wpId, {
      kind: i.kind,
      label: i.label.trim().slice(0, 80),
      url: i.kind === 'custom' ? url!.slice(0, 2048) : null,
      objectId,
      target: i.target,
      rel: null,
      cls: null,
      children: [],
    });
  }
  // A dropped item's children move up to its nearest kept ancestor; deeper than the limit flattens.
  const keptParent = (wpId: number): number => {
    let p = parentOf.get(wpId) ?? 0;
    for (let guard = 0; p && !node.has(p) && guard < 50; guard++) p = parentOf.get(p) ?? 0;
    return node.has(p) ? p : 0;
  };
  const depth = new Map<number, number>();
  const roots: MenuItemInput[] = [];
  let total = 0;
  for (const i of flat) {
    const n = node.get(i.wpId);
    if (!n) continue;
    if (total >= MAX_MENU_ITEMS) {
      dropped++;
      continue;
    }
    let p = keptParent(i.wpId);
    while (p && (depth.get(p) ?? 1) >= MAX_MENU_DEPTH) p = keptParent(p);
    depth.set(i.wpId, p ? (depth.get(p) ?? 1) + 1 : 1);
    (p ? node.get(p)!.children : roots).push(n);
    total++;
  }
  return { items: roots, dropped };
}

// ── finish ──────────────────────────────────────────────────────────────────────────────

const FinishInput = z.object({ summary: z.record(z.string(), z.unknown()).default({}) });

importRoutes.post('/imports/:id/finish', async (c) => {
  const id = idOf(c);
  const { summary } = await readJson(c, FinishInput, 32 * 1024);
  const db = contentDb(c);
  const siteId = c.get('site').id;
  const now = clock.now();
  readImport(first(await db.prepare(IMPORT_SQL.get).bind(siteId, id).all()));
  const { results } = await batchWithBump(
    c.get('cdb'),
    db,
    siteId,
    [
      db
        .prepare(
          `UPDATE terms SET post_count = (SELECT COUNT(*) FROM post_terms pt
             WHERE pt.site_id = terms.site_id AND pt.term_id = terms.id AND pt.is_public = 1)
           WHERE site_id = ?`,
        )
        .bind(siteId),
      db
        .prepare(
          `UPDATE imports SET status = 'done', finished_at = ?, stats = json_set(IFNULL(stats, '{}'), '$.summary', json(?))
           WHERE site_id = ? AND id = ? RETURNING stats`,
        )
        .bind(now, JSON.stringify(summary), siteId, id),
    ],
    // Every list, archive, feed and sitemap changes: one generation bump re-renders the site lazily.
    { generation: true, config: true },
    now,
    sameDb(c),
  );
  const row = results[1]?.results[0] as { stats: string } | undefined;
  const stats = JSON.parse(row?.stats ?? '{}') as {
    counts?: Counts;
    source?: string;
  };
  await audit(c, {
    siteId,
    action: 'import.finish',
    entityType: 'import',
    entityId: id,
    meta: { source: stats.source, ...stats.counts },
  });
  return c.json({ import: { id, status: 'done', stats } });
});
