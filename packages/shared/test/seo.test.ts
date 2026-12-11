import { describe, expect, it } from 'vitest';
import { walkContent } from '../src/blocks/walker';
import {
  analyzeContent,
  countPhrase,
  fleschReadingEase,
  parseSeoSettings,
  SeoSettings,
  sentences,
  syllables,
} from '../src/seo';

const p = (t: string) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] });
const h = (t: string) => ({ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: t }] });

function analyze(doc: unknown, over: Partial<Parameters<typeof analyzeContent>[0]> = {}) {
  const w = walkContent(doc, { siteHosts: ['blog.example'] });
  return analyzeContent({
    keyword: 'sourdough starter',
    title: 'Sourdough Starter: A Beginner’s Guide – Bakery',
    description:
      'Make a sourdough starter at home with flour and water. Feeding times, signs of a healthy starter and fixes for common problems.',
    slug: 'sourdough-starter',
    text: w.text,
    headings: w.headings,
    links: w.links,
    images: w.images,
    wordCount: w.wordCount,
    lang: 'en',
    ...over,
  });
}

const good = {
  type: 'doc',
  content: [
    p(
      'A sourdough starter is a mix of flour and water that wild yeast lives in. You feed it every day. It grows and bubbles.',
    ),
    h('How to feed a sourdough starter'),
    ...Array.from({ length: 12 }, (_, i) =>
      p(
        `Day ${i + 1}. Mix equal parts flour and water. Stir well and cover the jar. Keep it somewhere warm. Check it the next morning. Look for bubbles on the top.`,
      ),
    ),
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Read our ' },
        { type: 'text', text: 'bread guide', marks: [{ type: 'link', attrs: { href: '/bread' } }] },
        { type: 'text', text: ' and the ' },
        {
          type: 'text',
          text: 'flour study',
          marks: [{ type: 'link', attrs: { href: 'https://example.org/flour' } }],
        },
        { type: 'text', text: '. Your sourdough starter will thank you.' },
      ],
    },
    { type: 'image', attrs: { src: 'https://blog.example/m/jar.webp', alt: 'A sourdough starter in a jar' } },
  ],
};

describe('SEO content analysis', () => {
  it('a well-optimized post scores high', () => {
    const a = analyze(good);
    const bad = a.checks.filter((c) => c.status === 'bad');
    expect(bad, JSON.stringify(bad)).toEqual([]);
    expect(a.score).toBeGreaterThanOrEqual(85);
    expect(a.readability).toBeGreaterThanOrEqual(80);
    expect(a.flesch).toBeGreaterThan(60);
    const ids = Object.fromEntries(a.checks.map((c) => [c.id, c.status]));
    expect(ids).toMatchObject({
      'kw-title': 'good',
      'kw-description': 'good',
      'kw-slug': 'good',
      'kw-intro': 'good',
      'kw-subheadings': 'good',
      'kw-alt': 'good',
      'internal-links': 'good',
      'outbound-links': 'good',
      images: 'good',
    });
  });

  it('flags missing keyphrase, empty description, thin content, stuffing and missing alt', () => {
    expect(analyze(good, { keyword: '' }).checks[0]).toMatchObject({ id: 'keyphrase', status: 'bad' });
    const thin = analyze(
      { type: 'doc', content: [p('Short.'), { type: 'image', attrs: { src: '/x.jpg', alt: '' } }] },
      {
        description: '',
        title: 'Hi',
        slug: 'hi',
      },
    );
    const s = Object.fromEntries(thin.checks.map((c) => [c.id, c.status]));
    expect(s).toMatchObject({
      'kw-title': 'bad',
      'kw-description': 'bad',
      'kw-slug': 'bad',
      'title-length': 'bad',
      'description-length': 'bad',
      length: 'bad',
      'internal-links': 'bad',
      images: 'bad',
    });
    expect(thin.score).toBeLessThan(30);
    const stuffed = analyze({
      type: 'doc',
      content: Array.from({ length: 20 }, () =>
        p('Sourdough starter sourdough starter is the best sourdough starter.'),
      ),
    });
    expect(stuffed.checks.find((c) => c.id === 'kw-density')!.status).toBe('bad');
    expect(
      analyze(good, { usedKeywords: ['Sourdough  Starter'] }).checks.find((c) => c.id === 'kw-unique')
        ?.status,
    ).toBe('bad');
  });

  it('readability: long sentences, passive voice, repeated openings, missing subheadings', () => {
    const long = `This is a sentence that keeps going on and on with many extra words that nobody really needs in order to understand the point being made here today.`;
    const doc = {
      type: 'doc',
      content: Array.from({ length: 30 }, (_, i) =>
        p(
          i % 2
            ? `The bread was baked by the baker. The dough was kneaded slowly. ${long}`
            : `${long} ${long}`,
        ),
      ),
    };
    const a = analyze(doc);
    const s = Object.fromEntries(a.checks.map((c) => [c.id, c.status]));
    expect(s['sentence-length']).toBe('bad');
    expect(s.passive).toBe('bad');
    expect(s.subheadings).toBe('bad');
    expect(a.readability).toBeLessThan(50);
    const same = analyze({
      type: 'doc',
      content: [p('The cat sat. The dog ran. The bird flew. The fish swam. The end came.')],
    });
    expect(same.checks.find((c) => c.id === 'sentence-starts')!.status).toBe('bad');
  });

  it('non-English content skips English-only checks but keeps keyphrase checks (accents ignored)', () => {
    const a = analyze(
      { type: 'doc', content: [p('Le levain naturel est simple. Le levain demande de la patience.')] },
      {
        keyword: 'levain',
        title: 'Levain naturel',
        slug: 'levain',
        lang: 'fr',
        description: 'Tout sur le lévain.',
      },
    );
    expect(a.flesch).toBeNull();
    expect(a.checks.find((c) => c.id === 'passive')).toBeUndefined();
    expect(a.checks.find((c) => c.id === 'kw-description')!.status).toBe('good');
  });

  it('text helpers', () => {
    expect(countPhrase('Sourdough starter, and SOURDOUGH-starter!', 'sourdough starter')).toBe(2);
    expect(countPhrase('starters', 'starter')).toBe(0);
    expect(sentences('One. Two! Three? “Four.” 5 items.')).toHaveLength(5);
    expect(syllables('the')).toBe(1);
    expect(syllables('happy')).toBe(2);
    expect(syllables('reading')).toBe(2);
    expect(syllables('table')).toBe(2);
    expect(fleschReadingEase('Too short.')).toBeNull();
  });
});

describe('SEO settings schema', () => {
  it('defaults are complete; bad stored fields fall back one by one', () => {
    const d = SeoSettings.parse({});
    expect(d.titles.single).toBe('%title% %sep% %sitename%');
    expect(d.indexNow).toEqual({ enabled: false, key: null });
    const mixed = parseSeoSettings({
      separator: '|',
      titles: { single: '%bogus%' },
      robotsTxt: 'Disallow: /x',
    });
    expect(mixed.separator).toBe('|');
    expect(mixed.titles.single).toBe('%title% %sep% %sitename%');
    expect(mixed.robotsTxt).toBe('Disallow: /x');
  });
});
