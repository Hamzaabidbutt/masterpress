/** The panels beside the canvas: blocks and patterns to add, the outline, and find and replace. */
import { type Editor, useEditorState } from '@tiptap/react';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Button, cx, Input } from '../components/ui';
import { outline, selectBlock } from './blocks';
import { findState, replaceFound, scrollTo, setFind, stepFind } from './find';
import { BLOCKS, type Insertable, PATTERNS, type Pattern, searchBlocks } from './inserts';

export function IconButton({
  label,
  active,
  tone,
  className,
  children,
  ...p
}: {
  label: string;
  active?: boolean;
  /** Stands out: the one thing most people look for. */
  tone?: 'primary';
  children: ReactNode;
} & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      // Keep the text selection while a tool is used on it.
      onMouseDown={(e) => e.preventDefault()}
      {...p}
      className={cx(
        'inline-flex h-8 min-w-8 items-center justify-center gap-1 rounded-md px-1.5 text-sm focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-35 [&_svg]:size-4',
        active
          ? 'bg-zinc-900 text-white hover:bg-zinc-800'
          : tone
            ? 'bg-blue-600 text-white hover:bg-blue-700'
            : 'text-zinc-700 hover:bg-zinc-100',
        className,
      )}
    >
      {children}
    </button>
  );
}

export function PanelTabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
}: {
  tabs: ReadonlyArray<readonly [T, string]>;
  value: T;
  onChange: (t: T) => void;
  label: string;
}) {
  return (
    <div role="tablist" aria-label={label} className="flex border-b border-zinc-200 px-2">
      {tabs.map(([k, l]) => (
        <button
          key={k}
          type="button"
          role="tab"
          aria-selected={value === k}
          onClick={() => onChange(k)}
          className={cx(
            '-mb-px border-b-2 px-3 py-2.5 text-sm',
            value === k
              ? 'border-blue-600 font-medium text-zinc-900'
              : 'border-transparent text-zinc-500 hover:text-zinc-900',
          )}
        >
          {l}
        </button>
      ))}
    </div>
  );
}

const LEFT_TABS = [
  ['blocks', 'Blocks'],
  ['patterns', 'Patterns'],
  ['outline', 'Outline'],
] as const;
export type LeftTab = (typeof LEFT_TABS)[number][0];

