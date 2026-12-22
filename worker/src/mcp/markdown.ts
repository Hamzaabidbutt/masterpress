/**
 * Content formats for AI apps. Models write Markdown well and read it cheaply, so it is the default both
 * ways; `html` and `json` (the editor's own document) are there for exact work.
 *
 *  - In:  Markdown → HTML (marked, GFM) → editor document (the importer's converter, plain-HTML mode).
 *  - Out: editor document → Markdown, below. Blocks Markdown has no syntax for (sections, columns, FAQ,
 *         buttons…) come out as the HTML the converter reads back, so reading and saving keeps them.
 */
import { cleanClass, walkContent } from '@masterpress/shared/blocks';
import { htmlToDoc } from '@masterpress/shared/import/html';
import { escapeHtml } from '@masterpress/shared/util';
import { marked } from 'marked';

export type ContentFormat = 'markdown' | 'html' | 'json';

interface Node {
  type: string;
  attrs?: Record<string, unknown>;
  content?: Node[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

export interface ParsedContent {
  doc: { type: 'doc'; content: unknown[] };
  /** What could not be carried over ("iframe", "script"…), with counts. */
  warnings: Record<string, number>;
}

export function contentFromInput(format: ContentFormat, value: unknown): ParsedContent {
  if (format === 'json') {
    const doc = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
    // The save path validates the tree (walker); this only checks the envelope.
    if (!doc || typeof doc !== 'object' || (doc as Node).type !== 'doc')
      throw new Error('content must be a {"type":"doc"} document when format is json');
    return { doc: doc as ParsedContent['doc'], warnings: {} };
  }
  if (typeof value !== 'string') throw new Error(`content must be a string when format is ${format}`);
  const html = format === 'markdown' ? (marked.parse(value, { async: false, gfm: true }) as string) : value;
  return htmlToDoc(html, { source: 'html' });
}

// ── document → Markdown ─────────────────────────────────────────────────────────────────────

function escapeText(t: string): string {
  return t.replace(/([\\`*_[\]<>|~])/g, '\\$1');
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const linkDest = (href: string) =>
  /[\s()<>]/.test(href) ? `<${href.replace(/[<>]/g, encodeURIComponent)}>` : href;

/** Wraps text in a mark, keeping edge whitespace outside the delimiters (CommonMark flanking rules). */
function wrap(inner: string, open: string, close: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!;
  return m[2] ? `${m[1]}${open}${m[2]}${close}${m[3]}` : inner;
}

function applyMark(s: string, mark: { type: string; attrs?: Record<string, unknown> }): string {
  switch (mark.type) {
    case 'bold':
      return wrap(s, '**', '**');
    case 'italic':
      return wrap(s, '_', '_');
    case 'strike':
      return wrap(s, '~~', '~~');
    case 'underline':
      return wrap(s, '<u>', '</u>');
    case 'subscript':
      return wrap(s, '<sub>', '</sub>');
    case 'superscript':
      return wrap(s, '<sup>', '</sup>');
    case 'highlight':
      return wrap(s, '<mark>', '</mark>');
    case 'span': {
      const cls = cleanClass(mark.attrs?.class);
      return cls ? wrap(s, `<span class="${cls}">`, '</span>') : s;
    }
    case 'link': {
      const href = str(mark.attrs?.href);
      const cls = cleanClass(mark.attrs?.class);
      if (href && cls) return `<a class="${cls}" href="${escapeHtml(href)}">${s}</a>`;
      return href ? `[${s}](${linkDest(href)})` : s;
    }
    default:
      return s;
  }
}

const markKey = (n: Node) =>
  (n.marks ?? [])
    .map((m) => `${m.type}:${str(m.attrs?.href)}:${str(m.attrs?.class)}`)
    .sort()
    .join(',');

/** Inline content: adjacent text with the same marks is joined, so bold spans don't split. */
function inline(nodes: Node[] | undefined): string {
  if (!nodes) return '';
  let out = '';
  let i = 0;
  while (i < nodes.length) {
    const n = nodes[i]!;
    if (n.type === 'hardBreak') {
      out += '\\\n';
      i++;
      continue;
    }
    if (n.type !== 'text') {
      out += block(n, '').trim();
      i++;
      continue;
    }
    const key = markKey(n);
    let text = '';
    const marks = n.marks ?? [];
    while (i < nodes.length && nodes[i]!.type === 'text' && markKey(nodes[i]!) === key) {
      text += str(nodes[i]!.text);
      i++;
    }
    const code = marks.some((m) => m.type === 'code');
    let s = code ? `\`${text.includes('`') ? ` ${text} ` : text}\`` : escapeText(text);
    // Link outermost, so [**bold**](url) rather than **[bold](url)** split across nodes.
    const ordered = [
      ...marks.filter((m) => m.type !== 'link' && m.type !== 'code'),
      ...marks.filter((m) => m.type === 'link'),
    ];
    for (const m of ordered) s = applyMark(s, m);
    out += s;
  }
  return out;
}

const prefixLines = (s: string, first: string, rest: string) =>
  s
    .split('\n')
    .map((l, i) => (i === 0 ? first : l ? rest : rest.trimEnd()) + l)
    .join('\n');

function children(n: Node): string {
  return (n.content ?? [])
    .map((c) => block(c, ''))
    .filter(Boolean)
    .join('\n\n');
}

function list(n: Node, ordered: boolean): string {
  const start = typeof n.attrs?.start === 'number' ? n.attrs.start : 1;
  return (n.content ?? [])
    .map((item, i) => {
      const marker = ordered ? `${start + i}. ` : '- ';
      const body = (item.content ?? []).map((c) => block(c, '')).join('\n\n');
      return prefixLines(body || '', marker, ' '.repeat(marker.length));
    })
    .join('\n');
}

function table(n: Node): string {
  const rows = (n.content ?? []).map((r) =>
    (r.content ?? []).map((cell) =>
      (cell.content ?? [])
        .map((c) => (c.type === 'paragraph' ? inline(c.content) : block(c, '')))
        .join(' ')
        .replace(/\n+/g, ' ')
        .replace(/\|/g, '\\|'),
    ),
  );
  if (!rows.length) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r: string[]) => [...r, ...Array(width - r.length).fill('')];
  const [head, ...body] = rows;
  const line = (r: string[]) => `| ${pad(r).join(' | ')} |`;
  return [line(head!), `|${' --- |'.repeat(width)}`, ...body.map(line)].join('\n');
}

/** The block as HTML the converter reads back (roundTrip markers for what has no HTML form). */
const asHtml = (n: Node) =>
  walkContent({ type: 'doc', content: [n] }, { roundTrip: true }).html.replace(/\n\s*\n/g, '\n');

/** Opening and closing tags of a container, from its own rendering, around Markdown content. */
function container(n: Node, content = children(n)): string {
  const [open, close] = asHtml({ ...n, content: [MARK] }).split(MARK_HTML);
  return [open, content, close].filter(Boolean).join('\n\n');
}
const MARK: Node = { type: 'paragraph', content: [{ type: 'text', text: '\u0002' }] };
const MARK_HTML = '<p>\u0002</p>';
const styled = (a: Record<string, unknown>) => !!(a.class || a.align);

function block(n: Node, _indent: string): string {
  const a = n.attrs ?? {};
  if (styled(a) && ['paragraph', 'heading', 'bulletList', 'orderedList', 'image'].includes(n.type))
    return asHtml(n);
  switch (n.type) {
    case 'paragraph':
      return inline(n.content);
    case 'text':
    case 'hardBreak':
      return inline([n]);
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(a.level) || 2));
      return `${'#'.repeat(level)} ${inline(n.content)}`;
    }
    case 'bulletList':
      return list(n, false);
    case 'orderedList':
      return list(n, true);
    case 'listItem':
      return children(n);
    case 'blockquote':
      return prefixLines(children(n), '> ', '> ');
    case 'codeBlock': {
      const code = (n.content ?? []).map((t) => str(t.text)).join('');
      const fence = code.includes('```') ? '~~~~' : '```';
      return `${fence}${str(a.language)}\n${code}\n${fence}`;
    }
    case 'horizontalRule':
      return '---';
    case 'image': {
      // A library image keeps its id, size and srcset only as HTML.
      if (a.caption || a.href || a.mediaId || a.srcset) return asHtml(n);
      const title = str(a.title);
      return `![${escapeText(str(a.alt))}](${linkDest(str(a.src))}${title ? ` "${title.replace(/"/g, '\\"')}"` : ''})`;
    }
    case 'table':
      return table(n);
    case 'callout':
    case 'section':
    case 'details':
    case 'columns':
    case 'column':
    case 'faq':
    case 'faqItem':
      return container(n);
    case 'toc':
    case 'button':
    case 'embed':
    case 'gallery':
    case 'spacer':
    case 'reusableBlock':
      return asHtml(n);
    case 'html':
      return `<mp-html>\n${str(a.html).replace(/\n\s*\n/g, '\n')}\n</mp-html>`;
    default:
      return children(n);
  }
}

export function docToMarkdown(doc: unknown): string {
  if (!doc || typeof doc !== 'object') return '';
  return `${children(doc as Node).trim()}\n`;
}
