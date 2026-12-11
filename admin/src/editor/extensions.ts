/**
 * Tiptap schema = the server walker's allow-list (packages/shared/src/blocks/walker.ts).
 * Anything the editor can produce, the walker accepts; nodes the walker knows but the editor does not
 * offer yet (columns, faq, button, reusableBlock, html) arrive in later phases.
 */
import Highlight from '@tiptap/extension-highlight';
import Image from '@tiptap/extension-image';
import Subscript from '@tiptap/extension-subscript';
import Superscript from '@tiptap/extension-superscript';
import { TableKit } from '@tiptap/extension-table';
import { Placeholder } from '@tiptap/extensions';
import { mergeAttributes, Node } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';

const MpImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      mediaId: { default: null },
      srcset: { default: null },
      sizes: { default: null },
      caption: { default: null },
      width: { default: null },
      height: { default: null },
    };
  },
});

export const CALLOUT_VARIANTS = ['info', 'note', 'success', 'warning', 'danger'] as const;

const Callout = Node.create({
  name: 'callout',
  group: 'block',
  content: 'block+',
  defining: true,
  addAttributes: () => ({ variant: { default: 'info' } }),
  parseHTML: () => [{ tag: 'aside[data-callout]' }],
  renderHTML: ({ node, HTMLAttributes }) => [
    'aside',
    mergeAttributes(HTMLAttributes, {
      'data-callout': '',
      'data-variant': node.attrs.variant,
      class: 'mp-callout',
    }),
    0,
  ],
});

const Toc = Node.create({
  name: 'toc',
  group: 'block',
  atom: true,
  parseHTML: () => [{ tag: 'div[data-toc]' }],
  renderHTML: () => [
    'div',
    { 'data-toc': '', class: 'mp-atom' },
    'Table of contents (built from H2/H3 headings)',
  ],
});

const Embed = Node.create({
  name: 'embed',
  group: 'block',
  atom: true,
  addAttributes: () => ({ provider: { default: 'youtube' }, id: { default: '' }, title: { default: '' } }),
  parseHTML: () => [{ tag: 'div[data-embed]' }],
  renderHTML: ({ node }) => [
    'div',
    { 'data-embed': '', class: 'mp-atom' },
    `${node.attrs.provider === 'vimeo' ? 'Vimeo' : 'YouTube'} video · ${node.attrs.title || node.attrs.id}`,
  ],
});

export function extensions(placeholder = 'Start writing…') {
  return [
    StarterKit.configure({
      heading: { levels: [2, 3, 4] },
      link: { openOnClick: false, autolink: true, HTMLAttributes: { target: null, rel: null } },
    }),
    MpImage.configure({ inline: false }),
    Highlight,
    Subscript,
    Superscript,
    TableKit.configure({ table: { resizable: false } }),
    Callout,
    Toc,
    Embed,
    Placeholder.configure({ placeholder }),
  ];
}

/** YouTube / Vimeo URL → walker embed attrs. */
export function parseVideoUrl(raw: string): { provider: 'youtube' | 'vimeo'; id: string } | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\.|^m\./, '');
  if (host === 'youtu.be') {
    const id = u.pathname.slice(1);
    return /^[\w-]{11}$/.test(id) ? { provider: 'youtube', id } : null;
  }
  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const id = u.searchParams.get('v') ?? u.pathname.match(/^\/(?:embed|shorts|live)\/([\w-]{11})/)?.[1];
    return id && /^[\w-]{11}$/.test(id) ? { provider: 'youtube', id } : null;
  }
  if (host === 'vimeo.com' || host === 'player.vimeo.com') {
    const id = u.pathname.match(/(\d{5,12})/)?.[1];
    return id ? { provider: 'vimeo', id } : null;
  }
  return null;
}

/** Image node attrs for a library item: WebP srcset (largest as src), intrinsic size for CLS. */
export function imageAttrs(m: {
  id: number;
  url: string;
  alt: string | null;
  width: number | null;
  height: number | null;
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
    srcset: webp.length > 1 ? webp.map((v) => `${v.url} ${v.w}w`).join(', ') : null,
    sizes: webp.length > 1 ? '(max-width: 768px) 100vw, 768px' : null,
  };
}
