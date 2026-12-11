/**
 * masterPress Worker entry. Phase 1: host routing, site resolution, version revalidation.
 * Public rendering (cache → R2 → D1) lands in Phase 2; admin API routes are mounted from ./api.
 */

import { envLookup, normalizeHost, resolveHost } from './core/site';
import { d1VersionLoader, versionStore } from './core/version-store';
import type { Env, FanoutMessage } from './env';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const host = normalizeHost(url.host);
    if (host && host === normalizeHost(env.ADMIN_HOST)) {
      // Lazy: public cold starts never evaluate WebAuthn/Zod/Drizzle (ARCHITECTURE §7 startup budget).
      const { adminApp } = await import('./api');
      return adminApp.fetch(request, env, ctx);
    }

    // The admin lives on ADMIN_HOST only (passkeys are bound to it).
    if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
      return Response.redirect(`https://${normalizeHost(env.ADMIN_HOST) ?? env.ADMIN_HOST}/admin/`, 302);
    }

    const site = await resolveHost(envLookup(env), url.host);
    if (!site) return new Response('Unknown site', { status: 404, headers: { 'cache-control': 'no-store' } });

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

    // Phase 2 replaces this with the cache → R2 → render pipeline.
    return new Response(`masterPress · ${site.name}`, {
      headers: { 'content-type': 'text/plain; charset=utf-8', 'x-mp-cv': String(versions.cv) },
    });
  },

  async scheduled(controller, env, _ctx) {
    // Lazy like the admin app: public cold starts never load cron code.
    const { runCron } = await import('./cron');
    const out = await runCron(env, controller.cron, Math.floor(controller.scheduledTime / 1000));
    console.log('cron', controller.cron, JSON.stringify(out));
  },

  async queue(batch, _env, _ctx) {
    // Phase 2: render-post / sitemap / feed fan-out.
    batch.ackAll();
  },
} satisfies ExportedHandler<Env, FanoutMessage>;
