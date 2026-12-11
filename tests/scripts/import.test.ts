/**
 * WordPress import building blocks (packages/shared/src/import), in Node: the XML reader, wpautop,
 * shortcodes, HTML → document conversion, SEO meta, URL mapping and the plan. The fixture sweep checks
 * that every post of two real exports converts to a document the server-side walker accepts.
 */
import { readFileSync } from 'node:fs';
import { walkContent } from '@masterpress/shared/blocks';
import {
  attachmentUrls,
  decodeHtmlEntities,
  depthOf,
  htmlToDoc,
  linkRewriter,
  mediaLookup,
  oldPath,
  type PMNode,
  parseWxr,
  parseXml,
  planImport,
  seoFromMeta,
  seoTemplate,
  sourceKey,
  textOf,
  unsizedUrl,
  wpautop,
  wpDate,
  XmlError,
} from '@masterpress/shared/import';
import { describe, expect, it } from 'vitest';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/wxr/${name}`, import.meta.url), 'utf8');
const doc = (html: string, opts = {}) => htmlToDoc(html, opts).doc.content;
const types = (nodes: PMNode[]) => nodes.map((n) => n.type);
const text = (n: PMNode): string => n.text ?? (n.content ?? []).map(text).join('');

describe('XML reader', () => {
  it('reads elements, attributes, CDATA and entities, and keeps namespace prefixes', () => {
    const root = parseXml(
      '<?xml version="1.0"?><!-- c --><rss xmlns:wp="x"><a k="1 &amp; 2">x &lt; y &#8217; &#x2019;</a><wp:b><![CDATA[<p>raw & ok</p>]]></wp:b><c/></rss>',
    );
    expect(root.name).toBe('rss');
    const [a, b, c] = root.children as Array<{
      name: string;
      attrs: Record<string, string>;
      children: unknown[];
    }>;
    expect(a!.attrs.k).toBe('1 & 2');
    expect(textOf(a as never)).toBe('x < y ’ ’');
    expect(b!.name).toBe('wp:b');
    expect(textOf(b as never)).toBe('<p>raw & ok</p>');
    expect(c!.children).toEqual([]);
  });

  it('never expands DOCTYPE entities and rejects malformed documents', () => {
    const root = parseXml('<!DOCTYPE r [<!ENTITY x "boom">]><r>&x;</r>');
    expect(textOf(root)).toBe('&x;');
    expect(() => parseXml('<a><b></a>')).toThrow(XmlError);
    expect(() => parseXml('<a>')).toThrow(/Unclosed/);
    expect(() => parseXml('<a/><b/>')).toThrow(/More than one root/);
    expect(() => parseWxr('<rss><channel><title>feed</title></channel></rss>')).toThrow(/wxr_version/);
  });
});

describe('WXR reader', () => {
  it('reads the channel, terms and items of a WordPress.com export', () => {
    const d = parseWxr(fixture('themeunittestdata.wordpress.xml'));
    expect(d.baseUrl).toBe('https://wpthemetestdata.wordpress.com');
    expect(d.authors.map((a) => a.login)).toEqual(['themedemos', 'themereviewteam']);
    expect(JSON.stringify(d.authors)).not.toContain('@'); // e-mail addresses are not kept
    const child2 = d.terms.find((t) => t.slug === 'child-2');
    expect(child2).toMatchObject({ taxonomy: 'category', parent: 'child-1', name: 'Child 2' });
    const page = d.items.find((i) => i.title === 'Level 3')!;
    expect(page).toMatchObject({ type: 'page', status: 'publish', slug: 'level-3', parentWpId: 173 });
    expect(page.date).toBe(Date.UTC(2007, 11, 11, 6, 23, 16) / 1000);
    const draft = d.items.find((i) => i.title === 'Draft')!;
    expect(draft.status).toBe('draft');
    expect(draft.date).not.toBeNull(); // falls back to the local date when GMT is 0000-00-00
  });

  it('reads a current core export (http namespaces, wp:term entries)', () => {
    const d = parseWxr(fixture('a11y-theme-unit-test-data.xml'));
    expect(d.version).toBe('1.2');
    expect(d.items.length).toBe(213);
    expect(d.terms.some((t) => t.taxonomy === 'nav_menu')).toBe(true);
    const att = d.items.find((i) => i.type === 'attachment' && i.meta._wp_attachment_metadata)!;
    const urls = attachmentUrls(att);
    expect(urls[0]).toBe(att.attachmentUrl);
    expect(urls.length).toBeGreaterThan(1);
  });

  it('decodes slugs and dates', () => {
    expect(wpDate('0000-00-00 00:00:00')).toBeNull();
    expect(wpDate('2024-02-29 12:00:00')).toBe(Date.UTC(2024, 1, 29, 12) / 1000);
    const d = parseWxr(
      `<rss><channel><wp:wxr_version>1.2</wp:wxr_version><link>https://ex.com</link><item><title>x</title><wp:post_id>5</wp:post_id><wp:post_name>%e6%97%a5%e6%9c%ac</wp:post_name><wp:post_type>post</wp:post_type></item></channel></rss>`,
    );
    expect(d.items[0]!.slug).toBe('日本');
  });
});

