/**
 * WordPress post HTML → masterPress document (the Tiptap/ProseMirror JSON the editor and the walker share).
 *
 * Handles what WordPress actually stores:
 *  - classic content (no <p>, paragraphs are blank lines): `wpautop` first, as WordPress does on output;
 *  - block-editor content: block delimiters are comments and are skipped (dynamic blocks have no HTML
 *    and are reported);
 *  - core shortcodes: [caption], [gallery], [embed], [video], [audio]; others are left as text and reported;
 *  - oEmbed lines (a YouTube/Vimeo URL alone in a paragraph) become video embeds.
 *
 * Output uses only node and mark types the editor offers, so an imported post opens in the editor
 * unchanged. WordPress layout (columns, groups, covers) is flattened, because its classes belong to the old
 * theme. Plain HTML (`source: 'html'`) keeps its structure: section/article/div with a class or id,
 * <details>, class names, alignment, links around images and blocks, and our own blocks as they render.
 * Pure and DOM-free: runs in a Web Worker, Node and the Workers runtime alike.
 */
import { cleanClass, ID_RE } from '../blocks/walker';
import { parseVideoUrl, sanitizeUrl } from '../util/html';

// ── HTML entities ──

const LATIN1 = [
  'nbsp',
  'iexcl',
  'cent',
  'pound',
  'curren',
  'yen',
  'brvbar',
  'sect',
  'uml',
  'copy',
  'ordf',
  'laquo',
  'not',
  'shy',
  'reg',
  'macr',
  'deg',
  'plusmn',
  'sup2',
  'sup3',
  'acute',
  'micro',
  'para',
  'middot',
  'cedil',
  'sup1',
  'ordm',
  'raquo',
  'frac14',
  'frac12',
  'frac34',
  'iquest',
  'Agrave',
  'Aacute',
  'Acirc',
  'Atilde',
  'Auml',
  'Aring',
  'AElig',
  'Ccedil',
  'Egrave',
  'Eacute',
  'Ecirc',
  'Euml',
  'Igrave',
  'Iacute',
  'Icirc',
  'Iuml',
  'ETH',
  'Ntilde',
  'Ograve',
  'Oacute',
  'Ocirc',
  'Otilde',
  'Ouml',
  'times',
  'Oslash',
  'Ugrave',
  'Uacute',
  'Ucirc',
  'Uuml',
  'Yacute',
  'THORN',
  'szlig',
  'agrave',
  'aacute',
  'acirc',
  'atilde',
  'auml',
  'aring',
  'aelig',
  'ccedil',
  'egrave',
  'eacute',
  'ecirc',
  'euml',
  'igrave',
  'iacute',
  'icirc',
  'iuml',
  'eth',
  'ntilde',
  'ograve',
  'oacute',
  'ocirc',
  'otilde',
  'ouml',
  'divide',
  'oslash',
  'ugrave',
  'uacute',
  'ucirc',
  'uuml',
  'yacute',
  'thorn',
  'yuml',
];
const NAMED: Record<string, number> = {
  amp: 38,
  lt: 60,
  gt: 62,
  quot: 34,
  apos: 39,
  hellip: 0x2026,
  mdash: 0x2014,
  ndash: 0x2013,
  lsquo: 0x2018,
  rsquo: 0x2019,
  sbquo: 0x201a,
  ldquo: 0x201c,
  rdquo: 0x201d,
  bdquo: 0x201e,
  lsaquo: 0x2039,
  rsaquo: 0x203a,
  trade: 0x2122,
  bull: 0x2022,
  euro: 0x20ac,
  dagger: 0x2020,
  Dagger: 0x2021,
  permil: 0x2030,
  prime: 0x2032,
  Prime: 0x2033,
  larr: 0x2190,
  uarr: 0x2191,
  rarr: 0x2192,
  darr: 0x2193,
  harr: 0x2194,
  minus: 0x2212,
  le: 0x2264,
  ge: 0x2265,
  ne: 0x2260,
  infin: 0x221e,
  thinsp: 0x2009,
  ensp: 0x2002,
  emsp: 0x2003,
  zwj: 0x200d,
  zwnj: 0x200c,
  hearts: 0x2665,
  spades: 0x2660,
  clubs: 0x2663,
  diams: 0x2666,
  OElig: 0x152,
  oelig: 0x153,
  Scaron: 0x160,
  scaron: 0x161,
  Yuml: 0x178,
  fnof: 0x192,
  circ: 0x2c6,
  tilde: 0x2dc,
};
LATIN1.forEach((name, i) => {
  NAMED[name] = 160 + i;
});

export function decodeHtmlEntities(s: string): string {
  if (s.indexOf('&') === -1) return s;
  return s.replace(/&(#[xX][0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z][a-zA-Z0-9]{1,31});?/g, (m, ref: string) => {
    let cp: number | undefined;
    if (ref[0] === '#')
      cp = ref[1] === 'x' || ref[1] === 'X' ? Number.parseInt(ref.slice(2), 16) : Number(ref.slice(1));
    else cp = NAMED[ref];
    if (cp === undefined || !(cp > 0 && cp <= 0x10ffff) || (cp >= 0xd800 && cp <= 0xdfff)) return m;
    return String.fromCodePoint(cp);
  });
}

/** Text of an HTML fragment (tags removed, entities decoded, whitespace collapsed). */
export function htmlToText(html: string): string {
  return decodeHtmlEntities(html.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, ' '))
    .replace(/[ \t\n\r\f]+/g, ' ')
    .trim();
}

// ── wpautop (port of WordPress's formatting.php, the parts that matter for stored content) ──

const ALLBLOCKS =
  '(?:table|thead|tfoot|caption|col|colgroup|tbody|tr|td|th|div|dl|dd|dt|ul|ol|li|pre|form|map|area|blockquote|address|style|p|h[1-6]|hr|fieldset|legend|section|article|aside|hgroup|header|footer|nav|figure|figcaption|details|menu|summary)';

