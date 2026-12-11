import { describe, expect, it } from 'vitest';
import { matchScore, pageFacts, pickPart } from '../src/conditions';
import { customizerCss, layoutCss } from '../src/customizer';
import { html, raw } from '../src/html';
import { pagination } from '../src/parts';
import { PRESETS } from '../src/presets';
import { Customizer, PartData, type PartKind, parseCustomizer } from '../src/schema';
import type { PageContext, Part } from '../src/types';
import { card, render, single, themeFromPreset } from './fixtures';

const paging = { page: 1, totalPages: 1, base: '/' };
const contexts = (): Array<[string, PageContext, string]> => [
  ['single', { kind: 'single', post: single(), isFront: false, prev: card(6), next: null }, '/post-7'],
  ['home', { kind: 'home', posts: [card(1), card(2)], paging, isFront: true, title: 'Demo' }, '/'],
  [
    'archive',
    {
      kind: 'archive',
      archive: { by: 'term', title: 'News', description: 'All the news', termId: 3, type: 'post' },
      posts: [card(1)],
      paging: { page: 2, totalPages: 5, base: '/category/news' },
    },
    '/category/news/page/2',
  ],
  ['search', { kind: 'search', query: 'cats & dogs', posts: [], paging }, '/search'],
  ['404', { kind: '404' }, '/nope'],
];

