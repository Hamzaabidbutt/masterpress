/** What can be added: blocks for the "+" panel and the "/" menu, and ready-made patterns. */
import type { JSONContent } from '@tiptap/react';
import {
  AlertCircle,
  ChevronsUpDown,
  CircleHelp,
  Code,
  Code2,
  Columns2,
  Columns3,
  Heading2,
  Heading3,
  Heading4,
  Image,
  Images,
  List,
  ListOrdered,
  ListTree,
  type LucideIcon,
  Minus,
  MousePointerClick,
  MoveVertical,
  Pilcrow,
  Play,
  Quote,
  Square,
  Table,
} from 'lucide-react';

/** Inserts that need a dialog first. */
export type InsertAction = 'image' | 'gallery' | 'video';
export interface Insertable {
  id: string;
  label: string;
  hint: string;
  group: 'Text' | 'Media' | 'Layout' | 'More';
  icon: LucideIcon;
  words: string;
  content?: () => JSONContent | JSONContent[];
  action?: InsertAction;
}

const text = (t: string): JSONContent => ({ type: 'text', text: t });
const p = (t?: string, attrs?: Record<string, unknown>): JSONContent => ({
  type: 'paragraph',
  ...(attrs ? { attrs } : {}),
  ...(t ? { content: [text(t)] } : {}),
});
const h = (level: number, t?: string, attrs: Record<string, unknown> = {}): JSONContent => ({
  type: 'heading',
  attrs: { level, ...attrs },
  ...(t ? { content: [text(t)] } : {}),
});
const li = (t?: string): JSONContent => ({ type: 'listItem', content: [p(t)] });
const col = (...content: JSONContent[]): JSONContent => ({ type: 'column', content });
const cols = (...c: JSONContent[]): JSONContent => ({
  type: 'columns',
  attrs: { count: c.length },
  content: c,
});
const section = (attrs: Record<string, unknown>, ...content: JSONContent[]): JSONContent => ({
  type: 'section',
  attrs,
  content,
});
const button = (label: string, attrs: Record<string, unknown> = {}): JSONContent => ({
  type: 'button',
  attrs: { label, href: '#', variant: 'primary', ...attrs },
});
const qa = (question: string, answer?: string): JSONContent => ({
  type: 'faqItem',
  attrs: { question },
  content: [p(answer)],
});
const cell = (type: 'tableHeader' | 'tableCell', t?: string): JSONContent => ({ type, content: [p(t)] });
const row = (type: 'tableHeader' | 'tableCell', ...c: Array<string | undefined>): JSONContent => ({
  type: 'tableRow',
  content: c.map((t) => cell(type, t)),
});

