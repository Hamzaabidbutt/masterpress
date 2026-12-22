/**
 * Public request pipeline (ARCHITECTURE §1.2):
 *   edge cache (caches.default, key = URL, version in `x-mp-cv`, renderer in `x-mp-build`)
 *     → HIT, current: serve (no D1, no R2)
 *     → HIT, outdated: bring it up to date now (one request per page and version per isolate does the work,
 *       the others get the old copy meanwhile; so does everyone if refreshing fails or takes too long)
 *   → R2 copy (stamp: gen + listing deps + build): current → serve + edge put; outdated → as above
 *   → render from D1 → serve + background R2 put + edge put
 * So a visitor who arrives after a publish sees the new page, not the old one "once more".
 * A cache hit never awaits D1: the only D1 work on that path is the isolate's version revalidation
 * (core/version-store.ts; tests/worker/pipeline.test.ts asserts it with binding spies).
 */
import { ATLAS_CSS, RENDER_BUILD } from '@masterpress/theme-atlas/css';
import type { SiteConfig } from '../core/site';
import { RefreshGate } from '../core/version-store';
import { isStampFresh, type PageStamp, type SiteVersions } from '../core/versions';
import type { Env } from '../env';
import { mediaBase } from '../lib/media-url';
import { docKey, isDocumentPath, renderDocument } from '../seo/documents';
import { cleanReferrer, hitMonitor } from '../seo/monitor';
import { handleComment } from './comments';
import {
  canonicalPath,
  htmlKey,
  INERT_CSP,
  parseSearch,
  type SearchQuery,
  searchQueryString,
  securityHeaders,
} from './http';
import { type RenderResult, renderPath } from './render';

const gate = new RefreshGate(10_000);
const HTML = 'text/html; charset=utf-8';

/** Edge copies live long; freshness is decided by version, not TTL. */
const EDGE_TTL = { page: 30 * 86400, notFound: 60, redirect: 300 };
const BROWSER_CC = {
  // Browsers keep pages but ask before reusing them (a 304 when unchanged), so an update shows at once.
  page: 'public, max-age=0, must-revalidate',
  notFound: 'public, max-age=60',
  redirect: 'public, max-age=300',
};

/** Longest a visitor waits for an outdated page to be brought up to date before getting the old copy. */
const REFRESH_WAIT_MS = 3_000;

type Wait = (p: Promise<unknown>) => void;

export function encodePath(p: string): string {
  return p
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
}

export async function servePublic(
  request: Request,
  env: Env,
  waitUntil: Wait,
  site: SiteConfig,
  versions: SiteVersions,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/_mp/comment' && request.method === 'POST') return handleComment(request, env, site);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  if (url.pathname.startsWith('/_mp/')) return plain(404, 'Not found');

  const path = canonicalPath(url.pathname);
  if (!path) return plain(400, 'Bad request');
  const encoded = encodePath(path);
  if (encoded !== url.pathname) return redirect(`${encoded}${url.search}`, 301);

  const isSearch = path === '/search';
  const q = isSearch ? parseSearch(url.searchParams) : null;
  const qs = q ? searchQueryString(q, q.page) : '';
  const key = `${url.protocol}//${url.host}${encoded}${qs ? `?${qs}` : ''}`;
  const origin = env.ENVIRONMENT === 'production' ? `https://${site.primaryHost ?? url.host}` : url.origin;
  const doc = isDocumentPath(path);
  const job: Job = { env, site, path, q, key, origin, waitUntil, doc };
  const res = await lookup(job, request, versions);
  // Counted in memory, written at most once a minute per isolate (never a write per request).
  const now = Date.now();
  if (res.status === 404 && !doc)
    hitMonitor.record404(site.id, site.shard, path, cleanReferrer(request.headers.get('referer')), now);
  const rid = Number(res.headers.get('x-mp-rid') ?? 0);
  if (rid) {
    hitMonitor.recordRedirect(site.id, site.shard, rid, now);
    res.headers.delete('x-mp-rid');
  }
  hitMonitor.maybeFlush(env, waitUntil, now);
  return res;
}

