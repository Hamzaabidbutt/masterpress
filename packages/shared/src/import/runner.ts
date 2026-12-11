/**
 * Drives an import against the masterPress API: terms → media → posts (parents first) → menus → finish.
 * Used by the admin importer (with fetch) and by the Worker tests (with the test client), so the code that
 * runs in the browser is the code under test. Every request is small: ≤150 terms, ≤50 media mappings,
 * ≤20 posts / ~192 KB of content, ≤5 menus.
 */
import { htmlToDoc, htmlToText, type ImportImage } from './html';
import { depthOf, type ImportPlan, linkRewriter, mediaLookup, STATUS_MAP, seoFromMeta } from './plan';
import { attachmentUrls, type WxrData, type WxrItem } from './wxr';

export interface ImportClient {
  /** POST JSON; resolves with the parsed body, rejects with an error carrying `status` on failure. */
  post<T>(path: string, body: unknown): Promise<T>;
}

export interface MediaRef {
  id: number;
  url: string;
  width: number | null;
  height: number | null;
  alt: string | null;
  variants: Array<{ w: number; h: number | null; fmt: string; url: string }>;
}

export interface ImportProgress {
  phase: 'start' | 'terms' | 'media' | 'posts' | 'menus' | 'finish' | 'done';
  done: number;
  total: number;
  message?: string;
}

export interface RunOptions {
  client: ImportClient;
  data: WxrData;
  plan: ImportPlan;
  file?: string;
  /** Site member who becomes the author of a WordPress author's posts. */
  authorFor: (login: string) => number;
  /** Uploads one attachment (fetch through the import proxy, optimize, upload). Absent: no media import. */
  uploadAttachment?: (a: WxrItem) => Promise<MediaRef | null>;
  onProgress?: (p: ImportProgress) => void;
  signal?: AbortSignal;
  /** Target content bytes per posts request (default 192 KB, under the server's 256 KB walk budget). */
  batchBytes?: number;
}

export interface ImportReport {
  importId: number;
  terms: { created: number; total: number; errors: string[] };
  media: { imported: number; existing: number; failed: string[] };
  posts: {
    created: number;
    existing: number;
    errors: Array<{ title: string; error: string }>;
    tooLong: string[];
  };
  menus: { created: number; existing: number; dropped: number };
  /** Conversion notes summed over all posts (see htmlToDoc). */
  warnings: Record<string, number>;
  skipped: Record<string, number>;
}

const POSTS_PER_REQUEST = 20;

const chunks = <T>(list: readonly T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
};

/** Image node attributes for an imported media item (largest WebP as src, the rest as srcset). */
export function mediaImage(m: MediaRef): ImportImage {
  const webp = m.variants.filter((v) => v.fmt === 'webp').sort((a, b) => a.w - b.w);
  const top = webp.at(-1);
  return {
    src: top?.url ?? m.url,
    alt: m.alt,
    mediaId: m.id,
    width: top?.w ?? m.width,
    height: top?.h ?? m.height,
    srcset: webp.length > 1 ? webp.map((v) => `${v.url} ${v.w}w`).join(', ') : null,
    sizes: webp.length > 1 ? '(max-width: 768px) 100vw, 768px' : null,
  };
}

export class ImportAborted extends Error {
  constructor() {
    super('Import stopped');
    this.name = 'ImportAborted';
  }
}

