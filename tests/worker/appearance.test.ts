/**
 * Appearance API: customizer, identity, reading, theme parts, menus, presets, draft preview.
 * Each save bumps the render generation once, is audited, and shows on the public site.
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../../worker/src/index';
import { htmlKey } from '../../worker/src/public/http';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
let editor: Client;
let siteId: number;
let otherId: number;
const HOST = 'look.test';

const doc = (...paras: string[]) => ({
  type: 'doc',
  content: paras.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })),
});

/** Fresh public render (each call settles any stale edge copy first). */
async function page(path: string, host = HOST) {
  const fetchOnce = async () => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`https://${host}${path}`, { redirect: 'manual' }) as Request<
        unknown,
        IncomingRequestCfProperties
      >,
      env,
      ctx,
    );
    const body = await res.text();
    await waitOnExecutionContext(ctx);
    return { res, body };
  };
  const first = await fetchOnce();
  return first.res.headers.get('x-mp-cache')?.includes('STALE') ? fetchOnce() : first;
}

const gen = async () =>
  (await env.DB.prepare('SELECT render_generation g FROM sites WHERE id = ?')
    .bind(siteId)
    .first<{ g: number }>())!.g;
const audits = async (action: string) =>
  (await env.DB.prepare('SELECT count(*) n FROM audit_log WHERE site_id = ? AND action = ?')
    .bind(siteId, action)
    .first<{ n: number }>())!.n;

interface Appearance {
  customizer: { colors: { palette: string[] } };
  identity: { tagline: string };
  reading: { front: string };
  parts: Array<{
    id: number;
    kind: string;
    name: string;
    data: Record<string, unknown>;
    hook: string | null;
  }>;
  menus: Array<{ id: number; name: string; location: string | null; items: number }>;
  presets: Array<{ name: string }>;
}

async function publish(type: string, title: string, extra: Record<string, unknown> = {}) {
  const r = await root.json<{ post: { id: number; path: string } }>('POST', '/api/v1/site/posts', {
    type,
    title,
    status: 'published',
    content: doc(`Body of ${title}.`),
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.post;
}

beforeAll(async () => {
  root = (await signUp({ email: 'root-look@example.com', isSuperadmin: true })).client;
  siteId = (
    await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: 'Look Site',
      handle: 'look',
      primaryHostname: HOST,
    })
  ).body.site.id;
  otherId = (
    await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: 'Look Other',
      handle: 'look-other',
    })
  ).body.site.id;
  root.site = siteId;
  editor = (await signUp({ email: 'look-editor@example.com', siteId, role: 'editor' })).client;
  editor.site = siteId;
});