describe('wpautop', () => {
  it('turns blank lines into paragraphs and single newlines into breaks', () => {
    expect(wpautop('One\n\nTwo\nlines')).toBe('<p>One</p>\n<p>Two<br />\nlines</p>\n');
    expect(wpautop('<h2>Head</h2>\nText')).toBe('<h2>Head</h2>\n<p>Text</p>\n');
    expect(wpautop('<pre>a\n\nb</pre>')).toContain('<pre>a\n\nb</pre>');
    expect(wpautop('  ')).toBe('');
  });
});

describe('HTML → document', () => {
  it('converts classic content: paragraphs, marks, links and lifted images', () => {
    const out = doc(
      'Hello <strong>bold <em>both</em></strong> &amp; <a href="https://x.example/" target="_blank" rel="nofollow noopener">link</a>\n\n<img src="https://ex.com/a.jpg" alt="A" width="10" height="5"> after',
    );
    expect(types(out)).toEqual(['paragraph', 'image', 'paragraph']);
    expect(out[0]!.content).toEqual([
      { type: 'text', text: 'Hello ' },
      { type: 'text', text: 'bold ', marks: [{ type: 'bold' }] },
      { type: 'text', text: 'both', marks: [{ type: 'bold' }, { type: 'italic' }] },
      { type: 'text', text: ' & ' },
      {
        type: 'text',
        text: 'link',
        marks: [{ type: 'link', attrs: { href: 'https://x.example/', target: '_blank', rel: 'nofollow' } }],
      },
    ]);
    expect(out[1]!.attrs).toMatchObject({ src: 'https://ex.com/a.jpg', alt: 'A', width: 10, height: 5 });
    expect(text(out[2]!)).toBe('after');
  });

  it('keeps headings (H2–H4), nested lists, tables, quotes, code and verse', () => {
    const out = doc(
      '<!-- wp:x --><h1>T</h1><h6 id="deep">D</h6><ul><li>a<ul><li>b</li></ul></li><li><p>c</p></li></ul><ol start="3"><li>x</li></ol>' +
        '<table><thead><tr><th>H</th></tr></thead><tbody><tr><td colspan="2">C</td></tr></tbody></table>' +
        '<blockquote><p>Q</p><cite>W</cite></blockquote><pre class="wp-block-code"><code class="language-js">let a = 1;\n&lt;b&gt;</code></pre>' +
        '<pre class="wp-block-verse">line 1\nline 2</pre><hr>',
    );
    expect(types(out)).toEqual([
      'heading',
      'heading',
      'bulletList',
      'orderedList',
      'table',
      'blockquote',
      'codeBlock',
      'paragraph',
      'horizontalRule',
    ]);
    expect(out[0]!.attrs).toEqual({ level: 2 });
    expect(out[1]!.attrs).toEqual({ level: 4, id: 'deep' });
    expect(types(out[2]!.content![0]!.content!)).toEqual(['paragraph', 'bulletList']);
    expect(out[3]!.attrs).toEqual({ start: 3 });
    expect(out[4]!.content![1]!.content![0]).toMatchObject({ type: 'tableCell', attrs: { colspan: 2 } });
    expect(out[6]).toMatchObject({ attrs: { language: 'js' }, content: [{ text: 'let a = 1;\n<b>' }] });
    expect(types(out[7]!.content!)).toEqual(['text', 'hardBreak', 'text']);
  });

  it('handles [caption], [gallery], [embed] and oEmbed lines', () => {
    const attachment = (id: number) =>
      id === 7 || id === 8 ? { src: `/m/${id}.webp`, mediaId: id * 10, alt: `alt ${id}` } : null;
    const out = doc(
      '[caption id="attachment_7" width="300"]<a href="/x"><img src="https://ex.com/a.jpg" alt=""></a> A caption[/caption]\n\n' +
        '[gallery ids="7,8,9"]\n\nhttps://www.youtube.com/watch?v=SQEQr7c0-dw\n\n[embed]https://vimeo.com/76979871[/embed]\n\nhttps://twitter.com/x/status/1',
      {
        attachment,
        image: (src: string) => (src.endsWith('a.jpg') ? { src: '/m/a.webp', mediaId: 3 } : null),
      },
    );
    expect(out[0]).toMatchObject({
      type: 'image',
      attrs: { src: '/m/a.webp', mediaId: 3, caption: 'A caption' },
    });
    expect(out.slice(1, 3).map((n) => n.attrs?.mediaId)).toEqual([70, 80]);
    expect(out[3]).toEqual({ type: 'embed', attrs: { provider: 'youtube', id: 'SQEQr7c0-dw', title: '' } });
    expect(out[4]).toMatchObject({ type: 'embed', attrs: { provider: 'vimeo', id: '76979871' } });
    expect(out[5]!.content![0]!.marks).toEqual([
      { type: 'link', attrs: { href: 'https://twitter.com/x/status/1' } },
    ]);
    expect(htmlToDoc('[gallery ids="9"]', { attachment }).warnings).toEqual({ 'gallery-image-missing': 1 });
  });

  it('drops scripts, forms and unknown iframes, and reports what it could not carry', () => {
    const r = htmlToDoc(
      '<!-- wp:latest-posts /--><!-- wp:spacer /--><p>a<script>alert(1)</script></p><form><input name="q"></form>' +
        '<iframe src="https://maps.example/embed"></iframe><iframe src="https://www.youtube.com/embed/SQEQr7c0-dw" title="T"></iframe>' +
        '<p>[contact-form-7 id="1"] and [sic] in prose</p><img src="data:image/png;base64,AAAA">',
    );
    expect(types(r.doc.content)).toEqual(['paragraph', 'embed', 'paragraph']);
    expect(r.doc.content[1]!.attrs).toMatchObject({ title: 'T' });
    expect(r.warnings).toEqual({
      'block:latest-posts': 1,
      script: 1,
      form: 1,
      iframe: 1,
      'shortcode:contact-form-7': 1,
      'image-inline-data': 1,
    });
  });

  it('rewrites links into the old site and never emits unsafe URLs or empty text', () => {
    const link = linkRewriter('https://old.example', (u) =>
      u.endsWith('/file.pdf') ? { src: '/_mp/media/file.pdf' } : null,
    );
    const out = doc(
      '<p><a href="https://www.old.example/2020/01/hello/?x=1#c">in</a> <a href="https://other.example/">out</a> <a href="javascript:alert(1)">bad</a> <a href="https://old.example/wp-content/uploads/file.pdf">pdf</a> <code><b>c</b></code>   </p><p>&nbsp;</p><p> </p>',
      { link },
    );
    expect(out).toHaveLength(1);
    const marks = out[0]!.content!.map((n) => n.marks?.[0]?.attrs?.href ?? n.marks?.[0]?.type ?? null);
    expect(marks).toEqual([
      '/2020/01/hello?x=1#c',
      null,
      'https://other.example/',
      null,
      '/_mp/media/file.pdf',
      null,
      'code',
    ]);
    expect(out[0]!.content!.every((n) => n.text !== '')).toBe(true);
    expect(decodeHtmlEntities('&hellip;&eacute;&#8217;&bogus;')).toBe('…é’&bogus;');
  });
});

