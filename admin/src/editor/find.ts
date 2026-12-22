/** Find and replace: matches are decorations, so the document is untouched until something is replaced. */
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { type Editor, Extension } from '@tiptap/react';

interface FindState {
  query: string;
  matchCase: boolean;
  matches: Array<{ from: number; to: number }>;
  current: number;
}
const KEY = new PluginKey<FindState>('mpFind');
const NONE: FindState = { query: '', matchCase: false, matches: [], current: 0 };

export function findMatches(doc: PmNode, query: string, matchCase = false) {
  const out: FindState['matches'] = [];
  if (!query) return out;
  const needle = matchCase ? query : query.toLowerCase();
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    // One character per position, so an offset in this string is an offset in the block.
    let text = '';
    node.forEach((c) => {
      text += c.isText ? c.text : '\uFFFC'.repeat(c.nodeSize);
    });
    // Lower-casing can change a string's length (İ); then compare as written.
    const lower = text.toLowerCase();
    const hay = matchCase || lower.length !== text.length ? text : lower;
    for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length))
      out.push({ from: pos + 1 + i, to: pos + 1 + i + needle.length });
    return false;
  });
  return out;
}

export const Find = Extension.create({
  name: 'mpFind',
  addProseMirrorPlugins: () => [
    new Plugin<FindState>({
      key: KEY,
      state: {
        init: () => NONE,
        apply(tr, prev) {
          const meta = tr.getMeta(KEY) as Partial<FindState> | undefined;
          if (!meta && !(tr.docChanged && prev.query)) return prev;
          const next = { ...prev, ...meta };
          if (tr.docChanged || meta?.query !== undefined || meta?.matchCase !== undefined)
            next.matches = findMatches(tr.doc, next.query, next.matchCase);
          next.current = next.matches.length ? Math.min(next.current, next.matches.length - 1) : 0;
          return next;
        },
      },
      props: {
        decorations(state) {
          const s = KEY.getState(state);
          if (!s?.matches.length) return null;
          return DecorationSet.create(
            state.doc,
            s.matches.map((m, i) =>
              Decoration.inline(m.from, m.to, {
                class: i === s.current ? 'mp-found mp-found--on' : 'mp-found',
              }),
            ),
          );
        },
      },
    }),
  ],
});

export const findState = (e: Editor) => KEY.getState(e.state) ?? NONE;
export const setFind = (e: Editor, s: Partial<FindState>) => {
  if (!e.isDestroyed) e.view.dispatch(e.state.tr.setMeta(KEY, s));
};
export function stepFind(e: Editor, dir: 1 | -1) {
  const s = findState(e);
  if (!s.matches.length) return;
  const current = (s.current + dir + s.matches.length) % s.matches.length;
  setFind(e, { current });
  scrollTo(e, s.matches[current]!.from);
}
export function scrollTo(e: Editor, pos: number) {
  const { node } = e.view.domAtPos(pos);
  (node instanceof Element ? node : node.parentElement)?.scrollIntoView({
    block: 'center',
    behavior: 'smooth',
  });
}
export function replaceFound(e: Editor, text: string, all: boolean) {
  const s = findState(e);
  const list = all ? [...s.matches].reverse() : s.matches.slice(s.current, s.current + 1);
  if (!list.length) return 0;
  const { tr } = e.state;
  // Last first, so earlier positions stay right.
  for (const m of list) tr.insertText(text, m.from, m.to);
  e.view.dispatch(tr);
  return list.length;
}
