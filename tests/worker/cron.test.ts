import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { MAX_PUBLISH_PER_TICK, nightly, publishScheduled, TRASH_DAYS } from '../../worker/src/cron';
import { count } from './helpers';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let author: Client;
let siteId: number;
const now = () => Math.floor(Date.now() / 1000);
const doc = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Quokka news' }] }],
};

beforeAll(async () => {
  const root = (await signUp({ email: 'root-cron@example.com', isSuperadmin: true })).client;
  siteId = (
    await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: 'Cron',
      handle: 'cron',
    })
  ).body.site.id;
  author = (await signUp({ email: 'cron-author@example.com', siteId, role: 'author' })).client;
  author.site = siteId;
});

const schedule = async (title: string, at: number, termIds: number[] = []) => {
  const res = await author.json<{ post: { id: number; status: string } }>('POST', '/api/v1/site/posts', {
    title,
    status: 'scheduled',
    scheduledFor: at,
    termIds,
    content: doc,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.post.id;
};

describe('scheduled publishing', () => {
  it('publishes due posts with terms, FTS, IndexNow and one version bump per site', async () => {
    const tag = (
      await author.json<{ term: { id: number } }>('POST', '/api/v1/site/terms', {
        taxonomy: 'post_tag',
        name: 'Quokka',
      })
    ).body.term.id;
    const at = now() + 3600;
    const due = await schedule('Quokka day', at, [tag]);
    const notYet = await schedule('Quokka week', at + 86400);
    const cv0 = await count('SELECT content_version n FROM sites WHERE id = ?', siteId);

    expect((await publishScheduled(env, at - 1)).published).toBe(0);
    const out = await publishScheduled(env, at + 1);
    expect(out.published).toBe(1);

    expect(
      await count(
        "SELECT COUNT(*) n FROM posts WHERE id = ? AND status = 'published' AND scheduled_for IS NULL",
        due,
      ),
    ).toBe(1);
    expect(await count("SELECT COUNT(*) n FROM posts WHERE id = ? AND status = 'scheduled'", notYet)).toBe(1);
    expect(await count('SELECT post_count n FROM terms WHERE id = ?', tag)).toBe(1);
    expect(
      await count(
        'SELECT COUNT(*) n FROM posts_fts WHERE posts_fts MATCH ? AND rowid = ?',
        `scope:s${siteId} AND quokka`,
        due,
      ),
    ).toBe(1);
    expect(
      await count("SELECT COUNT(*) n FROM indexnow_queue WHERE site_id = ? AND url = '/quokka-day'", siteId),
    ).toBe(1);
    expect(await count('SELECT content_version n FROM sites WHERE id = ?', siteId)).toBe(cv0 + 1);
    expect(
      await count(
        "SELECT COUNT(*) n FROM audit_log WHERE action = 'post.published' AND entity_id = ?",
        String(due),
      ),
    ).toBe(1);

    // Idempotent: a second tick finds nothing.
    expect((await publishScheduled(env, at + 2)).published).toBe(0);
  });

  it(`publishes at most ${MAX_PUBLISH_PER_TICK} posts per tick`, async () => {
    const at = now() + 7200;
    for (let i = 0; i < MAX_PUBLISH_PER_TICK + 2; i++) await schedule(`Batch ${i}`, at);
    expect((await publishScheduled(env, at + 1)).published).toBe(MAX_PUBLISH_PER_TICK);
    expect((await publishScheduled(env, at + 2)).published).toBe(2);
  });
});

describe('nightly', () => {
  it('purges old trash and expired auth rows', async () => {
    const res = await author.json<{ post: { id: number } }>('POST', '/api/v1/site/posts', {
      title: 'Old junk',
      content: doc,
    });
    const id = res.body.post.id;
    await author.json('POST', `/api/v1/site/posts/${id}/trash`);
    const fresh = (
      await author.json<{ post: { id: number } }>('POST', '/api/v1/site/posts', {
        title: 'New junk',
        content: doc,
      })
    ).body.post.id;
    await author.json('POST', `/api/v1/site/posts/${fresh}/trash`);
    const t = now();
    await env.DB.prepare('UPDATE posts SET trashed_at = ? WHERE id = ?')
      .bind(t - TRASH_DAYS * 86400 - 10, id)
      .run();
    await env.DB.prepare(
      "INSERT INTO auth_throttle (key, window_start, attempts) VALUES ('chal:old', ?, 1), ('chal:new', ?, 1)",
    )
      .bind(t - 3600, t)
      .run();

    const out = await nightly(env, t);
    expect(out.purged).toBeGreaterThanOrEqual(1);
    expect(await count('SELECT COUNT(*) n FROM posts WHERE id = ?', id)).toBe(0);
    expect(await count('SELECT COUNT(*) n FROM post_revisions WHERE post_id = ?', id)).toBe(0);
    expect(await count('SELECT COUNT(*) n FROM posts WHERE id = ?', fresh)).toBe(1);
    expect(await count("SELECT COUNT(*) n FROM auth_throttle WHERE key = 'chal:old'")).toBe(0);
    expect(await count("SELECT COUNT(*) n FROM auth_throttle WHERE key = 'chal:new'")).toBe(1);
  });
});