describe('plan and mapping', () => {
  it('maps Yoast and Rank Math meta to SEO fields', () => {
    expect(seoTemplate('%%title%% %%sep%% %%sitename%% %%currentyear%%')).toBe('%title% %sep% %sitename%');
    expect(
      seoFromMeta({
        _yoast_wpseo_title: '%%title%% | Brand',
        _yoast_wpseo_metadesc: 'Desc',
        _yoast_wpseo_focuskw: 'one, two',
        '_yoast_wpseo_meta-robots-noindex': '1',
        _yoast_wpseo_canonical: 'https://canon.example/x',
      }),
    ).toEqual({
      title: '%title% | Brand',
      description: 'Desc',
      focusKeywords: ['one', 'two'],
      canonical: 'https://canon.example/x',
      robots: { index: false, follow: true },
    });
    expect(
      seoFromMeta({
        rank_math_title: '%title% %sep% %sitename%',
        rank_math_robots: 'a:1:{i:0;s:7:"noindex";}',
      }),
    ).toEqual({
      title: '%title% %sep% %sitename%',
      robots: { index: false, follow: true },
    });
    expect(seoFromMeta({ _edit_last: '1' })).toBeNull();
  });

  it('maps old URLs to paths and resized images to their original', () => {
    expect(sourceKey('https://Example.com/blog/')).toBe('example.com/blog');
    expect(oldPath('https://example.com/caf%C3%A9/', 'https://www.example.com')).toBe('/café');
    expect(oldPath('https://elsewhere.com/x', 'https://example.com')).toBeNull();
    expect(unsizedUrl('https://e.com/u/photo-300x200.jpg')).toBe('https://e.com/u/photo.jpg');
    expect(unsizedUrl('https://e.com/u/photo-scaled.jpeg')).toBe('https://e.com/u/photo.jpeg');
    const find = mediaLookup(new Map([['https://e.com/u/photo.jpg', { src: '/m/p.webp', mediaId: 1 }]]));
    expect(find('http://e.com/u/photo-1024x768.jpg?w=604')?.mediaId).toBe(1);
    expect(find('/relative.jpg')).toBeNull();
  });

  it('orders parents before children and skips what the site cannot hold', () => {
    const d = parseWxr(fixture('themeunittestdata.wordpress.xml'));
    const plan = planImport(d, {
      postTypes: ['post', 'page'],
      taxonomies: ['category', 'post_tag'],
      includeDrafts: false,
    });
    const pos = new Map(plan.posts.map((p, i) => [p.wpId, i]));
    for (const p of plan.posts)
      if (pos.has(p.parentWpId)) expect(pos.get(p.parentWpId)!).toBeLessThan(pos.get(p.wpId)!);
    const tpos = new Map(plan.terms.map((t, i) => [`${t.target}/${t.slug}`, i]));
    for (const t of plan.terms)
      if (t.parent)
        expect(tpos.get(`${t.target}/${t.parent}`)!).toBeLessThan(tpos.get(`${t.target}/${t.slug}`)!);
    expect(plan.posts.some((p) => p.status === 'draft')).toBe(false);
    expect(plan.skipped['status:draft']).toBe(1);
    const depth = depthOf(plan.posts);
    expect(depth.get(plan.posts.find((p) => p.title === 'Level 3')!.wpId)).toBe(2);
    expect(plan.menus.find((m) => m.name === 'All Pages')!.items.length).toBe(18);
  });
});

