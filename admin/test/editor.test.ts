import { walkContent } from '@masterpress/shared/blocks';
import { Editor } from '@tiptap/react';
import { describe, expect, it } from 'vitest';
import { extensions, imageAttrs, parseVideoUrl } from '../src/editor/extensions';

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
