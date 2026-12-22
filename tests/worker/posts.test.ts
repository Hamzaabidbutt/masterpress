import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { postsDal } from '../../worker/src/db/dal/posts';
import { count } from './helpers';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
let admin: Client;
let editor: Client;
let author: Client;
let contributor: Client;
let authorId: number;
let siteId: number;
let otherSite: number;

const doc = (...paras: string[]) => ({
  type: 'doc',
  content: paras.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })),
});
const linkDoc = (href: string) => ({
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [{ type: 'text', text: 'see', marks: [{ type: 'link', attrs: { href } }] }],
    },
  ],
});
const versions = () =>
  env.DB.prepare('SELECT content_version cv, listing_versions lv, config_version cfg FROM sites WHERE id = ?')
    .bind(siteId)
    .first<{ cv: number; lv: string; cfg: number }>()
    .then((r) => ({ cv: r!.cv, cfg: r!.cfg, lv: JSON.parse(r!.lv) as Record<string, number> }));
const now = () => Math.floor(Date.now() / 1000);

interface Saved {
  post: { id: number; slug: string; path: string | null; status: string; updatedAt: number };
  warnings: string[];
}
const create = (c: Client, body: Record<string, unknown>) =>
  c.json<Saved & { error?: string; fields?: Record<string, string> }>('POST', '/api/v1/site/posts', body);
const update = (c: Client, id: number, body: Record<string, unknown>) =>
  c.json<Saved & { error?: string }>('PUT', `/api/v1/site/posts/${id}`, body);
const get = (c: Client, id: number) =>
  c.json<{
    post: { status: string; updatedAt: number; title: string; content: unknown; path: string | null };
    termIds: number[];
    meta: Record<string, string>;
    seo: Record<string, unknown> | null;
    autosave: { title: string } | null;
  }>('GET', `/api/v1/site/posts/${id}`);

let uncategorized: number;

beforeAll(async () => {
  root = (await signUp({ email: 'root-posts@example.com', isSuperadmin: true })).client;
  siteId = (
    await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: 'Posts',
      handle: 'posts',
    })
  ).body.site.id;
  otherSite = (
    await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: 'Elsewhere',
      handle: 'elsewhere',
    })
  ).body.site.id;
  admin = (await signUp({ email: 'posts-admin@example.com', siteId, role: 'admin' })).client;
  editor = (await signUp({ email: 'posts-editor@example.com', siteId, role: 'editor' })).client;
  const a = await signUp({ email: 'posts-author@example.com', siteId, role: 'author' });
  author = a.client;
  authorId = a.userId;
  contributor = (await signUp({ email: 'posts-contrib@example.com', siteId, role: 'contributor' })).client;
  for (const c of [admin, editor, author, contributor]) c.site = siteId;
  root.site = siteId;
  uncategorized = (await env.DB.prepare(
    "SELECT id FROM terms WHERE site_id = ? AND taxonomy = 'category' AND slug = 'uncategorized'",
  )
    .bind(siteId)
    .first<{ id: number }>())!.id;
});