export function wpautop(input: string, br = true): string {
  if (input.trim() === '') return '';
  let text = `${input}\n`;
  const pres: string[] = [];
  if (text.includes('<pre')) {
    text = text.replace(/<pre[\s\S]*?<\/pre>/gi, (m) => {
      pres.push(m);
      return `<pre wp-pre-tag-${pres.length - 1}></pre>`;
    });
  }
  text = text.replace(/<br\s*\/?>\s*<br\s*\/?>/gi, '\n\n');
  text = text.replace(new RegExp(`(<${ALLBLOCKS}[\\s/>])`, 'gi'), '\n\n$1');
  text = text.replace(new RegExp(`(</${ALLBLOCKS}>)`, 'gi'), '$1\n\n');
  text = text.replace(/<hr\s*?\/?>/gi, '<hr />\n\n');
  text = text.replace(/\r\n|\r/g, '\n');
  text = text.replace(/\s*<option/g, '<option').replace(/<\/option>\s*/g, '</option>');
  text = text.replace(/\n\n+/g, '\n\n');
  text = text
    .split(/\n\s*\n/)
    .filter((p) => p.trim() !== '')
    .map((p) => `<p>${p.trim()}</p>\n`)
    .join('');
  text = text.replace(/<p>\s*<\/p>/g, '');
  text = text.replace(/<p>([^<]+)<\/(div|address|form)>/gi, '<p>$1</p></$2>');
  text = text.replace(new RegExp(`<p>\\s*(</?${ALLBLOCKS}[^>]*>)\\s*</p>`, 'gi'), '$1');
  text = text.replace(/<p>(<li.+?)<\/p>/gi, '$1');
  text = text.replace(/<p><blockquote([^>]*)>/gi, '<blockquote$1><p>');
  text = text.replace(/<\/blockquote><\/p>/gi, '</p></blockquote>');
  text = text.replace(new RegExp(`<p>\\s*(</?${ALLBLOCKS}[^>]*>)`, 'gi'), '$1');
  text = text.replace(new RegExp(`(</?${ALLBLOCKS}[^>]*>)\\s*</p>`, 'gi'), '$1');
  if (br) {
    text = text.replace(/<br>|<br\/>/gi, '<br />');
    text = text.replace(/(<br \/>)?\s*\n/g, (m, b) => (b ? m : '<br />\n'));
  }
  text = text.replace(new RegExp(`(</?${ALLBLOCKS}[^>]*>)\\s*<br />`, 'gi'), '$1');
  text = text.replace(/<br \/>(\s*<\/?(?:p|li|div|dl|dd|dt|th|pre|td|ul|ol)[^>]*>)/gi, '$1');
  text = text.replace(/\n<\/p>$/g, '</p>');
  if (pres.length) text = text.replace(/<pre wp-pre-tag-(\d+)><\/pre>/g, (_, i) => pres[Number(i)]!);
  return text;
}

// ── shortcodes ──

export function shortcodeAttrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([\w-]+)\s*=\s*"([^"]*)"|([\w-]+)\s*=\s*'([^']*)'|([\w-]+)\s*=\s*([^\s'"]+)|"([^"]*)"|(\S+)/g;
  let i = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m[1]) out[m[1].toLowerCase()] = m[2]!;
    else if (m[3]) out[m[3].toLowerCase()] = m[4]!;
    else if (m[5]) out[m[5].toLowerCase()] = m[6]!;
    else out[String(i++)] = (m[7] ?? m[8])!;
  }
  return out;
}

const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/**
 * Rewrites the core shortcodes into HTML the converter understands; returns the names of any other
 * shortcodes found (left in place as text).
 */
function expandShortcodes(html: string, warn: (k: string) => void): string {
  // Enclosing [caption]…[/caption] (WordPress 2.6+ form, and the older caption="" attribute).
  let out = html.replace(/\[caption([^\]]*)\]([\s\S]*?)\[\/caption\]/gi, (_, a: string, inner: string) => {
    const attrs = shortcodeAttrs(a);
    const m = /^\s*((?:<a [^>]*>\s*)?<img [^>]*>(?:\s*<\/a>)?)([\s\S]*)$/i.exec(inner);
    const img = m ? m[1]! : inner;
    const caption = (m ? m[2]!.trim() : '') || attrs.caption || '';
    return `<figure class="wp-caption">${img}${caption ? `<figcaption>${caption}</figcaption>` : ''}</figure>`;
  });
  out = out.replace(
    /\[(?:embed|youtube|vimeo)(?:\s[^\]]*)?\]([\s\S]*?)\[\/(?:embed|youtube|vimeo)\]/gi,
    (_, url: string) => `\n\n${url.trim()}\n\n`,
  );
  out = out.replace(
    /\[(youtube|vimeo)\s+(https?:\/\/[^\s\]]+)[^\]]*\]/gi,
    (_, _n, url: string) => `\n\n${url}\n\n`,
  );
  out = out.replace(/\[gallery([^\]]*)\]/gi, (_, a: string) => {
    const attrs = shortcodeAttrs(a);
    const ids = (attrs.ids ?? attrs.include ?? '')
      .split(',')
      .map((x) => Number(x.trim()))
      .filter((x) => x > 0);
    const exclude = new Set((attrs.exclude ?? '').split(',').map((x) => Number(x.trim())));
    const list = ids.length ? ids.join(',') : 'post';
    return `<div data-mp-gallery="${escAttr(list)}" data-mp-exclude="${escAttr([...exclude].filter((x) => x > 0).join(','))}"></div>`;
  });
  out = out.replace(/\[(video|audio)([^\]]*)\](?:[\s\S]*?\[\/\1\])?/gi, (_, kind: string, a: string) => {
    const attrs = shortcodeAttrs(a);
    const src =
      attrs.src ??
      attrs.mp4 ??
      attrs.m4v ??
      attrs.webm ??
      attrs.ogv ??
      attrs.mp3 ??
      attrs.ogg ??
      attrs.wav ??
      attrs.m4a ??
      attrs['0'] ??
      '';
    warn(`${kind.toLowerCase()}-file`);
    if (!src) return '';
    // A YouTube/Vimeo URL in [video] still becomes an embed via the bare-URL rule.
    return parseVideoUrl(src) ? `\n\n${src}\n\n` : `<p><a href="${escAttr(src)}">${escAttr(src)}</a></p>`;
  });
  // Anything else that looks like a shortcode stays as text and is reported. "Looks like" = has
  // attributes, encloses content, or stands alone on its line; "[sic]" in a sentence is prose.
  const shortcode =
    /\[([a-z][\w-]{1,40})\s+[\w-]+\s*=|\[([a-z][\w-]{1,40})(?:\s[^\]]*)?\][^[]*\[\/\2\]|(?:^|\n|<p>)\s*\[([a-z][\w-]{1,40})\s*\/?\]\s*(?=$|\n|<\/p>)/gi;
  for (const m of out.matchAll(shortcode)) {
    const name = (m[1] ?? m[2] ?? m[3])!.toLowerCase();
    warn(`shortcode:${name}`);
  }
  return out;
}

