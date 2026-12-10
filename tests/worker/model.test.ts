import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { count } from './helpers';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let admin: Client;
let author: Client;
let siteId: number;
let otherSite: number;
const gen = () => count('SELECT render_generation n FROM sites WHERE id = ?', siteId);

beforeAll(async () => {
  const root = (await signUp({ email: 'root-model@example.com', isSuperadmin: true })).client;
  siteId = (
    await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: 'Model',
      handle: 'model',
    })
  ).body.site.id;
  otherSite = (
    await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: 'Other',
      handle: 'other-model',
    })
  ).body.site.id;
  admin = (await signUp({ email: 'model-admin@example.com', siteId, role: 'admin' })).client;
  author = (await signUp({ email: 'model-author@example.com', siteId, role: 'author' })).client;
  admin.site = siteId;
  author.site = siteId;
});

describe('post types', () => {
  it('lists the built-ins and creates a custom type', async () => {
    const list = await author.json<{ types: Array<{ name: string }> }>('GET', '/api/v1/site/types');
    expect(list.body.types.map((t) => t.name)).toEqual(['page', 'post']);
    const g0 = await gen();
    const res = await admin.json('PUT', '/api/v1/site/types/product', {
      name: 'product',
      labelSingular: 'Product',
      labelPlural: 'Products',
      rewriteBase: 'shop',
      supports: ['title', 'editor', 'custom-fields'],
    });
    expect(res.status).toBe(201);
    expect(await gen()).toBe(g0 + 1);
  });

  it('enforces capabilities, reserved names, reserved and duplicate bases', async () => {
    const body = { name: 'thing', labelSingular: 'T', labelPlural: 'Ts', rewriteBase: 'things' };
    expect((await author.json('PUT', '/api/v1/site/types/thing', body)).status).toBe(403);
    expect((await admin.json('PUT', '/api/v1/site/types/search', { ...body, name: 'search' })).status).toBe(
      400,
    );
    expect(
      (await admin.json('PUT', '/api/v1/site/types/thing', { ...body, rewriteBase: 'admin' })).status,
    ).toBe(400);
    expect(
      (await admin.json('PUT', '/api/v1/site/types/thing', { ...body, rewriteBase: 'shop' })).status,
    ).toBe(409);
    expect(
      (
        await admin.json('PUT', '/api/v1/site/types/post', {
          name: 'post',
          labelSingular: 'P',
          labelPlural: 'Ps',
          rewriteBase: 'blog',
        })
      ).status,
    ).toBe(400);
    expect((await admin.json('DELETE', '/api/v1/site/types/page')).status).toBe(400);
  });

  it('changing a base moves post paths and leaves a prefix redirect', async () => {
    await env.DB.prepare(
      "INSERT INTO posts (site_id, type, status, slug, path, title, author_id, created_at, updated_at) VALUES (?, 'product', 'published', 'mug', '/shop/mug', 'Mug', 1, 1, 1)",
    )
      .bind(siteId)
      .run();
    const res = await admin.json('PUT', '/api/v1/site/types/product', {
      name: 'product',
      labelSingular: 'Product',
      labelPlural: 'Products',
      rewriteBase: 'store',
    });
    expect(res.status).toBe(200);
    expect(
      await count("SELECT COUNT(*) n FROM posts WHERE site_id = ? AND path = '/store/mug'", siteId),
    ).toBe(1);
    expect(
      await count(
        "SELECT COUNT(*) n FROM redirects WHERE site_id = ? AND source = '/shop' AND target = '/store' AND match = 'prefix'",
        siteId,
      ),
    ).toBe(1);
    expect((await admin.json('DELETE', '/api/v1/site/types/product')).status).toBe(409);
  });
});

