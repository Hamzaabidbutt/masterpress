/**
 * Media library API (site-scoped).
 *
 * Images are converted IN THE BROWSER (AVIF/WebP at several widths + LQIP) and arrive as ONE multipart
 * request: `meta` (JSON), `original`, and `v0…v14` variant parts. The Worker only sniffs magic bytes and
 * hands the parts to R2, so an upload costs 1 Worker request and next to no CPU. Media is served from the
 * public bucket's custom domain (MEDIA_HOST) without invoking the Worker.
 */

import { can } from '@masterpress/shared/auth';
import {
  formatMime,
  isSiteKey,
  MAX_ORIGINAL_BYTES,
  MAX_UPLOAD_BYTES,
  mediaBaseName,
  mediaPrefix,
  originalKey,
  sniff,
  VARIANT_FORMATS,
  type VariantFormat,
  variantKey,
} from '@masterpress/shared/media';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import * as z from 'zod';
import { type BumpOpts, batchWithBump } from '../core/publish-versions';
import { scopesForPostChange } from '../core/versions';
import { type MediaRecord, mediaDal } from '../db/dal/media';
import { mediaBase } from '../lib/media-url';
import { clock } from '../lib/time';
import { dropStored, enqueueRender } from '../public/invalidate';
import { type AppEnv, audit, type Ctx, contentDb, readJson, requireCap, sameDb } from './context';

export const mediaRoutes = new Hono<AppEnv>();

const media = (c: Ctx) => mediaDal(contentDb(c), c.get('site').id);
const bad = (message: string, status: 400 | 403 | 404 | 409 | 411 | 413 | 415 = 400) =>
  new HTTPException(status, { message });
const idParam = (c: Ctx) => {
  const n = Number(c.req.param('id'));
  if (!Number.isSafeInteger(n) || n <= 0) throw bad('Media not found', 404);
  return n;
};

const IMMUTABLE = 'public, max-age=31536000, immutable';

