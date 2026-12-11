import { type Editor, useEditorState } from '@tiptap/react';
import type { ReactNode } from 'react';
import { cx } from '../components/ui';
import { CALLOUT_VARIANTS, parseVideoUrl } from './extensions';

function B({
  on,
  active,
  label,
  children,
  disabled,
}: {
  on: () => void;
  active?: boolean;
  label: string;
  children: ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={on}
      className={cx(
        'h-8 min-w-8 rounded px-1.5 text-sm hover:bg-zinc-200 disabled:opacity-40',
        active && 'bg-zinc-200 font-semibold',
      )}
    >
      {children}
    </button>
  );
}
const Sep = () => <span className="mx-1 h-5 w-px bg-zinc-300" aria-hidden />;

export function Toolbar({ editor, onImage }: { editor: Editor; onImage: () => void }) {
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      underline: e.isActive('underline'),
      strike: e.isActive('strike'),
      code: e.isActive('code'),
      highlight: e.isActive('highlight'),
      link: e.isActive('link'),
      h2: e.isActive('heading', { level: 2 }),
      h3: e.isActive('heading', { level: 3 }),
      h4: e.isActive('heading', { level: 4 }),
      ul: e.isActive('bulletList'),
      ol: e.isActive('orderedList'),
      quote: e.isActive('blockquote'),
      pre: e.isActive('codeBlock'),
      table: e.isActive('table'),
      canUndo: e.can().undo(),
      canRedo: e.can().redo(),
    }),
  });
  const c = () => editor.chain().focus();
  const link = () => {
    const prev = editor.getAttributes('link').href as string | undefined;
    const href = prompt('Link URL (empty to remove)', prev ?? 'https://');
    if (href === null) return;
    if (!href.trim()) c().extendMarkRange('link').unsetLink().run();
    else c().extendMarkRange('link').setLink({ href: href.trim() }).run();
  };
  const video = () => {
    const url = prompt('YouTube or Vimeo URL');
    if (!url) return;
    const v = parseVideoUrl(url);
    if (!v) return alert('That is not a YouTube or Vimeo link.');
    const title = prompt('Video title (for accessibility and search)') ?? '';
    c()
      .insertContent({ type: 'embed', attrs: { ...v, title } })
      .run();
  };
  const callout = () => {
    const variant = prompt(`Callout style: ${CALLOUT_VARIANTS.join(', ')}`, 'info');
    if (!variant) return;
    c()
      .insertContent({
        type: 'callout',
        attrs: { variant: (CALLOUT_VARIANTS as readonly string[]).includes(variant) ? variant : 'info' },
        content: [{ type: 'paragraph' }],
      })
      .run();
  };
  return (
    <div
      className="sticky top-0 z-10 flex flex-wrap items-center gap-0.5 border-b border-zinc-200 bg-zinc-50 px-2 py-1"
      role="toolbar"
      aria-label="Formatting"
    >
      <B label="Bold" active={s.bold} on={() => c().toggleBold().run()}>
        <b>B</b>
      </B>
      <B label="Italic" active={s.italic} on={() => c().toggleItalic().run()}>
        <i>I</i>
      </B>
      <B label="Underline" active={s.underline} on={() => c().toggleUnderline().run()}>
        <u>U</u>
      </B>
      <B label="Strikethrough" active={s.strike} on={() => c().toggleStrike().run()}>
        <s>S</s>
      </B>
      <B label="Inline code" active={s.code} on={() => c().toggleCode().run()}>
        {'<>'}
      </B>
      <B label="Highlight" active={s.highlight} on={() => c().toggleHighlight().run()}>
        ▮
      </B>
      <B label="Link" active={s.link} on={link}>
        🔗
      </B>
      <Sep />
      <B label="Heading 2" active={s.h2} on={() => c().toggleHeading({ level: 2 }).run()}>
        H2
      </B>
      <B label="Heading 3" active={s.h3} on={() => c().toggleHeading({ level: 3 }).run()}>
        H3
      </B>
      <B label="Heading 4" active={s.h4} on={() => c().toggleHeading({ level: 4 }).run()}>
        H4
      </B>
      <Sep />
      <B label="Bulleted list" active={s.ul} on={() => c().toggleBulletList().run()}>
        •
      </B>
      <B label="Numbered list" active={s.ol} on={() => c().toggleOrderedList().run()}>
        1.
      </B>
      <B label="Quote" active={s.quote} on={() => c().toggleBlockquote().run()}>
        ❝
      </B>
      <B label="Code block" active={s.pre} on={() => c().toggleCodeBlock().run()}>
        {'{ }'}
      </B>
      <B label="Divider" on={() => c().setHorizontalRule().run()}>
        ―
      </B>
      <Sep />
      <B label="Image" on={onImage}>
        🖼
      </B>
      <B label="Video" on={video}>
        ▶
      </B>
      <B label="Table" on={() => c().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}>
        ▦
      </B>
      {s.table && (
        <>
          <B label="Add row" on={() => c().addRowAfter().run()}>
            +row
          </B>
          <B label="Add column" on={() => c().addColumnAfter().run()}>
            +col
          </B>
          <B label="Delete table" on={() => c().deleteTable().run()}>
            ✕tbl
          </B>
        </>
      )}
      <B label="Callout" on={callout}>
        ℹ
      </B>
      <B label="Table of contents" on={() => c().insertContent({ type: 'toc' }).run()}>
        ☰
      </B>
      <Sep />
      <B label="Undo" disabled={!s.canUndo} on={() => c().undo().run()}>
        ↶
      </B>
      <B label="Redo" disabled={!s.canRedo} on={() => c().redo().run()}>
        ↷
      </B>
    </div>
  );
}