export const BLOCKS: Insertable[] = [
  {
    id: 'paragraph',
    label: 'Paragraph',
    hint: 'Plain text',
    group: 'Text',
    icon: Pilcrow,
    words: 'text p',
    content: () => p(),
  },
  {
    id: 'h2',
    label: 'Heading 2',
    hint: 'Main section',
    group: 'Text',
    icon: Heading2,
    words: 'title h2',
    content: () => h(2),
  },
  {
    id: 'h3',
    label: 'Heading 3',
    hint: 'Sub-section',
    group: 'Text',
    icon: Heading3,
    words: 'title h3',
    content: () => h(3),
  },
  {
    id: 'h4',
    label: 'Heading 4',
    hint: 'Small heading',
    group: 'Text',
    icon: Heading4,
    words: 'title h4',
    content: () => h(4),
  },
  {
    id: 'ul',
    label: 'Bulleted list',
    hint: 'A simple list',
    group: 'Text',
    icon: List,
    words: 'ul bullets',
    content: () => ({ type: 'bulletList', content: [li()] }),
  },
  {
    id: 'ol',
    label: 'Numbered list',
    hint: 'Steps in order',
    group: 'Text',
    icon: ListOrdered,
    words: 'ol steps',
    content: () => ({ type: 'orderedList', content: [li()] }),
  },
  {
    id: 'quote',
    label: 'Quote',
    hint: 'Someone else’s words',
    group: 'Text',
    icon: Quote,
    words: 'blockquote citation',
    content: () => ({ type: 'blockquote', content: [p()] }),
  },
  {
    id: 'code',
    label: 'Code',
    hint: 'Code shown as text',
    group: 'Text',
    icon: Code,
    words: 'pre snippet',
    content: () => ({ type: 'codeBlock' }),
  },
  {
    id: 'image',
    label: 'Image',
    hint: 'Upload or pick one',
    group: 'Media',
    icon: Image,
    words: 'photo picture',
    action: 'image',
  },
  {
    id: 'gallery',
    label: 'Gallery',
    hint: 'Several images in a grid',
    group: 'Media',
    icon: Images,
    words: 'photos grid',
    action: 'gallery',
  },
  {
    id: 'video',
    label: 'Video',
    hint: 'YouTube or Vimeo',
    group: 'Media',
    icon: Play,
    words: 'youtube vimeo embed',
    action: 'video',
  },
  {
    id: 'section',
    label: 'Section',
    hint: 'A box with a background',
    group: 'Layout',
    icon: Square,
    words: 'group container box background',
    content: () => section({ tone: 'subtle', pad: 'm' }, p()),
  },
  {
    id: 'cols2',
    label: '2 columns',
    hint: 'Side by side',
    group: 'Layout',
    icon: Columns2,
    words: 'columns layout',
    content: () => cols(col(p()), col(p())),
  },
  {
    id: 'cols3',
    label: '3 columns',
    hint: 'Side by side',
    group: 'Layout',
    icon: Columns3,
    words: 'columns layout',
    content: () => cols(col(p()), col(p()), col(p())),
  },
  {
    id: 'button',
    label: 'Button',
    hint: 'A link that stands out',
    group: 'Layout',
    icon: MousePointerClick,
    words: 'cta link',
    content: () => button('', { href: '' }),
  },
  {
    id: 'divider',
    label: 'Divider',
    hint: 'A line between parts',
    group: 'Layout',
    icon: Minus,
    words: 'hr line separator',
    content: () => ({ type: 'horizontalRule' }),
  },
  {
    id: 'spacer',
    label: 'Space',
    hint: 'Empty room',
    group: 'Layout',
    icon: MoveVertical,
    words: 'gap spacer margin',
    content: () => ({ type: 'spacer', attrs: { size: 'm' } }),
  },
  {
    id: 'faq',
    label: 'FAQ',
    hint: 'Questions and answers, also for Google',
    group: 'More',
    icon: CircleHelp,
    words: 'questions accordion schema',
    content: () => ({ type: 'faq', content: [qa(''), qa('')] }),
  },
  {
    id: 'details',
    label: 'Fold-out',
    hint: 'Text that opens on click',
    group: 'More',
    icon: ChevronsUpDown,
    words: 'accordion toggle details summary',
    content: () => ({ type: 'details', attrs: { summary: '' }, content: [p()] }),
  },
  {
    id: 'callout',
    label: 'Callout',
    hint: 'A tip or a warning',
    group: 'More',
    icon: AlertCircle,
    words: 'note info alert notice',
    content: () => ({ type: 'callout', attrs: { variant: 'info' }, content: [p()] }),
  },
  {
    id: 'table',
    label: 'Table',
    hint: 'Rows and columns of data',
    group: 'More',
    icon: Table,
    words: 'grid data',
    content: () => ({
      type: 'table',
      content: [
        row('tableHeader', undefined, undefined, undefined),
        row('tableCell', undefined, undefined, undefined),
        row('tableCell', undefined, undefined, undefined),
      ],
    }),
  },
  {
    id: 'toc',
    label: 'Table of contents',
    hint: 'Links to your headings',
    group: 'More',
    icon: ListTree,
    words: 'toc index',
    content: () => ({ type: 'toc' }),
  },
  {
    id: 'html',
    label: 'Custom HTML',
    hint: 'Your own code (administrators)',
    group: 'More',
    icon: Code2,
    words: 'embed iframe code script',
    content: () => ({ type: 'html', attrs: { html: '' } }),
  },
];

