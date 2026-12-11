/**
 * Public search: BM25 ranking (title over body), content-type filters, paging, the result count and
 * a canonical cache key per (q, type, page).
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { SEARCH_SQL } from '../../worker/src/db/dal/public';
import worker from '../../worker/src/index';
import { parseSearch, searchQueryString } from '../../worker/src/public/http';
import { ftsQuery } from '../../worker/src/public/render';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
let siteId: number;
const HOST = 'search.test';

const doc = (...paras: string[]) => ({
  type: 'doc',
  content: paras.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })),
});

async function get(path: string) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://${HOST}${path}`, { redirect: 'manual' }) as Request<
      unknown,
      IncomingRequestCfProperties
    >,
    env,
    ctx,
  );
  const body = await res.text();
  await waitOnExecutionContext(ctx);
  return { res, body };
}

async function publish(type: string, title: string, ...paras: string[]) {
  const r = await root.json('POST', '/api/v1/site/posts', {
    type,
    title,
    status: 'published',
    content: doc(...(paras.length ? paras : [`About ${title}.`])),
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
}

/** Card titles in result order. */
const titles = (html: string) =>
  [...html.matchAll(/<h2 class="card-title"><a [^>]*>([^<]+)<\/a>/g)].map((m) => m[1]!.trim());

beforeAll(async () => {
  root = (await signUp({ email: 'root-search@example.com', isSuperadmin: true })).client;
  siteId = (
    await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: 'Search Blog',
      handle: 'searchblog',
      primaryHostname: HOST,
    })
  ).body.site.id;
  root.site = siteId;
  const t = await root.json('PUT', '/api/v1/site/types/case_study', {
    name: 'case_study',
    labelSingular: 'Case study',
    labelPlural: 'Case studies',
    rewriteBase: 'cases',
    supports: ['title', 'editor'],
  });
  expect(t.status, JSON.stringify(t.body)).toBe(201);

  // Body-only mentions are published first, so recency cannot explain a title match ranking first.
  await publish('post', 'Weekend notes', 'We flew a kite on the beach. The kite string snapped.');
  await publish('post', 'Garden diary', 'Tomatoes, beans and one kite stuck in the apple tree.');
  await publish('post', 'Kite flying for beginners', 'Pick a calm, open field.');
  await publish('page', 'Kite shop', 'Opening hours and directions.');
  await publish('case_study', 'Kite festival logistics', 'How we ran a festival for 4,000 people.');
  for (let i = 1; i <= 23; i++) await publish('post', `Lantern note ${i}`, `Paper lantern number ${i}.`);
});

describe('search', () => {
  it('ranks title matches above body-only matches', async () => {
    const { res, body } = await get('/search?q=kite');
    expect(res.status).toBe(200);
    const order = titles(body);
    expect(order).toHaveLength(5);
    expect(order.slice(0, 3).sort()).toEqual(
      ['Kite festival logistics', 'Kite flying for beginners', 'Kite shop'].sort(),
    );
    expect(order.slice(3).sort()).toEqual(['Garden diary', 'Weekend notes']);
    expect(body).toContain('5 results');
  });

  it('filters by content type, including names the tokenizer splits', async () => {
    const all = await get('/search?q=kite');
    expect(all.body).toContain('aria-label="Filter results"');
    expect(all.body).toContain('href="/search?q=kite&amp;type=page"');
    expect(all.body).toMatch(/<a href="\/search\?q=kite" aria-current="true">All<\/a>/);

    expect(titles((await get('/search?q=kite&type=page')).body)).toEqual(['Kite shop']);
    const cases = await get('/search?q=kite&type=case_study');
    expect(titles(cases.body)).toEqual(['Kite festival logistics']);
    // The filter survives a new search from the results page.
    expect(cases.body).toContain('<input type="hidden" name="type" value="case_study">');
    expect(cases.body).toMatch(
      /href="\/search\?q=kite&amp;type=case_study" aria-current="true">Case studies</,
    );
    expect(titles((await get('/search?q=kite&type=post')).body).sort()).toEqual([
      'Garden diary',
      'Kite flying for beginners',
      'Weekend notes',
    ]);
    // Unknown or malformed types are ignored (all results), never an error.
    expect(titles((await get('/search?q=kite&type=nope')).body)).toHaveLength(5);
    expect(titles((await get('/search?q=kite&type=%22%20OR%20x')).body)).toHaveLength(5);
  });

  it('pages through results with query-string links', async () => {
    const p1 = await get('/search?q=lantern');
    expect(titles(p1.body)).toHaveLength(20);
    expect(p1.body).toContain('23 results');
    expect(p1.body).toContain('href="/search?q=lantern&amp;page=2"');
    const p2 = await get('/search?q=lantern&page=2');
    expect(titles(p2.body)).toHaveLength(3);
    expect(p2.body).toContain('rel="prev" href="/search?q=lantern"');
    const seen = new Set([...titles(p1.body), ...titles(p2.body)]);
    expect(seen.size).toBe(23);
    // Out-of-range pages fall back to page 1; a page past the results is simply empty.
    expect(titles((await get('/search?q=lantern&page=9999')).body)).toHaveLength(20);
    expect((await get('/search?q=lantern&page=3')).body).toContain('Nothing matched');
  });

  it('stays inside the site and noindex; empty queries show only the form', async () => {
    const { body } = await get('/search?q=');
    expect(body).not.toContain('Filter results');
    expect(body).not.toContain('results</p>');
    expect(body).toContain('noindex');
  });
});