// ── HTML tokenizer (lenient, HTML5-ish implied end tags) ──

interface HEl {
  tag: string;
  attrs: Record<string, string>;
  children: HNode[];
}
type HNode = HEl | string;

const VOID = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);
const RAW_TEXT = new Set([
  'mp-html',
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
  'noscript',
  'template',
  'svg',
  'math',
]);
/** Opening one of these closes an open <p> (HTML parsing rules, simplified). */
const CLOSES_P = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'details',
  'div',
  'dl',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'main',
  'menu',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'ul',
]);

function parseHtml(src: string): HEl {
  const root: HEl = { tag: '#root', attrs: {}, children: [] };
  const stack: HEl[] = [root];
  const top = () => stack.at(-1)!;
  const closeTo = (tag: string, stopAt: readonly string[] = []) => {
    for (let k = stack.length - 1; k > 0; k--) {
      const t = stack[k]!.tag;
      if (t === tag) {
        stack.length = k;
        return true;
      }
      if (stopAt.includes(t)) return false;
    }
    return false;
  };
  let i = 0;
  const n = src.length;
  while (i < n) {
    const lt = src.indexOf('<', i);
    const end = lt === -1 ? n : lt;
    if (end > i) top().children.push(decodeHtmlEntities(src.slice(i, end)));
    if (lt === -1) break;
    i = lt;
    if (src.startsWith('<!--', i)) {
      const e = src.indexOf('-->', i + 4);
      i = e === -1 ? n : e + 3;
      continue;
    }
    if (src[i + 1] === '!' || src[i + 1] === '?') {
      const e = src.indexOf('>', i);
      i = e === -1 ? n : e + 1;
      continue;
    }
    const close = src[i + 1] === '/';
    const nameMatch = /^[a-zA-Z][a-zA-Z0-9:-]*/.exec(src.slice(i + (close ? 2 : 1), i + 40));
    if (!nameMatch) {
      top().children.push('<');
      i++;
      continue;
    }
    const tag = nameMatch[0].toLowerCase();
    let j = i + (close ? 2 : 1) + nameMatch[0].length;
    // attributes up to the closing ">", honoring quotes
    let quote = '';
    const attrStart = j;
    for (; j < n; j++) {
      const c = src[j];
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
    }
    const rawAttrs = src.slice(attrStart, j);
    i = j + 1;
    if (close) {
      if (tag === 'p' && !stack.some((s) => s.tag === 'p')) continue;
      closeTo(tag);
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const m of rawAttrs.matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g))
      attrs[m[1]!.toLowerCase()] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '');
    if (CLOSES_P.has(tag))
      closeTo('p', ['div', 'li', 'td', 'th', 'blockquote', 'figure', 'section', 'article']);
    if (tag === 'li') closeTo('li', ['ul', 'ol']);
    if (tag === 'dt' || tag === 'dd') closeTo(tag === 'dt' ? 'dd' : 'dt', ['dl']) || closeTo(tag, ['dl']);
    if (tag === 'tr') closeTo('tr', ['table', 'thead', 'tbody', 'tfoot']);
    if (tag === 'td' || tag === 'th') closeTo('td', ['tr', 'table']) || closeTo('th', ['tr', 'table']);
    if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot') {
      closeTo('thead', ['table']) || closeTo('tbody', ['table']) || closeTo('tfoot', ['table']);
    }
    const el: HEl = { tag, attrs, children: [] };
    top().children.push(el);
    if (RAW_TEXT.has(tag)) {
      const e = src.toLowerCase().indexOf(`</${tag}`, i);
      const body = src.slice(i, e === -1 ? n : e);
      if (tag === 'mp-html') el.children.push(body.trim());
      else if (tag === 'textarea' || tag === 'title') el.children.push(decodeHtmlEntities(body));
      i = e === -1 ? n : src.indexOf('>', e) + 1 || n;
      continue;
    }
    if (!VOID.has(tag) && !rawAttrs.trimEnd().endsWith('/')) stack.push(el);
  }
  return root;
}

// ── document model ──

export interface PMMark {
  type: string;
  attrs?: Record<string, unknown>;
}
export interface PMNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: PMNode[];
  text?: string;
  marks?: PMMark[];
}

export interface ImportImage {
  src: string;
  alt?: string | null;
  mediaId?: number | null;
  width?: number | null;
  height?: number | null;
  srcset?: string | null;
  sizes?: string | null;
}

export interface ConvertOptions {
  /** The imported media for an image URL (null keeps the original URL). */
  image?: (src: string) => ImportImage | null;
  /** The imported media for a WordPress attachment id ([gallery ids], gallery blocks). */
  attachment?: (wpId: number) => ImportImage | null;
  /** Attachment ids of this post, for a [gallery] without ids. */
  postAttachments?: number[];
  /** Rewrites link targets (the old site's URLs → root-relative paths). Return null to drop the link. */
  link?: (href: string) => string | null;
  /**
   * 'wordpress' (default): post_content as WordPress stores it (shortcodes, wpautop line breaks).
   * 'html': plain HTML, taken as written (Markdown rendered to HTML, content sent by an AI app).
   */
  source?: 'wordpress' | 'html';
}

export interface ConvertResult {
  doc: { type: 'doc'; content: PMNode[] };
  /** What could not be carried over, with counts: "shortcode:contact-form-7", "block:latest-posts", "iframe"… */
  warnings: Record<string, number>;
}

