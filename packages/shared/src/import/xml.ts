/**
 * Minimal, non-validating XML parser for WordPress export (WXR) files.
 *
 * It runs anywhere (browser main thread, Web Worker, Node, Workers): no DOM. It understands elements,
 * attributes, text, CDATA, comments and processing instructions, and decodes the five XML entities plus
 * numeric references. DOCTYPE declarations are skipped and never expanded (no entity-expansion attacks).
 * Names keep their namespace prefix ("wp:post_id"); WXR files differ in namespace URIs
 * (http vs https, export/1.1 vs 1.2), but the prefixes are stable.
 */

export interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}
export type XmlNode = XmlElement | string;

export class XmlError extends Error {
  constructor(message: string, offset: number) {
    super(`${message} (at character ${offset})`);
    this.name = 'XmlError';
  }
}

const XML_ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** Decodes XML entity and numeric character references; unknown named references are kept as-is. */
export function decodeXmlEntities(s: string): string {
  if (s.indexOf('&') === -1) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, ref: string) => {
    if (ref[0] === '#') {
      const cp = ref[1] === 'x' || ref[1] === 'X' ? Number.parseInt(ref.slice(2), 16) : Number(ref.slice(1));
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return XML_ENTITIES[ref] ?? m;
  });
}

const NAME_END = /[\s/>]/;
const ATTR_RE = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** Parses a document and returns its root element. */
export function parseXml(src: string): XmlElement {
  const root: XmlElement = { name: '#document', attrs: {}, children: [] };
  const stack: XmlElement[] = [root];
  let i = 0;
  const n = src.length;
  if (src.charCodeAt(0) === 0xfeff) i = 1;

  while (i < n) {
    const lt = src.indexOf('<', i);
    const textEnd = lt === -1 ? n : lt;
    if (textEnd > i) {
      const text = src.slice(i, textEnd);
      if (stack.length > 1) stack.at(-1)!.children.push(decodeXmlEntities(text));
      else if (text.trim()) throw new XmlError('Text outside the root element', i);
    }
    if (lt === -1) break;
    i = lt;

    if (src.startsWith('<![CDATA[', i)) {
      const end = src.indexOf(']]>', i + 9);
      if (end === -1) throw new XmlError('Unterminated CDATA section', i);
      stack.at(-1)!.children.push(src.slice(i + 9, end));
      i = end + 3;
    } else if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      if (end === -1) throw new XmlError('Unterminated comment', i);
      i = end + 3;
    } else if (src.startsWith('<?', i)) {
      const end = src.indexOf('?>', i + 2);
      if (end === -1) throw new XmlError('Unterminated processing instruction', i);
      i = end + 2;
    } else if (src.startsWith('<!', i)) {
      // DOCTYPE (possibly with an internal subset in [...]): skipped, never expanded.
      let depth = 0;
      let j = i + 2;
      for (; j < n; j++) {
        const c = src[j];
        if (c === '[') depth++;
        else if (c === ']') depth--;
        else if (c === '>' && depth <= 0) break;
      }
      i = j + 1;
    } else if (src[i + 1] === '/') {
      const end = src.indexOf('>', i + 2);
      if (end === -1) throw new XmlError('Unterminated end tag', i);
      const name = src.slice(i + 2, end).trim();
      const open = stack.pop();
      if (!open || open === root || open.name !== name)
        throw new XmlError(
          `Unexpected </${name}>${open && open !== root ? ` (open: <${open.name}>)` : ''}`,
          i,
        );
      i = end + 1;
    } else {
      const end = findTagEnd(src, i + 1);
      if (end === -1) throw new XmlError('Unterminated start tag', i);
      const selfClosing = src[end - 1] === '/';
      const body = src.slice(i + 1, selfClosing ? end - 1 : end);
      const m = NAME_END.exec(body);
      const name = m ? body.slice(0, m.index) : body;
      if (!name) throw new XmlError('Missing element name', i);
      const attrs: Record<string, string> = {};
      if (m) {
        ATTR_RE.lastIndex = 0;
        for (let a = ATTR_RE.exec(body); a; a = ATTR_RE.exec(body))
          attrs[a[1]!] = decodeXmlEntities(a[2] ?? a[3] ?? '');
      }
      const el: XmlElement = { name, attrs, children: [] };
      const parent = stack.at(-1)!;
      if (parent === root && root.children.some((c) => typeof c !== 'string'))
        throw new XmlError('More than one root element', i);
      parent.children.push(el);
      if (!selfClosing) stack.push(el);
      i = end + 1;
    }
  }
  if (stack.length > 1) throw new XmlError(`Unclosed <${stack.at(-1)!.name}>`, n);
  const top = root.children.find((c): c is XmlElement => typeof c !== 'string');
  if (!top) throw new XmlError('No root element', 0);
  return top;
}

/** End of a start tag, skipping ">" inside quoted attribute values. */
function findTagEnd(src: string, from: number): number {
  let quote = '';
  for (let j = from; j < src.length; j++) {
    const c = src[j];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '>') return j;
  }
  return -1;
}

// ── helpers ──

export const elements = (el: XmlElement): XmlElement[] =>
  el.children.filter((c): c is XmlElement => typeof c !== 'string');

export const child = (el: XmlElement, name: string): XmlElement | undefined =>
  el.children.find((c): c is XmlElement => typeof c !== 'string' && c.name === name);

export const childrenNamed = (el: XmlElement, name: string): XmlElement[] =>
  el.children.filter((c): c is XmlElement => typeof c !== 'string' && c.name === name);

/** Concatenated text of an element (text and CDATA, recursively). */
export function textOf(el: XmlElement | undefined): string {
  if (!el) return '';
  let s = '';
  for (const c of el.children) s += typeof c === 'string' ? c : textOf(c);
  return s;
}

/** Trimmed text of a named child ('' when absent). */
export const childText = (el: XmlElement, name: string): string => textOf(child(el, name)).trim();