async function lookup(job: Job, request: Request, versions: SiteVersions): Promise<Response> {
  const { env, key, waitUntil } = job;
  const cache = caches.default;
  const hit = await cache.match(key);
  if (hit) {
    const cv = Number(hit.headers.get('x-mp-cv') ?? 0);
    if (cv >= versions.cv && hit.headers.get('x-mp-build') === RENDER_BUILD)
      return toClient(hit, request, 'HIT');
    const res = await refreshed(job, versions.cv, () => refresh(job, versions));
    return res ? toClient(res, request, 'UPDATED') : toClient(hit, request, 'STALE');
  }

  if (job.path !== '/search') {
    const obj = await env.STORE.get(storeKey(job));
    if (obj) {
      const stamp = readStamp(obj.customMetadata);
      const fresh = isCurrent(stamp, versions);
      const edge = storedResponse(env, obj, await obj.text(), fresh ? versions.cv : 0);
      if (fresh) {
        waitUntil(cache.put(key, edge.clone()));
        return toClient(edge, request, 'R2');
      }
      const res = await refreshed(job, versions.cv, () => rerender(job, true));
      return res ? toClient(res, request, 'UPDATED') : toClient(edge, request, 'R2-STALE');
    }
  }

  return toClient(await rerender(job, false), request, 'MISS');
}

function isCurrent(stamp: PageStamp | null, versions: SiteVersions): boolean {
  return !!stamp && isStampFresh(stamp, versions) && stamp.build === RENDER_BUILD;
}

const render = (job: Job): Promise<RenderResult> =>
  job.doc
    ? renderDocument(job.env, job.site, job.origin, job.path)
    : renderPath(job.env, job.site, job.origin, job.path, job.q);

const storeKey = (job: Job) => (job.doc ? docKey(job.site.id, job.path) : htmlKey(job.site.id, job.path));

function storedResponse(env: Env, obj: R2ObjectBody, body: string, cv: number): Response {
  const meta = obj.customMetadata ?? {};
  return pageResponse(env, body, meta.etag ?? '', meta.csp ?? '', cv, 200, obj.httpMetadata?.contentType);
}

interface Job {
  env: Env;
  site: SiteConfig;
  path: string;
  q: SearchQuery | null;
  key: string;
  origin: string;
  waitUntil: Wait;
  /** robots.txt, llms.txt, sitemaps, IndexNow key: stored under docs/, not html/. */
  doc: boolean;
}

/**
 * Brings a page up to date and returns it, or null when the caller should serve the old copy: another
 * request in this isolate is already on it, it failed, or it took too long (it then finishes in the
 * background). One attempt per (page, content version) with a cooldown, so a burst renders once and a
 * failing render is not retried on every request, while a newer publish is never held back by an older one.
 */
async function refreshed(job: Job, cv: number, fn: () => Promise<Response>): Promise<Response | null> {
  const k = `${job.key}#${cv}#${RENDER_BUILD}`;
  if (!gate.tryAcquire(k)) return null;
  const work = fn()
    .catch((e) => {
      console.error('refresh failed', job.key, (e as Error).message);
      return null;
    })
    .finally(() => gate.release(k));
  job.waitUntil(work);
  return Promise.race([work, new Promise<null>((r) => setTimeout(() => r(null), REFRESH_WAIT_MS))]);
}

/** Outdated edge entry: try the R2 copy first (current by stamp → just re-tag it), else re-render. */
async function refresh(job: Job, versions: SiteVersions): Promise<Response> {
  if (job.path !== '/search') {
    const obj = await job.env.STORE.get(storeKey(job));
    if (obj && isCurrent(readStamp(obj.customMetadata), versions)) {
      const res = storedResponse(job.env, obj, await obj.text(), versions.cv);
      job.waitUntil(caches.default.put(job.key, res.clone()));
      return res;
    }
  }
  return rerender(job, true);
}

async function rerender(job: Job, hadStored: boolean): Promise<Response> {
  const out = await render(job);
  const res = edgeResponse(job.env, out);
  job.waitUntil(persist(job, out, res.clone(), hadStored));
  return res;
}

/** R2 metadata of a stored page: what it was built from, and the headers it is served with. */
export function storedMeta(out: Extract<RenderResult, { kind: 'page' }>): Record<string, string> {
  return {
    cv: String(out.stamp.cv),
    gen: String(out.stamp.gen),
    deps: JSON.stringify(out.stamp.deps),
    build: RENDER_BUILD,
    etag: out.etag,
    csp: out.csp,
  };
}

/** R2 put for storable pages (delete when the page is gone), then the edge copy. */
async function persist(job: Job, out: RenderResult, edge: Response, hadStored: boolean): Promise<void> {
  const k = storeKey(job);
  const ops: Promise<unknown>[] = [];
  if (out.kind === 'page' && out.status === 200 && out.storable) {
    ops.push(
      job.env.STORE.put(k, out.html, {
        httpMetadata: { contentType: out.contentType ?? HTML },
        customMetadata: storedMeta(out),
      }),
    );
  } else if (hadStored && job.path !== '/search') {
    ops.push(job.env.STORE.delete(k));
  }
  ops.push(caches.default.put(job.key, edge));
  await Promise.all(ops);
}

