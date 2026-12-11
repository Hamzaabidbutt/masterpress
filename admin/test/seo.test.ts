import { Editor } from '@tiptap/react';
import { describe, expect, it } from 'vitest';
import { extensions } from '../src/editor/extensions';
import { analyzeDoc, createAnalyzer } from '../src/seo/analyze';
import {
  displayUrl,
  fallbackDescription,
  TITLE_FONT,
  TITLE_MAX_PX,
  textWidth,
  truncateToWidth,
} from '../src/seo/serp';
import { finalTitle, type Snippet, seoFromLoaded, seoProblems, seoToInput } from '../src/seo/state';

const snippet: Snippet = {
  siteName: 'Kite Club',
  locale: 'en-US',
  tagline: 'Up we go',
  host: 'kites.test',
  separator: '|',
  titles: {
    home: '%sitename% %sep% %tagline%',
    single: '%title% %sep% %sitename%',
    archive: '%title% %sep% %sitename%',
    search: 'Search %sep% %sitename%',
    notFound: 'Not found %sep% %sitename%',
  },
  types: { page: { title: '%title%', noindex: false } },
};

describe('SERP preview', () => {
  it('truncates by rendered width at a word boundary', () => {
    const short = truncateToWidth('A short title', TITLE_FONT, TITLE_MAX_PX);
    expect(short).toMatchObject({ text: 'A short title', truncated: false });
    const long = 'Flying kites on windy beaches: a complete beginner guide to lines, frames and safety tips';
    const t = truncateToWidth(long, TITLE_FONT, TITLE_MAX_PX);
    expect(t.truncated).toBe(true);
    expect(t.text.endsWith(' …')).toBe(true);
    expect(long.startsWith(t.text.slice(0, -2))).toBe(true);
    expect(textWidth(t.text, TITLE_FONT)).toBeLessThanOrEqual(TITLE_MAX_PX);
  });
  it('wide glyphs use up the width sooner than narrow ones', () => {
    expect(textWidth('WWWWWWWWWW', TITLE_FONT)).toBeGreaterThan(textWidth('iiiiiiiiii', TITLE_FONT) * 2);
  });
  it('builds the breadcrumb URL and a fallback description', () => {
    expect(displayUrl('kites.test', '/blog/caf%C3%A9-kites/')).toBe('kites.test › blog › café-kites');
    const d = fallbackDescription('', 'word '.repeat(80));
    expect(d.length).toBeLessThanOrEqual(160);
    expect(d.endsWith('…')).toBe(true);
    expect(fallbackDescription('Use this.', 'ignored')).toBe('Use this.');
  });
});

describe('editor SEO state', () => {
  it('final title follows the same templates as the public head', () => {
    expect(finalTitle(snippet, 'post', 'Kite Basics', '')).toBe('Kite Basics | Kite Club');
    expect(finalTitle(snippet, 'page', 'About', '')).toBe('About');
    expect(finalTitle(snippet, 'post', 'Kite Basics', '%title% %sep% Learn')).toBe('Kite Basics | Learn');
    expect(finalTitle(null, 'post', 'Kite Basics', '')).toBe('Kite Basics');
  });

  it('round-trips the stored SEO row and omits empty overrides', () => {
    const s = seoFromLoaded({
      title: 'T',
      focusKeywords: ['kites'],
      robots: { index: false, follow: true },
      og: { imageId: 9 },
      schemaType: 'FAQPage',
    });
    expect(s).toMatchObject({ title: 'T', keyword: 'kites', index: false, follow: true, ogImageId: 9 });
    const input = seoToInput({ ...s, description: '  ' }, null);
    expect(input).toMatchObject({
      title: 'T',
      focusKeywords: ['kites'],
      robots: { index: false, follow: true },
      og: { imageId: 9 },
      schemaType: 'FAQPage',
    });
    expect(input.description).toBeUndefined();
    expect(input.twitter).toBeUndefined();
    expect(input.analysis).toBeUndefined();
    expect(seoToInput(seoFromLoaded(null), null).og).toBeUndefined();
  });

  it('catches values the server would reject', () => {
    expect(seoProblems({ ...seoFromLoaded(null), canonical: '/relative' })).toHaveLength(1);
    expect(seoProblems({ ...seoFromLoaded(null), canonical: 'https://kites.test/a' })).toHaveLength(0);
  });
});

describe('content analysis on an editor document', () => {
  function doc() {
    const editor = new Editor({ extensions: extensions(), content: '' });
    const para =
      'Kite flying is a calm hobby. You need wind, an open field and a kite. Start with a small kite. Hold the line firmly. ';
    editor
      .chain()
      .insertContent(
        `<p>${para}Kite flying gets easier with practice.</p><h2>Choosing a kite for kite flying</h2><p>${para.repeat(3)}</p><p>Read <a href="/blog/wind">our wind guide</a> and <a href="https://example.org/">a weather site</a>.</p>`,
      )
      .run();
    return editor.getJSON();
  }

  it('walks the Tiptap JSON and scores it with the keyphrase', () => {
    const r = analyzeDoc({
      doc: doc(),
      keyword: 'kite flying',
      title: 'Kite flying for beginners: a calm guide | Kite Club',
      description: 'Kite flying basics: wind, fields and the right kite for your first day out.',
      slug: 'kite-flying',
      lang: 'en',
      siteHosts: ['kites.test'],
    });
    expect(r.wordCount).toBeGreaterThan(80);
    const byId = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
    expect(byId['kw-title']).toBe('good');
    expect(byId['kw-slug']).toBe('good');
    expect(byId['kw-intro']).toBe('good');
    expect(byId['kw-subheadings']).toBe('good');
    expect(byId['internal-links']).toBe('good');
    expect(byId['outbound-links']).toBe('good');
    expect(r.score).toBeGreaterThan(50);
    expect(r.flesch).not.toBeNull();
  });

  it('runs inline when Web Workers are unavailable', async () => {
    const a = createAnalyzer();
    const r = await a.run({
      doc: doc(),
      keyword: '',
      title: 'x',
      description: '',
      slug: 'x',
      lang: 'en',
      siteHosts: [],
    });
    expect(r.checks.find((c) => c.id === 'keyphrase')?.status).toBe('bad');
    a.dispose();
  });
});
