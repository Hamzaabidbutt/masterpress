import { env, exports } from 'cloudflare:workers';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hostCache,
  normalizeHost,
  publishSiteConfig,
  resolveHost,
  type SiteConfig,
  type SiteLookup,
} from '../../worker/src/core/site';
import { createSite } from './helpers';

describe('normalizeHost', () => {
  it.each([
    ['Example.COM', 'example.com'],
    ['example.com:8787', 'example.com'],
    ['example.com.', 'example.com'],
    ['xn--bcher-kva.example', 'xn--bcher-kva.example'],
    ['', null],
    ['[::1]:8787', null],
    ['exa mple.com', null],
    ['-bad.com', null],
    [`${'a'.repeat(64)}.com`, null],
  ])('%s → %s', (input, out) => expect(normalizeHost(input)).toBe(out));
});

describe('resolveHost', () => {
  const site = (id: number, status: SiteConfig['status'] = 'active'): SiteConfig => ({
    id,
    handle: `s${id}`,
    name: `S${id}`,
    status,
    shard: 'DB',
    theme: 'atlas',
    locale: 'en',
    timezone: 'UTC',
    primaryHost: null,
  });
  beforeEach(() => hostCache.clear());

  it('KV hit skips D1; second call is served from the isolate cache', async () => {
    const lookup: SiteLookup = { kvGet: vi.fn(async () => site(1)), d1ByHost: vi.fn(async () => null) };
    expect((await resolveHost(lookup, 'A.test'))?.id).toBe(1);
    expect((await resolveHost(lookup, 'a.test:443'))?.id).toBe(1);
    expect(lookup.kvGet).toHaveBeenCalledTimes(1);
    expect(lookup.d1ByHost).not.toHaveBeenCalled();
  });

  it('falls back to D1 on KV miss and caches unknown hosts negatively', async () => {
    const lookup: SiteLookup = {
      kvGet: vi.fn(async () => null),
      d1ByHost: vi.fn(async (h) => (h === 'b.test' ? site(2) : null)),
    };
    expect((await resolveHost(lookup, 'b.test'))?.id).toBe(2);
    expect(await resolveHost(lookup, 'nope.test')).toBeNull();
    expect(await resolveHost(lookup, 'nope.test')).toBeNull();
    expect(lookup.d1ByHost).toHaveBeenCalledTimes(2);
  });

  it('archived sites resolve to nothing; invalid hosts never hit storage', async () => {
    const lookup: SiteLookup = {
      kvGet: vi.fn(async () => site(3, 'archived')),
      d1ByHost: vi.fn(async () => null),
    };
    expect(await resolveHost(lookup, 'c.test')).toBeNull();
    expect(await resolveHost(lookup, 'bad host')).toBeNull();
    expect(lookup.kvGet).toHaveBeenCalledTimes(1);
  });
});

describe('Worker routing (integration)', () => {
  let id: number;
  beforeAll(async () => {
    id = await createSite('int', ['www.int.test', 'int.test']);
    hostCache.clear();
  });

  it('serves a site from D1 without writing KV', async () => {
    const put = vi.spyOn(env.CONFIG, 'put');
    const res = await exports.default.fetch('https://www.int.test/');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-mp-cv')).toBe('1');
    expect(await res.text()).toContain('Site int');
    expect(put).not.toHaveBeenCalled();
    put.mockRestore();
  });

  it('redirects alias hosts to the primary host', async () => {
    const res = await exports.default.fetch('https://int.test/hello?x=1', { redirect: 'manual' });
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('https://www.int.test/hello?x=1');
  });

  it('404s unknown hosts', async () => {
    expect((await exports.default.fetch('https://unknown.test/')).status).toBe(404);
  });

  it('routes the admin host to the admin app', async () => {
    const res = await exports.default.fetch('https://admin.test/api/v1/health');
    expect(await res.json()).toEqual({ ok: true });
  });

  it('publishSiteConfig writes site + host keys and removes old hosts', async () => {
    await env.CONFIG.put('host:old.int.test', '{}');
    await publishSiteConfig(env, id, ['old.int.test']);
    expect((await env.CONFIG.get<SiteConfig>(`site:${id}`, 'json'))?.primaryHost).toBe('www.int.test');
    expect((await env.CONFIG.get<SiteConfig>('host:int.test', 'json'))?.id).toBe(id);
    expect(await env.CONFIG.get('host:old.int.test')).toBeNull();
  });
});
