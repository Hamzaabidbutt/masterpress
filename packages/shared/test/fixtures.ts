/**
 * Deterministic "realistic" editor documents of a target word count: paragraphs with bold/italic/links,
 * H2/H3 every ~250 words, lists, a table, images, a code block, a callout, a FAQ, a TOC and an embed.
 */
const WORDS =
  'the quick brown fox jumps over lazy dog while cloudflare workers render pages at edge with minimal cpu time and great seo results for every visitor reading long articles about performance caching databases and modern web development practices'.split(
    ' ',
  );

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

export function makeDoc(targetWords: number, seed = 42) {
  const r = rng(seed);
  const word = () => WORDS[Math.floor(r() * WORDS.length)]!;
  const sentence = (n: number) => Array.from({ length: n }, word).join(' ');
  const content: unknown[] = [{ type: 'toc' }];
  let words = 0;
  let section = 0;
  while (words < targetWords) {
    if (words >= section * 250) {
      section++;
      content.push({
        type: 'heading',
        attrs: { level: section % 3 === 0 ? 3 : 2 },
        content: [{ type: 'text', text: `Section ${section} ${sentence(4)}` }],
      });
      words += 6;
    }
    const kind = r();
    if (kind < 0.7) {
      const n = 40 + Math.floor(r() * 40);
      content.push({
        type: 'paragraph',
        content: [
          { type: 'text', text: `${sentence(Math.floor(n / 3))} ` },
          { type: 'text', text: sentence(3), marks: [{ type: 'bold' }] },
          { type: 'text', text: ` ${sentence(Math.floor(n / 3))} ` },
          {
            type: 'text',
            text: sentence(2),
            marks: [
              {
                type: 'link',
                attrs: { href: r() < 0.5 ? `/blog/post-${section}/` : `https://example.org/${section}` },
              },
            ],
          },
          {
            type: 'text',
            text: ` ${sentence(Math.floor(n / 3) - 5)}.`,
            marks: r() < 0.2 ? [{ type: 'italic' }] : [],
          },
        ],
      });
      words += n;
    } else if (kind < 0.8) {
      content.push({
        type: 'bulletList',
        content: Array.from({ length: 5 }, () => ({
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: sentence(8) }] }],
        })),
      });
      words += 40;
    } else if (kind < 0.86) {
      content.push({
        type: 'image',
        attrs: {
          src: `https://media.example.com/s/1/2026/12/${section}/1280.avif`,
          srcset: `https://media.example.com/s/1/2026/12/${section}/640.avif 640w, https://media.example.com/s/1/2026/12/${section}/1280.avif 1280w`,
          sizes: '(max-width: 720px) 100vw, 720px',
          alt: sentence(5),
          width: 1280,
          height: 720,
          mediaId: section,
          caption: sentence(6),
        },
      });
      words += 6;
    } else if (kind < 0.9) {
      content.push({
        type: 'table',
        content: Array.from({ length: 5 }, (_, i) => ({
          type: 'tableRow',
          content: Array.from({ length: 4 }, () => ({
            type: i === 0 ? 'tableHeader' : 'tableCell',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: sentence(3) }] }],
          })),
        })),
      });
      words += 60;
    } else if (kind < 0.94) {
      content.push({
        type: 'codeBlock',
        attrs: { language: 'ts' },
        content: [{ type: 'text', text: `const x = "${sentence(10)}";\n` }],
      });
      words += 10;
    } else if (kind < 0.97) {
      content.push({
        type: 'callout',
        attrs: { variant: 'info' },
        content: [{ type: 'paragraph', content: [{ type: 'text', text: sentence(25) }] }],
      });
      words += 25;
    } else {
      content.push({
        type: 'blockquote',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: sentence(30) }] }],
      });
      words += 30;
    }
  }
  content.push({
    type: 'faq',
    content: Array.from({ length: 5 }, (_, i) => ({
      type: 'faqItem',
      attrs: { question: `Question ${i} ${sentence(6)}?` },
      content: [{ type: 'paragraph', content: [{ type: 'text', text: sentence(30) }] }],
    })),
  });
  content.push({ type: 'embed', attrs: { provider: 'youtube', id: 'dQw4w9WgXcQ', title: 'Demo video' } });
  return { type: 'doc', content };
}