export function LeftPanel({
  editor,
  tab,
  onTab,
  onInsert,
  onPattern,
  onClose,
}: {
  editor: Editor;
  tab: LeftTab;
  onTab: (t: LeftTab) => void;
  onInsert: (b: Insertable) => void;
  onPattern: (p: Pattern) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const found = searchBlocks(q);
  const groups = q
    ? [['Results', found] as const]
    : (['Text', 'Media', 'Layout', 'More'] as const).map(
        (g) => [g, BLOCKS.filter((b) => b.group === g)] as const,
      );
  return (
    <aside
      aria-label="Add and navigate"
      className="absolute inset-y-0 left-0 z-20 flex w-72 flex-col border-r border-zinc-200 bg-white shadow-lg lg:static lg:shadow-none"
    >
      <div className="flex items-start justify-between">
        <PanelTabs tabs={LEFT_TABS} value={tab} onChange={onTab} label="Add and navigate" />
        <IconButton label="Close panel" onClick={onClose} className="m-1">
          <X />
        </IconButton>
      </div>
      <div className="relative min-h-0 flex-1 overflow-y-auto p-3">
        {tab === 'blocks' && (
          <>
            <Input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search blocks"
              aria-label="Search blocks"
            />
            {found.length === 0 && <p className="py-6 text-center text-sm text-zinc-500">No such block.</p>}
            {groups.map(([g, list]) =>
              list.length ? (
                <section key={g} className="mt-4">
                  <h3 className="mb-1.5 text-xs font-medium text-zinc-500">{g}</h3>
                  <div className="grid grid-cols-3 gap-1">
                    {list.map((b) => (
                      <button
                        key={b.id}
                        type="button"
                        title={b.hint}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => onInsert(b)}
                        className="flex flex-col items-center gap-1.5 rounded-md px-1 py-3 text-center text-xs text-zinc-700 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-blue-600"
                      >
                        <b.icon className="size-5" aria-hidden />
                        {b.label}
                      </button>
                    ))}
                  </div>
                </section>
              ) : null,
            )}
          </>
        )}
        {tab === 'patterns' && (
          <ul className="space-y-2">
            {PATTERNS.map((x) => (
              <li key={x.id}>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onPattern(x)}
                  className="w-full rounded-md border border-zinc-200 px-3 py-2.5 text-left hover:border-zinc-400 hover:bg-zinc-50 focus-visible:outline-2 focus-visible:outline-blue-600"
                >
                  <span className="block text-sm font-medium">{x.label}</span>
                  <span className="block text-xs text-zinc-500">{x.hint}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {tab === 'outline' && <Outline editor={editor} />}
      </div>
    </aside>
  );
}

function Outline({ editor }: { editor: Editor }) {
  const heads = useEditorState({ editor, selector: ({ editor: e }) => outline(e.state.doc) });
  if (!heads.length)
    return (
      <p className="text-sm text-zinc-500">Headings appear here as you write. Click one to jump to it.</p>
    );
  let last = 1;
  return (
    <ol className="space-y-0.5 text-sm">
      {heads.map((h) => {
        const skipped = h.level > last + 1;
        last = h.level;
        return (
          <li key={h.pos} style={{ paddingLeft: `${(h.level - 2) * 0.9}rem` }}>
            <button
              type="button"
              onClick={() => {
                selectBlock(editor, h.pos);
                scrollTo(editor, h.pos + 1);
              }}
              className="w-full rounded px-2 py-1 text-left hover:bg-zinc-100"
            >
              <span className="mr-1.5 text-xs text-zinc-400">H{h.level}</span>
              {h.text || <em className="text-zinc-400">Empty heading</em>}
              {skipped && (
                <span className="block text-xs text-amber-700">Skips a level: use H{h.level - 1}</span>
              )}
            </button>
          </li>
        );
      })}
    </ol>
  );
}

export function FindBar({ editor, onClose }: { editor: Editor; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [to, setTo] = useState('');
  const [cased, setCased] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => {
      const f = findState(e);
      return { n: f.matches.length, at: f.current };
    },
  });
  useEffect(() => input.current?.focus(), []);
  useEffect(() => setFind(editor, { query: q, matchCase: cased, current: 0 }), [editor, q, cased]);
  useEffect(() => () => setFind(editor, { query: '' }), [editor]);
  return (
    <search className="flex flex-wrap items-center gap-2 border-b border-zinc-200 bg-white px-3 py-2">
      <input
        ref={input}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') stepFind(editor, e.shiftKey ? -1 : 1);
          if (e.key === 'Escape') onClose();
        }}
        placeholder="Find"
        aria-label="Find"
        className="h-8 w-44 rounded-md border border-zinc-300 px-2 text-sm"
      />
      <span className="w-14 text-xs text-zinc-500" role="status">
        {q ? (s.n ? `${s.at + 1} of ${s.n}` : 'None') : ''}
      </span>
      <IconButton label="Previous match" disabled={!s.n} onClick={() => stepFind(editor, -1)}>
        <ChevronUp />
      </IconButton>
      <IconButton label="Next match" disabled={!s.n} onClick={() => stepFind(editor, 1)}>
        <ChevronDown />
      </IconButton>
      <label className="flex items-center gap-1.5 text-xs text-zinc-600">
        <input type="checkbox" checked={cased} onChange={(e) => setCased(e.target.checked)} /> Match case
      </label>
      <input
        value={to}
        onChange={(e) => setTo(e.target.value)}
        placeholder="Replace with"
        aria-label="Replace with"
        className="h-8 w-44 rounded-md border border-zinc-300 px-2 text-sm"
      />
      <Button size="sm" variant="secondary" disabled={!s.n} onClick={() => replaceFound(editor, to, false)}>
        Replace
      </Button>
      <Button size="sm" variant="secondary" disabled={!s.n} onClick={() => replaceFound(editor, to, true)}>
        Replace all
      </Button>
      <IconButton label="Close find" onClick={onClose} className="ml-auto">
        <X />
      </IconButton>
    </search>
  );
}
