/**
 * Phase 5 feed validation (outside workerd):
 *  - Atom output against RFC 4287's RELAX NG schema (tests/fixtures/feeds/atom.rng), plus the RFC's
 *    Schematron rules RELAX NG can't express;
 *  - RSS 2.0 output against tests/fixtures/feeds/rss2.rng plus the spec's required elements;
 *  - JSON Feed output against the JSON Feed 1.1 field rules;
 *  - hostile input: markup, "]]>", control characters, unicode.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validateXML } from 'xmllint-wasm';
import { z } from 'zod';
import {
  absolutizeHtml,
  atomXml,
  type FeedItem,
  type FeedMeta,
  feedPath,
  jsonFeed,
  parseFeedPath,
  rfc822,
  rssXml,
} from '../../worker/src/public/feeds';

const fixture = (p: string) => readFileSync(new URL(`../fixtures/feeds/${p}`, import.meta.url), 'utf8');

async function rng(xml: string, schema: 'atom' | 'rss2') {
  const r = await validateXML({
    xml: [{ fileName: 'feed.xml', contents: xml }],
    schema: [{ fileName: `${schema}.rng`, contents: fixture(`${schema}.rng`) }],
    extension: 'relaxng',
  });
  return r.valid ? [] : r.errors.map((e) => e.rawMessage);
}

const O = 'https://blog.example';
const meta: FeedMeta = {
  title: 'Fish & Chips <Weekly>',
  description: 'Batter, "salt" & vinegar',
  link: `${O}/`,
  self: `${O}/feed`,
  lang: 'en-GB',
  updated: 1_765_430_700,
  alternates: {},
};
const item = (n: number, extra: Partial<FeedItem> = {}): FeedItem => ({
  id: n,
  title: `Post ${n} <b>& more</b>`,
  url: `${O}/post-${n}`,
  summary: `Summary ${n} with a ]]> and <tags>`,
  html: `<p>Hello <a href="${O}/x">link</a> ]]> end</p>`,
  published: 1_765_400_000 + n,
  updated: 1_765_420_000 + n,
  author: { name: 'Ada & Co', url: `${O}/author/ada` },
  categories: ['News', 'Fish & Chips'],
  image: `${O}/m/a.webp`,
  ...extra,
});
const items = [
  item(1),
  item(2, { author: null, categories: [], html: null }),
  item(3, { title: 'Café ☕ 日本' }),
];

describe('Atom (RFC 4287)', () => {
  it('validates against the RELAX NG schema', async () => {
    expect(await rng(atomXml(meta, items), 'atom')).toEqual([]);
    expect(await rng(atomXml(meta, []), 'atom')).toEqual([]);
  });

  it('satisfies the RFC rules RELAX NG cannot express', () => {
    const xml = atomXml(meta, items);
    const feedHead = xml.slice(0, xml.indexOf('<entry>'));
    // §4.1.1: a feed without its own author needs one in every entry; ours always has a feed author.
    expect(feedHead).toMatch(/<author><name>[^<]+<\/name><\/author>/);
    // §4.1.1: a feed has exactly one self link; §4.1.2: each entry needs content or an alternate link.
    expect(feedHead.match(/rel="self"/g)).toHaveLength(1);
    for (const entry of xml.split('<entry>').slice(1)) {
      expect(entry).toMatch(/rel="alternate"/);
      expect(entry.match(/<id>/g)).toHaveLength(1);
      expect(entry.match(/<updated>/g)).toHaveLength(1);
    }
  });

  it('the schema rejects what the RFC rejects (self-check)', async () => {
    const good = atomXml(meta, items);
    expect(await rng(good.replace(/<id>[^<]*<\/id>\n/, ''), 'atom')).not.toEqual([]); // feed id is required
    expect(await rng(good.replace('2025-12-11', 'Dec 11 2025'), 'atom')).not.toEqual([]); // not a dateTime
    expect(await rng(good.replace('<title type="text">', '<title type="xhtml">'), 'atom')).not.toEqual([]);
  });

  it('escapes markup in text and carries HTML content escaped', () => {
    const xml = atomXml(meta, items);
    expect(xml).toContain('<title type="text">Fish &amp; Chips &lt;Weekly&gt;</title>');
    expect(xml).toContain('<content type="html">&lt;p&gt;Hello');
    expect(xml).toContain('xml:lang="en-GB"');
    expect(xml).not.toContain('<b>');
  });
});

describe('RSS 2.0', () => {
  it('validates against the schema and has the required channel and item elements', async () => {
    const xml = rssXml(meta, items);
    expect(await rng(xml, 'rss2')).toEqual([]);
    expect(await rng(rssXml(meta, []), 'rss2')).toEqual([]);
    const channel = xml.slice(0, xml.indexOf('<item>'));
    for (const el of ['title', 'link', 'description'])
      expect(channel.match(new RegExp(`<${el}>`, 'g'))).toHaveLength(1);
    expect(channel).toContain(`<atom:link href="${O}/feed" rel="self" type="application/rss+xml"/>`);
    for (const it of xml.split('<item>').slice(1)) {
      // The spec requires title or description; guids must be unique permalinks here.
      expect(it).toMatch(/<title>|<description>/);
      expect(it.match(/<guid isPermaLink="true">/g)).toHaveLength(1);
    }
    const guids = [...xml.matchAll(/<guid[^>]*>([^<]+)</g)].map((m) => m[1]);
    expect(new Set(guids).size).toBe(guids.length);
  });

  it('the schema rejects a bad date and a missing version (self-check)', async () => {
    const xml = rssXml(meta, items);
    expect(await rng(xml.replace(/<pubDate>[^<]+/, '<pubDate>2025-12-11'), 'rss2')).not.toEqual([]);
    expect(await rng(xml.replace(' version="2.0"', ''), 'rss2')).not.toEqual([]);
  });

  it('uses RFC 822 dates, CDATA that survives "]]>", and lower-case language', () => {
    expect(rfc822(1_765_430_700)).toBe('Thu, 11 Dec 2025 05:25:00 GMT');
    const xml = rssXml(meta, items);
    expect(xml).toContain('<language>en-gb</language>');
    expect(xml).toContain(']]]]><![CDATA[>');
    const body = /<content:encoded><!\[CDATA\[([\s\S]*?)\]\]><\/content:encoded>/.exec(xml)?.[0] ?? '';
    const unwrapped = body
      .replace(/^<content:encoded>/, '')
      .replace(/<\/content:encoded>$/, '')
      .replace(/<!\[CDATA\[|\]\]>/g, (m) => (m === ']]>' ? '' : ''));
    expect(unwrapped).toContain('Hello');
  });

  it('strips characters XML 1.0 forbids', async () => {
    const bad = rssXml(meta, [item(9, { title: 'bell\u0007 and nul\u0000', summary: 'form\u000Cfeed' })]);
    for (const c of ['\u0000', '\u0007', '\u000C']) expect(bad.includes(c)).toBe(false);
    expect(await rng(bad, 'rss2')).toEqual([]);
  });
});

describe('JSON Feed 1.1', () => {
  const Author = z.object({ name: z.string().optional(), url: z.url().optional() }).strict();
  const Item = z
    .object({
      id: z.string().min(1),
      url: z.url().optional(),
      title: z.string().optional(),
      content_html: z.string().optional(),
      content_text: z.string().optional(),
      summary: z.string().optional(),
      image: z.url().optional(),
      date_published: z.iso.datetime().optional(),
      date_modified: z.iso.datetime().optional(),
      authors: z.array(Author).optional(),
      tags: z.array(z.string()).optional(),
    })
    .strict()
    .refine(
      (i) => i.content_html !== undefined || i.content_text !== undefined,
      'content_html or content_text',
    );
  const Feed = z
    .object({
      version: z.literal('https://jsonfeed.org/version/1.1'),
      title: z.string().min(1),
      home_page_url: z.url().optional(),
      feed_url: z.url().optional(),
      description: z.string().optional(),
      language: z.string().optional(),
      items: z.array(Item),
    })
    .strict();

  it('matches the 1.1 field rules', () => {
    const feed = JSON.parse(jsonFeed(meta, items)) as unknown;
    const r = Feed.safeParse(feed);
    expect(r.success, JSON.stringify(r.error?.issues)).toBe(true);
    const parsed = Feed.parse(feed);
    expect(parsed.items[1]).toMatchObject({ content_text: items[1]!.summary });
    expect(parsed.items[1]!.authors).toBeUndefined();
    expect(parsed.items[2]!.title).toBe('Café ☕ 日本');
  });
});

describe('feed paths and URLs', () => {
  it('parses site, term, author and archive feed paths', () => {
    expect(parseFeedPath('/feed')).toEqual({ base: '', format: 'rss' });
    expect(parseFeedPath('/feed/atom')).toEqual({ base: '', format: 'atom' });
    expect(parseFeedPath('/category/news/feed/json')).toEqual({ base: '/category/news', format: 'json' });
    expect(parseFeedPath('/author/ada/feed')).toEqual({ base: '/author/ada', format: 'rss' });
    expect(parseFeedPath('/feeds')).toBeNull();
    expect(parseFeedPath('/feed/rss2')).toBeNull();
    expect(parseFeedPath('/x/feed/')).toBeNull();
    expect(feedPath('/category/news', 'atom')).toBe('/category/news/feed/atom');
    expect(feedPath('', 'rss')).toBe('/feed');
  });

  it('makes root-relative URLs absolute, including every srcset candidate', () => {
    const html =
      '<a href="/p">x</a><img src="/m/a.webp" srcset="/m/a-320.webp 320w, /m/a-640.webp 640w" alt=""><a href="//cdn.example/x">y</a><a href="https://other.example/z">z</a>';
    expect(absolutizeHtml(html, O)).toBe(
      `<a href="${O}/p">x</a><img src="${O}/m/a.webp" srcset="${O}/m/a-320.webp 320w, ${O}/m/a-640.webp 640w" alt=""><a href="//cdn.example/x">y</a><a href="https://other.example/z">z</a>`,
    );
  });
});
