/** Between stored documents, the editor and HTML. Nothing may be lost on the way into the editor. */
import { walkContent } from '@masterpress/shared/blocks';
import { htmlToDoc } from '@masterpress/shared/import/html';
import { Fragment, type Mark, type Node, type Schema } from '@tiptap/pm/model';
import type { JSONContent } from '@tiptap/react';

/**
 * A stored document as one the editor can open. The server accepts some nestings the editor's stricter
 * schema does not (text straight inside a section, a list item that starts with a table …); the editor
 * would open such a post empty, so those spots get the paragraph they lack.
 */
export function openable(schema: Schema, json: JSONContent): JSONContent {
  try {
    const doc = schema.nodeFromJSON(json);
    doc.check();
    return json;
  } catch {
    const content = (json.content ?? []).flatMap((n) => build(schema, n) ?? []);
    const doc = schema.nodes.doc!.createAndFill(null, blocksOnly(schema, content));
    return (doc?.toJSON() as JSONContent | undefined) ?? { type: 'doc', content: [{ type: 'paragraph' }] };
  }
}

function build(schema: Schema, n: JSONContent): Node | null {
  if (n.type === 'text') return n.text ? schema.text(n.text, marksOf(schema, n)) : null;
  const type = schema.nodes[n.type ?? ''];
  if (!type) return null;
  let kids = (n.content ?? []).flatMap((c) => build(schema, c) ?? []);
  if (!type.inlineContent && !type.isLeaf) kids = blocksOnly(schema, kids);
  const attrs = n.attrs ?? null;
  if (type.validContent(Fragment.from(kids))) return type.create(attrs, kids);
  const filled = type.createAndFill(attrs, kids);
  if (filled) return filled;
  // e.g. a list item that starts with something else than a paragraph.
  const led = [schema.nodes.paragraph!.create(), ...kids];
  if (type.validContent(Fragment.from(led))) return type.create(attrs, led);
  // Last resort: the children survive without this wrapper, as a plain section.
  return schema.nodes.section!.createAndFill({ tag: 'div' }, kids);
}

function marksOf(schema: Schema, n: JSONContent): Mark[] {
  return (n.marks ?? []).flatMap((m) => schema.marks[m.type]?.create(m.attrs) ?? []);
}

/** Runs of inline content become paragraphs. */
function blocksOnly(schema: Schema, nodes: Node[]): Node[] {
  const out: Node[] = [];
  let run: Node[] = [];
  const flush = () => {
    if (run.length) out.push(schema.nodes.paragraph!.create(null, run));
    run = [];
  };
  for (const n of nodes) {
    if (n.isInline) run.push(n);
    else {
      flush();
      out.push(n);
    }
  }
  flush();
  return out;
}

const VOID_BREAK =
  /(<\/(?:p|h[1-6]|ul|ol|li|blockquote|pre|figure|section|summary|div|details|aside|article|table|tr|nav)>)(?=<)/g;

/** The document as HTML a person can read and edit; `fromHtml` reads it back without loss. */
export const toHtml = (doc: JSONContent) =>
  walkContent(doc, { roundTrip: true, allowRawHtml: true })
    // Custom HTML and code stay exactly as written.
    .html.split(/(<mp-html>[\s\S]*?<\/mp-html>|<pre>[\s\S]*?<\/pre>)/)
    .map((s, i) => (i % 2 ? `\n${s}\n` : s.replace(VOID_BREAK, '$1\n')))
    .join('')
    .trim();

export function fromHtml(schema: Schema, html: string): JSONContent {
  const { doc } = htmlToDoc(html, { source: 'html' });
  return openable(schema, doc as JSONContent);
}
