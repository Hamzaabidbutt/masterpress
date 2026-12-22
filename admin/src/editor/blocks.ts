/** Blocks as people see them: where the cursor is, and moving, copying, inserting and changing blocks. */
import { type Fragment, Fragment as PmFragment, type Node as PmNode } from '@tiptap/pm/model';
import { type EditorState, NodeSelection, Selection, TextSelection } from '@tiptap/pm/state';
import type { Editor, JSONContent } from '@tiptap/react';

export interface BlockRef {
  pos: number;
  type: string;
  attrs: Record<string, unknown>;
}

/** Parts that belong to the block around them: a list item is not a block of its own. */
const PARTS = new Set(['listItem', 'tableRow', 'tableCell', 'tableHeader', 'doc', 'text']);

export const LABELS: Record<string, string> = {
  paragraph: 'Paragraph',
  heading: 'Heading',
  bulletList: 'Bulleted list',
  orderedList: 'Numbered list',
  blockquote: 'Quote',
  codeBlock: 'Code',
  horizontalRule: 'Divider',
  image: 'Image',
  table: 'Table',
  callout: 'Callout',
  section: 'Section',
  columns: 'Columns',
  column: 'Column',
  details: 'Fold-out',
  gallery: 'Gallery',
  faq: 'FAQ',
  faqItem: 'Question',
  toc: 'Table of contents',
  spacer: 'Space',
  embed: 'Video',
  button: 'Button',
  html: 'Custom HTML',
  reusableBlock: 'Reusable block',
};
export const labelOf = (b: { type: string; attrs: Record<string, unknown> }) =>
  b.type === 'heading' ? `Heading ${b.attrs.level}` : (LABELS[b.type] ?? b.type);

/** The blocks around a position, outermost first. */
export function blockPath(state: EditorState, at = state.selection.from): BlockRef[] {
  const { selection, doc } = state;
  const $pos = doc.resolve(at);
  const out: BlockRef[] = [];
  for (let d = 1; d <= $pos.depth; d++) {
    const n = $pos.node(d);
    if (PARTS.has(n.type.name)) continue;
    const parent = $pos.node(d - 1).type.name;
    // A plain paragraph inside a list item or cell is the list's or table's text.
    if (PARTS.has(parent) && parent !== 'doc' && n.type.name === 'paragraph') continue;
    out.push({ pos: $pos.before(d), type: n.type.name, attrs: n.attrs });
  }
  if (selection instanceof NodeSelection && at === selection.from && !PARTS.has(selection.node.type.name))
    out.push({ pos: selection.from, type: selection.node.type.name, attrs: selection.node.attrs });
  return out;
}

export const currentBlock = (state: EditorState) => blockPath(state).at(-1) ?? null;

export function siblings(state: EditorState, pos: number) {
  const $p = state.doc.resolve(pos);
  return { index: $p.index(), count: $p.parent.childCount, parent: $p.parent };
}

/** Swaps a block with its neighbour; the cursor stays where it was in the text. */
export function moveBlock(editor: Editor, pos: number, dir: -1 | 1): boolean {
  const { state } = editor;
  const node = state.doc.nodeAt(pos);
  if (!node) return false;
  const { index, count, parent } = siblings(state, pos);
  if (dir < 0 ? index === 0 : index >= count - 1) return false;
  const other = parent.child(index + dir);
  const from = dir < 0 ? pos - other.nodeSize : pos;
  const pair = dir < 0 ? [node, other] : [other, node];
  const newPos = dir < 0 ? from : pos + other.nodeSize;
  const tr = state.tr.replaceWith(from, from + node.nodeSize + other.nodeSize, pair);
  const { selection: s } = state;
  if (s instanceof NodeSelection && s.from === pos) tr.setSelection(NodeSelection.create(tr.doc, newPos));
  else if (s.from > pos && s.to < pos + node.nodeSize)
    tr.setSelection(TextSelection.create(tr.doc, newPos + s.from - pos, newPos + s.to - pos));
  editor.view.dispatch(tr.scrollIntoView());
  return true;
}

export function duplicateBlock(editor: Editor, pos: number): boolean {
  const node = editor.state.doc.nodeAt(pos);
  if (!node) return false;
  const { index, parent } = siblings(editor.state, pos);
  if (!parent.canReplaceWith(index + 1, index + 1, node.type)) return false;
  const at = pos + node.nodeSize;
  const tr = editor.state.tr.insert(at, node);
  editor.view.dispatch(selectBlockIn(tr, at).scrollIntoView());
  return true;
}

export function deleteBlock(editor: Editor, pos: number) {
  const { state } = editor;
  let at = pos;
  let node = state.doc.nodeAt(at);
  if (!node) return;
  // The last child of a list, FAQ, gallery or section takes its container with it.
  for (
    let $p = state.doc.resolve(at);
    $p.depth > 0 && $p.parent.childCount === 1;
    $p = state.doc.resolve(at)
  ) {
    node = $p.parent;
    at = $p.before();
  }
  const tr = state.tr.delete(at, at + node.nodeSize);
  tr.setSelection(Selection.near(tr.doc.resolve(Math.min(at, tr.doc.content.size)), -1));
  editor.view.dispatch(tr.scrollIntoView());
  editor.view.focus();
}

