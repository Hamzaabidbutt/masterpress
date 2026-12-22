/** The formatting bar above the canvas, and the small one that appears over selected text. */
import { type Editor, useEditorState } from '@tiptap/react';
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Baseline,
  Bold,
  Code,
  Highlighter,
  Italic,
  Link as LinkIcon,
  List,
  ListOrdered,
  MoreHorizontal,
  RemoveFormatting,
  Strikethrough,
  Subscript,
  Superscript,
  Underline,
} from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { cx } from '../components/ui';
import { currentBlock, labelOf, wrapBlocks } from './blocks';
import { IconButton } from './panels';

export const Sep = () => <span className="mx-1 h-5 w-px shrink-0 bg-zinc-200" aria-hidden />;

/** A button that opens a small menu under itself; closes on a choice, Escape or a click elsewhere. */
export function Menu({
  label,
  trigger,
  children,
  className,
  align = 'left',
  disabled,
}: {
  label: string;
  trigger: ReactNode;
  children: (close: () => void) => ReactNode;
  className?: string;
  align?: 'left' | 'right';
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  return (
    <div ref={root} className="relative">
      <IconButton
        label={label}
        active={open}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(!open)}
        className={className}
      >
        {trigger}
      </IconButton>
      {open && (
        <div
          role="menu"
          aria-label={label}
          className={cx(
            'absolute top-full z-40 mt-1 max-h-96 min-w-44 overflow-y-auto rounded-md border border-zinc-200 bg-white p-1 shadow-lg',
            align === 'right' ? 'right-0' : 'left-0',
          )}
        >
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

export function MenuItem({
  onClick,
  children,
  active,
  danger,
  disabled,
}: {
  onClick: () => void;
  children: ReactNode;
  active?: boolean;
  danger?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={cx(
        'flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-sm hover:bg-zinc-100 disabled:opacity-40 [&_svg]:size-4',
        active && 'font-medium text-blue-700',
        danger && 'text-red-700',
      )}
    >
      {children}
    </button>
  );
}

const COLOURS = [
  ['', 'Default', 'bg-zinc-800'],
  ['mp-c-accent', 'Accent colour', 'bg-blue-600'],
  ['mp-c-muted', 'Muted', 'bg-zinc-400'],
  ['mp-c-red', 'Red', 'bg-red-600'],
  ['mp-c-green', 'Green', 'bg-green-700'],
  ['mp-c-orange', 'Orange', 'bg-amber-700'],
] as const;
const SIZES = [
  ['mp-fs-s', 'Small text'],
  ['mp-fs-l', 'Large text'],
] as const;

/** Swaps one family of theme classes on the selected text, leaving the author's own classes alone. */
function setTextClass(editor: Editor, prefix: string, cls: string) {
  const now = String(editor.getAttributes('span').class ?? '');
  const next = [...now.split(/\s+/).filter((c) => c && !c.startsWith(prefix)), cls].filter(Boolean).join(' ');
  const c = editor.chain().focus();
  if (next) c.setMark('span', { class: next }).run();
  else c.unsetMark('span').run();
}

function ColourMenu({ editor }: { editor: Editor }) {
  const now = useEditorState({
    editor,
    selector: ({ editor: e }) => String(e.getAttributes('span').class ?? ''),
  });
  return (
    <Menu label="Text colour and size" trigger={<Baseline />}>
      {(close) => (
        <>
          {COLOURS.map(([c, l, dot]) => (
            <MenuItem
              key={l}
              active={c !== '' && now.includes(c)}
              onClick={() => {
                setTextClass(editor, 'mp-c-', c);
                close();
              }}
            >
              <span className={cx('size-3 rounded-full', dot)} /> {l}
            </MenuItem>
          ))}
          <div className="my-1 border-t border-zinc-200" />
          {SIZES.map(([c, l]) => (
            <MenuItem
              key={c}
              active={now.includes(c)}
              onClick={() => {
                setTextClass(editor, 'mp-fs-', now.includes(c) ? '' : c);
                close();
              }}
            >
              {l}
            </MenuItem>
          ))}
        </>
      )}
    </Menu>
  );
}

const TURN: Array<[string, (e: Editor) => void]> = [
  ['Paragraph', (e) => e.chain().focus().clearNodes().run()],
  ...[2, 3, 4, 5, 6].map(
    (level) =>
      [
        `Heading ${level}`,
        (e: Editor) =>
          void e
            .chain()
            .focus()
            .setHeading({ level: level as 2 })
            .run(),
      ] as [string, (e: Editor) => void],
  ),
  ['Bulleted list', (e) => e.chain().focus().toggleBulletList().run()],
  ['Numbered list', (e) => e.chain().focus().toggleOrderedList().run()],
  ['Quote', (e) => e.chain().focus().toggleBlockquote().run()],
  ['Code', (e) => e.chain().focus().toggleCodeBlock().run()],
];
const WRAP: Array<[string, (e: Editor) => void]> = [
  ['Put in a section', (e) => wrapBlocks(e, 'section', { tone: 'subtle', pad: 'm' })],
  ['Put in a callout', (e) => wrapBlocks(e, 'callout')],
  ['Put in a fold-out', (e) => wrapBlocks(e, 'details', { summary: '' })],
];
const TEXT_BLOCKS = new Set(['paragraph', 'heading', 'bulletList', 'orderedList', 'blockquote', 'codeBlock']);

export function TurnInto({ editor }: { editor: Editor }) {
  const block = useEditorState({ editor, selector: ({ editor: e }) => currentBlock(e.state) });
  return (
    <Menu
      label="Block type"
      trigger={<span className="px-1">{block ? labelOf(block) : 'Paragraph'} ▾</span>}
      className="min-w-32 justify-start"
      disabled={!block || block.type === 'column'}
    >
      {(close) => (
        <>
          {block &&
            TEXT_BLOCKS.has(block.type) &&
            TURN.map(([l, fn]) => (
              <MenuItem
                key={l}
                active={labelOf(block) === l}
                onClick={() => {
                  fn(editor);
                  close();
                }}
              >
                {l}
              </MenuItem>
            ))}
          {block && TEXT_BLOCKS.has(block.type) && <div className="my-1 border-t border-zinc-200" />}
          {WRAP.map(([l, fn]) => (
            <MenuItem
              key={l}
              onClick={() => {
                fn(editor);
                close();
              }}
            >
              {l}
            </MenuItem>
          ))}
        </>
      )}
    </Menu>
  );
}

export function Toolbar({ editor, onLink }: { editor: Editor; onLink: () => void }) {
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      underline: e.isActive('underline'),
      strike: e.isActive('strike'),
      code: e.isActive('code'),
      highlight: e.isActive('highlight'),
      sub: e.isActive('subscript'),
      sup: e.isActive('superscript'),
      link: e.isActive('link'),
      ul: e.isActive('bulletList'),
      ol: e.isActive('orderedList'),
      table: e.isActive('table'),
      align: (e.state.selection.$from.parent.attrs.align as string | null) ?? null,
      canAlign: 'align' in e.state.selection.$from.parent.attrs,
    }),
  });
  const c = () => editor.chain().focus();
  const align = (v: string | null) =>
    c().updateAttributes(editor.state.selection.$from.parent.type.name, { align: v }).run();
  return (
    <div
      className="flex flex-wrap items-center gap-0.5 border-b border-zinc-200 bg-white px-3 py-1"
      role="toolbar"
      aria-label="Formatting"
    >
      <TurnInto editor={editor} />
      <Sep />
      <IconButton label="Bold" active={s.bold} onClick={() => c().toggleBold().run()}>
        <Bold />
      </IconButton>
      <IconButton label="Italic" active={s.italic} onClick={() => c().toggleItalic().run()}>
        <Italic />
      </IconButton>
      <IconButton label="Underline" active={s.underline} onClick={() => c().toggleUnderline().run()}>
        <Underline />
      </IconButton>
      <IconButton label="Link" active={s.link} onClick={onLink}>
        <LinkIcon />
      </IconButton>
      <ColourMenu editor={editor} />
      <IconButton label="Highlight" active={s.highlight} onClick={() => c().toggleHighlight().run()}>
        <Highlighter />
      </IconButton>
      <Menu label="More formatting" trigger={<MoreHorizontal />}>
        {(close) => {
          const item = (label: string, icon: ReactNode, active: boolean, run: () => void) => (
            <MenuItem
              active={active}
              onClick={() => {
                run();
                close();
              }}
            >
              {icon} {label}
            </MenuItem>
          );
          return (
            <>
              {item('Strikethrough', <Strikethrough />, s.strike, () => c().toggleStrike().run())}
              {item('Inline code', <Code />, s.code, () => c().toggleCode().run())}
              {item('Superscript', <Superscript />, s.sup, () => c().toggleSuperscript().run())}
              {item('Subscript', <Subscript />, s.sub, () => c().toggleSubscript().run())}
              {item('Clear formatting', <RemoveFormatting />, false, () => c().unsetAllMarks().run())}
            </>
          );
        }}
      </Menu>
      <Sep />
      <IconButton
        label="Align left"
        disabled={!s.canAlign}
        active={s.align === 'left'}
        onClick={() => align(s.align === 'left' ? null : 'left')}
      >
        <AlignLeft />
      </IconButton>
      <IconButton
        label="Align centre"
        disabled={!s.canAlign}
        active={s.align === 'center'}
        onClick={() => align(s.align === 'center' ? null : 'center')}
      >
        <AlignCenter />
      </IconButton>
      <IconButton
        label="Align right"
        disabled={!s.canAlign}
        active={s.align === 'right'}
        onClick={() => align(s.align === 'right' ? null : 'right')}
      >
        <AlignRight />
      </IconButton>
      <IconButton
        label="Justify"
        disabled={!s.canAlign}
        active={s.align === 'justify'}
        onClick={() => align(s.align === 'justify' ? null : 'justify')}
      >
        <AlignJustify />
      </IconButton>
      <Sep />
      <IconButton label="Bulleted list" active={s.ul} onClick={() => c().toggleBulletList().run()}>
        <List />
      </IconButton>
      <IconButton label="Numbered list" active={s.ol} onClick={() => c().toggleOrderedList().run()}>
        <ListOrdered />
      </IconButton>
      {s.table && (
        <>
          <Sep />
          <Menu label="Table" trigger={<span className="px-1">Table ▾</span>}>
            {(close) =>
              (
                [
                  ['Row above', () => c().addRowBefore().run()],
                  ['Row below', () => c().addRowAfter().run()],
                  ['Column before', () => c().addColumnBefore().run()],
                  ['Column after', () => c().addColumnAfter().run()],
                  ['Merge or split cells', () => c().mergeOrSplit().run()],
                  ['Heading row on or off', () => c().toggleHeaderRow().run()],
                  ['Delete row', () => c().deleteRow().run()],
                  ['Delete column', () => c().deleteColumn().run()],
                  ['Delete table', () => c().deleteTable().run()],
                ] as Array<[string, () => void]>
              ).map(([l, fn]) => (
                <MenuItem
                  key={l}
                  danger={l.startsWith('Delete')}
                  onClick={() => {
                    fn();
                    close();
                  }}
                >
                  {l}
                </MenuItem>
              ))
            }
          </Menu>
        </>
      )}
    </div>
  );
}