const BLOCK_TAGS = new Set([
  'mp-html',
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'blockquote',
  'pre',
  'hr',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'caption',
  'figure',
  'figcaption',
  'div',
  'section',
  'article',
  'main',
  'header',
  'footer',
  'aside',
  'nav',
  'center',
  'details',
  'summary',
  'dl',
  'dt',
  'dd',
  'address',
  'form',
  'fieldset',
  'legend',
  'hgroup',
  'menu',
  'iframe',
  'video',
  'audio',
  'object',
  'embed',
  'noscript',
  'script',
  'style',
  'template',
  'svg',
  'math',
  'canvas',
  'select',
  'textarea',
  'input',
  'button',
  'label',
  'picture',
]);
const DROP = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'math',
  'canvas',
  'head',
  'meta',
  'link',
  'title',
]);
const FORM = new Set([
  'form',
  'input',
  'select',
  'textarea',
  'button',
  'option',
  'fieldset',
  'legend',
  'label',
]);
const MARK_TAGS: Record<string, string> = {
  strong: 'bold',
  b: 'bold',
  em: 'italic',
  i: 'italic',
  cite: 'italic',
  dfn: 'italic',
  var: 'italic',
  u: 'underline',
  ins: 'underline',
  s: 'strike',
  strike: 'strike',
  del: 'strike',
  code: 'code',
  kbd: 'code',
  samp: 'code',
  tt: 'code',
  sub: 'subscript',
  sup: 'superscript',
  mark: 'highlight',
};
const MAX_TEXT_NODE = 50_000;
const WS = /[ \t\n\r\f]+/g;

type Inline = PMNode | { hoist: PMNode };

class Converter {
  readonly warnings: Record<string, number> = {};
  constructor(private readonly o: ConvertOptions) {}

  warn(k: string) {
    this.warnings[k] = (this.warnings[k] ?? 0) + 1;
  }

  /**
   * The link around the blocks being converted (<a><h3>…</h3><img></a>). Documents have no block-level
   * links, so it moves onto the text and images inside instead of being lost.
   */
  private link: PMMark | null = null;
  private baseMarks(): PMMark[] {
    return this.link ? [this.link] : [];
  }
  private within<T>(marks: PMMark[], fn: () => T): T {
    const before = this.link;
    this.link = marks.find((m) => m.type === 'link') ?? null;
    try {
      return fn();
    } finally {
      this.link = before;
    }
  }
  private get plain() {
    return this.o.source === 'html';
  }

  /** `class`, `id` and text alignment, for sources whose author wrote them (not old WordPress themes). */
  private attrsOf(el: HEl, own?: RegExp): Record<string, unknown> {
    if (!this.plain) return {};
    const out: Record<string, unknown> = {};
    const names = cleanClass(el.attrs.class).split(' ').filter(Boolean);
    const align =
      /(?:^|;)\s*text-align\s*:\s*(left|center|right|justify)\b/i.exec(el.attrs.style ?? '')?.[1] ??
      el.attrs.align ??
      names.map((c) => /^mp-ta-(\w+)$/.exec(c)?.[1]).find(Boolean);
    if (align && /^(left|center|right|justify)$/i.test(align)) out.align = align.toLowerCase();
    if ((el.attrs.style ?? '').replace(/text-align\s*:[^;]*;?/i, '').trim()) this.warn('style-attribute');
    const cls = names.filter((c) => !/^mp-ta-/.test(c) && !own?.test(c)).join(' ');
    if (cls) out.class = cls;
    if (ID_RE.test(el.attrs.id ?? '')) out.id = el.attrs.id;
    return out;
  }

  /** Our own blocks, written as the HTML they render to (what `get_post` hands out as HTML or Markdown). */
  private known(el: HEl): PMNode[] | null {
    const cls = el.attrs.class ?? '';
    if (el.attrs['data-mp-block'] !== undefined) {
      const ref = Number(el.attrs['data-mp-block']);
      return Number.isInteger(ref) && ref > 0 ? [{ type: 'reusableBlock', attrs: { ref } }] : [];
    }
    if (!cls.includes('mp-')) return null;
    const has = (c: string) => cls.split(/\s+/).includes(c);
    const num = (re: RegExp, d: number) => Number(re.exec(cls)?.[1] ?? d);
    const kids = (e: HEl) => e.children.filter((c): c is HEl => typeof c !== 'string');
    if (has('mp-cols')) {
      const cols = kids(el).map((c) => ({
        type: 'column',
        ...withAttrs(this.attrsOf(c, /^mp-col$/)),
        content: orEmpty(this.blocks(c.children)),
      }));
      if (cols.length < 2) return cols[0]?.content ?? [];
      const count = Math.min(4, Math.max(2, num(/\bmp-cols--(\d)/, cols.length)));
      return [{ type: 'columns', attrs: { ...this.attrsOf(el, /^mp-cols/), count }, content: cols }];
    }
    if (has('mp-callout')) {
      const variant = /\bmp-callout--(info|note|success|warning|danger)\b/.exec(cls)?.[1] ?? 'info';
      return [{ type: 'callout', attrs: { variant }, content: orEmpty(this.blocks(el.children)) }];
    }
    if (has('mp-faq')) {
      const items = kids(el)
        .filter((c) => c.tag === 'details')
        .map((d) => {
          const { summary, body } = this.disclosure(d);
          const keep = summary || d.attrs['data-mp-unfinished'] !== undefined;
          return keep ? { type: 'faqItem', attrs: { question: summary }, content: orEmpty(body) } : null;
        })
        .filter((i) => i !== null);
      return items.length ? [{ type: 'faq', content: items }] : [];
    }
    // The scroll box the site puts around tables.
    if (has('mp-table') && el.tag === 'div') return this.blocks(el.children);
    if (has('mp-toc')) return [{ type: 'toc' }];
    if (has('mp-spacer'))
      return [{ type: 'spacer', attrs: { size: /\bmp-spacer--(s|m|l|xl)\b/.exec(cls)?.[1] ?? 'm' } }];
    if (has('mp-gallery')) {
      const images = this.blocks(el.children).filter((b) => b.type === 'image');
      return images.length
        ? [{ type: 'gallery', attrs: { columns: num(/\bmp-gallery--(\d)/, 3) }, content: images }]
        : [];
    }
    if (has('mp-embed')) {
      const a = kids(el).find((c) => c.tag === 'a');
      const v = a?.attrs.href ? parseVideoUrl(a.attrs.href) : null;
      if (v) {
        const title = textContent(el).trim().slice(0, 300);
        return [{ type: 'embed', attrs: { provider: v.provider, id: v.id, title } }];
      }
    }
    return null;
  }

