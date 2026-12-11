/**
 * The admin SPA shell. Hashed bundles under /admin/assets/* are served by Workers Static Assets without
 * invoking the Worker; only the HTML entry comes through here, so it can carry a strict CSP.
 */
import type { Context } from 'hono';
import type { Env } from '../env';
import type { AppEnv } from './context';

export function adminCsp(env: Env): string {
  const media = [`https://${env.MEDIA_HOST}`];
  if (env.ENVIRONMENT !== 'production') media.push(`http://${env.MEDIA_HOST}:*`);
  return [
    "default-src 'self'",
    // WASM image encoders (AVIF/WebP) need wasm-unsafe-eval; no other script relaxation.
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self'",
    `img-src 'self' data: blob: ${media.join(' ')}`,
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export async function serveShell(c: Context<AppEnv>) {
  const headers = {
    'content-security-policy': adminCsp(c.env),
    'x-robots-tag': 'noindex, nofollow',
  };
  if (new URL(c.req.url).pathname.startsWith('/admin/assets/')) {
    // A missing hashed asset must 404, never fall back to HTML (it would be parsed as JS/CSS).
    return c.text('Not found', 404, headers);
  }
  const res = await c.env.ASSETS.fetch(new URL('/admin/index.html', c.req.url));
  if (!res.ok) {
    return c.text('The admin app is not built yet. Run `pnpm build` (or `pnpm dev`).', 503, headers);
  }
  return new Response(res.body, {
    status: 200,
    headers: { ...headers, 'content-type': 'text/html; charset=utf-8' },
  });
}
