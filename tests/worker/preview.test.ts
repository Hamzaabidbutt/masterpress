import { beforeAll, describe, expect, it } from 'vitest';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
let editor: Client;
let author: Client;
let otherAuthor: Client;
let siteId: number;
let otherSite: number;

const doc = (...paras: string[]) => ({
  type: 'doc',
  content: paras.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })),
});

interface Preview {
  kind: string;
  status: number;
  html: string;
  postStatus: string;
  error?: string;
}
const preview = (c: Client, id: number, body: Record<string, unknown> = {}) =>
  c.json<Preview>('POST', `/api/v1/site/posts/${id}/preview`, body);
const create = async (c: Client, body: Record<string, unknown>) =>
  (await c.json<{ post: { id: number } }>('POST', '/api/v1/site/posts', body)).body.post.id;

beforeAll(async () => {
  root = (await signUp({ email: 'root-preview@example.com', isSuperadmin: true })).client;
  const mk = async (name: string, handle: string) =>
    (await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', { name, handle })).body.site
      .id;
  siteId = await mk('Preview Site', 'previewsite');
  otherSite = await mk('Other Site', 'previewother');
  editor = (await signUp({ email: 'pv-editor@example.com', siteId, role: 'editor' })).client;
  author = (await signUp({ email: 'pv-author@example.com', siteId, role: 'author' })).client;
  otherAuthor = (await signUp({ email: 'pv-author2@example.com', siteId, role: 'author' })).client;
  for (const c of [root, editor, author, otherAuthor]) c.site = siteId;
});

describe('post preview', () => {
  it('renders a draft in the theme, which the public URL cannot show', async () => {
    const id = await create(author, {
      title: 'Secret Draft Title',
      content: doc('Only visible in preview.'),
    });
    const r = await preview(author, id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ kind: 'page', status: 200, postStatus: 'draft' });
    expect(r.body.html).toContain('Secret Draft Title');
    expect(r.body.html).toContain('Only visible in preview.');
    expect(r.body.html).not.toContain('1970'); // a draft has no date yet: shown as if published now
    expect(r.body.html).toMatch(/<header|<nav|<main/); // the real theme chrome around it
  });

  it('works for pages, and for pending, scheduled, private and published posts', async () => {
    const page = await create(editor, { type: 'page', title: 'About Preview', content: doc('About body.') });
    expect((await preview(editor, page)).body.html).toContain('About body.');
    const soon = Math.floor(Date.now() / 1000) + 3600;
    for (const [status, extra] of [
      ['pending', {}],
      ['scheduled', { scheduledFor: soon }],
      ['private', {}],
      ['published', {}],
    ] as const) {
      const id = await create(editor, {
        title: `Status ${status}`,
        status,
        content: doc(`body ${status}`),
        ...extra,
      });
      const r = await preview(editor, id);
      expect(r.status, `${status}: ${JSON.stringify(r.body)}`).toBe(200);
      expect(r.body.postStatus).toBe(status);
      expect(r.body.html).toContain(`body ${status}`);
    }
  });

  it('shows unsaved edits without saving them', async () => {
    const id = await create(author, { title: 'Saved title', content: doc('Saved body.') });
    const r = await preview(author, id, {
      title: 'Unsaved new title',
      content: doc('Unsaved body with <script>alert(1)</script> text.'),
    });
    expect(r.body.html).toContain('Unsaved new title');
    expect(r.body.html).toContain('Unsaved body');
    expect(r.body.html).not.toContain('<script>alert(1)</script>');
    const stored = await author.json<{ post: { title: string } }>('GET', `/api/v1/site/posts/${id}`);
    expect(stored.body.post.title).toBe('Saved title');
    expect((await preview(author, id)).body.html).toContain('Saved body.');
  });

  it('does not write to D1 or bump any version', async () => {
    const { env } = await import('cloudflare:workers');
    const id = await create(author, { title: 'No side effects', content: doc('x') });
    const before = await env.DB.prepare('SELECT content_version cv, updated_at u FROM sites WHERE id = ?')
      .bind(siteId)
      .first();
    const revs = await env.DB.prepare('SELECT COUNT(*) n FROM post_revisions WHERE post_id = ?')
      .bind(id)
      .first();
    await preview(author, id, { title: 'changed', content: doc('changed') });
    expect(
      await env.DB.prepare('SELECT content_version cv, updated_at u FROM sites WHERE id = ?')
        .bind(siteId)
        .first(),
    ).toEqual(before);
    expect(
      await env.DB.prepare('SELECT COUNT(*) n FROM post_revisions WHERE post_id = ?').bind(id).first(),
    ).toEqual(revs);
  });

  it('rejects invalid content', async () => {
    const id = await create(author, { title: 'Bad edit', content: doc('x') });
    const r = await preview(author, id, { content: { type: 'doc', content: [{ type: 'nonsense' }] } });
    expect(r.status).toBe(422);
  });

  it("hides other people's posts from authors, but not from editors", async () => {
    const id = await create(author, { title: 'Private to its author', content: doc('mine') });
    expect((await preview(otherAuthor, id)).status).toBe(404);
    expect((await preview(editor, id)).status).toBe(200);
  });

  it('is scoped to the site in the X-MP-Site header', async () => {
    const id = await create(author, { title: 'Scoped', content: doc('s') });
    const c = root;
    c.site = otherSite;
    expect((await preview(c, id)).status).toBe(404);
    c.site = siteId;
  });

  it('is unavailable without sign-in and for trashed or unknown posts', async () => {
    const id = await create(author, { title: 'Trash me', content: doc('t') });
    const trashed = await editor.json('POST', `/api/v1/site/posts/${id}/trash`);
    expect(trashed.status, JSON.stringify(trashed.body)).toBe(200);
    expect((await preview(author, id)).status).toBe(404);
    expect((await preview(author, 99_999_999)).status).toBe(404);
    const anon = (await import('./users')).newClient();
    anon.site = siteId;
    expect((await preview(anon, id)).status).toBe(401);
  });
});
