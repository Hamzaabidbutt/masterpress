/**
 * Tiptap schema = the server walker's allow-list (packages/shared/src/blocks/walker.ts), both ways:
 * anything the editor can produce the walker accepts, and every stored document opens here unchanged.
 * Author classes and ids are kept in data attributes: inside the admin they must not pick up admin styles
 * or clash with its ids. Only the theme's own `mp-…` classes are applied, styled in styles.css.
 */
import { SECTION_TAGS } from '@masterpress/shared/blocks';
import Highlight from '@tiptap/extension-highlight';
import Image from '@tiptap/extension-image';
import Link from '@tiptap/extension-link';
import Subscript from '@tiptap/extension-subscript';
import Superscript from '@tiptap/extension-superscript';
import { TableKit } from '@tiptap/extension-table';
import { Placeholder } from '@tiptap/extensions';
import { Extension, Mark, mergeAttributes, Node, ReactNodeViewRenderer } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { ButtonView, DetailsView, EmbedView, FaqItemView, HtmlView, ImageView, ReusableView } from './views';

export { parseVideoUrl } from '@masterpress/shared/util';

export const CALLOUT_VARIANTS = ['info', 'note', 'success', 'warning', 'danger'] as const;

const themeClasses = (v: unknown) =>
  typeof v === 'string'
    ? v
        .split(/\s+/)
        .filter((c) => /^mp-[\w-]+$/.test(c))
        .join(' ')
    : '';

/** An attribute that only travels with the block (kept through copy and paste). */
const data = (name: string, fallback: unknown = null) => ({
  default: fallback,
  parseHTML: (el: HTMLElement) => {
    const raw = el.getAttribute(`data-${name}`);
    if (raw === null) return fallback;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return fallback;
    }
  },
  renderHTML: (a: Record<string, unknown>) =>
    a[name] === fallback || a[name] === null || a[name] === undefined
      ? {}
      : { [`data-${name}`]: JSON.stringify(a[name]) },
});

const WITH_CLASS = [
  'paragraph',
  'heading',
  'bulletList',
  'orderedList',
  'blockquote',
  'image',
  'columns',
  'column',
  'section',
  'details',
  'gallery',
  'button',
];
const WITH_ALIGN = ['paragraph', 'heading', 'column', 'section', 'button'];
const WITH_ID = ['paragraph', 'heading', 'section', 'details'];

const CommonAttributes = Extension.create({
  name: 'commonAttributes',
  addGlobalAttributes() {
    return [
      { types: WITH_CLASS, attributes: { class: data('class') } },
      { types: WITH_ID, attributes: { id: data('id') } },
      {
        types: WITH_ALIGN,
        attributes: {
          align: {
            default: null,
            parseHTML: (el) => {
              const v = el.getAttribute('data-align') || el.style.textAlign;
              return ['left', 'center', 'right', 'justify'].includes(v) ? v : null;
            },
            renderHTML: (a) => (a.align ? { 'data-align': a.align } : {}),
          },
        },
      },
    ];
  },
  addKeyboardShortcuts() {
    const align = (v: string | null) => () => {
      const { $from } = this.editor.state.selection;
      return this.editor.commands.updateAttributes($from.parent.type.name, { align: v });
    };
    return {
      'Mod-Shift-l': align(null),
      'Mod-Shift-e': align('center'),
      'Mod-Shift-r': align('right'),
      'Mod-Shift-j': align('justify'),
    };
  },
});

/** Colour, size and other class-based text styles. */
const Span = Mark.create({
  name: 'span',
  addAttributes: () => ({ class: data('class') }),
  parseHTML: () => [{ tag: 'span[data-class]' }],
  renderHTML: ({ mark, HTMLAttributes }) => [
    'span',
    mergeAttributes(HTMLAttributes, { class: themeClasses(mark.attrs.class) }),
    0,
  ],
});

const MpLink = Link.extend({
  addAttributes() {
    return { ...this.parent?.(), class: data('class') };
  },
});

const MpImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      mediaId: data('mediaId'),
      srcset: { default: null },
      sizes: { default: null },
      caption: data('caption'),
      width: { default: null },
      height: { default: null },
      align: data('align'),
      href: data('href'),
      target: data('target'),
    };
  },
  addNodeView: () => ReactNodeViewRenderer(ImageView),
});

/** A block that holds other blocks; `box` is its element in the canvas. */
const container = (
  name: string,
  opts: {
    content?: string;
    group?: string;
    attrs?: Record<string, unknown>;
    cls: (a: Record<string, unknown>) => string;
    isolating?: boolean;
  },
) =>
  Node.create({
    name,
    group: opts.group ?? 'block',
    content: opts.content ?? 'block+',
    defining: true,
    isolating: opts.isolating ?? false,
    addAttributes: () =>
      Object.fromEntries(Object.entries(opts.attrs ?? {}).map(([k, v]) => [k, data(k, v)])),
    parseHTML: () => [{ tag: `div[data-mp="${name}"]` }],
    renderHTML: ({ node, HTMLAttributes }) => [
      'div',
      mergeAttributes(HTMLAttributes, { 'data-mp': name, class: opts.cls(node.attrs) }),
      0,
    ],
  });

