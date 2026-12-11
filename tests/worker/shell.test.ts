import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

const fetchAdmin = (path: string) =>
  exports.default.fetch(new Request(`https://admin.test${path}`), {
    redirect: 'manual',
  } as RequestInit);

describe('admin shell', () => {
  it('serves the SPA for client routes with a strict CSP', async () => {
    const res = await exports.default.fetch(`https://admin.test/admin/edit/12`);
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(res.headers.get('cache-control')).toBe('no-store');
    // 503 only when the SPA has not been built (fresh checkout without `pnpm build`).
    expect([200, 503]).toContain(res.status);
    if (res.status === 200) expect(await res.text()).toContain('<div id="root">');
  });

  it('never answers a missing hashed asset with HTML', async () => {
    const res = await exports.default.fetch('https://admin.test/admin/assets/nope-123.js');
    expect(res.status).toBe(404);
  });

  it('redirects / and /admin to /admin/, and public-host /admin to the admin host', async () => {
    expect((await fetchAdmin('/')).headers.get('location')).toBe('/admin/');
    expect((await fetchAdmin('/admin')).headers.get('location')).toBe('/admin/');
    const pub = await exports.default.fetch('https://some-site.example/admin/login', {
      redirect: 'manual',
    } as RequestInit);
    expect(pub.status).toBe(302);
    expect(pub.headers.get('location')).toBe('https://admin.test/admin/');
  });
});