describe('search query parsing', () => {
  it('normalizes into one canonical key', () => {
    const a = parseSearch(new URLSearchParams('q=%20Kite%20%20flying&type=post&page=2&utm_source=x'));
    expect(a).toEqual({ q: 'Kite flying', type: 'post', page: 2 });
    expect(searchQueryString(a, a.page)).toBe('q=Kite+flying&type=post&page=2');
    expect(parseSearch(new URLSearchParams('q=x&type=Bad%20Type&page=0'))).toEqual({
      q: 'x',
      type: null,
      page: 1,
    });
    expect(parseSearch(new URLSearchParams('q=x&page=1.5')).page).toBe(1);
  });

  it('builds FTS queries pinned to the site and type', () => {
    expect(ftsQuery(7, 'Kite flying', 'case_study')).toBe(
      'scope:s7 AND scope:"tcase_study" AND {title body}:("kite"* AND "flying"*)',
    );
    expect(ftsQuery(7, '"; DROP')).toBe('scope:s7 AND {title body}:("drop"*)');
    expect(ftsQuery(7, '!')).toBeNull();
  });
});

describe('search query plan', () => {
  it('ranks inside FTS5 and reaches posts by primary key', async () => {
    const plan = async (sql: string, params: unknown[]) =>
      (
        await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .bind(...params)
          .all<{ detail: string }>()
      ).results.map((r) => r.detail);
    const m = ftsQuery(siteId, 'kite')!;
    for (const steps of [
      await plan(SEARCH_SQL.search, [m, 20, 0, siteId]),
      await plan(SEARCH_SQL.count, [m, 500]),
    ]) {
      // The only scan is the FTS5 index lookup itself; the ordering is consumed by FTS5.
      const scans = steps.filter(
        (d) => /^SCAN /.test(d) && !/USING (COVERING )?INDEX|INTEGER PRIMARY KEY/.test(d),
      );
      // (A subquery's own rows, at most LIMIT of them, may be walked.)
      expect(
        scans.every((d) => /^SCAN (posts_fts VIRTUAL TABLE|\(subquery-\d+\)|f$)/.test(d)),
        steps.join('\n'),
      ).toBe(true);
    }
    const search = await plan(SEARCH_SQL.search, [m, 20, 0, siteId]);
    // The ranked page drives the join: posts by primary key, never every post of the site.
    expect(search.join('\n')).toMatch(/SEARCH p USING INTEGER PRIMARY KEY \(rowid=\?\)/);
    expect(search.join('\n')).not.toMatch(/SEARCH p USING INDEX posts_site_id/);
    expect(search.join('\n')).not.toMatch(/AUTOMATIC/);
  });
});
