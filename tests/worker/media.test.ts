import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { count } from './helpers';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let admin: Client;
let editor: Client;
let author: Client;
let author2: Client;
let contributor: Client;
let outsider: Client;
let siteId: number;
let otherSite: number;

const pad = (head: number[], n = 64) => new Uint8Array([...head, ...new Array(n).fill(0)]);
const s = (t: string) => [...t].map((ch) => ch.charCodeAt(0));
const JPEG = pad([0xff, 0xd8, 0xff, 0xe0]);
const WEBP = pad([...s('RIFF'), 0, 0, 0, 0, ...s('WEBP')]);
const AVIF = pad([0, 0, 0, 0x1c, ...s('ftypavif')]);
const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);

function form(meta: Record<string, unknown>, parts: Record<string, Uint8Array>) {
  const f = new FormData();
  f.set('meta', JSON.stringify(meta));
  for (const [k, v] of Object.entries(parts)) f.set(k, new Blob([v]), k);
  return f;
}
interface Media {
  id: number;
  storageKey: string;
  url: string;
  mime: string;
  alt: string | null;
  variants: Array<{ w: number; fmt: string; key: string; url: string }>;
}
const upload = (c: Client, meta: Record<string, unknown>, parts: Record<string, Uint8Array>) =>
  c.upload<{ media: Media; error?: string }>('/api/v1/site/media', form(meta, parts));

beforeAll(async () => {
  const root = (await signUp({ email: 'root-media@example.com', isSuperadmin: true })).client;
  const mk = async (handle: string) =>
    (await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', { name: handle, handle }))
      .body.site.id;
  siteId = await mk('media-site');
  otherSite = await mk('media-other');
  admin = (await signUp({ email: 'media-admin@example.com', siteId, role: 'admin' })).client;
  editor = (await signUp({ email: 'media-editor@example.com', siteId, role: 'editor' })).client;
  author = (await signUp({ email: 'media-author@example.com', siteId, role: 'author' })).client;
  author2 = (await signUp({ email: 'media-author2@example.com', siteId, role: 'author' })).client;
  contributor = (await signUp({ email: 'media-contrib@example.com', siteId, role: 'contributor' })).client;
  outsider = (await signUp({ email: 'media-outsider@example.com', siteId: otherSite, role: 'admin' })).client;
  for (const c of [admin, editor, author, author2, contributor]) c.site = siteId;
  outsider.site = otherSite;
});

describe('upload', () => {
  it('stores the original and browser-made variants under the site prefix', async () => {
    const res = await upload(
      author,
      {
        filename: 'Sunset Over Bay.JPG',
        alt: 'A sunset',
        width: 2400,
        height: 1600,
        lqip: '#aa5500',
        variants: [
          { part: 'v0', w: 640, fmt: 'avif' },
          { part: 'v1', w: 640, fmt: 'webp' },
        ],
      },
      { original: JPEG, v0: AVIF, v1: WEBP },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const m = res.body.media;
    expect(m.mime).toBe('image/jpeg');
    expect(m.storageKey).toMatch(
      new RegExp(`^s/${siteId}/\\d{4}/\\d{2}/[a-f0-9]{16}/sunset-over-bay\\.jpg$`),
    );
    expect(m.variants.map((v) => v.key.split('/').pop())).toEqual([
      'sunset-over-bay-640.avif',
      'sunset-over-bay-640.webp',
    ]);
    expect(m.url).toBe(`https://${env.MEDIA_HOST}/${m.storageKey}`);
    const obj = await env.MEDIA.head(m.variants[0]!.key);
    expect(obj?.httpMetadata?.contentType).toBe('image/avif');
    expect(obj?.httpMetadata?.cacheControl).toContain('immutable');
  });

  it('sniffs bytes: rejects SVG, mislabeled variants and unknown types', async () => {
    expect((await upload(author, { filename: 'x.svg' }, { original: SVG })).status).toBe(415);
    expect((await upload(author, { filename: 'x.png' }, { original: pad(s('hello world')) })).status).toBe(
      415,
    );
    const lie = await upload(
      author,
      { filename: 'x.jpg', variants: [{ part: 'v0', w: 320, fmt: 'avif' }] },
      { original: JPEG, v0: WEBP },
    );
    expect(lie.status).toBe(415);
    expect(
      (
        await upload(
          author,
          { filename: 'x.jpg', variants: [{ part: 'v0', w: 320, fmt: 'avif' }] },
          { original: JPEG },
        )
      ).status,
    ).toBe(400);
  });

  it('requires media.upload and a Content-Length', async () => {
    expect((await upload(contributor, { filename: 'x.jpg' }, { original: JPEG })).status).toBe(403);
    const res = await author.req('POST', '/api/v1/site/media', undefined, {
      'content-type': 'multipart/form-data; boundary=x',
    });
    expect([400, 411]).toContain(res.status);
  });
});

describe('library', () => {
  it('lists, reads and edits with ownership rules; other sites see nothing', async () => {
    const mine = (await upload(author, { filename: 'owned.jpg' }, { original: JPEG })).body.media;
    const list = await author.json<{ media: Media[] }>('GET', '/api/v1/site/media?kind=image&q=owned');
    expect(list.body.media.map((x) => x.id)).toContain(mine.id);
    expect((await outsider.json('GET', `/api/v1/site/media/${mine.id}`)).status).toBe(404);
    expect((await outsider.json('PATCH', `/api/v1/site/media/${mine.id}`, { alt: 'x' })).status).toBe(404);
    expect((await outsider.json('DELETE', `/api/v1/site/media/${mine.id}`)).status).toBe(404);
    expect((await author2.json('PATCH', `/api/v1/site/media/${mine.id}`, { alt: 'nope' })).status).toBe(403);
    const ok = await author.json<{ media: Media }>('PATCH', `/api/v1/site/media/${mine.id}`, {
      alt: 'Owned file',
    });
    expect(ok.body.media.alt).toBe('Owned file');
    expect((await editor.json('PATCH', `/api/v1/site/media/${mine.id}`, { alt: 'Edited' })).status).toBe(200);
  });

  it('delete clears featured images, re-renders published pages, and removes R2 objects', async () => {
    const m = (
      await upload(
        author,
        { filename: 'feat.jpg', variants: [{ part: 'v0', w: 320, fmt: 'webp' }] },
        { original: JPEG, v0: WEBP },
      )
    ).body.media;
    const post = await author.json<{ post: { id: number } }>('POST', '/api/v1/site/posts', {
      title: 'With image',
      status: 'published',
      featuredMediaId: m.id,
      content: { type: 'doc', content: [] },
    });
    expect(post.status, JSON.stringify(post.body)).toBe(201);
    const gen0 = await count('SELECT render_generation n FROM sites WHERE id = ?', siteId);
    expect((await author.json('DELETE', `/api/v1/site/media/${m.id}`)).status).toBe(200);
    expect(await count('SELECT render_generation n FROM sites WHERE id = ?', siteId)).toBe(gen0 + 1);
    expect(
      await count(
        'SELECT COUNT(*) n FROM posts WHERE id = ? AND featured_media_id IS NOT NULL',
        post.body.post.id,
      ),
    ).toBe(0);
    expect(await env.MEDIA.head(m.storageKey)).toBeNull();
    expect(await env.MEDIA.head(m.variants[0]!.key)).toBeNull();
  });
});