/** Over selected text: the things people do to a few words. */
export function Bubble({
  editor,
  onLink,
  canvas,
}: {
  editor: Editor;
  onLink: () => void;
  canvas: HTMLElement | null;
}) {
  const [down, setDown] = useState(false);
  useEffect(() => {
    // Not while the mouse is still selecting.
    const on = (e: MouseEvent) => setDown(e.type === 'mousedown');
    document.addEventListener('mousedown', on);
    document.addEventListener('mouseup', on);
    return () => {
      document.removeEventListener('mousedown', on);
      document.removeEventListener('mouseup', on);
    };
  }, []);
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => {
      const { from, to, empty, $from } = e.state.selection;
      const text =
        !empty && e.state.doc.textBetween(from, to, ' ').trim() !== '' && $from.parent.inlineContent;
      return {
        at: text && !e.isActive('codeBlock') ? from : null,
        focused: e.isFocused,
        bold: e.isActive('bold'),
        italic: e.isActive('italic'),
        link: e.isActive('link'),
      };
    },
  });
  if (s.at === null || !s.focused || down || !canvas) return null;
  const at = editor.view.coordsAtPos(s.at);
  const box = canvas.getBoundingClientRect();
  return (
    <div
      role="toolbar"
      aria-label="Selected text"
      className="absolute z-30 flex rounded-md border border-zinc-200 bg-white p-0.5 shadow-lg"
      style={{
        left: Math.max(8, Math.min(at.left - box.left, box.width - 220)),
        top: Math.max(4, at.top - box.top - 46),
      }}
    >
      <IconButton
        label="Bold selected text"
        active={s.bold}
        onClick={() => editor.chain().focus().toggleBold().run()}
      >
        <Bold />
      </IconButton>
      <IconButton
        label="Italic selected text"
        active={s.italic}
        onClick={() => editor.chain().focus().toggleItalic().run()}
      >
        <Italic />
      </IconButton>
      <IconButton label="Link selected text" active={s.link} onClick={onLink}>
        <LinkIcon />
      </IconButton>
      <ColourMenu editor={editor} />
      {([2, 3] as const).map((level) => (
        <IconButton
          key={level}
          label={`Make this a heading ${level}`}
          onClick={() => editor.chain().focus().toggleHeading({ level }).run()}
        >
          H{level}
        </IconButton>
      ))}
    </div>
  );
}