function idsUnique(doc: string) {
  const ids = [...doc.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  return ids.length === new Set(ids).size;
}

describe('html helper', () => {
  it('escapes interpolations, passes raw and nested templates through, skips falsy', () => {
    const inner = html`<b>${'<i>'}</b>`;
    expect(html`<p title="${'"x"'}">${inner}${raw('<br>')}${false}${null}${[1, 'a&b']}</p>`.s).toBe(
      '<p title="&quot;x&quot;"><b>&lt;i&gt;</b><br>1a&amp;b</p>',
    );
  });
});

describe('Atlas render', () => {
  for (const preset of ['blog', 'business'] as const) {
    for (const [name, ctx, path] of contexts()) {
      it(`${preset}/${name}: valid document, no JS, sized images, unique ids`, () => {
        const { html: doc } = render(themeFromPreset(preset), ctx, path);
        expect(doc.startsWith('<!doctype html><html lang="en">')).toBe(true);
        expect(doc.endsWith('</body></html>')).toBe(true);
        // The only script is the speculation-rules JSON (not executable).
        const scripts = [...doc.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
        expect(scripts.every((s) => s === '<script type="speculationrules">')).toBe(true);
        expect(doc).not.toMatch(/\son[a-z]+=/i); // no inline event handlers
        expect(doc).not.toMatch(/\sstyle="/); // CSP: no style attributes
        for (const img of doc.matchAll(/<img\b[^>]*>/g)) {
          expect(img[0]).toMatch(/\swidth="\d+"/);
          expect(img[0]).toMatch(/\sheight="\d+"/);
          expect(img[0]).toMatch(/\salt="/);
        }
        expect(idsUnique(doc)).toBe(true);
        // Every popover button targets an element that exists.
        for (const m of doc.matchAll(/popovertarget="([^"]+)"/g)) expect(doc).toContain(`id="${m[1]}"`);
        expect(doc).toContain('<main id="main"');
        expect(doc).toContain('<a class="skip" href="#main">');
        expect((doc.match(/<h1\b/g) ?? []).length).toBe(1);
      });
    }
  }

  it('escapes user-controlled text everywhere', () => {
    const evil = '<script>alert(1)</script>';
    const theme = themeFromPreset('blog');
    theme.site.name = evil;
    const { html: doc } = render(
      theme,
      {
        kind: 'single',
        post: single({
          title: evil,
          author: { name: evil, url: '/a' },
          terms: [{ id: 1, name: evil, url: '/t' }],
        }),
        isFront: false,
        prev: null,
        next: null,
      },
      '/p',
    );
    expect(doc).not.toContain('<script>alert');
    expect(doc).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('marks the current menu item and nests submenus (hover/focus desktop, <details> drawer)', () => {
    const { html: doc } = render(themeFromPreset('blog'), { kind: '404' }, '/guides/setup');
    expect(doc).toContain('<a href="/guides/setup" aria-current="page">Setup &amp; &lt;install&gt;</a>');
    expect(doc).toContain('<li class="has-sub"><a href="/guides">');
    expect(doc).toMatch(/<div id="mp-drawer" class="drawer" popover>.*<details><summary>Guides<\/summary>/s);
    expect(doc).toContain('popovertarget="mp-drawer"');
    expect(doc).toContain('popovertarget="mp-search"');
  });

  it('collects listing needs from the chosen sidebar, footer widget areas and related posts', () => {
    const { needs } = render(themeFromPreset('blog'), contexts()[0]![1], '/post-7');
    expect(needs.recent).toEqual([{ postType: 'post', count: 5 }]);
    expect(needs.terms.sort()).toEqual(['category', 'post_tag']);
    expect(needs.related).toBe(3);
    const home = render(themeFromPreset('blog'), contexts()[1]![1], '/');
    expect(home.needs.related).toBe(0);
  });

  it('renders listing data and pagination', () => {
    const data = {
      recent: { 'post:5': [card(11, { title: 'Recent one' })] },
      terms: { category: [{ id: 3, name: 'News', url: '/category/news', count: 4 }] },
      related: [card(12, { title: 'Related one' })],
    };
    const { html: doc } = render(themeFromPreset('blog'), contexts()[0]![1], '/post-7', data);
    expect(doc).toContain('Recent one');
    expect(doc).toContain('Related one');
    expect(doc).toContain('<span class="count">(4)</span>');
    expect(doc).toContain('<a class="pn-prev" rel="prev" href="/post-6">');
    const p = pagination({ page: 2, totalPages: 9, base: '/category/news' }).s;
    expect(p).toContain('<a class="prev" rel="prev" href="/category/news">');
    expect(p).toContain('<span aria-current="page">2</span>');
    expect(p).toContain('href="/category/news/page/9"');
    expect(p).toContain('<li class="gap" aria-hidden="true">');
  });

  it('business: transparent header over the front page hero, full-width page layout', () => {
    const theme = themeFromPreset('business');
    const post = single({ type: 'page', title: 'Welcome', terms: [] });
    const { html: doc, r } = render(
      theme,
      { kind: 'single', post, isFront: true, prev: null, next: null },
      '/',
    );
    expect(r.width).toBe('full');
    expect(r.side).toBe('none');
    expect(doc).toContain('class="site-header is-transparent"');
    expect(doc).toContain('<div class="hero has-img">');
    expect(doc).toContain('fetchpriority="high"');
    // Not the front page → normal header.
    const other = render(theme, { kind: 'single', post, isFront: false, prev: null, next: null }, '/welcome');
    expect(other.html).not.toContain('is-transparent');
  });

  it('per-post overrides hide parts and change the sidebar', () => {
    const theme = themeFromPreset('blog');
    const post = single({ overrides: { hideHeader: true, sidebar: 'none', hideTitle: true } });
    const { html: doc } = render(
      theme,
      { kind: 'single', post, isFront: false, prev: null, next: null },
      '/p',
    );
    expect(doc).not.toContain('<header class="site-header');
    expect(doc).not.toContain('<aside class="sidebar');
    expect(doc).not.toContain('<h1 class="entry-title">');
  });

  it('hooks render at their point when conditions match', () => {
    const theme = themeFromPreset('blog');
    theme.hooks = [
      {
        id: 90,
        name: 'CTA',
        priority: 10,
        hook: 'after_content',
        conditions: { include: ['in-term:3'], exclude: [] },
        data: { html: '<p>Subscribe!</p>' },
      },
      {
        id: 91,
        name: 'Never',
        priority: 10,
        hook: 'before_header',
        conditions: { include: ['404'], exclude: [] },
        data: { html: '<p>Nope</p>' },
      },
    ];
    const { html: doc } = render(theme, contexts()[0]![1], '/post-7');
    expect(doc).toContain('<div class="hook hook-after-content"><p>Subscribe!</p></div>');
    expect(doc).not.toContain('Nope');
  });
});

describe('conditions', () => {
  const part = (id: number, conditions: Part<null>['conditions'], priority = 10): Part<null> => ({
    id,
    name: `p${id}`,
    conditions,
    priority,
    data: null,
  });
  it('most specific include wins, then lower priority; exclude removes', () => {
    const facts = pageFacts({ kind: 'single', post: single(), isFront: false, prev: null, next: null });
    expect([...facts].sort()).toEqual(['in-term:3', 'post:7', 'single:post', 'singular']);
    const parts = [
      part(1, { all: true }),
      part(2, { include: ['singular'], exclude: [] }),
      part(3, { include: ['single:post'], exclude: [] }, 20),
      part(4, { include: ['single:post'], exclude: [] }, 5),
      part(5, { include: ['post:7'], exclude: ['in-term:3'] }),
    ];
    expect(pickPart(parts, facts)?.id).toBe(4);
    expect(matchScore({ include: ['post:7'], exclude: [] }, facts)).toBe(100);
    expect(pickPart([part(1, { all: true })], new Set(['404']))?.id).toBe(1);
    expect(pickPart([part(2, { include: ['search'], exclude: [] })], facts)).toBeNull();
  });
});

describe('customizer + schema', () => {
  it('fills defaults and emits CSS variables (fluid heading sizes, dark mode)', () => {
    const c = Customizer.parse({});
    expect(c.layout.container).toBe(1200);
    expect(c.colors.palette).toHaveLength(9);
    const css = customizerCss(parseCustomizer({ colors: { darkMode: 'auto' } }));
    expect(css).toMatch(/^:root\{--p1:#2b59c3;/);
    expect(css).toMatch(/--h1:clamp\(/);
    expect(css).toContain('@media (prefers-color-scheme:dark)');
    expect(parseCustomizer({ layout: { container: 'huge' } }).layout.container).toBe(1200);
  });

  it('sticky main row offsets past the top bar; rows only count when used', () => {
    const h = themeFromPreset('business').headers[0]!.data;
    const css = layoutCss({ ...h, sticky: 'main' }, null, 120);
    expect(css).toContain('--logo-w:120px');
    expect(css).toContain('.site-header{--st:-40px}body{--hh:124px}');
    expect(css).toContain('@media (max-width:1023.98px){.site-header{--st:0px}body{--hh:64px}}');
  });

  it('every preset part validates against its schema', () => {
    for (const p of Object.values(PRESETS)) {
      for (const part of p.parts)
        expect(() => PartData[part.kind as PartKind].parse(part.data)).not.toThrow();
      expect(() => Customizer.parse(p.customizer)).not.toThrow();
    }
  });
});
