/** The writing area: the "/" menu, the handle beside the block under the mouse, and the selection toolbar. */
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { type Editor, EditorContent, useEditorState } from '@tiptap/react';
import { GripVertical, Plus } from 'lucide-react';
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { cx } from '../components/ui';
import {
  blockPath,
  deleteBlock,
  duplicateBlock,
  insertBlocks,
  moveBlock,
  siblings,
  unwrapBlock,
} from './blocks';
import { type Insertable, searchBlocks } from './inserts';
import { Bubble, MenuItem } from './Toolbar';

/** Keys the open "/" menu wants before the editor sees them. */
export type KeyTaker = RefObject<((e: KeyboardEvent) => boolean) | null>;

export function Canvas({
  editor,
  keys,
  onInsert,
  onLink,
  children,
}: {
  editor: Editor;
  keys: KeyTaker;
  onInsert: (b: Insertable) => void;
  onLink: () => void;
  children?: React.ReactNode;
}) {
  const [canvas, setCanvas] = useState<HTMLDivElement | null>(null);
  return (
    <div ref={setCanvas} className="relative sm:-mx-14 sm:px-14">
      <Handle editor={editor} canvas={canvas} />
      <EditorContent editor={editor} />
      <SlashMenu editor={editor} canvas={canvas} keys={keys} onInsert={onInsert} />
      <Bubble editor={editor} onLink={onLink} canvas={canvas} />
      {children}
    </div>
  );
}

/** "/" typed at the start of a line or after a space, and the word after it. */
function slashQuery(e: Editor): { from: number; query: string } | null {
  const { selection } = e.state;
  if (!(selection instanceof TextSelection) || !selection.empty) return null;
  const { $from } = selection;
  if ($from.parent.type.spec.code || !$from.parent.inlineContent) return null;
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\uFFFC');
  const m = /(?:^|\s)\/([\p{L}\d ]{0,20})$/u.exec(before);
  if (!m) return null;
  return { from: selection.from - m[1]!.length - 1, query: m[1]! };
}

