import { describe, expect, it } from 'vitest';
import { ContentError, walkContent } from '../src/blocks/walker';
import { htmlToDoc } from '../src/import/html';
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

describe('HTML written by people and AI apps', () => {
  const fromHtml = (s: string) => htmlToDoc(s, { source: 'html' });
  const html = (d: unknown) => walkContent(d, { roundTrip: true, allowRawHtml: true }).html;
  const SOURCE = [
    '<section id="hero" class="mp-sec--accent my-hero"><h2>Hello</h2><p class="lead">One <span class="big">two</span></p></section>',
    '<details open><summary>More</summary><p>Hidden text</p><ul><li>a</li></ul></details>',
    '<div class="mp-cols mp-cols--2"><div class="mp-col"><p>L</p></div><div class="mp-col"><p>R</p></div></div>',
    '<section class="mp-faq"><details class="mp-faq__item"><summary>Why?</summary><div class="mp-faq__answer"><p>Because</p></div></details></section>',
    '<aside class="mp-callout mp-callout--warning"><p>Careful</p></aside>',
    '<p class="mp-button-wrap"><a class="mp-button mp-button--outline" href="/go">Go</a></p>',
    '<figure class="mp-image mp-image--wide"><img src="https://m.test/a.jpg" alt="A" width="10" height="5"><figcaption>Cap</figcaption></figure>',
    '<div class="mp-spacer mp-spacer--l" aria-hidden="true"></div>',
    '<article><h3>Card</h3></article>',
    '<mp-html><marquee>raw</marquee></mp-html>',
    '<div data-mp-block="7"></div>',
    '<nav class="mp-toc"></nav>',
  ].join('');

  it('keeps sections, details, columns, FAQ and the rest as blocks', () => {
    const { doc: d } = fromHtml(SOURCE);
    expect((d.content as Array<{ type: string }>).map((n) => n.type)).toEqual([
      'section',
      'details',
      'columns',
      'faq',
      'callout',
      'button',
      'image',
      'spacer',
      'section',
      'html',
      'reusableBlock',
      'toc',
    ]);
    const out = walkContent(d);
    expect(out.html).toContain('<section id="hero" class="mp-sec--accent my-hero">');
    expect(out.html).toContain('<p class="lead">One <span class="big">two</span></p>');
    expect(out.html).toMatch(/<details class="mp-details" open><summary>More<\/summary>/);
    expect(out.html).toContain('<article>');
    expect(out.faq).toEqual([{ question: 'Why?', answer: 'Because' }]);
    expect(out.html).not.toContain('marquee'); // raw HTML still needs the right role
  });

  it('is unchanged by reading and writing it again, any number of times', () => {
    const once = html(fromHtml(SOURCE).doc);
    const twice = html(fromHtml(once).doc);
    expect(twice).toBe(once);
    expect(html(fromHtml(twice).doc)).toBe(once);
  });

  it('names unfinished blocks, leaves them off the page and keeps them in the HTML view', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'button', attrs: { label: 'Go', href: '', variant: 'primary' } },
        { type: 'button', attrs: { label: '', href: '/x', variant: 'primary' } },
        {
          type: 'faq',
          content: [
            { type: 'faqItem', attrs: { question: '' }, content: [{ type: 'paragraph' }] },
            {
              type: 'faqItem',
              attrs: { question: '' },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'So' }] }],
            },
          ],
        },
      ],
    };
    const out = walkContent(doc);
    expect(out.incomplete).toEqual([
      'The button “Go” has no link',
      'A button has no text',
      'An FAQ item’s answer has no question',
    ]);
    expect(out.html).not.toMatch(/<a|<summary/);
    const back = fromHtml(html(doc)).doc as typeof doc;
    expect(back.content.map((n) => n.type)).toEqual(['button', 'button', 'faq']);
    expect(walkContent(back).incomplete).toEqual(out.incomplete);
  });

  it('never lets markup through that could run code', () => {
    const { doc: d } = fromHtml(
      '<section onclick="x()" class="a&quot;onload=x"><details ontoggle="x()"><summary>S<script>x()</script></summary><p style="x">T</p></details><script>alert(1)</script><iframe src="https://evil.example"></iframe></section>',
    );
    expect(walkContent(d, { allowRawHtml: true }).html).not.toMatch(
      /onclick|ontoggle|onload|<script|<iframe|style=/,
    );
  });
});
