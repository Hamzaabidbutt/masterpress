/**
 * Public request pipeline (ARCHITECTURE §1.2):
 *   edge cache (caches.default, key = URL, version in `x-mp-cv`)
 *     → HIT, cv ≥ site.cv: serve (no D1, no R2)
 *     → HIT, cv < site.cv: serve stale now, refresh in the background (de-duplicated per isolate)
 *   → R2 copy (stamp: gen + listing deps): fresh → serve + edge put; stale → serve + background re-render
 *   → render from D1 → serve + background R2 put + edge put
 * A cache hit never awaits D1: the only D1 work on that path is the isolate's 30-second version
 * revalidation, which runs in waitUntil (tests/worker/pipeline.test.ts asserts this with binding spies).
 */
import type { SiteConfig } from '../core/site';
import { RefreshGate } from '../core/version-store';
import { isStampFresh, type PageStamp, type SiteVersions } from '../core/versions';
import type { Env } from '../env';
import { mediaBase } from '../lib/media-url';
import { canonicalPath, htmlKey, normalizeQuery, securityHeaders } from './http';
import { type RenderResult, renderPath } from './render';

const gate = new RefreshGate(10_000);

/** Edge copies live long; freshness is decided by version, not TTL. */
const EDGE_TTL = { page: 30 * 86400, notFound: 60, redirect: 300 };
const BROWSER_CC = {
  page: 'public, max-age=60, stale-while-revalidate=600',
  notFound: 'public, max-age=60',
  redirect: 'public, max-age=300',
};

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
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  if (url.pathname.startsWith('/_mp/')) return plain(404, 'Not found');
  if (url.pathname === '/robots.txt') return robotsTxt();

  const path = canonicalPath(url.pathname);
  if (!path) return plain(400, 'Bad request');
  const encoded = encodePath(path);
  if (encoded !== url.pathname) return redirect(`${encoded}${url.search}`, 301);

  const isSearch = path === '/search';
  const q = isSearch ? normalizeQuery(url.searchParams.get('q')) : null;
  const key = `${url.protocol}//${url.host}${encoded}${q ? `?q=${encodeURIComponent(q)}` : ''}`;
  const origin = env.ENVIRONMENT === 'production' ? `https://${site.primaryHost ?? url.host}` : url.origin;
  const job: Job = { env, site, path, q, key, origin, waitUntil };

  const cache = caches.default;
  const hit = await cache.match(key);
  if (hit) {
    const cv = Number(hit.headers.get('x-mp-cv') ?? 0);
    if (cv >= versions.cv) return toClient(hit, request, 'HIT');
    background(job, versions.cv, () => refresh(job, versions));
    return toClient(hit, request, 'STALE');
  }

  if (!isSearch) {
    const obj = await env.STORE.get(htmlKey(site.id, path));
    if (obj) {
      const stamp = readStamp(obj.customMetadata);
      const fresh = !!stamp && isStampFresh(stamp, versions);
      const body = await obj.text();
      const meta = obj.customMetadata ?? {};
      const edge = pageResponse(env, body, meta.etag ?? '', meta.csp ?? '', fresh ? versions.cv : 0, 200);
      if (fresh) {
        waitUntil(cache.put(key, edge.clone()));
        return toClient(edge, request, 'R2');
      }
      background(job, versions.cv, () => rerender(job, true));
      return toClient(edge, request, 'R2-STALE');
    }
  }

  const out = await renderPath(env, site, origin, path, q);
  const res = edgeResponse(env, out);
  waitUntil(persist(job, out, res.clone(), false));
  return toClient(res, request, 'MISS');
}

interface Job {
  env: Env;
  site: SiteConfig;
  path: string;
  q: string | null;
  key: string;
  origin: string;
  waitUntil: Wait;
}

/**
 * One background refresh per (page, target content version) per isolate, with a cooldown, so a burst
 * of stale hits renders once and a failing render is not retried on every request, while a newer
 * version (another publish) is never held back by the cooldown of an older one.
 */
function background(job: Job, cv: number, fn: () => Promise<void>) {
  const k = `${job.key}#${cv}`;
  if (!gate.tryAcquire(k)) return;
  job.waitUntil(
    fn()
      .catch((e) => console.error('refresh failed', job.key, (e as Error).message))
      .finally(() => gate.release(k)),
  );
}

/** Stale edge entry: try the R2 copy first (fresh by stamp → just re-tag it), else re-render. */
async function refresh(job: Job, versions: SiteVersions): Promise<void> {
  if (job.path !== '/search') {
    const obj = await job.env.STORE.get(htmlKey(job.site.id, job.path));
    if (obj) {
      const stamp = readStamp(obj.customMetadata);
      if (stamp && isStampFresh(stamp, versions)) {
        const meta = obj.customMetadata ?? {};
        await caches.default.put(
          job.key,
          pageResponse(job.env, await obj.text(), meta.etag ?? '', meta.csp ?? '', versions.cv, 200),
        );
        return;
      }
    }
  }
  await rerender(job, true);
}

async function rerender(job: Job, hadStored: boolean): Promise<void> {
  const out = await renderPath(job.env, job.site, job.origin, job.path, job.q);
  await persist(job, out, edgeResponse(job.env, out), hadStored);
}

/** R2 put for storable pages (delete when the page is gone), then the edge copy. */
async function persist(job: Job, out: RenderResult, edge: Response, hadStored: boolean): Promise<void> {
  const k = htmlKey(job.site.id, job.path);
  const ops: Promise<unknown>[] = [];
  if (out.kind === 'page' && out.status === 200 && out.storable) {
    ops.push(
      job.env.STORE.put(k, out.html, {
        httpMetadata: { contentType: 'text/html; charset=utf-8' },
        customMetadata: {
          cv: String(out.stamp.cv),
          gen: String(out.stamp.gen),
          deps: JSON.stringify(out.stamp.deps),
          etag: out.etag,
          csp: out.csp,
        },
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
): Response {
  const h = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': `public, max-age=${status === 200 ? EDGE_TTL.page : EDGE_TTL.notFound}`,
    'x-mp-cv': String(cv),
  });
  if (etag) h.set('etag', etag);
  if (csp) h.set('content-security-policy', csp);
  securityHeaders(h, env);
  return new Response(html, { status, headers: h });
}

function edgeResponse(env: Env, out: RenderResult): Response {
  if (out.kind === 'page') return pageResponse(env, out.html, out.etag, out.csp, out.stamp.cv, out.status);
  const h = new Headers({
    'x-mp-cv': String(out.stamp.cv),
    'cache-control': `public, max-age=${EDGE_TTL.redirect}`,
  });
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

/** Static rules, no D1. Phase 4 adds the Sitemap line. Search results are an infinite URL space. */
function robotsTxt(): Response {
  return new Response('User-agent: *\nAllow: /\nDisallow: /search\nDisallow: /admin\n', {
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' },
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