function SlashMenu({
  editor,
  canvas,
  keys,
  onInsert,
}: {
  editor: Editor;
  canvas: HTMLElement | null;
  keys: KeyTaker;
  onInsert: (b: Insertable) => void;
}) {
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => (e.isFocused && e.isEditable ? slashQuery(e) : null),
  });
  const [closedAt, setClosedAt] = useState<number | null>(null);
  const [at, setAt] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const query = s?.query ?? '';
  const items = useMemo(() => searchBlocks(query).slice(0, 12), [query]);
  const open = !!s && s.from !== closedAt && items.length > 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new search starts at the top
  useEffect(() => setAt(0), [query]);
  useEffect(() => {
    if (!s) setClosedAt(null);
  }, [s]);

  const pick = useCallback(
    (b: Insertable) => {
      const q = slashQuery(editor);
      if (q) editor.view.dispatch(editor.state.tr.delete(q.from, editor.state.selection.from));
      onInsert(b);
    },
    [editor, onInsert],
  );
  useEffect(() => {
    keys.current = open
      ? (e) => {
          if (e.key === 'ArrowDown') setAt((n) => (n + 1) % items.length);
          else if (e.key === 'ArrowUp') setAt((n) => (n - 1 + items.length) % items.length);
          else if (e.key === 'Enter' || e.key === 'Tab') pick(items[at] ?? items[0]!);
          else if (e.key === 'Escape') setClosedAt(s?.from ?? null);
          else return false;
          return true;
        }
      : null;
    return () => {
      keys.current = null;
    };
  }, [open, items, at, pick, keys, s?.from]);
  useEffect(() => {
    list.current?.children[at]?.scrollIntoView({ block: 'nearest' });
  }, [at]);

  if (!open || !canvas || !s) return null;
  const c = editor.view.coordsAtPos(s.from);
  const box = canvas.getBoundingClientRect();
  const above = c.bottom + 330 > innerHeight && c.top > 340;
  return (
    <div
      ref={list}
      role="listbox"
      aria-label="Add a block"
      className="absolute z-30 max-h-80 w-72 overflow-y-auto rounded-md border border-zinc-200 bg-white p-1 shadow-lg"
      style={{
        left: Math.max(0, Math.min(c.left - box.left, box.width - 290)),
        ...(above ? { bottom: box.bottom - c.top + 4 } : { top: c.bottom - box.top + 4 }),
      }}
    >
      {items.map((b, i) => (
        <button
          key={b.id}
          type="button"
          role="option"
          aria-selected={i === at}
          onMouseDown={(e) => e.preventDefault()}
          onMouseMove={() => setAt(i)}
          onClick={() => pick(b)}
          className={cx(
            'flex w-full items-center gap-3 rounded px-2 py-1.5 text-left',
            i === at && 'bg-zinc-100',
          )}
        >
          <b.icon className="size-5 shrink-0 text-zinc-500" aria-hidden />
          <span className="min-w-0">
            <span className="block text-sm">{b.label}</span>
            <span className="block truncate text-xs text-zinc-500">{b.hint}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

/** Grip and "+" to the left of the block under the mouse. Drag the grip to move the block, click it for actions. */
function Handle({ editor, canvas }: { editor: Editor; canvas: HTMLElement | null }) {
  const [at, setAt] = useState<{ pos: number; top: number; left: number } | null>(null);
  const [menu, setMenu] = useState(false);
  const menuRef = useRef(false);
  menuRef.current = menu;

  useEffect(() => {
    if (!canvas || !editor.isEditable) return;
    const move = (e: MouseEvent) => {
      if (menuRef.current || e.buttons) return;
      if ((e.target as Element).closest?.('[data-handle]')) return;
      const dom = editor.view.dom.getBoundingClientRect();
      // Left of the text still means the block on that line.
      const x = Math.max(dom.left + 28, Math.min(e.clientX, dom.right - 28));
      const hit = editor.view.posAtCoords({ left: x, top: e.clientY });
      if (!hit) return;
      const path = blockPath(editor.state, hit.pos).filter((b) => b.type !== 'column');
      let pos = path.at(-1)?.pos;
      if (hit.inside >= 0) {
        const node = editor.state.doc.nodeAt(hit.inside);
        if (node?.isAtom && node.isBlock) pos = hit.inside;
      }
      if (pos === undefined) return;
      const el = editor.view.nodeDOM(pos);
      if (!(el instanceof HTMLElement)) return;
      const r = el.getBoundingClientRect();
      const box = canvas.getBoundingClientRect();
      setAt({ pos, top: r.top - box.top + 2, left: Math.max(0, r.left - box.left - 52) });
    };
    const leave = () => !menuRef.current && setAt(null);
    canvas.addEventListener('mousemove', move);
    canvas.addEventListener('mouseleave', leave);
    // Positions change with every edit.
    editor.on('update', leave);
    return () => {
      canvas.removeEventListener('mousemove', move);
      canvas.removeEventListener('mouseleave', leave);
      editor.off('update', leave);
    };
  }, [canvas, editor]);
  useEffect(() => {
    if (!menu) return;
    const away = (e: Event) => {
      if (!(e.target as Element).closest?.('[data-handle]')) setMenu(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(false);
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [menu]);

  const node = at && editor.state.doc.nodeAt(at.pos);
  if (!at || !node) return null;
  const { index, count } = siblings(editor.state, at.pos);
  const act = (fn: () => void) => () => {
    setMenu(false);
    fn();
  };
  return (
    <div data-handle className="absolute z-20 flex text-zinc-400" style={{ top: at.top, left: at.left }}>
      <button
        type="button"
        title="Add a block below"
        aria-label="Add a block below"
        className="rounded p-0.5 hover:bg-zinc-100 hover:text-zinc-700"
        onClick={() => {
          insertBlocks(
            editor,
            { type: 'paragraph', content: [{ type: 'text', text: '/' }] },
            at.pos + node.nodeSize,
          );
          // Behind the "/", so the menu opens and typing searches it.
          editor.commands.setTextSelection(at.pos + node.nodeSize + 2);
        }}
      >
        <Plus className="size-5" />
      </button>
      <button
        type="button"
        draggable
        title="Drag to move, click for actions"
        aria-label="Block actions"
        aria-expanded={menu}
        className="cursor-grab rounded p-0.5 hover:bg-zinc-100 hover:text-zinc-700 active:cursor-grabbing"
        onClick={() => {
          editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, at.pos)));
          setMenu(!menu);
        }}
        onDragStart={(e) => {
          const { view } = editor;
          view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, at.pos)));
          const slice = view.state.selection.content();
          const { dom, text } = view.serializeForClipboard(slice);
          e.dataTransfer.clearData();
          e.dataTransfer.setData('text/html', dom.innerHTML);
          e.dataTransfer.setData('text/plain', text);
          e.dataTransfer.effectAllowed = 'copyMove';
          const el = view.nodeDOM(at.pos);
          if (el instanceof HTMLElement) e.dataTransfer.setDragImage(el, 0, 0);
          view.dragging = { slice, move: true };
        }}
        onDragEnd={() => {
          editor.view.dragging = null;
          setAt(null);
        }}
      >
        <GripVertical className="size-5" />
      </button>
      {menu && (
        <div
          role="menu"
          aria-label="Block actions"
          className="absolute top-7 left-6 w-48 rounded-md border border-zinc-200 bg-white p-1 text-zinc-800 shadow-lg"
        >
          <MenuItem disabled={index === 0} onClick={act(() => moveBlock(editor, at.pos, -1))}>
            Move up
          </MenuItem>
          <MenuItem disabled={index >= count - 1} onClick={act(() => moveBlock(editor, at.pos, 1))}>
            Move down
          </MenuItem>
          <MenuItem onClick={act(() => duplicateBlock(editor, at.pos))}>Duplicate</MenuItem>
          {!node.isTextblock && !node.isAtom && (
            <MenuItem onClick={act(() => unwrapBlock(editor, at.pos))}>Take the content out</MenuItem>
          )}
          <MenuItem danger onClick={act(() => deleteBlock(editor, at.pos))}>
            Delete
          </MenuItem>
        </div>
      )}
    </div>
  );
}
