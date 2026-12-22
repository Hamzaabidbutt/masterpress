import { walkContent } from '@masterpress/shared/blocks';
import { Editor } from '@tiptap/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  blockPath,
  deleteBlock,
  duplicateBlock,
  insertBlocks,
  moveBlock,
  setColumnCount,
  unwrapBlock,
  wrapBlocks,
} from '../src/editor/blocks';
import { fromHtml, openable, toHtml } from '../src/editor/document';
import { extensions, imageAttrs, parseVideoUrl } from '../src/editor/extensions';
import { Find, findState, replaceFound, setFind } from '../src/editor/find';
import { BLOCKS, PATTERNS, searchBlocks } from '../src/editor/inserts';

describe('editor schema matches the server walker', () => {
  it('every node and mark the editor produces is accepted by the walker', () => {
    const editor = new Editor({ extensions: extensions(), content: '' });
    editor
      .chain()
      .insertContent(
        '<h2>Intro</h2><p><strong>b</strong> <em>i</em> <u>u</u> <s>s</s> <code>c</code> <mark>m</mark> <sub>x</sub><sup>y</sup> <a href="https://example.com">l</a></p>',
      )
      .insertContent(
        '<ul><li><p>one</p></li></ul><ol><li><p>two</p></li></ol><blockquote><p>q</p></blockquote><pre><code>x = 1</code></pre><hr><p>end</p>',
      )
      .run();
    editor
      .chain()
      .focus('end')
      .insertContent({ type: 'paragraph' })
      .insertTable({ rows: 2, cols: 2, withHeaderRow: true })
      .run();
    editor
      .chain()
      .focus('end')
      .insertContent({
        type: 'callout',
        attrs: { variant: 'warning' },
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'careful' }] }],
      })
      .run();
    editor
      .chain()
      .focus('end')
      .insertContent([
        { type: 'toc' },
        { type: 'embed', attrs: { provider: 'youtube', id: 'dQw4w9WgXcQ', title: 'Song' } },
        { type: 'paragraph' },
      ])
      .run();
    editor
      .chain()
      .focus('end')
      .insertContent({
        type: 'image',
        attrs: imageAttrs({
          id: 3,
          url: 'https://media.test/a.jpg',
          alt: 'Alt',
          width: 2000,
          height: 1000,
          variants: [
            { w: 640, h: 320, fmt: 'webp', url: 'https://media.test/a-640.webp' },
            { w: 1280, h: 640, fmt: 'webp', url: 'https://media.test/a-1280.webp' },
          ],
        }),
      })
      .run();
    const doc = editor.getJSON();
    const types = new Set(JSON.stringify(doc).match(/"type":"\w+"/g));
    for (const t of [
      'table',
      'tableHeader',
      'callout',
      'toc',
      'embed',
      'image',
      'codeBlock',
      'blockquote',
      'horizontalRule',
    ])
      expect(types, t).toContain(`"type":"${t}"`);
    const out = walkContent(doc, { allowRawHtml: false });
    expect(out.headings.map((h) => h.text)).toContain('Intro');
    expect(out.html).toContain('<mark>m</mark>');
    expect(out.html).toContain('mp-callout--warning');
    expect(out.html).toContain(
      'srcset="https://media.test/a-640.webp 640w, https://media.test/a-1280.webp 1280w"',
    );
    expect(out.html).toContain('sizes="(max-width: 768px) 100vw, 768px"');
    expect(out.images[0]?.mediaId).toBe(3);
    expect(out.videos[0]?.id).toBe('dQw4w9WgXcQ');
    editor.destroy();
  });
});

const open: Editor[] = [];
const make = (content: unknown = '') => {
  const e = new Editor({ extensions: [...extensions(), Find], content: content as string });
  open.push(e);
  return e;
};
afterEach(() => {
  for (const e of open.splice(0)) e.destroy();
});
const p = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const doc = (...content: unknown[]) => ({ type: 'doc', content });
const shape = (e: Editor) => (e.getJSON().content ?? []).map((n) => n.type);
/** Position of the first block of a type. */
const find = (e: Editor, type: string) => {
  let at = -1;
  e.state.doc.descendants((n, pos) => {
    if (at < 0 && n.type.name === type) at = pos;
  });
  return at;
};

/** Every block the server knows, nested, with classes and ids. */
const EVERYTHING = [
  '<section id="hero" class="mp-sec--accent my-hero"><h2>Hello</h2><p class="lead">One <span class="big">two</span></p></section>',
  '<details open><summary>More</summary><p>Hidden text</p><ul><li>a</li></ul></details>',
  '<div class="mp-cols mp-cols--2"><div class="mp-col"><p>L</p></div><div class="mp-col"><p>R</p></div></div>',
  '<section class="mp-faq"><details class="mp-faq__item"><summary>Why?</summary><div class="mp-faq__answer"><p>Because</p></div></details></section>',
  '<aside class="mp-callout mp-callout--warning"><p>Careful</p></aside>',
  '<p class="mp-button-wrap"><a class="mp-button mp-button--outline" href="https://shop.test/go" target="_blank" rel="sponsored">Go</a></p>',
  '<figure class="mp-image mp-image--wide"><img src="https://m.test/a.jpg" alt="A" width="10" height="5"><figcaption>Cap</figcaption></figure>',
  '<div class="mp-gallery mp-gallery--2"><figure class="mp-image"><img src="https://m.test/b.jpg" alt="B"></figure></div>',
  '<div class="mp-spacer mp-spacer--l" aria-hidden="true"></div>',
  '<table><tbody><tr><th>H</th></tr><tr><td>D</td></tr></tbody></table>',
  '<h5>Five</h5><pre><code>x &lt; 1</code></pre>',
  '<mp-html><marquee>raw</marquee></mp-html>',
  '<div data-mp-block="7"></div>',
  '<nav class="mp-toc"></nav>',
  '<p><a href="https://example.com" target="_blank" rel="nofollow sponsored noopener">paid</a></p>',
].join('');