  /** <details>: its summary as text, and the rest as blocks. */
  private disclosure(el: HEl): { summary: string; body: PMNode[] } {
    const s = el.children.find((c): c is HEl => typeof c !== 'string' && c.tag === 'summary');
    return {
      summary: s ? textContent(s).replace(WS, ' ').trim().slice(0, 500) : '',
      body: this.blocks(el.children.filter((c) => c !== s)),
    };
  }

  /** A paragraph that is only a styled link is a button. */
  private button(el: HEl): PMNode | null {
    const kids = el.children.filter((c) => typeof c !== 'string' || c.trim());
    const a = kids[0];
    if (kids.length !== 1 || !a || typeof a === 'string' || a.tag !== 'a') return null;
    const cls = a.attrs.class ?? '';
    if (!/(?:^|\s)(?:mp-button|wp-block-button__link)(?:\s|$)/.test(cls)) return null;
    const href = this.href(a.attrs.href) ?? '';
    const label = textContent(a).replace(WS, ' ').trim().slice(0, 200);
    if ((!href || !label) && el.attrs['data-mp-unfinished'] === undefined) return null;
    const rel = (a.attrs.rel ?? '')
      .toLowerCase()
      .split(/\s+/)
      .filter((r) => r === 'nofollow' || r === 'sponsored' || r === 'ugc')
      .join(' ');
    const variant = /\bmp-button--(secondary|outline)\b/.exec(cls)?.[1] ?? 'primary';
    return {
      type: 'button',
      attrs: {
        ...this.attrsOf(el, /^(mp-button-wrap|wp-block-button.*)$/),
        href,
        label,
        variant,
        ...(a.attrs.target === '_blank' ? { target: '_blank' } : {}),
        ...(rel ? { rel } : {}),
      },
    };
  }

  /** Block-level content of a list of nodes; runs of inline content become paragraphs. */
  blocks(nodes: HNode[]): PMNode[] {
    const out: PMNode[] = [];
    let run: Inline[] = [];
    const flush = () => {
      if (run.length) out.push(...this.textblock({ type: 'paragraph' }, run));
      run = [];
    };
    for (const nd of nodes) {
      if (typeof nd !== 'string' && BLOCK_TAGS.has(nd.tag)) {
        flush();
        out.push(...this.block(nd));
      } else this.inline(nd, this.baseMarks(), run);
    }
    flush();
    return out;
  }

