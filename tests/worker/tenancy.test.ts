/**
 * Tenancy: site A's DAL must never read, change, link to or delete site B's rows,
 * even when handed B's ids or when input objects carry a forged siteId.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { count, createSite, dal, NOW, postInput } from './helpers';

let A: number;
let B: number;
const ids = { aPost: 0, bPost: 0, aTerm: 0, bTerm: 0, aMedia: 0, bMedia: 0 };

beforeAll(async () => {
  A = await createSite('a', ['a.test']);
  B = await createSite('b', ['b.test']);
  ids.aPost = (await dal(A).posts.create(postInput('Hello A'))).id;
  ids.bPost = (await dal(B).posts.create(postInput('Hello B'))).id;
  ids.aTerm = (
    await dal(A).terms.create({
      taxonomy: 'category',
      name: 'News',
      slug: 'news',
      path: 'news',
      createdAt: NOW,
      updatedAt: NOW,
    })
  ).id;
  ids.bTerm = (
    await dal(B).terms.create({
      taxonomy: 'category',
      name: 'News',
      slug: 'news',
      path: 'news',
      createdAt: NOW,
      updatedAt: NOW,
    })
  ).id;
  const m = {
    storageKey: 'k',
    filename: 'f.jpg',
    mime: 'image/jpeg',
    kind: 'image' as const,
    bytes: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
  ids.aMedia = (await dal(A).media.create(m)).id;
  ids.bMedia = (await dal(B).media.create({ ...m, storageKey: 'k2' })).id;
});

describe('posts', () => {
  it('reads only own rows', async () => {
    expect(await dal(A).posts.get(ids.aPost)).not.toBeNull();
    expect(await dal(A).posts.get(ids.bPost)).toBeNull();
    expect(await dal(A).posts.byPath('/hello-b/')).toBeNull();
    const list = await dal(A).posts.listPublished({ type: 'post' });
    expect(list.map((p) => p.siteId)).toEqual([A]);
  });

  it('ignores a forged siteId on create', async () => {
    const forged = await dal(A).posts.create({ ...postInput('Forged'), siteId: B } as never);
    expect(forged.siteId).toBe(A);
  });

  it('cannot update another site’s post, nor move a post across sites', async () => {
    expect(await dal(A).posts.update(ids.bPost, { title: 'pwned' })).toBeNull();
    expect((await dal(B).posts.get(ids.bPost))?.title).toBe('Hello B');
    const moved = await dal(A).posts.update(ids.aPost, { title: 'Hello A2', siteId: B } as never);
    expect(moved?.siteId).toBe(A);
  });

  it('cannot destroy another site’s post or its dependents', async () => {
    await dal(B).meta.set(ids.bPost, 'k', 'v');
    expect(await dal(A).posts.destroy(ids.bPost)).toBe(false);
    expect(await dal(B).posts.get(ids.bPost)).not.toBeNull();
    expect(await count('SELECT COUNT(*) n FROM post_meta WHERE site_id = ?', B)).toBe(1);
  });
});

describe('relations use INSERT … SELECT … JOIN', () => {
  it('post_terms skips foreign terms and foreign posts', async () => {
    const linked = await dal(A).postTerms.set(ids.aPost, [ids.aTerm, ids.bTerm, 999999]);
    expect(linked).toEqual([ids.aTerm]);
    expect(await dal(A).postTerms.set(ids.bPost, [ids.aTerm])).toEqual([]);
    expect(await count('SELECT COUNT(*) n FROM post_terms WHERE post_id = ?', ids.bPost)).toBe(0);
    const pub = await dal(A).postTerms.publicPostIds(ids.aTerm);
    expect(pub.map((r) => r.postId)).toEqual([ids.aPost]);
  });

  it('post_meta on a foreign post is a no-op', async () => {
    await dal(A).meta.set(ids.bPost, 'evil', '1');
    expect(await dal(B).meta.all(ids.bPost)).toEqual([{ key: 'k', value: 'v' }]);
    await dal(A).meta.set(ids.aPost, 'x', '1');
    await dal(A).meta.set(ids.aPost, 'x', '2');
    expect(await dal(A).meta.all(ids.aPost)).toEqual([{ key: 'x', value: '2' }]);
  });

  it('revisions and autosaves only snapshot own posts', async () => {
    await dal(A).revisions.snapshot(ids.bPost, 1, NOW);
    expect(await count('SELECT COUNT(*) n FROM post_revisions WHERE post_id = ?', ids.bPost)).toBe(0);
    await dal(A).revisions.snapshot(ids.aPost, 1, NOW);
    await dal(A).revisions.autosave(ids.aPost, 1, { title: 't1', excerpt: null, content: '{}' }, NOW);
    await dal(A).revisions.autosave(ids.aPost, 1, { title: 't2', excerpt: null, content: '{}' }, NOW + 1);
    const revs = await dal(A).revisions.list(ids.aPost);
    expect(revs.filter((r) => r.kind === 'autosave')).toHaveLength(1);
    expect(revs.find((r) => r.kind === 'autosave')?.title).toBe('t2');
    expect(await dal(B).revisions.get(revs[0]!.id)).toBeNull();
  });

  it('term deletion only touches own links', async () => {
    await dal(B).postTerms.set(ids.bPost, [ids.bTerm]);
    expect(await dal(A).terms.delete(ids.bTerm)).toBe(false);
    expect(await dal(B).postTerms.termIds(ids.bPost)).toEqual([ids.bTerm]);
  });
});

describe('media, settings, authors', () => {
  it('media is isolated', async () => {
    expect(await dal(A).media.get(ids.bMedia)).toBeNull();
    expect((await dal(A).media.getMany([ids.aMedia, ids.bMedia])).map((m) => m.id)).toEqual([ids.aMedia]);
    expect(await dal(A).media.update(ids.bMedia, { alt: 'x' })).toBeNull();
    expect(await dal(A).media.delete(ids.bMedia)).toBeNull();
    expect(await dal(B).media.get(ids.bMedia)).not.toBeNull();
  });

  it('settings with the same key are per site', async () => {
    await dal(A).settings.set('title', 'A', NOW);
    await dal(B).settings.set('title', 'B', NOW);
    expect(await dal(A).settings.get('title')).toBe('A');
    expect(await dal(B).settings.getMany(['title'])).toEqual({ title: 'B' });
  });

  it('authors are per site', async () => {
    await dal(A).authors.upsert({ userId: 7, authorSlug: 'sam', displayName: 'Sam', createdAt: NOW });
    expect(await dal(B).authors.get(7)).toBeNull();
    expect((await dal(A).authors.bySlug('sam'))?.displayName).toBe('Sam');
  });

  it('rejects invalid site ids', () => {
    expect(() => dal(0)).toThrow();
    expect(() => dal(Number.NaN)).toThrow();
  });
});