const statusOf = (e: unknown) => (e as { status?: number })?.status ?? 0;
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function runImport(o: RunOptions): Promise<ImportReport> {
  const { client, data, plan } = o;
  const progress = o.onProgress ?? (() => {});
  const check = () => {
    if (o.signal?.aborted) throw new ImportAborted();
  };
  const report: ImportReport = {
    importId: 0,
    terms: { created: 0, total: plan.terms.length, errors: [] },
    media: { imported: 0, existing: 0, failed: [] },
    posts: { created: 0, existing: 0, errors: [], tooLong: [] },
    menus: { created: 0, existing: 0, dropped: 0 },
    warnings: {},
    skipped: { ...plan.skipped },
  };

  progress({ phase: 'start', done: 0, total: 1 });
  const started = await client.post<{ import: { id: number } }>('/site/imports', {
    base: data.baseUrl,
    title: data.title.slice(0, 200),
    file: (o.file ?? '').slice(0, 200),
  });
  const id = started.import.id;
  report.importId = id;
  const at = (p: string) => `/site/imports/${id}${p}`;

  // ── 1. terms ──
  const termIds = new Map<string, number>();
  let done = 0;
  for (const chunk of chunks(plan.terms, 150)) {
    check();
    const r = await client.post<{
      terms: Record<string, number>;
      created: number;
      errors: Record<string, string>;
    }>(at('/terms'), {
      terms: chunk.map((t) => ({
        taxonomy: t.target,
        slug: t.slug,
        name: htmlToText(t.name) || t.slug,
        parent: t.parent,
        description: htmlToText(t.description),
      })),
    });
    for (const [k, v] of Object.entries(r.terms)) termIds.set(k, v);
    report.terms.created += r.created;
    for (const [k, v] of Object.entries(r.errors)) report.terms.errors.push(`${k}: ${v}`);
    done += chunk.length;
    progress({ phase: 'terms', done, total: plan.terms.length });
  }

  // ── 2. media ──
  const refs = new Map<number, MediaRef>();
  const total = plan.attachments.length;
  done = 0;
  for (const chunk of chunks(plan.attachments, 200)) {
    check();
    const r = await client.post<{ media: Record<string, MediaRef> }>(at('/media/lookup'), {
      ids: chunk.map((a) => a.wpId),
    });
    for (const [k, v] of Object.entries(r.media)) refs.set(Number(k), v);
  }
  report.media.existing = refs.size;
  if (o.uploadAttachment) {
    const todo = plan.attachments.filter((a) => !refs.has(a.wpId));
    let pending: Array<{ wpId: number; mediaId: number; urls: string[] }> = [];
    const register = async () => {
      if (!pending.length) return;
      await client.post(at('/media'), { items: pending });
      pending = [];
    };
    done = refs.size;
    for (const a of todo) {
      check();
      progress({ phase: 'media', done, total, message: a.title || a.attachmentUrl || '' });
      try {
        const ref = await o.uploadAttachment(a);
        if (ref) {
          refs.set(a.wpId, ref);
          pending.push({ wpId: a.wpId, mediaId: ref.id, urls: attachmentUrls(a).slice(0, 40) });
          report.media.imported++;
        } else report.media.failed.push(a.attachmentUrl ?? String(a.wpId));
      } catch (e) {
        if (e instanceof ImportAborted) throw e;
        report.media.failed.push(`${a.attachmentUrl}: ${messageOf(e)}`);
      }
      done++;
      if (pending.length >= 25) await register();
    }
    await register();
  }
  progress({ phase: 'media', done: total, total });

  const byWpId = new Map(plan.attachments.map((a) => [a.wpId, a]));
  const imageByUrl = new Map<string, ImportImage>();
  const fileByUrl = new Map<string, ImportImage>();
  for (const [wpId, ref] of refs) {
    const a = byWpId.get(wpId);
    if (!a) continue;
    const img = mediaImage(ref);
    for (const u of attachmentUrls(a)) {
      imageByUrl.set(u, img);
      fileByUrl.set(u, { src: ref.url });
    }
  }
  const image = mediaLookup(imageByUrl);
  const file = mediaLookup(fileByUrl);
  const link = linkRewriter(data.baseUrl, file);

  // ── 3. posts, a depth level at a time (a parent is always created before its children) ──
  const depth = depthOf(plan.posts);
  const levels = [...new Set(depth.values())].sort((a, b) => a - b);
  const totalPosts = plan.posts.length;
  done = 0;
  const maxBytes = o.batchBytes ?? 192 * 1024;
  const titleOf = new Map(plan.posts.map((p) => [p.wpId, htmlToText(p.title) || p.slug]));

  const send = async (batch: Array<{ wpId: number; bytes: number; body: unknown }>): Promise<void> => {
    check();
    try {
      const r = await client.post<{
        results: Array<{
          wpId: number;
          status: 'created' | 'exists' | 'error';
          error?: string;
          warning?: string;
        }>;
      }>(at('/posts'), { items: batch.map((b) => b.body) });
      for (const x of r.results) {
        if (x.status === 'created') report.posts.created++;
        else if (x.status === 'exists') report.posts.existing++;
        else
          report.posts.errors.push({
            title: titleOf.get(x.wpId) ?? String(x.wpId),
            error: x.error ?? 'Failed',
          });
        if (x.warning === 'too_long') report.posts.tooLong.push(titleOf.get(x.wpId) ?? String(x.wpId));
      }
    } catch (e) {
      if (e instanceof ImportAborted) throw e;
      // One bad post must not sink its batch: split and retry until the culprit stands alone.
      if (batch.length > 1 && statusOf(e) !== 401 && statusOf(e) !== 403) {
        const mid = Math.ceil(batch.length / 2);
        await send(batch.slice(0, mid));
        await send(batch.slice(mid));
        return;
      }
      for (const b of batch)
        report.posts.errors.push({ title: titleOf.get(b.wpId) ?? String(b.wpId), error: messageOf(e) });
    }
    done += batch.length;
    progress({ phase: 'posts', done, total: totalPosts });
  };

  for (const level of levels) {
    let batch: Array<{ wpId: number; bytes: number; body: unknown }> = [];
    let bytes = 0;
    for (const it of plan.posts) {
      if (depth.get(it.wpId) !== level) continue;
      check();
      const conv = htmlToDoc(it.content, {
        image,
        attachment: (wpId) => {
          const r = refs.get(wpId);
          return r ? mediaImage(r) : null;
        },
        postAttachments: plan.attachmentsByParent.get(it.wpId),
        link,
      });
      for (const [k, v] of Object.entries(conv.warnings)) report.warnings[k] = (report.warnings[k] ?? 0) + v;
      const seo = seoFromMeta(it.meta);
      const body = {
        wpId: it.wpId,
        type: it.type,
        status: STATUS_MAP[it.status] ?? 'draft',
        title: (htmlToText(it.title) || '').slice(0, 500),
        slug: it.slug.slice(0, 200),
        excerpt: htmlToText(it.excerpt).slice(0, 2000),
        content: conv.doc,
        date: it.date,
        modified: it.modified,
        parentWpId: it.parentWpId,
        menuOrder: it.menuOrder,
        authorId: o.authorFor(it.author),
        termIds: [
          ...new Set(
            it.terms.map((t) => termIds.get(`${t.taxonomy}/${t.slug}`)).filter((x): x is number => !!x),
          ),
        ],
        featuredWpId: Number(it.meta._thumbnail_id) || 0,
        commentStatus: it.commentStatus,
        ...(seo ? { seo } : {}),
        oldUrl: it.link.slice(0, 2048),
      };
      const size = JSON.stringify(conv.doc).length;
      if (batch.length && (bytes + size > maxBytes || batch.length >= POSTS_PER_REQUEST)) {
        await send(batch);
        batch = [];
        bytes = 0;
      }
      batch.push({ wpId: it.wpId, bytes: size, body });
      bytes += size;
    }
    if (batch.length) await send(batch);
  }

  // ── 4. menus ──
  for (const chunk of chunks(plan.menus, 5)) {
    check();
    progress({
      phase: 'menus',
      done: report.menus.created + report.menus.existing,
      total: plan.menus.length,
    });
    const r = await client.post<{ menus: Array<{ status: 'created' | 'exists'; dropped?: number }> }>(
      at('/menus'),
      {
        menus: chunk.map((m) => ({
          slug: m.slug,
          name: htmlToText(m.name) || m.slug,
          items: m.items.slice(0, 500).map((i) => ({
            wpId: i.wpId,
            parentWpId: i.parentWpId,
            label: htmlToText(i.label),
            kind: i.kind,
            ref: i.ref,
            target: i.target,
          })),
        })),
      },
    );
    for (const m of r.menus) {
      if (m.status === 'created') report.menus.created++;
      else report.menus.existing++;
      report.menus.dropped += m.dropped ?? 0;
    }
  }

  // ── 5. finish: one generation bump, the run marked done ──
  progress({ phase: 'finish', done: 0, total: 1 });
  const topWarnings = Object.fromEntries(
    Object.entries(report.warnings)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40),
  );
  await client.post(at('/finish'), {
    summary: {
      warnings: topWarnings,
      skipped: report.skipped,
      postErrors: report.posts.errors.length,
      mediaFailed: report.media.failed.length,
    },
  });
  progress({ phase: 'done', done: 1, total: 1 });
  return report;
}