export function selectBlock(editor: Editor, pos: number) {
  editor.view.dispatch(selectBlockIn(editor.state.tr, pos).scrollIntoView());
  editor.view.focus();
}
/** Cursor into the block's first text, or the whole block selected when it has none. */
function selectBlockIn(tr: EditorState['tr'], pos: number) {
  const node = tr.doc.nodeAt(pos);
  if (!node) return tr;
  if (node.isAtom || !node.isTextblock) return tr.setSelection(NodeSelection.create(tr.doc, pos));
  return tr.setSelection(TextSelection.create(tr.doc, pos + 1));
}

export function setBlockAttrs(editor: Editor, pos: number, attrs: Record<string, unknown>) {
  const node = editor.state.doc.nodeAt(pos);
  if (!node) return;
  const { tr } = editor.state;
  for (const [k, v] of Object.entries(attrs)) if (k in node.attrs) tr.setNodeAttribute(pos, k, v);
  editor.view.dispatch(tr);
}

/** The columns block has as many columns as `count` says; removed columns' content moves into the last one kept. */
export function setColumnCount(editor: Editor, pos: number, count: number) {
  const { state } = editor;
  const node = state.doc.nodeAt(pos);
  if (node?.type.name !== 'columns') return;
  const column = state.schema.nodes.column!;
  const cols: PmNode[] = [];
  node.forEach((c) => void cols.push(c));
  while (cols.length < count) cols.push(column.createAndFill()!);
  while (cols.length > count) {
    const gone = cols.pop()!;
    const last = cols.pop()!;
    const isBlank =
      gone.childCount === 1 && gone.firstChild!.content.size === 0 && gone.firstChild!.isTextblock;
    cols.push(isBlank ? last : last.copy(last.content.append(gone.content)));
  }
  const next = node.type.create({ ...node.attrs, count }, cols);
  const tr = state.tr.replaceWith(pos, pos + node.nodeSize, next);
  editor.view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, pos)));
}

/** Puts a container's blocks in its place. */
export function unwrapBlock(editor: Editor, pos: number) {
  const { state } = editor;
  const node = state.doc.nodeAt(pos);
  if (!node) return;
  let inner: Fragment = PmFragment.empty;
  node.forEach((c) => {
    inner = inner.append(
      c.type.name === 'column' || c.type.name === 'faqItem' ? c.content : PmFragment.from(c),
    );
  });
  const { index, parent } = siblings(state, pos);
  if (!parent.canReplace(index, index + 1, inner)) return;
  const tr = state.tr.replaceWith(pos, pos + node.nodeSize, inner);
  tr.setSelection(Selection.near(tr.doc.resolve(pos + 1)));
  editor.view.dispatch(tr);
  editor.view.focus();
}

/** Wraps the selected top-level blocks (or the current one) in a section, callout or fold-out. */
export function wrapBlocks(editor: Editor, type: 'section' | 'callout' | 'details', attrs = {}) {
  const { state } = editor;
  const first = currentBlock(state);
  if (!first) return;
  const { $from, $to } = state.selection;
  const range =
    state.selection.empty || state.selection instanceof NodeSelection
      ? { start: first.pos, end: first.pos + (state.doc.nodeAt(first.pos)?.nodeSize ?? 0) }
      : (() => {
          const r = $from.blockRange($to, (n) => n.type.spec.group === 'block' || n.type.name === 'doc');
          return r ? { start: r.start, end: r.end } : null;
        })();
  if (!range) return;
  const inner = state.doc.slice(range.start, range.end).content;
  const node = state.schema.nodes[type]!.createChecked(attrs, inner);
  const tr = state.tr.replaceWith(range.start, range.end, node);
  editor.view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, range.start)));
}

/**
 * Inserts blocks at the cursor: in place of an empty paragraph, otherwise after the current block, in the
 * innermost container that accepts them. `at` inserts at an exact position instead.
 */
export function insertBlocks(editor: Editor, json: JSONContent | JSONContent[], at?: number) {
  const { state } = editor;
  const nodes = (Array.isArray(json) ? json : [json]).map((j) => state.schema.nodeFromJSON(j));
  let from = at ?? state.doc.content.size;
  let to = from;
  if (at === undefined) {
    const path = blockPath(state).reverse();
    const cur = path[0];
    const node = cur && state.doc.nodeAt(cur.pos);
    const fits = (pos: number, start: number, end: number) =>
      state.doc.resolve(pos).parent.canReplace(start, end, PmFragment.from(nodes));
    if (cur && node?.type.name === 'paragraph' && node.content.size === 0) {
      const { index } = siblings(state, cur.pos);
      if (fits(cur.pos, index, index + 1)) {
        from = cur.pos;
        to = cur.pos + node.nodeSize;
      }
    }
    if (from === to)
      for (const b of path) {
        const { index } = siblings(state, b.pos);
        if (!fits(b.pos, index + 1, index + 1)) continue;
        from = b.pos + state.doc.nodeAt(b.pos)!.nodeSize;
        to = from;
        break;
      }
  }
  const tr = state.tr.replaceWith(from, to, nodes);
  const first = nodes[0]!;
  if (first.isAtom) tr.setSelection(NodeSelection.create(tr.doc, from));
  else tr.setSelection(Selection.near(tr.doc.resolve(from + 1), 1));
  editor.view.dispatch(tr.scrollIntoView());
  editor.view.focus();
}

/** Headings with their positions, words and reading time, for the outline panel. */
export function outline(doc: PmNode) {
  const headings: Array<{ pos: number; level: number; text: string }> = [];
  doc.descendants((n, pos) => {
    if (n.type.name === 'heading')
      headings.push({ pos, level: n.attrs.level as number, text: n.textContent });
    return !n.isTextblock;
  });
  return headings;
}