export function readStamp(m: Record<string, string> | undefined): PageStamp | null {
  if (!m?.gen) return null;
  try {
    return {
      cv: Number(m.cv),
      gen: Number(m.gen),
      deps: JSON.parse(m.deps ?? '{}') as Record<string, number>,
      build: m.build,
    };
  } catch {
    return null;
  }
}

function pageResponse(
  env: Env,
  html: string,
  etag: string,
  csp: string,
  cv: number,
  status: 200 | 404,
  contentType = HTML,
): Response {
  const h = new Headers({
    'content-type': contentType,
    'cache-control': `public, max-age=${status === 200 ? EDGE_TTL.page : EDGE_TTL.notFound}`,
    'x-mp-cv': String(cv),
    'x-mp-build': RENDER_BUILD,
  });
  if (etag) h.set('etag', etag);
  // Feeds, sitemaps and text files have no page policy: opened directly they get an inert one.
  h.set('content-security-policy', csp || INERT_CSP);
  securityHeaders(h, env);
  return new Response(html, { status, headers: h });
}

function edgeResponse(env: Env, out: RenderResult): Response {
  if (out.kind === 'page')
    return pageResponse(env, out.html, out.etag, out.csp, out.stamp.cv, out.status, out.contentType);
  const h = new Headers({
    'x-mp-cv': String(out.stamp.cv),
    'x-mp-build': RENDER_BUILD,
    'cache-control': `public, max-age=${EDGE_TTL.redirect}`,
  });
  // Rule id for the hit counter; stripped before the response leaves the Worker.
  if (out.redirectId) h.set('x-mp-rid', String(out.redirectId));
  securityHeaders(h, env);
  if (out.kind === 'gone') {
    h.set('content-type', 'text/plain; charset=utf-8');
    return new Response('Gone', { status: 410, headers: h });
  }
  h.set('location', out.location);
  return new Response(null, { status: out.status, headers: h });
}

/** Browser-facing copy: short browser cache, 304 on matching ETag, no body for HEAD. */
function toClient(res: Response, req: Request, state: string): Response {
  const h = new Headers(res.headers);
  const status = res.status;
  h.set(
    'cache-control',
    status === 200
      ? BROWSER_CC.page
      : status === 404 || status === 410
        ? BROWSER_CC.notFound
        : BROWSER_CC.redirect,
  );
  h.set('x-mp-cache', state);
  const etag = h.get('etag');
  const inm = req.headers.get('if-none-match');
  if (status === 200 && etag && inm?.split(',').some((t) => t.trim() === etag)) {
    h.delete('content-type');
    return new Response(null, { status: 304, headers: h });
  }
  return new Response(req.method === 'HEAD' ? null : res.body, { status, headers: h });
}

/**
 * A theme stylesheet that is not in the assets. Its name carries a content hash and a deploy ships only the
 * current file, so a page made before the deploy (a browser tab, a cached or archived copy) asks for one
 * that is gone. It gets the current stylesheet: close to right, instead of an unstyled page.
 */
export async function themeCssFallback(env: Env, url: URL): Promise<Response | null> {
  if (!/^\/_mp\/t\/atlas\.[0-9a-f]+\.css$/.test(url.pathname) || url.pathname === ATLAS_CSS) return null;
  const res = await env.ASSETS.fetch(new URL(ATLAS_CSS, url));
  if (!res.ok) return null;
  return new Response(res.body, {
    headers: {
      'content-type': 'text/css; charset=utf-8',
      'cache-control': 'public, max-age=300',
      'x-content-type-options': 'nosniff',
    },
  });
}

function plain(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function redirect(location: string, status: 301 | 302): Response {
  return new Response(null, { status, headers: { location, 'cache-control': BROWSER_CC.redirect } });
}

/** Local development only: media through the Worker (production serves MEDIA_HOST from R2 directly). */
export async function devMediaResponse(env: Env, pathname: string): Promise<Response> {
  if (mediaBase(env) !== '/_mp/media/') return plain(404, 'Not found');
  const key = pathname.slice('/_mp/media/'.length);
  if (!/^s\/\d+\/[\w./-]+$/.test(key) || key.includes('..')) return plain(404, 'Not found');
  const obj = await env.MEDIA.get(key);
  if (!obj) return plain(404, 'Not found');
  return new Response(obj.body, {
    headers: {
      'content-type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
    },
  });
}
