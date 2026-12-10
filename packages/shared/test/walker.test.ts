import { describe, expect, it } from 'vitest';
import { ContentError, walkContent } from '../src/blocks/walker';
import { sanitizeUrl } from '../src/util/html';

const doc = (...content: unknown[]) => ({ type: 'doc', content });
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const t = (text: string, marks?: unknown[]) => ({ type: 'text', text, ...(marks ? { marks } : {}) });
const h = (level: number, text: string) => ({ type: 'heading', attrs: { level }, content: [t(text)] });

describe('walkContent', () => {
  it('renders, escapes and extracts text in one pass', () => {
    const r = walkContent(doc(p(t('Hello <b>&'), t(' world', [{ type: 'bold' }]))));
    expect(r.html).toBe('<p>Hello &lt;b&gt;&amp;<strong> world</strong></p>');
    expect(r.text).toBe('Hello <b>& world');
    expect(r.wordCount).toBe(3);
  });

  it('rejects unknown node and mark types', () => {
    expect(() => walkContent(doc({ type: 'script', content: [] }))).toThrow(ContentError);
    expect(() => walkContent(doc(p(t('x', [{ type: 'onclick' }]))))).toThrow(/mark type/);
  });

  it('never emits unknown attributes', () => {
    const r = walkContent(
      doc({ type: 'paragraph', attrs: { onclick: 'alert(1)', style: 'x' }, content: [t('a')] }),
    );
    expect(r.html).toBe('<p>a</p>');
  });

  it('drops unsafe link protocols but keeps text', () => {
    const r = walkContent(doc(p(t('click', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }]))));
    expect(r.html).toBe('<p>click</p>');
    const r2 = walkContent(doc(p(t('x', [{ type: 'link', attrs: { href: ' JaVa\tScRiPt:alert(1)' } }]))));
    expect(r2.html).toBe('<p>x</p>');
  });

  it('classifies internal/external links and adds rel', () => {
    const r = walkContent(
      doc(
        p(
          t('a', [{ type: 'link', attrs: { href: 'https://site.test/x' } }]),
          t('b', [
            { type: 'link', attrs: { href: 'https://other.test/', rel: 'nofollow evil', target: '_blank' } },
          ]),
          t('c', [{ type: 'link', attrs: { href: '/local' } }]),
        ),
      ),
      { siteHosts: ['site.test'] },
    );
    expect(r.links).toEqual([
      { href: 'https://site.test/x', internal: true },
      { href: 'https://other.test/', internal: false },
      { href: '/local', internal: true },
    ]);
    expect(r.html).toContain('<a href="https://other.test/" target="_blank" rel="nofollow noopener">b</a>');
  });

  it('builds unique heading ids, demotes H1 and renders a nested TOC', () => {
    const r = walkContent(doc({ type: 'toc' }, h(1, 'Intro'), h(3, 'Detail'), h(2, 'Intro'), h(2, 'End')));
    expect(r.headings.map((x) => `${x.level}:${x.id}`)).toEqual([
      '2:intro',
      '3:detail',
      '2:intro-2',
      '2:end',
    ]);
    expect(
      r.html.startsWith(
        '<nav class="mp-toc" aria-label="Table of contents"><ol><li><a href="#intro">Intro</a><ol><li><a href="#detail">Detail</a></li></ol></li><li><a href="#intro-2">Intro</a></li><li><a href="#end">End</a></li></ol></nav>',
      ),
    ).toBe(true);
    expect(r.html).toContain('<h2 id="intro">Intro</h2>');
  });

  it('collects FAQ pairs, images and videos', () => {
    const r = walkContent(
      doc(
        {
          type: 'faq',
          content: [{ type: 'faqItem', attrs: { question: 'Why?' }, content: [p(t('Because.'))] }],
        },
        {
          type: 'image',
          attrs: { src: 'https://media.test/a.webp', alt: 'A "cat"', width: 800, height: 600 },
        },
        { type: 'embed', attrs: { provider: 'youtube', id: 'dQw4w9WgXcQ', title: 'Demo' } },
      ),
      { eagerImages: 1 },
    );
    expect(r.faq).toEqual([{ question: 'Why?', answer: 'Because.' }]);
    expect(r.images[0]).toMatchObject({ alt: 'A "cat"', width: 800 });
    expect(r.html).toContain('alt="A &quot;cat&quot;" width="800" height="600" fetchpriority="high"');
    expect(r.videos).toEqual([{ provider: 'youtube', id: 'dQw4w9WgXcQ', title: 'Demo' }]);
  });

  it('drops raw HTML unless allowed', () => {
    const d = doc({ type: 'html', attrs: { html: '<x-widget></x-widget>' } });
    expect(walkContent(d)).toMatchObject({ html: '', droppedRawHtml: true });
    expect(walkContent(d, { allowRawHtml: true }).html).toBe('<x-widget></x-widget>');
  });

  it('enforces node and depth limits', () => {
    let deep: unknown = p(t('x'));
    for (let i = 0; i < 60; i++) deep = { type: 'blockquote', content: [deep] };
    expect(() => walkContent(doc(deep))).toThrow(/too deeply/);
    expect(() => walkContent(doc(...Array.from({ length: 20 }, () => p(t('x')))), { maxNodes: 10 })).toThrow(
      /too many nodes/,
    );
  });
});

describe('sanitizeUrl', () => {
  it.each([
    ['https://a.test/x?y=1#z', 'https://a.test/x?y=1#z'],
    ['/path', '/path'],
    ['#frag', '#frag'],
    ['mailto:a@b.test', 'mailto:a@b.test'],
    ['relative/path', 'relative/path'],
    ['//evil.test', null],
    ['javascript:alert(1)', null],
    ['data:text/html,x', null],
    ['vbscript:x', null],
    ['\u0000javascript:alert(1)', null],
  ])('%s', (input, out) => expect(sanitizeUrl(input)).toBe(out));
});