const Callout = container('callout', {
  attrs: { variant: 'info' },
  cls: (a) => `mp-callout mp-callout--${a.variant}`,
});
const Section = container('section', {
  attrs: { tag: SECTION_TAGS[0], tone: null, pad: null },
  cls: (a) =>
    ['mp-section', a.tone && `mp-sec--${a.tone}`, a.pad && `mp-sec--pad-${a.pad}`].filter(Boolean).join(' '),
});
const Columns = container('columns', {
  content: 'column+',
  attrs: { count: 2 },
  cls: (a) => `mp-cols mp-cols--${a.count}`,
});
const Column = container('column', { group: 'mpColumn', cls: () => 'mp-col', isolating: true }).extend({
  content: 'block+',
});
const Gallery = container('gallery', {
  content: 'image+',
  attrs: { columns: 3 },
  cls: (a) => `mp-gallery mp-gallery--${a.columns}`,
});
const Faq = container('faq', { content: 'faqItem+', cls: () => 'mp-faq' });

/** A container with an editable heading line, drawn by React. */
const Details = container('details', { attrs: { summary: '', open: false }, cls: () => 'mp-details' }).extend(
  { isolating: true, addNodeView: () => ReactNodeViewRenderer(DetailsView) },
);
const FaqItem = container('faqItem', {
  group: 'mpFaqItem',
  attrs: { question: '' },
  cls: () => 'mp-faq__item',
}).extend({ isolating: true, addNodeView: () => ReactNodeViewRenderer(FaqItemView) });

/** A block without editable text inside. */
const atom = (
  name: string,
  attrs: Record<string, unknown>,
  label: (a: Record<string, unknown>) => string,
  cls = 'mp-atom',
) =>
  Node.create({
    name,
    group: 'block',
    atom: true,
    draggable: true,
    addAttributes: () => Object.fromEntries(Object.entries(attrs).map(([k, v]) => [k, data(k, v)])),
    parseHTML: () => [{ tag: `div[data-mp="${name}"]` }],
    renderHTML: ({ node, HTMLAttributes }) => [
      'div',
      mergeAttributes(HTMLAttributes, {
        'data-mp': name,
        class: `${cls}${name === 'spacer' ? ` mp-spacer--${node.attrs.size}` : ''}`,
      }),
      label(node.attrs),
    ],
  });

const Toc = atom('toc', {}, () => 'Table of contents (built from your headings)');
const Spacer = atom('spacer', { size: 'm' }, () => '', 'mp-spacer');
const Embed = atom(
  'embed',
  { provider: 'youtube', id: '', title: '' },
  (a) => `Video · ${a.title || a.id}`,
).extend({ addNodeView: () => ReactNodeViewRenderer(EmbedView) });
const ButtonBlock = atom(
  'button',
  { href: '', label: '', variant: 'primary', target: null, rel: null },
  (a) => String(a.label),
).extend({ addNodeView: () => ReactNodeViewRenderer(ButtonView) });
const Html = atom('html', { html: '' }, () => 'Custom HTML').extend({
  addNodeView: () => ReactNodeViewRenderer(HtmlView),
});
const Reusable = atom('reusableBlock', { ref: null }, (a) => `Reusable block #${a.ref}`).extend({
  addNodeView: () => ReactNodeViewRenderer(ReusableView),
});

export function extensions(placeholder = 'Type / to add a block, or just start writing…') {
  return [
    StarterKit.configure({
      heading: { levels: [2, 3, 4, 5, 6] },
      link: false,
      dropcursor: { width: 3, color: '#2563eb' },
    }),
    MpLink.configure({ openOnClick: false, autolink: true, HTMLAttributes: { target: null, rel: null } }),
    CommonAttributes,
    Span,
    MpImage.configure({ inline: false }),
    Highlight,
    Subscript,
    Superscript,
    TableKit.configure({ table: { resizable: false } }),
    Callout,
    Section,
    Columns,
    Column,
    Details,
    Gallery,
    Faq,
    FaqItem,
    Toc,
    Spacer,
    Embed,
    ButtonBlock,
    Html,
    Reusable,
    Placeholder.configure({
      includeChildren: true,
      placeholder: ({ node, editor }) =>
        node.type.name === 'heading'
          ? `Heading ${node.attrs.level}`
          : editor.isEmpty
            ? placeholder
            : 'Type / to add a block',
    }),
  ];
}

/** Image node attrs for a library item: WebP srcset (largest as src), intrinsic size for CLS. */
export function imageAttrs(m: {
  id: number;
  url: string;
  alt: string | null;
  width: number | null;
  height: number | null;
  caption?: string | null;
  variants: Array<{ w: number; h: number | null; fmt: string; url: string }>;
}) {
  const webp = m.variants.filter((v) => v.fmt === 'webp').sort((a, b) => a.w - b.w);
  const top = webp.at(-1);
  return {
    src: top?.url ?? m.url,
    alt: m.alt ?? '',
    mediaId: m.id,
    width: top?.w ?? m.width,
    height: top?.h ?? m.height,
    caption: m.caption || null,
    srcset: webp.length > 1 ? webp.map((v) => `${v.url} ${v.w}w`).join(', ') : null,
    sizes: webp.length > 1 ? '(max-width: 768px) 100vw, 768px' : null,
  };
}
