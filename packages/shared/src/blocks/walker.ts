/**
 * Single-pass content walker.
 *
 * One traversal of the editor's JSON document (Tiptap/ProseMirror shape) does all of:
 *  - validation against a node/mark/attribute ALLOW-LIST (unknown node or mark types are rejected;
 *    unknown attributes are ignored and never emitted),
 *  - sanitized HTML output (escaping by construction, URL protocol allow-list),
 *  - plain-text extraction (FTS, excerpts, analysis) + word count,
 *  - heading outline with stable ids (TOC, jump links),
 *  - link inventory (broken-link checker, internal/external counts),
 *  - image inventory (image sitemap, alt checks), FAQ pairs (FAQPage JSON-LD), video embeds (VideoObject),
 *  - reusable-block references (dependency tracking).
 *
 * It replaces "Zod-validate the tree, then render, then minify, then extract text" (4 passes) with one,
 * which is what keeps the publish path inside the Workers Free 10 ms CPU limit. See tests/perf.
 * Output contains no insignificant whitespace, so there is no minify pass either.
 */
import { escapeHtml, sanitizeUrl, slugify } from '../util/html';

export interface WalkOptions {
  /** Emit `html` blocks verbatim. Only for users with the `unfiltered_html` capability (Admin/Super Admin). */
  allowRawHtml?: boolean;
  /** Hostnames treated as internal for link classification. */
  siteHosts?: readonly string[];
  /** Pre-rendered reusable blocks by id. Missing ids render nothing. */
  blocks?: ReadonlyMap<number, string>;
  /** First N images are rendered eager with fetchpriority=high (LCP candidate). Default 0. */
  eagerImages?: number;
  /** Heading levels included in [toc] blocks. Default [2, 3]. */
  tocLevels?: readonly number[];
  maxNodes?: number;
  maxDepth?: number;
}

export interface Heading {
  level: number;
  text: string;
  id: string;
}
export interface LinkRef {
  href: string;
  internal: boolean;
}
export interface ImageRef {
  src: string;
  alt: string;
  mediaId: number | null;
  width: number | null;
  height: number | null;
}
export interface FaqPair {
  question: string;
  answer: string;
}
export interface VideoRef {
  provider: 'youtube' | 'vimeo';
  id: string;
  title: string;
}

export interface WalkResult {
  html: string;
  text: string;
  wordCount: number;
  headings: Heading[];
  links: LinkRef[];
  images: ImageRef[];
  faq: FaqPair[];
  videos: VideoRef[];
  blockRefs: number[];
  droppedRawHtml: boolean;
}

export class ContentError extends Error {
  constructor(
    message: string,
    readonly path: string,
  ) {
    super(`${message} at ${path}`);
    this.name = 'ContentError';
  }
}

type JsonNode = {
  type?: unknown;
  attrs?: Record<string, unknown>;
  content?: unknown;
  text?: unknown;
  marks?: unknown;
};

const TOC_PLACEHOLDER = '\u0001TOC\u0001';
const CALLOUT_VARIANTS = new Set(['info', 'note', 'success', 'warning', 'danger']);
const REL_TOKENS = new Set(['nofollow', 'sponsored', 'ugc', 'noopener', 'noreferrer']);
const LANG_RE = /^[a-z0-9+#-]{1,20}$/i;
const VIDEO_ID_RE = /^[\w-]{4,32}$/;
const SRCSET_RE = /^[\w\-./:,%?=&() ]{1,2000}$/; // srcset or sizes (media conditions need parentheses)
const MAX_TEXT = 100_000;

function intAttr(v: unknown, min: number, max: number): number | null {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) return null;
  return v;
}
function strAttr(v: unknown, max = 1000): string {
  return typeof v === 'string' ? (v.length > max ? v.slice(0, max) : v) : '';
}

class Walker {
  private html = '';
  private textParts: string[] = [];
  private nodes = 0;
  private headingIds = new Map<string, number>();
  private linkSet = new Set<string>();
  private imageCount = 0;
  private hasToc = false;
  private readonly path: (string | number)[] = [];

  readonly headings: Heading[] = [];
  readonly links: LinkRef[] = [];
  readonly images: ImageRef[] = [];
  readonly faq: FaqPair[] = [];
  readonly videos: VideoRef[] = [];
  readonly blockRefs: number[] = [];
  droppedRawHtml = false;

  private readonly maxNodes: number;
  private readonly maxDepth: number;
  private readonly hosts: ReadonlySet<string>;

  constructor(private readonly opt: WalkOptions) {
    this.maxNodes = opt.maxNodes ?? 100_000;
    this.maxDepth = opt.maxDepth ?? 40;
    this.hosts = new Set((opt.siteHosts ?? []).map((h) => h.toLowerCase()));
  }

