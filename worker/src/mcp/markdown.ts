/**
 * Content formats for AI apps. Models write Markdown well and read it cheaply, so it is the default both
 * ways; `html` and `json` (the editor's own document) are there for exact work.
 *
 *  - In:  Markdown → HTML (marked, GFM) → editor document (the importer's converter, plain-HTML mode).
 *  - Out: editor document → Markdown, below. Blocks Markdown has no syntax for (callouts, FAQ, buttons,
 *         columns…) come out as their nearest readable form; `json` keeps everything.
 */
import { htmlToDoc } from '@masterpress/shared/import/html';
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

const CALLOUT_LABEL: Record<string, string> = {
  info: 'NOTE',
  note: 'NOTE',
  success: 'TIP',
  warning: 'WARNING',
  danger: 'CAUTION',
};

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
    case 'link': {
      const href = str(mark.attrs?.href);
      return href ? `[${s}](${linkDest(href)})` : s;
    }
    default:
      return s;
  }
}

const markKey = (n: Node) =>
  (n.marks ?? [])
    .map((m) => `${m.type}:${m.type === 'link' ? str(m.attrs?.href) : ''}`)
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

function block(n: Node, _indent: string): string {
  const a = n.attrs ?? {};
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
      const title = str(a.title);
      const img = `![${escapeText(str(a.alt))}](${linkDest(str(a.src))}${title ? ` "${title.replace(/"/g, '\\"')}"` : ''})`;
      const caption = str(a.caption);
      return caption ? `${img}\n_${escapeText(caption)}_` : img;
    }
    case 'table':
      return table(n);
    case 'callout':
      return prefixLines(`[!${CALLOUT_LABEL[str(a.variant)] ?? 'NOTE'}]\n${children(n)}`, '> ', '> ');
    case 'columns':
    case 'column':
    case 'faq':
      return children(n);
    case 'faqItem':
      return `**${escapeText(str(a.question))}**\n\n${children(n)}`;
    case 'toc':
      return '<!-- table of contents -->';
    case 'button':
      return `[${escapeText(str(a.label))}](${linkDest(str(a.href))})`;
    case 'embed': {
      const id = str(a.id);
      const url =
        a.provider === 'vimeo' ? `https://vimeo.com/${id}` : `https://www.youtube.com/watch?v=${id}`;
      return `[${escapeText(str(a.title) || 'Video')}](${url})`;
    }
    case 'reusableBlock':
      return `<!-- reusable block ${Number(a.ref) || 0} -->`;
    case 'html':
      return str(a.html);
    default:
      return children(n);
  }
}

export function docToMarkdown(doc: unknown): string {
  if (!doc || typeof doc !== 'object') return '';
  return `${children(doc as Node).trim()}\n`;
}