describe('opening, showing as HTML and saving lose nothing', () => {
  it('every block survives editor and HTML view', () => {
    const e = make();
    const first = fromHtml(e.schema, EVERYTHING);
    e.commands.setContent(first);
    const wanted = walkContent(first, { allowRawHtml: true });
    const got = walkContent(e.getJSON(), { allowRawHtml: true });
    expect(got.html).toBe(wanted.html);
    for (const s of [
      'my-hero',
      'class="big"',
      'mp-faq__item',
      'mp-button--outline',
      'rel="sponsored noopener"',
      'mp-gallery',
      '<h5',
      'marquee',
      'mp-spacer--l',
      'sponsored',
    ])
      expect(got.html, s).toContain(s);
    const text = toHtml(e.getJSON());
    e.commands.setContent(fromHtml(e.schema, text));
    expect(walkContent(e.getJSON(), { allowRawHtml: true }).html).toBe(wanted.html);
    expect(toHtml(e.getJSON())).toBe(text);
  });

  it('opens what the server accepts but the editor would refuse, instead of an empty page', () => {
    const e = make();
    const odd = doc(
      { type: 'section', attrs: { tag: 'section' }, content: [{ type: 'text', text: 'bare words' }] },
      { type: 'columns', attrs: { count: 2 }, content: [{ type: 'column', content: [] }] },
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [
              { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'in a list' }] },
            ],
          },
        ],
      },
      { type: 'nonsense' },
      p('last'),
    );
    e.commands.setContent(openable(e.schema, odd as never));
    expect(() => e.state.doc.check()).not.toThrow();
    for (const t of ['bare words', 'in a list', 'last']) expect(e.state.doc.textContent).toContain(t);
  });

  it('every block and pattern in the inserter fits the editor and the server', () => {
    for (const b of [...BLOCKS.filter((x) => x.content), ...PATTERNS]) {
      const e = make(doc(p('before'), p('after')));
      e.commands.setTextSelection(3);
      insertBlocks(e, b.content!());
      expect(() => e.state.doc.check(), b.label).not.toThrow();
      expect(e.state.doc.textContent.startsWith('before'), b.label).toBe(true);
      expect(() => walkContent(e.getJSON()), b.label).not.toThrow();
    }
    expect(searchBlocks('faq')[0]?.label).toBe('FAQ');
    expect(searchBlocks('zzzz')).toEqual([]);
  });
});

describe('working with blocks', () => {
  it('moves, duplicates and deletes the block at the cursor', () => {
    const e = make(doc(p('one'), p('two'), p('three')));
    expect(moveBlock(e, 0, -1)).toBe(false);
    moveBlock(e, 0, 1);
    expect(e.getText({ blockSeparator: '|' })).toBe('two|one|three');
    duplicateBlock(e, 0);
    expect(e.getText({ blockSeparator: '|' })).toBe('two|two|one|three');
    deleteBlock(e, 0);
    expect(e.getText({ blockSeparator: '|' })).toBe('two|one|three');
  });

  it('wraps blocks in a section and takes them out again', () => {
    const e = make(doc(p('one'), p('two')));
    e.commands.setTextSelection(2);
    wrapBlocks(e, 'section', { tone: 'subtle' });
    expect(shape(e)).toEqual(['section', 'paragraph']);
    expect(blockPath(e.state, 3).map((b) => b.type)).toEqual(['section', 'paragraph']);
    unwrapBlock(e, 0);
    expect(shape(e)).toEqual(['paragraph', 'paragraph']);
  });

  it('keeps the text of columns that are taken away', () => {
    const e = make(
      doc({
        type: 'columns',
        attrs: { count: 3 },
        content: ['a', 'b', 'c'].map((t) => ({ type: 'column', content: [p(t)] })),
      }),
    );
    setColumnCount(e, find(e, 'columns'), 2);
    expect(e.state.doc.firstChild?.childCount).toBe(2);
    expect(e.state.doc.textContent).toBe('abc');
    setColumnCount(e, find(e, 'columns'), 4);
    expect(e.state.doc.firstChild?.childCount).toBe(4);
  });

  it('finds across marks and replaces one or all', () => {
    const e = make('<p>Cat and c<strong>at</strong></p><h2>CAT</h2>');
    setFind(e, { query: 'cat' });
    expect(findState(e).matches).toHaveLength(3);
    replaceFound(e, 'dog', false);
    expect(e.state.doc.textContent).toBe('dog and catCAT');
    setFind(e, { matchCase: true });
    expect(findState(e).matches).toHaveLength(1);
    setFind(e, { matchCase: false });
    expect(replaceFound(e, 'dog', true)).toBe(2);
    expect(e.state.doc.textContent).toBe('dog and dogdog');
  });
});

describe('parseVideoUrl', () => {
  it.each([
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'youtube'],
    ['https://youtu.be/dQw4w9WgXcQ', 'youtube'],
    ['https://youtube.com/shorts/dQw4w9WgXcQ', 'youtube'],
    ['https://vimeo.com/76979871', 'vimeo'],
  ])('%s', (url, provider) => {
    expect(parseVideoUrl(url)?.provider).toBe(provider);
  });
  it('rejects other hosts and junk', () => {
    expect(parseVideoUrl('https://evil.example/watch?v=dQw4w9WgXcQ')).toBeNull();
    expect(parseVideoUrl('not a url')).toBeNull();
  });
});