  fail(msg: string): never {
    throw new ContentError(msg, this.path.length ? this.path.join('.') : 'root');
  }

  run(doc: unknown): WalkResult {
    if (!doc || typeof doc !== 'object' || (doc as JsonNode).type !== 'doc')
      this.fail('Document must be {type:"doc"}');
    this.children(doc as JsonNode, 0);
    let html = this.html;
    if (this.hasToc) html = html.split(TOC_PLACEHOLDER).join(this.tocHtml());
    const text = this.textParts.join('').trim();
    return {
      html,
      text,
      wordCount: countWords(text),
      headings: this.headings,
      links: this.links,
      images: this.images,
      faq: this.faq,
      videos: this.videos,
      blockRefs: this.blockRefs,
      droppedRawHtml: this.droppedRawHtml,
    };
  }

  private children(n: JsonNode, depth: number): void {
    const c = n.content;
    if (c === undefined) return;
    if (!Array.isArray(c)) this.fail('content must be an array');
    if (depth > this.maxDepth) this.fail('Document nested too deeply');
    for (let i = 0; i < c.length; i++) {
      this.path.push(i);
      this.node(c[i] as JsonNode, depth + 1);
      this.path.pop();
    }
  }

  /** Emit the children and return the plain text they produced. */
  private childrenText(n: JsonNode, depth: number): string {
    const start = this.textParts.length;
    this.children(n, depth);
    return this.textParts.slice(start).join('');
  }

  private node(n: JsonNode, depth: number): void {
    if (++this.nodes > this.maxNodes) this.fail('Document has too many nodes');
    if (!n || typeof n !== 'object') this.fail('Invalid node');
    const a = n.attrs ?? {};
    switch (n.type) {
      case 'text':
        return this.textNode(n);
      case 'paragraph': {
        if (!Array.isArray(n.content) || n.content.length === 0) return; // no empty <p>
        this.html += '<p>';
        this.children(n, depth);
        this.html += '</p>';
        this.textParts.push('\n');
        return;
      }
      case 'heading': {
        // H1 is reserved for the post title (one H1 per page); content headings start at H2.
        const level = Math.max(2, intAttr(a.level, 1, 6) ?? 2);
        // Render the inner content into a side buffer: the id depends on the heading text.
        const outer = this.html;
        this.html = '';
        const text = this.childrenText(n, depth).trim();
        const id = this.headingId(strAttr(a.id, 100) || text);
        this.html = `${outer}<h${level} id="${id}">${this.html}</h${level}>`;
        this.headings.push({ level, text, id });
        this.textParts.push('\n');
        return;
      }
      case 'bulletList':
        return this.wrap(n, depth, '<ul>', '</ul>');
      case 'orderedList': {
        const start = intAttr(a.start, 0, 1_000_000);
        return this.wrap(n, depth, start !== null && start !== 1 ? `<ol start="${start}">` : '<ol>', '</ol>');
      }
      case 'listItem':
        this.wrap(n, depth, '<li>', '</li>');
        return;
      case 'blockquote':
        return this.wrap(n, depth, '<blockquote>', '</blockquote>');
      case 'codeBlock': {
        const lang = typeof a.language === 'string' && LANG_RE.test(a.language) ? a.language : '';
        this.html += lang ? `<pre><code class="language-${lang}">` : '<pre><code>';
        const c = n.content;
        if (c !== undefined) {
          if (!Array.isArray(c)) this.fail('content must be an array');
          for (const t of c as JsonNode[]) {
            if (t?.type !== 'text' || typeof t.text !== 'string')
              this.fail('codeBlock may only contain text');
            this.html += escapeHtml(t.text);
            this.textParts.push(t.text);
          }
        }
        this.html += '</code></pre>';
        this.textParts.push('\n');
        return;
      }
      case 'horizontalRule':
        this.html += '<hr>';
        return;
      case 'hardBreak':
        this.html += '<br>';
        this.textParts.push('\n');
        return;
      case 'image':
        return this.image(a);
      case 'table':
        return this.wrap(n, depth, '<div class="mp-table"><table><tbody>', '</tbody></table></div>');
      case 'tableRow':
        return this.wrap(n, depth, '<tr>', '</tr>');
      case 'tableHeader':
      case 'tableCell': {
        const tag = n.type === 'tableHeader' ? 'th' : 'td';
        const cs = intAttr(a.colspan, 2, 100);
        const rs = intAttr(a.rowspan, 2, 100);
        this.html += `<${tag}${cs ? ` colspan="${cs}"` : ''}${rs ? ` rowspan="${rs}"` : ''}>`;
        this.children(n, depth);
        this.html += `</${tag}>`;
        this.textParts.push(' ');
        return;
      }
      case 'callout': {
        const v = typeof a.variant === 'string' && CALLOUT_VARIANTS.has(a.variant) ? a.variant : 'info';
        return this.wrap(n, depth, `<aside class="mp-callout mp-callout--${v}">`, '</aside>');
      }
      case 'columns': {
        const count = intAttr(a.count, 2, 4) ?? 2;
        return this.wrap(n, depth, `<div class="mp-cols mp-cols--${count}">`, '</div>');
      }
      case 'column':
        return this.wrap(n, depth, '<div class="mp-col">', '</div>');
      case 'faq':
        return this.wrap(n, depth, '<section class="mp-faq">', '</section>');
      case 'faqItem': {
        const q = strAttr(a.question, 500).trim();
        if (!q) this.fail('faqItem requires a question');
        this.html += `<details class="mp-faq__item"><summary>${escapeHtml(q)}</summary><div class="mp-faq__answer">`;
        this.textParts.push(q, '\n');
        const answer = this.childrenText(n, depth).trim();
        this.html += '</div></details>';
        this.faq.push({ question: q, answer });
        return;
      }
      case 'toc':
        this.hasToc = true;
        this.html += TOC_PLACEHOLDER;
        return;
      case 'button': {
        const href = sanitizeUrl(a.href);
        const label = strAttr(a.label, 200);
        if (!href || !label) this.fail('button requires a safe href and a label');
        const variant = a.variant === 'secondary' ? 'secondary' : 'primary';
        this.html += `<p class="mp-button-wrap"><a class="mp-button mp-button--${variant}" href="${escapeHtml(href)}">${escapeHtml(label)}</a></p>`;
        this.trackLink(href);
        this.textParts.push(label, '\n');
        return;
      }
      case 'embed':
        return this.embed(a);
      case 'reusableBlock': {
        const ref = intAttr(a.ref, 1, Number.MAX_SAFE_INTEGER);
        if (ref === null) this.fail('reusableBlock requires a numeric ref');
        this.blockRefs.push(ref);
        this.html += this.opt.blocks?.get(ref) ?? '';
        return;
      }
      case 'html': {
        if (this.opt.allowRawHtml) this.html += strAttr(a.html, MAX_TEXT);
        else this.droppedRawHtml = true;
        return;
      }
      default:
        this.fail(`Unsupported node type ${JSON.stringify(n.type)}`);
    }
  }