describe('real exports', () => {
  for (const name of ['themeunittestdata.wordpress.xml', 'a11y-theme-unit-test-data.xml']) {
    it(`converts every post of ${name} to content the walker accepts, fast`, () => {
      const d = parseWxr(fixture(name));
      const plan = planImport(d, {
        postTypes: ['post', 'page'],
        taxonomies: ['category', 'post_tag'],
        includeDrafts: true,
      });
      const t0 = performance.now();
      for (const p of plan.posts) {
        const { doc: out } = htmlToDoc(p.content);
        expect(() => walkContent(out, {}), p.title).not.toThrow();
        // Never emits nodes the editor does not offer (it could not open the post).
        const seen = new Set<string>();
        const visit = (n: PMNode) => {
          seen.add(n.type);
          for (const c of n.content ?? []) visit(c);
        };
        out.content.forEach(visit);
        for (const t of seen)
          expect(
            [
              'paragraph',
              'heading',
              'bulletList',
              'orderedList',
              'listItem',
              'blockquote',
              'codeBlock',
              'horizontalRule',
              'hardBreak',
              'image',
              'table',
              'tableRow',
              'tableHeader',
              'tableCell',
              'embed',
              'text',
            ],
            `${p.title}: ${t}`,
          ).toContain(t);
      }
      // Conversion runs in the browser; keep it well under a second for a few hundred posts.
      expect(performance.now() - t0).toBeLessThan(2000);
    });
  }
});