const Text = (max: number) => z.string().trim().max(max).optional();
const UploadMeta = z.object({
  filename: z.string().trim().min(1).max(200),
  alt: Text(500),
  caption: Text(2000),
  title: Text(300),
  credit: Text(300),
  width: z.number().int().positive().max(30_000).optional(),
  height: z.number().int().positive().max(30_000).optional(),
  /** A tiny data: URI placeholder or a dominant color. */
  lqip: z
    .string()
    .max(4000)
    .regex(/^(data:image\/(webp|avif|jpeg|png);base64,[A-Za-z0-9+/]+=*|#[0-9a-f]{6})$/)
    .optional(),
  variants: z
    .array(
      z.object({
        part: z.string().regex(/^v([0-9]|1[0-4])$/),
        w: z.number().int().min(16).max(4096),
        h: z.number().int().min(1).max(30_000).optional(),
        fmt: z.enum(VARIANT_FORMATS),
      }),
    )
    .max(15)
    .default([]),
});

const MediaPatch = z.object({
  alt: z.string().trim().max(500).nullable().optional(),
  caption: z.string().trim().max(2000).nullable().optional(),
  title: z.string().trim().max(300).nullable().optional(),
  credit: z.string().trim().max(300).nullable().optional(),
});

async function head(b: Blob) {
  return new Uint8Array(await b.slice(0, 16).arrayBuffer());
}

function randomHex(bytes: number) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return [...a].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** Public URLs for a record (MEDIA_HOST custom domain on the public bucket). */
function present(c: Ctx, r: MediaRecord) {
  const base = mediaBase(c.env);
  return {
    ...r,
    url: base + r.storageKey,
    variants: r.variants.map((v) => ({ ...v, url: base + v.key })),
  };
}

function mayModify(c: Ctx, r: MediaRecord) {
  const actor = c.get('actor');
  return can(actor, 'media.edit_others') || (r.uploadedBy === actor.userId && can(actor, 'media.upload'));
}

mediaRoutes.post('/media', requireCap('media.upload'), async (c) => {
  const len = Number(c.req.header('content-length') ?? Number.NaN);
  if (!Number.isFinite(len)) throw bad('Content-Length required', 411);
  if (len > MAX_UPLOAD_BYTES) throw bad('Upload too large (max 25 MB)', 413);
  if (!(c.req.header('content-type') ?? '').startsWith('multipart/form-data'))
    throw bad('Expected multipart/form-data', 415);

  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch {
    throw bad('Malformed multipart body');
  }
  const metaRaw = form.get('meta');
  const original = form.get('original');
  if (typeof metaRaw !== 'string' || !(original instanceof Blob))
    throw bad('meta and original parts required');
  let metaJson: unknown;
  try {
    metaJson = JSON.parse(metaRaw);
  } catch {
    throw bad('meta must be JSON');
  }
  const meta = UploadMeta.parse(metaJson);
  if (original.size > MAX_ORIGINAL_BYTES) throw bad('Original too large (max 20 MB)', 413);
  const type = sniff(await head(original));
  if (!type) throw bad('Unsupported file type', 415);
  if (meta.variants.length && type.kind !== 'image') throw bad('Only images can have variants');

  const siteId = c.get('site').id;
  const now = clock.now();
  const prefix = mediaPrefix(siteId, new Date(now * 1000), randomHex(8));
  const base = mediaBaseName(meta.filename);
  const key = originalKey(prefix, base, type.ext);

  const variants: Array<{ w: number; h: number | null; fmt: VariantFormat; key: string; bytes: number }> = [];
  const puts: Array<{ key: string; body: Blob; mime: string }> = [{ key, body: original, mime: type.mime }];
  const seen = new Set<string>();
  for (const v of meta.variants) {
    const part = form.get(v.part);
    if (!(part instanceof Blob)) throw bad(`Missing part ${v.part}`);
    const s = sniff(await head(part));
    if (!s || s.mime !== formatMime(v.fmt)) throw bad(`Part ${v.part} is not ${v.fmt}`, 415);
    const vk = variantKey(prefix, base, v.w, v.fmt);
    if (seen.has(vk)) throw bad(`Duplicate variant ${v.w}/${v.fmt}`);
    seen.add(vk);
    variants.push({ w: v.w, h: v.h ?? null, fmt: v.fmt, key: vk, bytes: part.size });
    puts.push({ key: vk, body: part, mime: s.mime });
  }
  const total = puts.reduce((n, p) => n + p.body.size, 0);

  // R2 first, then the row: a failed insert leaves no row pointing at missing objects.
  await Promise.all(
    puts.map((p) =>
      c.env.MEDIA.put(p.key, p.body, {
        httpMetadata: { contentType: p.mime, cacheControl: IMMUTABLE },
        customMetadata: { site: String(siteId) },
      }),
    ),
  );
  let record: MediaRecord;
  try {
    record = await media(c).insert(
      {
        storageKey: key,
        filename: meta.filename,
        mime: type.mime,
        kind: type.kind,
        width: meta.width ?? null,
        height: meta.height ?? null,
        bytes: total,
        variants,
        lqip: meta.lqip ?? null,
        alt: meta.alt || null,
        caption: meta.caption || null,
        title: meta.title || null,
        credit: meta.credit || null,
        uploadedBy: c.get('actor').userId,
      },
      now,
    );
  } catch (e) {
    c.executionCtx.waitUntil(c.env.MEDIA.delete(puts.map((p) => p.key)));
    throw e;
  }
  await audit(c, {
    siteId,
    action: 'media.upload',
    entityType: 'media',
    entityId: record.id,
    meta: { filename: meta.filename, bytes: total },
  });
  return c.json({ media: present(c, record) }, 201);
});

const ListQuery = z.object({
  kind: z.enum(['image', 'video', 'audio', 'file']).optional(),
  q: z.string().trim().max(100).optional(),
  cursor: z
    .string()
    .regex(/^\d{1,12}:\d{1,15}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(40),
});

mediaRoutes.get('/media', async (c) => {
  const q = ListQuery.parse(c.req.query());
  const [t, i] = q.cursor ? q.cursor.split(':').map(Number) : [];
  const rows = await media(c).list({
    kind: q.kind,
    search: q.q || undefined,
    cursor: t !== undefined && i !== undefined ? { createdAt: t, id: i } : undefined,
    limit: q.limit + 1,
  });
  const more = rows.length > q.limit;
  const page = more ? rows.slice(0, q.limit) : rows;
  const last = page.at(-1);
  return c.json({
    media: page.map((r) => present(c, r)),
    nextCursor: more && last ? `${last.createdAt}:${last.id}` : null,
  });
});

mediaRoutes.get('/media/:id', async (c) => {
  const r = await media(c).get(idParam(c));
  if (!r) throw bad('Media not found', 404);
  return c.json({ media: present(c, r) });
});

/** Most pages one media edit re-renders individually; beyond that the site's generation is bumped. */
const MEDIA_PAGE_LIMIT = 50;

/**
 * Alt text / caption / title show on pages that use the image: re-render exactly those. Site-wide uses
 * (logo, icon, default share image) or very many posts bump the generation; otherwise the listings that
 * show the posts' cards (their types and terms) are bumped and the posts' own stored pages re-rendered.
 */
async function invalidateMediaPages(c: Ctx, mediaId: number, now: number) {
  const site = c.get('site');
  const use = await media(c).publicUsage(mediaId, MEDIA_PAGE_LIMIT);
  if (!use.siteWide && !use.posts.length) return;
  const bump: BumpOpts =
    use.siteWide || use.many
      ? { generation: true }
      : {
          scopes: [
            ...new Set(use.posts.flatMap((p) => scopesForPostChange(p.type, [], []))),
            ...use.featuredTypes.map((t) => `type:${t}`),
            ...use.termIds.map((t) => `term:${t}`),
          ],
        };
  await batchWithBump(c.get('cdb'), contentDb(c), site.id, [], bump, now, sameDb(c));
  if (bump.generation) return; // every stored page is stale by generation and re-renders on its next visit
  await dropStored(
    c.env,
    site.id,
    use.posts.map((p) => p.path),
  );
  c.executionCtx.waitUntil(
    (async () => {
      for (const p of use.posts) await enqueueRender(c.env, contentDb(c), site.id, p.id, now);
    })(),
  );
}

mediaRoutes.patch('/media/:id', async (c) => {
  const m = media(c);
  const r = await m.get(idParam(c));
  if (!r) throw bad('Media not found', 404);
  if (!mayModify(c, r)) throw bad('You cannot edit this file', 403);
  const input = await readJson(c, MediaPatch);
  const now = clock.now();
  const updated = await m.update(r.id, input, now);
  if (updated && (['alt', 'caption', 'title', 'credit'] as const).some((k) => updated[k] !== r[k])) {
    await invalidateMediaPages(c, r.id, now);
  }
  await audit(c, {
    siteId: c.get('site').id,
    action: 'media.update',
    entityType: 'media',
    entityId: r.id,
    meta: { fields: Object.keys(input) },
  });
  return c.json({ media: present(c, updated ?? r) });
});

mediaRoutes.delete('/media/:id', async (c) => {
  const m = media(c);
  const r = await m.get(idParam(c));
  if (!r) throw bad('Media not found', 404);
  if (!mayModify(c, r)) throw bad('You cannot delete this file', 403);
  const siteId = c.get('site').id;
  const keys = [r.storageKey, ...r.variants.map((v) => v.key)];
  if (!keys.every((k) => isSiteKey(siteId, k))) throw new Error(`media ${r.id}: key outside site prefix`);
  const usedPublicly = await m.usedAsFeaturedOnPublished(r.id);
  // Featured-image references are cleared with the row; published pages using it re-render (gen bump).
  await batchWithBump(
    c.get('cdb'),
    contentDb(c),
    siteId,
    m.deleteStatements(r.id),
    usedPublicly ? { generation: true } : null,
    clock.now(),
    sameDb(c),
  );
  await c.env.MEDIA.delete(keys);
  await audit(c, {
    siteId,
    action: 'media.delete',
    entityType: 'media',
    entityId: r.id,
    meta: { filename: r.filename },
  });
  return c.json({ ok: true });
});