  private block(el: HEl): PMNode[] {
    const t = el.tag;
    if (DROP.has(t)) {
      if (t === 'script' || (t === 'style' && this.plain)) this.warn(t);
      return [];
    }
    if (t === 'mp-html') {
      const raw = textContent(el);
      return raw ? [{ type: 'html', attrs: { html: raw } }] : [];
    }
    if (t === 'button') return this.blocks(el.children);
    if (FORM.has(t)) {
      this.warn('form');
      return [];
    }
    const known = this.known(el);
    if (known) return known;
    switch (t) {
      case 'p': {
        const button = this.button(el);
        if (button) return [button];
        return this.textblock(
          { type: 'paragraph', ...withAttrs(this.attrsOf(el)) },
          this.inlineOf(el.children),
        );
      }
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6': {
        const level = Math.min(this.plain ? 6 : 4, Math.max(2, Number(t[1])));
        const id = ID_RE.test(el.attrs.id ?? '') ? { id: el.attrs.id } : {};
        return this.textblock(
          { type: 'heading', attrs: { level, ...id, ...this.attrsOf(el) } },
          this.inlineOf(el.children),
        );
      }
      case 'ul':
      case 'ol':
      case 'menu':
        return this.list(el, t === 'ol');
      case 'li':
      case 'dd':
      case 'dt':
      case 'summary':
      case 'caption':
      case 'figcaption':
        return t === 'summary' || t === 'dt'
          ? this.textblock({ type: 'paragraph' }, this.inlineOf(el.children, [{ type: 'bold' }]))
          : this.blocks(el.children);
      case 'blockquote': {
        const content = this.blocks(el.children);
        const { id: _id, ...attrs } = this.attrsOf(el);
        return content.length ? [{ type: 'blockquote', ...withAttrs(attrs), content }] : [];
      }
      case 'pre':
        return this.pre(el);
      case 'hr':
        return [{ type: 'horizontalRule' }];
      case 'table':
        return this.table(el);
      case 'thead':
      case 'tbody':
      case 'tfoot':
      case 'tr':
      case 'td':
      case 'th':
        return this.blocks(el.children);
      case 'figure':
        return this.figure(el);
      case 'iframe':
      case 'video':
      case 'audio':
      case 'object':
      case 'embed':
        return this.media(el);
      case 'details': {
        const { summary, body } = this.disclosure(el);
        if (!summary && !body.length) return [];
        return [
          {
            type: 'details',
            attrs: {
              ...this.attrsOf(el, /^mp-details$/),
              summary: summary || 'Details',
              open: el.attrs.open !== undefined,
            },
            content: orEmpty(body),
          },
        ];
      }
      case 'div':
        if (el.attrs['data-mp-gallery'] !== undefined) return this.gallery(el);
        if (/(?:^|\s)mp-(?:details__body|faq__answer)(?:\s|$)/.test(el.attrs.class ?? ''))
          return this.blocks(el.children);
        return this.section(el);
      case 'section':
      case 'article':
      case 'aside':
      case 'header':
      case 'footer':
      case 'nav':
      case 'main':
        return this.section(el);
      default:
        return this.blocks(el.children);
    }
  }

  /**
   * Layout wrappers. Plain HTML keeps them, with their class and id, so theme CSS still applies; a bare
   * <div> means nothing and is unwrapped. WordPress content is unwrapped: its classes belong to old themes.
   */
  private section(el: HEl): PMNode[] {
    const content = this.blocks(el.children);
    if (!this.plain) return content;
    const attrs = this.attrsOf(el, /^mp-sec--/);
    const cls = el.attrs.class ?? '';
    const tone = /\bmp-sec--(subtle|accent|dark|outline)\b/.exec(cls)?.[1];
    const pad = /\bmp-sec--pad-(s|m|l)\b/.exec(cls)?.[1];
    if (tone) attrs.tone = tone;
    if (pad) attrs.pad = pad;
    if (el.tag === 'div' && !Object.keys(attrs).length) return content;
    // An empty element with a class or id is a hook for CSS or an anchor: keep it.
    if (!content.length && !Object.keys(attrs).length) return [];
    const tag = el.tag === 'main' ? 'div' : el.tag;
    return [{ type: 'section', attrs: { tag, ...attrs }, content: orEmpty(content) }];
  }

  private inlineOf(nodes: HNode[], extra: PMMark[] = []): Inline[] {
    const marks = [...this.baseMarks(), ...extra];
    const run: Inline[] = [];
    for (const nd of nodes) this.inline(nd, marks, run);
    return run;
  }

  private inline(nd: HNode, marks: PMMark[], run: Inline[]): void {
    if (typeof nd === 'string') {
      const text = nd.replace(WS, ' ');
      if (text) run.push(textNode(text, marks));
      return;
    }
    const t = nd.tag;
    if (BLOCK_TAGS.has(t)) {
      // <button>Label</button> inside text is just its label here.
      if (t === 'button') {
        for (const c of nd.children) this.inline(c, marks, run);
        return;
      }
      for (const b of this.within(marks, () => this.block(nd))) run.push({ hoist: b });
      return;
    }
    if (t === 'br') {
      run.push({ type: 'hardBreak' });
      return;
    }
    if (t === 'img') {
      const img = this.within(marks, () => this.image(nd));
      if (img) run.push({ hoist: img });
      return;
    }
    if (t === 'a') {
      const href = this.href(nd.attrs.href);
      if (!href) {
        for (const c of nd.children) this.inline(c, marks, run);
        return;
      }
      const attrs: Record<string, unknown> = { href };
      if (nd.attrs.target === '_blank') attrs.target = '_blank';
      const rel = (nd.attrs.rel ?? '')
        .split(/\s+/)
        .filter((r) => r === 'nofollow' || r === 'sponsored' || r === 'ugc')
        .join(' ');
      if (rel) attrs.rel = rel;
      const cls = this.plain ? cleanClass(nd.attrs.class) : '';
      if (cls) attrs.class = cls;
      const next = [...marks.filter((m) => m.type !== 'link'), { type: 'link', attrs }];
      for (const c of nd.children) this.inline(c, next, run);
      return;
    }
    if (t === 'span' && this.plain) {
      const cls = cleanClass(nd.attrs.class);
      if (nd.attrs.style) this.warn('style-attribute');
      if (cls && !marks.some((m) => m.type === 'span')) {
        const styled = [...marks, { type: 'span', attrs: { class: cls } }];
        for (const c of nd.children) this.inline(c, styled, run);
        return;
      }
    }
    const mark = MARK_TAGS[t];
    const next = mark && !marks.some((m) => m.type === mark) ? [...marks, { type: mark }] : marks;
    for (const c of nd.children) this.inline(c, next, run);
  }

  private href(raw: string | undefined): string | null {
    if (!raw || raw === '#') return null;
    const safe = sanitizeUrl(raw);
    if (!safe) return null;
    return this.o.link ? this.o.link(safe) : safe;
  }

  /**
   * A paragraph or heading from inline content; images and blocks found inside are lifted out after it,
   * splitting the text block where they were. A paragraph that is just a YouTube/Vimeo URL is an embed.
   */
  private textblock(shell: PMNode, run: Inline[]): PMNode[] {
    const out: PMNode[] = [];
    let cur: PMNode[] = [];
    const emit = () => {
      const content = tidy(cur);
      cur = [];
      if (!content.length) return;
      if (shell.type === 'paragraph') {
        const embed = this.bareUrl(content);
        if (embed) {
          out.push(embed);
          return;
        }
      }
      out.push({ ...shell, ...(shell.attrs ? { attrs: { ...shell.attrs } } : {}), content });
    };
    for (const it of run) {
      if ('hoist' in it) {
        emit();
        out.push(it.hoist);
      } else cur.push(it);
    }
    emit();
    return out;
  }

  /** WordPress oEmbed: a URL alone on its line. */
  private bareUrl(content: PMNode[]): PMNode | null {
    if (content.length !== 1 || content[0]!.type !== 'text') return null;
    const n = content[0]!;
    const text = n.text!.trim();
    if (!/^https?:\/\/\S+$/.test(text)) return null;
    const link = n.marks?.find((m) => m.type === 'link');
    if (n.marks?.length && !(n.marks.length === 1 && link && link.attrs?.href === text)) return null;
    const v = parseVideoUrl(text);
    if (v) return { type: 'embed', attrs: { provider: v.provider, id: v.id, title: '' } };
    // Other oEmbed providers (tweets, Spotify…) become a plain link.
    const href = this.href(text);
    return href
      ? { type: 'paragraph', content: [{ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] }] }
      : null;
  }

  private list(el: HEl, ordered: boolean): PMNode[] {
    const items: PMNode[] = [];
    let loose: HNode[] = [];
    const push = (nodes: HNode[]) => {
      const content = this.blocks(nodes);
      if (!content.length) return;
      if (content[0]!.type !== 'paragraph') content.unshift({ type: 'paragraph' });
      items.push({ type: 'listItem', content });
    };
    for (const c of el.children) {
      if (typeof c !== 'string' && c.tag === 'li') {
        if (loose.length) push(loose);
        loose = [];
        push(c.children);
      } else if (typeof c !== 'string' || c.trim()) loose.push(c);
    }
    if (loose.length) push(loose);
    if (!items.length) return [];
    const start = Number(el.attrs.start);
    const { id: _id, ...attrs } = this.attrsOf(el);
    if (ordered && Number.isInteger(start) && start !== 1 && start >= 0) attrs.start = start;
    return [
      {
        type: ordered ? 'orderedList' : 'bulletList',
        ...withAttrs(attrs),
        content: items,
      },
    ];
  }

  private pre(el: HEl): PMNode[] {
    const text = textContent(el).replace(/\r\n?/g, '\n').replace(/\n$/, '');
    if (!text.trim()) return [];
    if (/\bwp-block-verse\b/.test(el.attrs.class ?? '')) {
      // Poetry: keep the line breaks, not a code block.
      const content: PMNode[] = [];
      text.split('\n').forEach((line, i) => {
        if (i) content.push({ type: 'hardBreak' });
        if (line) content.push({ type: 'text', text: line });
      });
      return [{ type: 'paragraph', content }];
    }
    const code = el.children.find((c): c is HEl => typeof c !== 'string' && c.tag === 'code');
    const cls = `${code?.attrs.class ?? ''} ${el.attrs.class ?? ''}`;
    const lang = /(?:^|\s)(?:language|lang)-([a-z0-9+#-]{1,20})/i.exec(cls)?.[1] ?? null;
    return [
      {
        type: 'codeBlock',
        attrs: { language: lang },
        content: splitText(text).map((s) => ({ type: 'text', text: s })),
      },
    ];
  }

  private table(el: HEl): PMNode[] {
    const rows: HEl[] = [];
    const captions: PMNode[] = [];
    const collect = (e: HEl) => {
      for (const c of e.children) {
        if (typeof c === 'string') continue;
        if (c.tag === 'tr') rows.push(c);
        else if (c.tag === 'thead' || c.tag === 'tbody' || c.tag === 'tfoot') collect(c);
        else if (c.tag === 'caption') captions.push(...this.blocks(c.children));
      }
    };
    collect(el);
    const out: PMNode[] = [];
    const tableRows = rows
      .map((r) => {
        const cells = r.children
          .filter((c): c is HEl => typeof c !== 'string' && (c.tag === 'td' || c.tag === 'th'))
          .map((c) => {
            const content = this.blocks(c.children).filter(cellBlock);
            const attrs: Record<string, unknown> = { colspan: 1, rowspan: 1, colwidth: null };
            const cs = Number(c.attrs.colspan);
            const rs = Number(c.attrs.rowspan);
            if (Number.isInteger(cs) && cs > 1 && cs <= 100) attrs.colspan = cs;
            if (Number.isInteger(rs) && rs > 1 && rs <= 100) attrs.rowspan = rs;
            return {
              type: c.tag === 'th' ? 'tableHeader' : 'tableCell',
              attrs,
              content: content.length ? content : [{ type: 'paragraph' }],
            };
          });
        return cells.length ? { type: 'tableRow', content: cells } : null;
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);
    if (tableRows.length) out.push({ type: 'table', content: tableRows });
    out.push(...captions);
    return out;
  }

  private figure(el: HEl): PMNode[] {
    const capEl = el.children.find((c): c is HEl => typeof c !== 'string' && c.tag === 'figcaption');
    const rest = el.children.filter((c) => c !== capEl);
    const body = this.blocks(rest);
    if (!capEl) {
      if (body.length === 1 && body[0]!.type === 'image') this.figureAttrs(el, body[0]!);
      return body;
    }
    const caption = textContent(capEl).replace(WS, ' ').trim();
    const images = body.filter((b) => b.type === 'image');
    if (images.length === 1 && body.length === 1) this.figureAttrs(el, images[0]!);
    if (caption && images.length === 1 && body.length === 1) {
      images[0]!.attrs = { ...images[0]!.attrs, caption: caption.slice(0, 1000) };
      return body;
    }
    return [...body, ...this.blocks(capEl.children)];
  }

  private figureAttrs(el: HEl, img: PMNode) {
    const align = /\bmp-image--(left|center|right|wide|full)\b/.exec(el.attrs.class ?? '')?.[1];
    const cls = this.plain
      ? cleanClass(el.attrs.class)
          .split(' ')
          .filter((c) => c && !/^mp-image/.test(c))
          .join(' ')
      : '';
    if (align) img.attrs = { ...img.attrs, align };
    if (cls) img.attrs = { ...img.attrs, class: cls };
  }

  private gallery(el: HEl): PMNode[] {
    const spec = el.attrs['data-mp-gallery'] ?? '';
    const exclude = new Set((el.attrs['data-mp-exclude'] ?? '').split(',').map(Number));
    const ids = (spec === 'post' ? (this.o.postAttachments ?? []) : spec.split(',').map(Number)).filter(
      (id) => id > 0 && !exclude.has(id),
    );
    const out: PMNode[] = [];
    for (const id of ids) {
      const m = this.o.attachment?.(id);
      if (m) out.push(imageNode(m, {}));
      else this.warn('gallery-image-missing');
    }
    return out;
  }

  private image(el: HEl): PMNode | null {
    const a = el.attrs;
    const id = Number(a['data-mp-attachment'] ?? 0);
    const raw = a.src || a['data-src'] || a['data-lazy-src'] || a['data-orig-file'] || '';
    const mapped = id ? (this.o.attachment?.(id) ?? null) : raw ? (this.o.image?.(raw) ?? null) : null;
    if (!mapped) {
      const src = sanitizeUrl(raw);
      if (!src || /^data:/i.test(src)) {
        this.warn(raw.startsWith('data:') ? 'image-inline-data' : 'image-missing-src');
        return null;
      }
      const own: ImportImage = { src };
      if (this.plain) {
        own.srcset = a.srcset ?? null;
        own.sizes = a.sizes ?? null;
        own.mediaId = Number(a['data-mp-media']) || null;
      }
      return this.linked(imageNode(own, a));
    }
    return this.linked(imageNode(mapped, a));
  }

  private linked(img: PMNode): PMNode {
    const l = this.link?.attrs;
    // WordPress links images to their own file or attachment page by default: that link has no use here.
    if (!l || (!this.plain && isImageFile(String(l.href)))) return img;
    const target = l.target === '_blank' ? { target: '_blank' } : {};
    img.attrs = { ...img.attrs, href: l.href, ...target };
    return img;
  }

  private media(el: HEl): PMNode[] {
    const src =
      el.attrs.src ||
      el.attrs.data ||
      el.children.find((c): c is HEl => typeof c !== 'string' && c.tag === 'source')?.attrs.src ||
      '';
    const v = src ? parseVideoUrl(src.startsWith('//') ? `https:${src}` : src) : null;
    if (v)
      return [
        {
          type: 'embed',
          attrs: { provider: v.provider, id: v.id, title: (el.attrs.title ?? '').slice(0, 200) },
        },
      ];
    if (el.tag === 'video' || el.tag === 'audio') {
      this.warn(`${el.tag}-file`);
      const href = this.href(src);
      return href
        ? [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: src, marks: [{ type: 'link', attrs: { href } }] }],
            },
          ]
        : [];
    }
    this.warn(el.tag === 'iframe' ? 'iframe' : 'object');
    return [];
  }
}