  private wrap(n: JsonNode, depth: number, open: string, close: string): void {
    this.html += open;
    this.children(n, depth);
    this.html += close;
  }

  private textNode(n: JsonNode): void {
    const t = n.text;
    if (typeof t !== 'string' || t.length > MAX_TEXT) this.fail('text node requires a string');
    this.textParts.push(t);
    const marks = n.marks;
    if (marks === undefined || (Array.isArray(marks) && marks.length === 0)) {
      this.html += escapeHtml(t);
      return;
    }
    if (!Array.isArray(marks)) this.fail('marks must be an array');
    let open = '';
    let close = '';
    for (const m of marks as JsonNode[]) {
      const [o, c] = this.mark(m);
      open += o;
      close = c + close;
    }
    this.html += open + escapeHtml(t) + close;
  }

  private mark(m: JsonNode): [string, string] {
    switch (m?.type) {
      case 'bold':
        return ['<strong>', '</strong>'];
      case 'italic':
        return ['<em>', '</em>'];
      case 'underline':
        return ['<u>', '</u>'];
      case 'strike':
        return ['<s>', '</s>'];
      case 'code':
        return ['<code>', '</code>'];
      case 'subscript':
        return ['<sub>', '</sub>'];
      case 'superscript':
        return ['<sup>', '</sup>'];
      case 'highlight':
        return ['<mark>', '</mark>'];
      case 'link': {
        const a = m.attrs ?? {};
        const href = sanitizeUrl(a.href);
        if (!href) return ['', '']; // unsafe link: keep the text, drop the link
        const internal = this.trackLink(href);
        const rel = new Set<string>();
        if (typeof a.rel === 'string') for (const r of a.rel.split(/\s+/)) if (REL_TOKENS.has(r)) rel.add(r);
        const blank = a.target === '_blank';
        if (blank) rel.add('noopener');
        if (!internal && /^https?:/i.test(href)) rel.add('noopener');
        const relAttr = rel.size ? ` rel="${[...rel].join(' ')}"` : '';
        return [`<a href="${escapeHtml(href)}"${blank ? ' target="_blank"' : ''}${relAttr}>`, '</a>'];
      }
      default:
        this.fail(`Unsupported mark type ${JSON.stringify(m?.type)}`);
    }
  }