describe('save and publish', () => {
  it('creates a draft without touching public versions', async () => {
    const v0 = await versions();
    const res = await create(author, { title: 'Hello World', content: doc('Hi there.') });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.post).toMatchObject({ slug: 'hello-world', status: 'draft', path: null });
    expect((await versions()).cv).toBe(v0.cv);
    expect(
      await count(
        'SELECT COUNT(*) n FROM post_revisions WHERE site_id = ? AND post_id = ?',
        siteId,
        res.body.post.id,
      ),
    ).toBe(1);
    // Drafts get the default category but don't count towards it.
    const g = await get(author, res.body.post.id);
    expect(g.body.termIds).toEqual([uncategorized]);
  });

  it('publishes in one batch: path, terms, FTS, links, versions', async () => {
    const tag = (
      await author.json<{ term: { id: number } }>('POST', '/api/v1/site/terms', {
        taxonomy: 'post_tag',
        name: 'Edge',
      })
    ).body.term.id;
    const v0 = await versions();
    const res = await create(author, {
      title: 'Zebra crossing',
      status: 'published',
      content: linkDoc('https://example.org/zebra'),
      termIds: [tag],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.post.id;
    expect(res.body.post.path).toBe('/zebra-crossing');
    const v1 = await versions();
    expect(v1.cv).toBe(v0.cv + 1);
    for (const s of ['_all', 'type:post', `term:${tag}`, `term:${uncategorized}`])
      expect(v1.lv[s] ?? 0, s).toBe((v0.lv[s] ?? 0) + 1);
    expect(await count('SELECT post_count n FROM terms WHERE id = ?', tag)).toBe(1);
    expect(
      await count(
        'SELECT COUNT(*) n FROM posts_fts WHERE posts_fts MATCH ? AND rowid = ?',
        `scope:s${siteId} AND title:zebra`,
        id,
      ),
    ).toBe(1);
    // Search is site-scoped: the same query for another site finds nothing.
    expect(
      await count(
        'SELECT COUNT(*) n FROM posts_fts WHERE posts_fts MATCH ?',
        `scope:s${otherSite} AND zebra`,
      ),
    ).toBe(0);
    expect(await count('SELECT COUNT(*) n FROM links WHERE site_id = ? AND post_id = ?', siteId, id)).toBe(1);
    expect(
      await count(
        'SELECT COUNT(*) n FROM indexnow_queue WHERE site_id = ? AND url = ?',
        siteId,
        '/zebra-crossing',
      ),
    ).toBe(1);
  });

  it('auto-suffixes duplicate slugs and reports it', async () => {
    const res = await create(author, { title: 'Hello World', slug: 'hello-world', content: doc('again') });
    expect(res.body.post.slug).toBe('hello-world-2');
    expect(res.body.warnings).toContain('slug_changed');
  });

  it('leaves a redirect when a published slug changes', async () => {
    const res = await create(author, { title: 'Old name', status: 'published', content: doc('x') });
    const id = res.body.post.id;
    const v0 = await versions();
    const up = await update(author, id, {
      title: 'Old name',
      slug: 'new-name',
      status: 'published',
      content: doc('x'),
      baseUpdatedAt: res.body.post.updatedAt,
    });
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    expect(up.body.post.path).toBe('/new-name');
    expect(
      await count(
        "SELECT COUNT(*) n FROM redirects WHERE site_id = ? AND source = '/old-name' AND target = '/new-name'",
        siteId,
      ),
    ).toBe(1);
    expect((await versions()).cfg).toBe(v0.cfg + 1);
  });

  it('rejects stale writes (optimistic concurrency)', async () => {
    const res = await create(author, { title: 'Race', content: doc('a') });
    const id = res.body.post.id;
    const first = await update(author, id, {
      title: 'Race 1',
      content: doc('b'),
      baseUpdatedAt: res.body.post.updatedAt,
    });
    expect(first.status).toBe(200);
    expect(first.body.post.updatedAt).toBeGreaterThan(res.body.post.updatedAt);
    const second = await update(author, id, {
      title: 'Race 2',
      content: doc('c'),
      baseUpdatedAt: res.body.post.updatedAt,
    });
    expect(second.status).toBe(409);
    expect((await get(author, id)).body.post.title).toBe('Race 1');
  });

  it('the in-batch guard aborts every statement when the row moved', async () => {
    const res = await create(author, { title: 'Guarded', content: doc('a') });
    const p = postsDal(env.DB, siteId);
    const id = res.body.post.id;
    await expect(
      env.DB.batch([
        p.guard(id, res.body.post.updatedAt - 1),
        env.DB.prepare("UPDATE posts SET title = 'hijacked' WHERE id = ?").bind(id),
      ]),
    ).rejects.toThrow(/CHECK constraint failed/);
    expect((await get(author, id)).body.post.title).toBe('Guarded');
  });

  it('validates content and strips raw HTML for non-admins', async () => {
    const bad = await create(author, {
      title: 'Bad',
      content: { type: 'doc', content: [{ type: 'script' }] },
    });
    expect(bad.status).toBe(422);
    const raw = await create(author, {
      title: 'Raw',
      content: { type: 'doc', content: [{ type: 'html', attrs: { html: '<b>x</b>' } }] },
    });
    expect(raw.status).toBe(201);
    expect(raw.body.warnings).toContain('raw_html_removed');
    const ok = await create(admin, {
      title: 'Raw admin',
      content: { type: 'doc', content: [{ type: 'html', attrs: { html: '<b>x</b>' } }] },
    });
    expect(ok.body.warnings).not.toContain('raw_html_removed');
  });

  it('keeps unfinished blocks in a draft and refuses to publish them', async () => {
    const content = {
      type: 'doc',
      content: [{ type: 'button', attrs: { label: 'Read on', href: '', variant: 'primary' } }],
    };
    const draft = await create(author, { title: 'Half done', content });
    expect(draft.status).toBe(201);
    expect(draft.body.warnings).toEqual([]);
    for (const status of ['published', 'scheduled']) {
      const r = await create(author, {
        title: `Half done ${status}`,
        status,
        content,
        ...(status === 'scheduled' ? { scheduledFor: Math.floor(Date.now() / 1000) + 3600 } : {}),
      });
      expect(r.status, status).toBe(422);
      expect(JSON.stringify(r.body)).toContain('The button “Read on” has no link');
    }
  });

  it('schedules into the future only, reserving the URL without a public bump', async () => {
    const v0 = await versions();
    const later = now() + 3600;
    const res = await create(author, {
      title: 'Coming soon',
      status: 'scheduled',
      scheduledFor: later,
      content: doc('soon'),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.post).toMatchObject({ status: 'scheduled', path: '/coming-soon' });
    expect((await versions()).cv).toBe(v0.cv);
    const past = await create(author, {
      title: 'Too late',
      status: 'scheduled',
      scheduledFor: now() - 10,
      content: doc('x'),
    });
    expect(past.status).toBe(400);
  });

  it('refuses reserved and archive URLs', async () => {
    expect(
      (await create(admin, { type: 'page', title: 'Admin', status: 'published', content: doc('x') })).status,
    ).toBe(400);
    expect(
      (await create(admin, { type: 'page', title: 'Category', status: 'published', content: doc('x') }))
        .status,
    ).toBe(409);
  });
});

describe('roles', () => {
  it('contributors can draft and submit, not publish', async () => {
    const d = await create(contributor, { title: 'Contrib draft', status: 'pending', content: doc('x') });
    expect(d.status).toBe(201);
    const p = await create(contributor, { title: 'Contrib pub', status: 'published', content: doc('x') });
    expect(p.status).toBe(403);
    const up = await update(contributor, d.body.post.id, {
      title: 'x',
      status: 'published',
      content: doc('x'),
    });
    expect(up.status).toBe(403);
  });

  it("authors can't see or edit others' posts; editors can", async () => {
    const e = await create(editor, { title: 'Editor post', content: doc('x') });
    expect((await get(author, e.body.post.id)).status).toBe(404);
    expect((await update(author, e.body.post.id, { title: 'mine now', content: doc('x') })).status).toBe(404);
    const a = await create(author, { title: 'Author post', content: doc('x') });
    expect((await update(editor, a.body.post.id, { title: 'Edited', content: doc('y') })).status).toBe(200);
    // Authors can't reassign authorship; editors can, to site members only.
    expect(
      (await update(author, a.body.post.id, { title: 'x', content: doc('x'), authorId: 1 })).status,
    ).toBe(403);
    expect(
      (await update(editor, a.body.post.id, { title: 'x', content: doc('x'), authorId: 999999 })).status,
    ).toBe(400);
  });

  it('authors cannot edit pages', async () => {
    expect((await create(author, { type: 'page', title: 'A page', content: doc('x') })).status).toBe(403);
  });

  it('lists only own posts without posts.read, with counts and keyset pages', async () => {
    const mine = await author.json<{ posts: Array<{ authorId: number }>; nextCursor: string | null }>(
      'GET',
      '/api/v1/site/posts?type=post&limit=2',
    );
    expect(mine.status).toBe(200);
    expect(mine.body.posts.length).toBe(2);
    expect(mine.body.posts.every((p) => p.authorId === authorId)).toBe(true);
    const next = await author.json<{ posts: Array<{ id: number }> }>(
      'GET',
      `/api/v1/site/posts?type=post&limit=2&cursor=${mine.body.nextCursor}`,
    );
    expect(next.body.posts.length).toBeGreaterThan(0);
    const all = await editor.json<{ posts: Array<{ authorId: number }> }>(
      'GET',
      '/api/v1/site/posts?limit=100',
    );
    expect(all.body.posts.some((p) => p.authorId !== authorId)).toBe(true);
    const counts = await editor.json<{ counts: Record<string, number> }>('GET', '/api/v1/site/posts/counts');
    expect(counts.body.counts.published).toBeGreaterThan(0);
  });
});

describe('pages and hierarchy', () => {
  it('nests paths, moves children with a prefix redirect, and refuses cycles', async () => {
    const parent = await create(admin, {
      type: 'page',
      title: 'About',
      status: 'published',
      content: doc('x'),
    });
    const child = await create(admin, {
      type: 'page',
      title: 'Team',
      parentId: parent.body.post.id,
      status: 'published',
      content: doc('x'),
    });
    expect(child.body.post.path).toBe('/about/team');
    const moved = await update(admin, parent.body.post.id, {
      type: 'page',
      title: 'About',
      slug: 'company',
      status: 'published',
      content: doc('x'),
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect((await get(admin, child.body.post.id)).body.post.path).toBe('/company/team');
    expect(
      await count(
        "SELECT COUNT(*) n FROM redirects WHERE site_id = ? AND source = '/about' AND match = 'prefix'",
        siteId,
      ),
    ).toBe(1);
    const cycle = await update(admin, parent.body.post.id, {
      type: 'page',
      title: 'About',
      parentId: child.body.post.id,
      content: doc('x'),
    });
    expect(cycle.status).toBe(400);
  });
});

describe('fields, terms, SEO', () => {
  it('validates meta against field groups and requires required fields to publish', async () => {
    const g = await admin.json('POST', '/api/v1/site/field-groups', {
      title: 'Specs',
      location: { postTypes: ['post'] },
      fields: [
        { name: 'price', label: 'Price', type: 'number', required: true },
        { name: 'color', label: 'Color', type: 'color' },
      ],
    });
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    const missing = await create(author, {
      title: 'Spec post',
      status: 'published',
      content: doc('x'),
      meta: { color: '#ff0000' },
    });
    expect(missing.status).toBe(422);
    expect(missing.body.fields).toHaveProperty('price');
    const invalid = await create(author, { title: 'Spec post', content: doc('x'), meta: { price: 'cheap' } });
    expect(invalid.status).toBe(422);
    const ok = await create(author, {
      title: 'Spec post',
      status: 'published',
      content: doc('x'),
      meta: { price: '12.50', color: '#FF0000', 'free-key': 'v' },
      seo: { title: 'Specs!', primaryTermId: uncategorized },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const back = await get(author, ok.body.post.id);
    expect(back.body.meta).toEqual({ price: '12.5', color: '#ff0000', 'free-key': 'v' });
    expect(back.body.seo).toMatchObject({ title: 'Specs!', primaryTermId: uncategorized });
  });

  it("can't attach another site's terms or media", async () => {
    const foreignTerm = (await env.DB.prepare(
      "SELECT id FROM terms WHERE site_id = ? AND taxonomy = 'category' LIMIT 1",
    )
      .bind(otherSite)
      .first<{ id: number }>())!.id;
    expect((await create(author, { title: 'X', content: doc('x'), termIds: [foreignTerm] })).status).toBe(
      400,
    );
    const m = await env.DB.prepare(
      "INSERT INTO media (site_id, storage_key, filename, mime, kind, bytes, created_at, updated_at) VALUES (?, 'k', 'f.jpg', 'image/jpeg', 'image', 1, 1, 1) RETURNING id",
    )
      .bind(otherSite)
      .first<{ id: number }>();
    expect((await create(author, { title: 'X', content: doc('x'), featuredMediaId: m!.id })).status).toBe(
      400,
    );
  });

  it("can't read or write another site's posts", async () => {
    const res = await create(admin, { title: 'Mine', content: doc('x') });
    const outsider = (await signUp({ email: 'posts-outsider@example.com', siteId: otherSite, role: 'admin' }))
      .client;
    outsider.site = otherSite;
    const id = res.body.post.id;
    expect((await get(outsider, id)).status).toBe(404);
    expect((await update(outsider, id, { title: 'pwned', content: doc('x') })).status).toBe(404);
    expect((await outsider.json('POST', `/api/v1/site/posts/${id}/trash`)).status).toBe(404);
    expect((await outsider.json('GET', `/api/v1/site/posts/${id}/revisions`)).status).toBe(404);
    // Not a member of this site at all → the site itself is hidden.
    outsider.site = siteId;
    expect((await get(outsider, id)).status).toBe(404);
  });
});

describe('revisions, autosave, trash', () => {
  it('keeps revisions and restores one', async () => {
    const res = await create(author, { title: 'Draft one', content: doc('first') });
    const id = res.body.post.id;
    await update(author, id, { title: 'Draft two', content: doc('second') });
    const list = await author.json<{ revisions: Array<{ id: number; title: string }> }>(
      'GET',
      `/api/v1/site/posts/${id}/revisions`,
    );
    expect(list.body.revisions.map((r) => r.title)).toEqual(['Draft two', 'Draft one']);
    const restore = await author.json(
      'POST',
      `/api/v1/site/posts/${id}/revisions/${list.body.revisions[1]!.id}/restore`,
    );
    expect(restore.status, JSON.stringify(restore.body)).toBe(200);
    const back = await get(author, id);
    expect(back.body.post.title).toBe('Draft one');
    expect(back.body.post.content).toEqual(doc('first'));
  });

  it('autosaves per user and clears the autosave on save', async () => {
    const res = await create(author, { title: 'Auto', content: doc('a') });
    const id = res.body.post.id;
    const a = await author.json('POST', `/api/v1/site/posts/${id}/autosave`, {
      title: 'Auto (typing)',
      content: doc('a b'),
    });
    expect(a.status).toBe(200);
    await author.json('POST', `/api/v1/site/posts/${id}/autosave`, {
      title: 'Auto (more)',
      content: doc('a b c'),
    });
    expect(
      await count(
        "SELECT COUNT(*) n FROM post_revisions WHERE site_id = ? AND post_id = ? AND kind = 'autosave'",
        siteId,
        id,
      ),
    ).toBe(1);
    expect((await get(author, id)).body.autosave?.title).toBe('Auto (more)');
    await update(author, id, { title: 'Auto saved', content: doc('a b c') });
    expect((await get(author, id)).body.autosave).toBeNull();
  });

  it('trashes (unpublishes), restores as draft, deletes permanently', async () => {
    const res = await create(author, { title: 'Doomed', status: 'published', content: doc('bye') });
    const id = res.body.post.id;
    const v0 = await versions();
    const t = await author.json<{ post: { status: string; path: string | null } }>(
      'POST',
      `/api/v1/site/posts/${id}/trash`,
    );
    expect(t.body.post).toMatchObject({ status: 'trash', path: null });
    expect((await versions()).cv).toBe(v0.cv + 1);
    expect(await count('SELECT COUNT(*) n FROM posts_fts WHERE rowid = ?', id)).toBe(0);
    expect((await update(author, id, { title: 'x', content: doc('x') })).status).toBe(409);
    expect((await author.json('DELETE', `/api/v1/site/posts/${id}`)).status).toBe(200);
    expect(await count('SELECT COUNT(*) n FROM post_revisions WHERE post_id = ?', id)).toBe(0);

    const keep = await create(author, { title: 'Kept', status: 'published', content: doc('x') });
    await author.json('POST', `/api/v1/site/posts/${keep.body.post.id}/trash`);
    const r = await author.json<{ post: { status: string } }>(
      'POST',
      `/api/v1/site/posts/${keep.body.post.id}/restore`,
    );
    expect(r.body.post.status).toBe('draft');
    expect((await author.json('DELETE', `/api/v1/site/posts/${keep.body.post.id}`)).status).toBe(409);
  });
});