const isImageFile = (href: string) => /\.(?:jpe?g|png|gif|webp|avif|svg)(?:[?#]|$)/i.test(href);
const orEmpty = (content: PMNode[]): PMNode[] => (content.length ? content : [{ type: 'paragraph' }]);
const withAttrs = (attrs: Record<string, unknown>) => (Object.keys(attrs).length ? { attrs } : {});

function imageNode(m: ImportImage, a: Record<string, string>): PMNode {
  const int = (v: unknown) => {
    const x = Number(v);
    return Number.isInteger(x) && x > 0 && x <= 20_000 ? x : null;
  };
  return {
    type: 'image',
    attrs: {
      src: m.src,
      alt: (a.alt ?? '').trim() || m.alt || '',
      title: a.title?.slice(0, 300) || null,
      mediaId: m.mediaId ?? null,
      width: m.width ?? int(a.width),
      height: m.height ?? int(a.height),
      srcset: m.srcset ?? null,
      sizes: m.sizes ?? null,
      caption: null,
    },
  };
}

function textContent(el: HEl): string {
  let s = '';
  for (const c of el.children) s += typeof c === 'string' ? c : c.tag === 'br' ? '\n' : textContent(c);
  return s;
}

function splitText(s: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += MAX_TEXT_NODE) out.push(s.slice(i, i + MAX_TEXT_NODE));
  return out;
}

/** Tiptap's code mark excludes every other mark. */
function normMarks(marks: PMMark[]): PMMark[] | undefined {
  if (!marks.length) return undefined;
  if (marks.some((m) => m.type === 'code')) return [{ type: 'code' }];
  return marks.map((m) => ({ ...m }));
}

function textNode(text: string, marks: PMMark[]): PMNode {
  const mk = normMarks(marks);
  return mk ? { type: 'text', text, marks: mk } : { type: 'text', text };
}

const sameMarks = (a?: PMMark[], b?: PMMark[]) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

/**
 * Inline content cleanup: merge equal-mark text, collapse spaces across node boundaries, trim the
 * ends and around line breaks, drop empty text (ProseMirror forbids it) and blank paragraphs.
 */
function tidy(nodes: PMNode[]): PMNode[] {
  const merged: PMNode[] = [];
  for (const n of nodes) {
    const last = merged.at(-1);
    if (n.type === 'text' && last?.type === 'text' && sameMarks(last.marks, n.marks)) last.text += n.text!;
    else merged.push(n.type === 'text' ? { ...n } : n);
  }
  for (let i = 0; i < merged.length; i++) {
    const n = merged[i]!;
    if (n.type !== 'text') continue;
    const prev = merged[i - 1];
    let t = n.text!;
    if (!prev || prev.type === 'hardBreak' || (prev.type === 'text' && /[ ]$/.test(prev.text!)))
      t = t.replace(/^ +/, '');
    const next = merged[i + 1];
    if (!next || next.type === 'hardBreak') t = t.replace(/ +$/, '');
    n.text = t;
  }
  let out = merged.filter((n) => n.type !== 'text' || n.text !== '');
  // Leading/trailing breaks carry nothing.
  while (out[0]?.type === 'hardBreak') out = out.slice(1);
  while (out.at(-1)?.type === 'hardBreak') out = out.slice(0, -1);
  if (out.every((n) => n.type === 'text' && /^[\s ]*$/.test(n.text!))) return [];
  return out.flatMap((n) =>
    n.type === 'text' && n.text!.length > MAX_TEXT_NODE
      ? splitText(n.text!).map((s) => ({ ...n, text: s }))
      : [n],
  );
}

/** Tiptap table cells take block content; nested tables are flattened to their text. */
function cellBlock(b: PMNode): boolean {
  return b.type !== 'table';
}

/** Self-closing blocks that lose nothing when dropped (layout wrappers, breaks). */
const EMPTY_OK = new Set([
  'more',
  'nextpage',
  'spacer',
  'separator',
  'group',
  'column',
  'columns',
  'buttons',
  'row',
  'stack',
]);

/** Dynamic blocks are stored as self-closing comments with no HTML; they cannot be carried over. */
function dynamicBlocks(html: string, warn: (k: string) => void) {
  for (const m of html.matchAll(/<!--\s+wp:([a-z0-9/-]+)(?:\s+\{[\s\S]*?\})?\s+\/-->/g)) {
    const name = m[1]!.replace(/^core\//, '');
    if (!EMPTY_OK.has(name)) warn(`block:${name}`);
  }
}

export function htmlToDoc(html: string, opts: ConvertOptions = {}): ConvertResult {
  const conv = new Converter(opts);
  const warn = (k: string) => conv.warn(k);
  const wp = opts.source !== 'html';
  const isBlocks = wp && /<!--\s+wp:[a-z]/.test(html);
  if (isBlocks) dynamicBlocks(html, warn);
  let src = wp ? expandShortcodes(html, warn) : html;
  if (wp && !isBlocks) src = wpautop(src);
  const content = conv.blocks(parseHtml(src).children);
  // The editor's document needs at least one block; an empty paragraph renders nothing.
  if (!content.length) content.push({ type: 'paragraph' });
  return { doc: { type: 'doc', content }, warnings: conv.warnings };
}