describe('taxonomies + terms', () => {
  let news: number;
  let local: number;

  it('creates hierarchical terms with paths and unique slugs', async () => {
    news = (
      await admin.json<{ term: { id: number; path: string } }>('POST', '/api/v1/site/terms', {
        taxonomy: 'category',
        name: 'News',
      })
    ).body.term.id;
    const l = await admin.json<{ term: { id: number; path: string; slug: string } }>(
      'POST',
      '/api/v1/site/terms',
      { taxonomy: 'category', name: 'Local', parentId: news },
    );
    local = l.body.term.id;
    expect(l.body.term.path).toBe('/category/news/local');
    const dup = await admin.json<{ term: { slug: string } }>('POST', '/api/v1/site/terms', {
      taxonomy: 'category',
      name: 'News!',
    });
    expect(dup.body.term.slug).toBe('news-2');
  });

  it('authors may add tags but not categories', async () => {
    expect(
      (await author.json('POST', '/api/v1/site/terms', { taxonomy: 'post_tag', name: 'Coffee' })).status,
    ).toBe(201);
    expect(
      (await author.json('POST', '/api/v1/site/terms', { taxonomy: 'category', name: 'Nope' })).status,
    ).toBe(403);
    expect((await author.json('PATCH', `/api/v1/site/terms/${news}`, { name: 'x' })).status).toBe(403);
  });

  it('renaming a parent slug moves descendants and redirects', async () => {
    const res = await admin.json<{ term: { path: string } }>('PATCH', `/api/v1/site/terms/${news}`, {
      slug: 'updates',
    });
    expect(res.body.term.path).toBe('/category/updates');
    expect(
      await count("SELECT COUNT(*) n FROM terms WHERE id = ? AND path = '/category/updates/local'", local),
    ).toBe(1);
    expect(
      await count(
        "SELECT COUNT(*) n FROM redirects WHERE source = '/category/news' AND target = '/category/updates'",
      ),
    ).toBe(1);
  });

  it('refuses cycles and foreign parents', async () => {
    expect((await admin.json('PATCH', `/api/v1/site/terms/${news}`, { parentId: local })).status).toBe(400);
    const foreign = await env.DB.prepare(
      "INSERT INTO terms (site_id, taxonomy, name, slug, path, created_at, updated_at) VALUES (?, 'category', 'F', 'f', '/category/f', 1, 1) RETURNING id",
    )
      .bind(otherSite)
      .first<{ id: number }>();
    expect((await admin.json('PATCH', `/api/v1/site/terms/${local}`, { parentId: foreign!.id })).status).toBe(
      400,
    );
    expect((await admin.json('PATCH', `/api/v1/site/terms/${foreign!.id}`, { name: 'pwned' })).status).toBe(
      404,
    );
    expect((await admin.json('DELETE', `/api/v1/site/terms/${foreign!.id}`)).status).toBe(404);
  });

  it('deleting a term re-parents its children', async () => {
    expect((await admin.json('DELETE', `/api/v1/site/terms/${news}`)).status).toBe(200);
    const row = await env.DB.prepare('SELECT parent_id, path FROM terms WHERE id = ?')
      .bind(local)
      .first<{ parent_id: number | null; path: string }>();
    expect(row).toEqual({ parent_id: null, path: '/category/local' });
  });

  it('custom taxonomies attach to existing types and can be renamed', async () => {
    expect(
      (
        await admin.json('PUT', '/api/v1/site/taxonomies/genre', {
          name: 'genre',
          labelSingular: 'Genre',
          labelPlural: 'Genres',
          rewriteBase: 'genre',
          objectTypes: ['nope'],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await admin.json('PUT', '/api/v1/site/taxonomies/genre', {
          name: 'genre',
          labelSingular: 'Genre',
          labelPlural: 'Genres',
          rewriteBase: 'store',
          objectTypes: ['post'],
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await admin.json('PUT', '/api/v1/site/taxonomies/genre', {
          name: 'genre',
          labelSingular: 'Genre',
          labelPlural: 'Genres',
          rewriteBase: 'genre',
          objectTypes: ['post'],
        })
      ).status,
    ).toBe(201);
    await admin.json('POST', '/api/v1/site/terms', { taxonomy: 'genre', name: 'Jazz' });
    await admin.json('PUT', '/api/v1/site/taxonomies/genre', {
      name: 'genre',
      labelSingular: 'Genre',
      labelPlural: 'Genres',
      rewriteBase: 'styles',
      objectTypes: ['post'],
    });
    const t = await admin.json<{ terms: Array<{ path: string }> }>(
      'GET',
      '/api/v1/site/terms?taxonomy=genre',
    );
    expect(t.body.terms.map((x) => x.path)).toEqual(['/styles/jazz']);
    expect((await admin.json('DELETE', '/api/v1/site/taxonomies/genre')).status).toBe(409);
    expect((await admin.json('DELETE', '/api/v1/site/taxonomies/category')).status).toBe(400);
  });
});

describe('field groups', () => {
  it('validates definitions and target types', async () => {
    const group = {
      title: 'Specs',
      location: { postTypes: ['post'] },
      fields: [{ name: 'price', label: 'Price', type: 'number' }],
    };
    expect((await author.json('POST', '/api/v1/site/field-groups', group)).status).toBe(403);
    expect(
      (
        await admin.json('POST', '/api/v1/site/field-groups', {
          ...group,
          location: { postTypes: ['ghost'] },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await admin.json('POST', '/api/v1/site/field-groups', {
          ...group,
          fields: [{ name: 'x', label: 'X', type: 'nope' }],
        })
      ).status,
    ).toBe(400);
    const res = await admin.json<{ id: number }>('POST', '/api/v1/site/field-groups', group);
    expect(res.status).toBe(201);
    const list = await author.json<{ groups: Array<{ id: number; fields: Array<{ name: string }> }> }>(
      'GET',
      '/api/v1/site/field-groups',
    );
    expect(list.body.groups.map((g) => g.fields[0]?.name)).toEqual(['price']);
    const other = (await signUp({ email: 'other-admin@example.com', siteId: otherSite, role: 'admin' }))
      .client;
    other.site = otherSite;
    expect((await other.json('PUT', `/api/v1/site/field-groups/${res.body.id}`, group)).status).toBe(404);
    expect((await other.json('DELETE', `/api/v1/site/field-groups/${res.body.id}`)).status).toBe(404);
    expect((await other.json<{ groups: unknown[] }>('GET', '/api/v1/site/field-groups')).body.groups).toEqual(
      [],
    );
  });
});