export function searchBlocks(q: string): Insertable[] {
  const s = q.trim().toLowerCase();
  if (!s) return BLOCKS;
  const score = (b: Insertable) => {
    const l = b.label.toLowerCase();
    if (l.startsWith(s)) return 3;
    if (b.words.split(' ').some((w) => w.startsWith(s))) return 2;
    return l.includes(s) ? 1 : 0;
  };
  return BLOCKS.map((b) => [score(b), b] as const)
    .filter(([n]) => n > 0)
    .sort((a, b) => b[0] - a[0])
    .map(([, b]) => b);
}

export interface Pattern {
  id: string;
  label: string;
  hint: string;
  content: () => JSONContent[];
}
const feature = (t: string, d: string) => col(h(3, t), p(d));
export const PATTERNS: Pattern[] = [
  {
    id: 'hero',
    label: 'Hero',
    hint: 'Big heading, a line of text and a button',
    content: () => [
      section(
        { tone: 'accent', pad: 'l' },
        h(2, 'Say what you offer in one line', { align: 'center' }),
        p('Add one or two sentences that explain who it is for and why it helps.', { align: 'center' }),
        button('Get started', { variant: 'secondary', align: 'center' }),
      ),
    ],
  },
  {
    id: 'features',
    label: 'Three features',
    hint: 'A heading with three columns',
    content: () => [
      h(2, 'Why people choose us', { align: 'center' }),
      cols(
        feature('First benefit', 'Explain it in a sentence or two.'),
        feature('Second benefit', 'Explain it in a sentence or two.'),
        feature('Third benefit', 'Explain it in a sentence or two.'),
      ),
    ],
  },
  {
    id: 'cta',
    label: 'Call to action',
    hint: 'A coloured box with a button',
    content: () => [
      section(
        { tone: 'dark', pad: 'm' },
        h(3, 'Ready to start?', { align: 'center' }),
        p('Tell the reader what happens next.', { align: 'center' }),
        button('Contact us', { align: 'center' }),
      ),
    ],
  },
  {
    id: 'faq',
    label: 'FAQ section',
    hint: 'A heading and three questions',
    content: () => [
      h(2, 'Frequently asked questions'),
      {
        type: 'faq',
        content: [
          qa('Write the first question', 'Write the answer.'),
          qa('Write the second question', 'Write the answer.'),
          qa('Write the third question', 'Write the answer.'),
        ],
      },
    ],
  },
  {
    id: 'pros',
    label: 'Pros and cons',
    hint: 'Two boxes side by side',
    content: () => [
      cols(
        col(
          section({ tone: 'subtle', pad: 's' }, h(3, 'Pros'), {
            type: 'bulletList',
            content: [li('First strong point'), li('Second strong point')],
          }),
        ),
        col(
          section({ tone: 'outline', pad: 's' }, h(3, 'Cons'), {
            type: 'bulletList',
            content: [li('First weak point'), li('Second weak point')],
          }),
        ),
      ),
    ],
  },
  {
    id: 'steps',
    label: 'Step by step',
    hint: 'A numbered how-to',
    content: () => [
      h(2, 'How to do it'),
      {
        type: 'orderedList',
        content: [
          li('Describe the first step.'),
          li('Describe the second step.'),
          li('Describe the last step.'),
        ],
      },
      { type: 'callout', attrs: { variant: 'success' }, content: [p('Tip: add something that saves time.')] },
    ],
  },
  {
    id: 'compare',
    label: 'Comparison table',
    hint: 'Two choices, feature by feature',
    content: () => [
      h(2, 'How they compare'),
      {
        type: 'table',
        content: [
          row('tableHeader', 'Feature', 'Option A', 'Option B'),
          row('tableCell', 'Price', '', ''),
          row('tableCell', 'Best for', '', ''),
          row('tableCell', 'Main limit', '', ''),
        ],
      },
    ],
  },
  {
    id: 'takeaways',
    label: 'Key takeaways',
    hint: 'A summary box for the top of a post',
    content: () => [
      section({ tone: 'subtle', pad: 'm' }, h(3, 'Key takeaways'), {
        type: 'bulletList',
        content: [li('The most important point'), li('The second point'), li('The third point')],
      }),
    ],
  },
];
