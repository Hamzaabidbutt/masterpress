/**
 * masterPress Worker entry: host routing, site resolution, version revalidation, then either the admin
 * app (ADMIN_HOST) or the public pipeline (cache → R2 → D1).
 *
 * Everything is imported STATICALLY on purpose. Module evaluation (Zod schemas, WebAuthn, the theme
 * presets, the renderer) costs ~100 ms of CPU. Evaluated in global scope it lands in the Worker startup
 * phase (own 1 s limit, not billed to a request); evaluated inside a handler by a dynamic import() it
 * counts against the free plan's 10 ms per-request CPU limit, and the first request in every fresh
 * isolate fails with "CPU limit exceeded". Do not reintroduce await import() anywhere in worker/src
 * (tests/worker/static-imports.test.ts enforces it).
 */

import { adminApp } from './api';
import { envLookup, markConnected, normalizeHost, resolveHost } from './core/site';
import { usageStatement } from './core/usage';
import { d1VersionLoader, versionStore } from './core/version-store';
import { runCron } from './cron';
import { Meter, meterEnv, RENDER_COST } from './cron/budget';
import type { Env, FanoutMessage } from './env';
import { securityHeaders } from './public/http';
import { renderPostToStore } from './public/invalidate';
import { devMediaResponse, servePublic, themeCssFallback } from './public/pipeline';

/**
 * Starts ICU in global scope. The first use of any Intl API in an isolate costs ~10 ms of CPU (ICU data
 * setup), as much as the free plan's whole per-request budget; global scope runs at Worker startup,
 * which has its own 1 s limit. After this, date formatting on a cold render costs well under 1 ms.
 * (tests/perf/render-cpu.bench.ts measures both.)
 */
new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' }).format(0);
new Intl.DisplayNames(['en'], { type: 'language' }).of('es');

/**
 * Hono compiles its route matcher on the first match (~5 ms for the admin's ~150 routes). Do it at
 * startup so the first request in a fresh isolate doesn't pay it against the 10 ms budget.
 */
adminApp.router.match('GET', '/api/v1/health');

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const host = normalizeHost(url.host);
    if (url.pathname.startsWith('/_mp/media/')) {
      // Local development only (MEDIA_HOST *.localhost): media through the Worker on any host.
      return devMediaResponse(env, url.pathname);
    }
    if (url.pathname.startsWith('/_mp/t/')) {
      const css = await themeCssFallback(env, url);
      if (css) return css;
    }
    if (host && host === normalizeHost(env.ADMIN_HOST)) {
      return adminApp.fetch(request, env, ctx);
    }

    // The admin lives on ADMIN_HOST only (passkeys are bound to it).
    if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
      return Response.redirect(`https://${normalizeHost(env.ADMIN_HOST) ?? env.ADMIN_HOST}/admin/`, 302);
    }

    const site = await resolveHost(envLookup(env), url.host);
    if (!site) {
      const h = new Headers({ 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' });
      securityHeaders(h, env);
      return new Response('Unknown site', { status: 404, headers: h });
    }

    if (host) ctx.waitUntil(markConnected(env.DB, host));

    if (site.primaryHost && host !== site.primaryHost) {
      url.host = site.primaryHost;
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }

    const versions = await versionStore.get(
      site.id,
      d1VersionLoader(env.DB.withSession('first-unconstrained')),
      (p) => ctx.waitUntil(p),
    );
    if (!versions) return new Response('Unknown site', { status: 404 });

    if (site.status === 'maintenance') {
      return new Response('Down for maintenance', { status: 503, headers: { 'retry-after': '600' } });
    }

    return servePublic(request, env, (p) => ctx.waitUntil(p), site, versions);
  },

  async scheduled(controller, env, _ctx) {
    const out = await runCron(env, controller.cron, Math.floor(controller.scheduledTime / 1000));
    console.log('cron', controller.cron, JSON.stringify(out));
  },

  async queue(batch, env, _ctx) {
    let renders = 0;
    // Same per-invocation budget as cron: a render that might not fit is retried by the next consumer run.
    const meter = new Meter();
    const m = meterEnv(env, meter);
    for (const msg of batch.messages) {
      if (!meter.fits(RENDER_COST)) {
        msg.retry({ delaySeconds: 5 });
        continue;
      }
      try {
        if (msg.body.kind === 'render-post' && (await renderPostToStore(m, msg.body.siteId, msg.body.postId)))
          renders++;
        // sitemap / feed / indexnow / llms fan-out arrive with Phases 4–5.
        msg.ack();
      } catch (e) {
        console.error('queue task failed', JSON.stringify(msg.body), (e as Error).message);
        msg.retry({ delaySeconds: 30 });
      }
    }
    if (meter.fits({ d1: 1 }))
      await usageStatement(env.DB, Math.floor(Date.now() / 1000), {
        'queue.batches': 1,
        'queue.renders': renders,
      })
        .run()
        .catch(() => {});
  },
} satisfies ExportedHandler<Env, FanoutMessage>;