describe('appearance API', () => {
  it('new sites start from the blog preset; only theme managers can see or change it', async () => {
    const r = await root.json<Appearance>('GET', '/api/v1/site/appearance');
    expect(r.status).toBe(200);
    expect(r.body.parts.map((p) => p.kind).sort()).toEqual(['footer', 'header', 'sidebar', 'sidebar']);
    expect(r.body.menus.map((m) => m.location).sort()).toEqual(['footer', 'primary']);
    expect(r.body.presets.map((p) => p.name)).toEqual(['blog', 'business']);

    expect((await editor.json('GET', '/api/v1/site/appearance')).status).toBe(403);
    expect((await editor.json('PUT', '/api/v1/site/appearance/customizer', {})).status).toBe(403);
    expect((await editor.json('GET', '/api/v1/site/menus')).status).toBe(403);
    expect((await editor.json('PUT', '/api/v1/site/settings/reading', {})).status).toBe(403);
  });

  it('customizer saves bump the generation once, are audited, and restyle the site', async () => {
    const before = await gen();
    const palette = [
      '#c0ffee',
      '#1d4ed8',
      '#111827',
      '#374151',
      '#6b7280',
      '#e5e7eb',
      '#f3f4f6',
      '#ffffff',
      '#ffffff',
    ];
    const r = await root.json('PUT', '/api/v1/site/appearance/customizer', { colors: { palette } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await gen()).toBe(before + 1);
    expect(await audits('theme.customizer')).toBe(1);
    expect((await page('/')).body).toContain('--p1:#c0ffee');

    const invalid = await root.json<{ issues: Array<{ path: string }> }>(
      'PUT',
      '/api/v1/site/appearance/customizer',
      {
        colors: { palette: ['red'] },
      },
    );
    expect(invalid.status).toBe(400);
    expect(await gen()).toBe(before + 1);
  });

  it('identity: tagline shows in the header; unknown media is refused', async () => {
    const ok = await root.json('PUT', '/api/v1/site/appearance/identity', { tagline: 'Fresh looks daily' });
    expect(ok.status).toBe(200);
    const bad = await root.json('PUT', '/api/v1/site/appearance/identity', { logoMediaId: 999_999 });
    expect(bad.status).toBe(400);
    const r = await root.json<Appearance>('GET', '/api/v1/site/appearance');
    expect(r.body.identity.tagline).toBe('Fresh looks daily');
  });

  it('reading: a static front page and a posts page', async () => {
    const front = await publish('page', 'Welcome');
    const blog = await publish('page', 'Journal');
    await publish('post', 'First Entry');
    const draft = await root.json<{ post: { id: number } }>('POST', '/api/v1/site/posts', {
      type: 'page',
      title: 'Hidden',
      status: 'draft',
      content: doc('x'),
    });
    expect(
      (
        await root.json('PUT', '/api/v1/site/settings/reading', {
          front: 'page',
          frontPageId: draft.body.post.id,
        })
      ).status,
    ).toBe(400);
    expect((await root.json('PUT', '/api/v1/site/settings/reading', { front: 'page' })).status).toBe(400);

    const ok = await root.json('PUT', '/api/v1/site/settings/reading', {
      front: 'page',
      frontPageId: front.id,
      postsPageId: blog.id,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const home = await page('/');
    expect(home.body).toContain('Body of Welcome.');
    expect(home.body).not.toContain('First Entry');
    expect((await page('/journal')).body).toContain('First Entry');
    // The front page's own URL redirects to /.
    const own = await page(front.path);
    expect(own.res.status).toBe(301);
    expect(own.res.headers.get('location')).toBe('/');

    await root.json('PUT', '/api/v1/site/settings/reading', { front: 'posts' });
    expect((await page('/')).body).toContain('First Entry');
  });

  it('parts: HTML is rendered from editor JSON on the server; client HTML is discarded', async () => {
    const r = await root.json<{ part: { id: number; data: { html: string } } }>(
      'POST',
      '/api/v1/site/appearance/parts',
      {
        kind: 'hook',
        name: 'Promo',
        hook: 'before_content',
        data: { doc: doc('Spring sale <b>now</b>'), html: '<script>alert(1)</script>' },
      },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.part.data.html).toBe('<p>Spring sale &lt;b&gt;now&lt;/b&gt;</p>');
    expect(await audits('theme.part.create')).toBe(1);

    const smuggled = await root.json<{ part: { data: { html: string } } }>(
      'POST',
      '/api/v1/site/appearance/parts',
      {
        kind: 'hook',
        name: 'Smuggled',
        hook: 'after_content',
        data: { html: '<script>alert(1)</script>' },
      },
    );
    expect(smuggled.body.part.data.html).toBe('');

    const body = (await page('/')).body;
    expect(body).toContain(
      '<div class="hook hook-before-content"><p>Spring sale &lt;b&gt;now&lt;/b&gt;</p></div>',
    );
    expect(body).not.toContain('alert(1)');
  });

  it('parts: validation', async () => {
    const post = (b: Record<string, unknown>) => root.json('POST', '/api/v1/site/appearance/parts', b);
    expect((await post({ kind: 'hook', name: 'No place', data: {} })).status).toBe(400);
    expect((await post({ kind: 'footer', name: 'X', hook: 'before_header', data: {} })).status).toBe(400);
    expect((await post({ kind: 'sidebar', name: 'Dup', data: { handle: 'primary' } })).status).toBe(409);
    expect(
      (await post({ kind: 'header', name: 'Bad', data: {}, conditions: { include: ['nonsense:1'] } })).status,
    ).toBe(400);

    const sb = await root.json<{ part: { id: number } }>('POST', '/api/v1/site/appearance/parts', {
      kind: 'sidebar',
      name: 'Shop',
      data: { handle: 'shop', widgets: [{ id: 'w1', type: 'html', doc: doc('Hello shop') }] },
    });
    expect(sb.status).toBe(201);
    const id = sb.body.part.id;
    expect(
      (
        await root.json('PUT', `/api/v1/site/appearance/parts/${id}`, {
          kind: 'header',
          name: 'Shop',
          data: {},
        })
      ).status,
    ).toBe(400);
    const upd = await root.json<{ part: { name: string; data: { widgets: Array<{ html: string }> } } }>(
      'PUT',
      `/api/v1/site/appearance/parts/${id}`,
      {
        kind: 'sidebar',
        name: 'Shop 2',
        data: { handle: 'shop', widgets: [{ id: 'w1', type: 'html', doc: doc('Hi') }] },
      },
    );
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.part.name).toBe('Shop 2');
    expect(upd.body.part.data.widgets[0]!.html).toBe('<p>Hi</p>');
    expect((await root.json('DELETE', `/api/v1/site/appearance/parts/${id}`)).status).toBe(200);
    expect((await root.json('DELETE', `/api/v1/site/appearance/parts/${id}`)).status).toBe(404);
  });

  it('menus: posts, terms, archives, custom links and nesting reach the public header', async () => {
    const about = await publish('page', 'About Us');
    const term = await root.json<{ term: { id: number } }>('POST', '/api/v1/site/terms', {
      taxonomy: 'category',
      name: 'Guides',
    });
    expect(
      (
        await root.json('PUT', '/api/v1/site/types/recipe', {
          name: 'recipe',
          labelSingular: 'Recipe',
          labelPlural: 'Recipes',
          rewriteBase: 'recipes',
          hasArchive: true,
        })
      ).status,
    ).toBe(201);
    const list = await root.json<Appearance>('GET', '/api/v1/site/appearance');
    const primary = list.body.menus.find((m) => m.location === 'primary')!;

    const items = [
      { kind: 'home', label: '' },
      {
        kind: 'post',
        objectId: about.id,
        children: [{ kind: 'custom', label: 'Docs', url: 'https://docs.example.com', target: '_blank' }],
      },
      { kind: 'term', objectId: term.body.term.id },
      { kind: 'archive', url: 'recipe' },
    ];
    const put = await root.json('PUT', `/api/v1/site/menus/${primary.id}`, {
      name: 'Main',
      location: 'primary',
      items,
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(await audits('menu.update')).toBe(1);

    const got = await root.json<{
      items: Array<{ kind: string; refTitle: string | null; refPath: string | null; children: unknown[] }>;
    }>('GET', `/api/v1/site/menus/${primary.id}`);
    expect(got.body.items.map((i) => [i.kind, i.refPath])).toEqual([
      ['home', null],
      ['post', about.path],
      ['term', '/category/guides'],
      ['archive', '/recipes'],
    ]);
    expect(got.body.items[1]!.children).toHaveLength(1);

    const body = (await page('/')).body;
    const nav = /<nav class="nav"[^>]*>([\s\S]*?)<\/nav>/.exec(body)?.[1] ?? '';
    expect(nav).toContain(`href="${about.path}"`);
    expect(nav).toContain('>About Us<');
    expect(nav).toContain('href="https://docs.example.com" target="_blank"');
    expect(nav).toContain('href="/category/guides"');
    expect(nav).toContain('href="/recipes">Recipes<');

    // Renaming a post that is in a menu updates the menu on every page.
    await root.json('PUT', `/api/v1/site/posts/${about.id}`, {
      type: 'page',
      title: 'About the Team',
      status: 'published',
      content: doc('x'),
    });
    expect((await page('/')).body).toContain('>About the Team<');
  });

  it('menus: validation and location hand-over', async () => {
    const make = (b: Record<string, unknown>) =>
      root.json<{ menu: { id: number }; issues?: unknown }>('POST', '/api/v1/site/menus', b);
    expect((await make({ name: 'X', items: [{ kind: 'post', objectId: 999_999 }] })).status).toBe(400);
    expect(
      (await make({ name: 'X', items: [{ kind: 'custom', label: 'x', url: 'javascript:alert(1)' }] })).status,
    ).toBe(400);
    expect((await make({ name: 'X', items: [{ kind: 'archive', url: 'page' }] })).status).toBe(400);
    expect((await make({ name: 'X', location: 'sidebar' })).status).toBe(400);
    const deep = {
      kind: 'home',
      children: [{ kind: 'home', children: [{ kind: 'home', children: [{ kind: 'home' }] }] }],
    };
    expect((await make({ name: 'X', items: [deep] })).status).toBe(400);

    const before = await root.json<Appearance>('GET', '/api/v1/site/appearance');
    const oldPrimary = before.body.menus.find((m) => m.location === 'primary')!;
    const created = await make({
      name: 'Short',
      location: 'primary',
      items: [{ kind: 'custom', label: 'Only link', url: '/only' }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const after = await root.json<Appearance>('GET', '/api/v1/site/appearance');
    expect(after.body.menus.find((m) => m.id === oldPrimary.id)!.location).toBeNull();
    expect(after.body.menus.find((m) => m.id === created.body.menu.id)!.location).toBe('primary');
    expect((await page('/')).body).toContain('>Only link<');

    expect((await root.json('DELETE', `/api/v1/site/menus/${created.body.menu.id}`)).status).toBe(200);
    expect((await page('/')).body).not.toContain('>Only link<');

    // Another site cannot see or change this site's menus.
    root.site = otherId;
    expect((await root.json('GET', `/api/v1/site/menus/${oldPrimary.id}`)).status).toBe(404);
    expect((await root.json('PUT', `/api/v1/site/menus/${oldPrimary.id}`, { name: 'Hijack' })).status).toBe(
      404,
    );
    root.site = siteId;
  });

  it('preview renders a draft theme without saving, storing or bumping anything', async () => {
    const before = await gen();
    const draftPalette = [
      '#abcdef',
      '#1d4ed8',
      '#111827',
      '#374151',
      '#6b7280',
      '#e5e7eb',
      '#f3f4f6',
      '#ffffff',
      '#ffffff',
    ];
    await env.STORE.delete(htmlKey(siteId, '/preview-me'));
    const p = await publish('post', 'Preview Me');
    await env.STORE.delete(htmlKey(siteId, p.path));
    const r = await root.json<{ kind: string; status: number; html: string }>(
      'POST',
      '/api/v1/site/appearance/preview',
      {
        path: p.path,
        customizer: { colors: { palette: draftPalette } },
        parts: [
          {
            kind: 'hook',
            name: 'Draft hook',
            hook: 'after_title',
            data: { doc: doc('Draft only') },
          },
        ],
      },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.kind).toBe('page');
    expect(r.body.html).toContain('--p1:#abcdef');
    expect(r.body.html).toContain('Draft only');
    expect(r.body.html).not.toContain('class="site-header'); // draft has no header part
    expect(await env.STORE.head(htmlKey(siteId, p.path))).toBeNull();
    expect(await gen()).toBe(before); // a post outside any menu moves cv/listing scopes, not the generation

    const live = (await page(p.path)).body;
    expect(live).not.toContain('Draft only');
    expect(live).not.toContain('--p1:#abcdef');
  });

  it('applying a preset replaces parts and customizer but keeps menus', async () => {
    const menusBefore = (await root.json<Appearance>('GET', '/api/v1/site/appearance')).body.menus;
    const r = await root.json('POST', '/api/v1/site/appearance/presets/business/apply');
    expect(r.status).toBe(200);
    expect((await root.json('POST', '/api/v1/site/appearance/presets/nope/apply')).status).toBe(404);
    const after = (await root.json<Appearance>('GET', '/api/v1/site/appearance')).body;
    expect(after.parts.some((p) => p.name === 'Promo')).toBe(false);
    // Existing menus are kept; only the now-empty "primary" location gets the preset's menu.
    expect(menusBefore.some((m) => m.location === 'primary')).toBe(false);
    for (const m of menusBefore) expect(after.menus.find((x) => x.id === m.id)).toEqual(m);
    expect(after.menus.filter((m) => !menusBefore.some((b) => b.id === m.id)).map((m) => m.location)).toEqual(
      ['primary'],
    );
    expect(after.customizer.colors.palette[0]).not.toBe('#c0ffee');
    expect((await page('/')).body).toContain('Get in touch');
    expect(await audits('theme.preset')).toBe(1);
  });
});