  private trackLink(href: string): boolean {
    let internal = true;
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
      internal = false;
      if (/^https?:\/\//i.test(href)) {
        const host = href
          .slice(href.indexOf('//') + 2)
          .split(/[/?#:]/, 1)[0]!
          .toLowerCase();
        internal = this.hosts.has(host);
      }
    }
    if (!this.linkSet.has(href)) {
      this.linkSet.add(href);
      this.links.push({ href, internal });
    }
    return internal;
  }

  private image(a: Record<string, unknown>): void {
    const src = sanitizeUrl(a.src);
    if (!src) this.fail('image requires a safe src');
    const alt = strAttr(a.alt, 500);
    const w = intAttr(a.width, 1, 20_000);
    const h = intAttr(a.height, 1, 20_000);
    const title = strAttr(a.title, 300);
    const caption = strAttr(a.caption, 1000);
    const srcset = typeof a.srcset === 'string' && SRCSET_RE.test(a.srcset) ? a.srcset : '';
    const sizes = typeof a.sizes === 'string' && SRCSET_RE.test(a.sizes) ? a.sizes : '';
    const eager = this.imageCount++ < (this.opt.eagerImages ?? 0);
    let img = `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"`;
    if (w && h) img += ` width="${w}" height="${h}"`;
    if (srcset) img += ` srcset="${escapeHtml(srcset)}"${sizes ? ` sizes="${escapeHtml(sizes)}"` : ''}`;
    if (title) img += ` title="${escapeHtml(title)}"`;
    img += eager ? ' fetchpriority="high" decoding="async">' : ' loading="lazy" decoding="async">';
    this.html += caption
      ? `<figure class="mp-image">${img}<figcaption>${escapeHtml(caption)}</figcaption></figure>`
      : `<figure class="mp-image">${img}</figure>`;
    if (caption) this.textParts.push(caption, '\n');
    this.images.push({
      src,
      alt,
      mediaId: intAttr(a.mediaId, 1, Number.MAX_SAFE_INTEGER),
      width: w,
      height: h,
    });
  }

  private embed(a: Record<string, unknown>): void {
    const provider = a.provider;
    const id = a.id;
    if ((provider !== 'youtube' && provider !== 'vimeo') || typeof id !== 'string' || !VIDEO_ID_RE.test(id)) {
      this.fail('embed requires provider youtube|vimeo and a valid id');
    }
    const title = strAttr(a.title, 300) || 'Video';
    const url = provider === 'youtube' ? `https://www.youtube.com/watch?v=${id}` : `https://vimeo.com/${id}`;
    // Zero-JS facade: a styled link. No third-party iframe until the visitor chooses to leave the page.
    this.html += `<p class="mp-embed mp-embed--${provider}"><a href="${url}" rel="noopener"><span>${escapeHtml(title)}</span></a></p>`;
    this.videos.push({ provider, id, title });
    this.trackLink(url);
    this.textParts.push(title, '\n');
  }

  private headingId(source: string): string {
    const base = slugify(source, 60) || 'section';
    const n = this.headingIds.get(base) ?? 0;
    this.headingIds.set(base, n + 1);
    return n === 0 ? base : `${base}-${n + 1}`;
  }

  private tocHtml(): string {
    const levels = new Set(this.opt.tocLevels ?? [2, 3]);
    const items = this.headings.filter((h) => levels.has(h.level));
    if (items.length === 0) return '';
    const min = Math.min(...items.map((h) => h.level));
    let out = '<nav class="mp-toc" aria-label="Table of contents"><ol>';
    let depth = 0;
    let first = true;
    for (const h of items) {
      const d = h.level - min;
      if (first) {
        first = false;
      } else if (d > depth) {
        out += '<ol>'.repeat(d - depth);
      } else {
        out += '</li>';
        if (d < depth) out += '</ol></li>'.repeat(depth - d);
      }
      depth = d;
      out += `<li><a href="#${h.id}">${escapeHtml(h.text)}</a>`;
    }
    out += '</li>';
    out += '</ol></li>'.repeat(depth);
    return `${out}</ol></nav>`;
  }
}

/** Words = whitespace-separated runs; CJK ideographs/kana count one word each. */
export function countWords(text: string): number {
  let words = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c <= 32 || c === 0xa0) {
      inWord = false;
    } else if ((c >= 0x3040 && c <= 0x30ff) || (c >= 0x4e00 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af)) {
      words++;
      inWord = false;
    } else if (!inWord) {
      words++;
      inWord = true;
    }
  }
  return words;
}

export function walkContent(doc: unknown, options: WalkOptions = {}): WalkResult {
  return new Walker(options).run(doc);
}
