/** How blocks with their own fields look and are edited inside the canvas. */
import { Selection } from '@tiptap/pm/state';
import { NodeViewContent, type NodeViewProps, NodeViewWrapper } from '@tiptap/react';
import { ChevronDown, ChevronRight, Code2, Play, Repeat } from 'lucide-react';
import { useEffect, useState } from 'react';
import { cx } from '../components/ui';

/** A text field bound to a block attribute. Local state keeps the caret still while the document updates. */
function AttrInput({
  p,
  name,
  label,
  placeholder,
  className,
  multiline,
}: {
  p: NodeViewProps;
  name: string;
  label: string;
  placeholder?: string;
  className?: string;
  multiline?: boolean;
}) {
  const stored = String(p.node.attrs[name] ?? '');
  const [value, setValue] = useState(stored);
  useEffect(() => setValue(stored), [stored]);
  const props = {
    value,
    placeholder,
    'aria-label': label,
    disabled: !p.editor.isEditable,
    className: cx('w-full bg-transparent outline-none placeholder:text-zinc-400', className),
    onChange: (e: { target: { value: string } }) => {
      setValue(e.target.value);
      p.updateAttributes({ [name]: e.target.value });
    },
  };
  if (multiline)
    return <textarea {...props} spellCheck={false} rows={Math.min(24, value.split('\n').length + 1)} />;
  return (
    <input
      {...props}
      onKeyDown={(e) => {
        if (e.key !== 'Enter') return;
        // Enter moves on into the block's text, or to the block after it.
        e.preventDefault();
        const pos = p.getPos();
        if (pos === undefined) return;
        const inside = p.node.isAtom ? pos + p.node.nodeSize : pos + 2;
        const { view } = p.editor;
        const tr = view.state.tr;
        view.dispatch(tr.setSelection(Selection.near(tr.doc.resolve(inside))).scrollIntoView());
        // At once, not on the next frame as Tiptap's own focus() does: fast typists lose letters.
        view.focus();
      }}
    />
  );
}

export function ImageView(p: NodeViewProps) {
  const a = p.node.attrs;
  return (
    <NodeViewWrapper
      as="figure"
      data-drag-handle=""
      className={cx('mp-image', a.align && `mp-image--${a.align}`)}
    >
      <img src={a.src} alt={a.alt ?? ''} draggable={false} />
      {(p.selected || a.caption) && (
        <AttrInput
          p={p}
          name="caption"
          label="Caption"
          placeholder="Add a caption"
          className="mt-1 text-center text-sm text-zinc-500"
        />
      )}
      {!a.alt && <span className="mp-badge">No alt text</span>}
    </NodeViewWrapper>
  );
}

function Fold({ open, onToggle, label }: { open: boolean; onToggle: () => void; label: string }) {
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      aria-label={label}
      className="rounded p-0.5 hover:bg-zinc-200"
    >
      <Icon className="size-4" />
    </button>
  );
}

function Folding({
  p,
  attr,
  label,
  placeholder,
  cls,
}: {
  p: NodeViewProps;
  attr: string;
  label: string;
  placeholder: string;
  cls: string;
}) {
  const [open, setOpen] = useState(true);
  return (
    <NodeViewWrapper className={cls}>
      <div contentEditable={false} className="flex items-center gap-1.5 py-2 font-semibold">
        <Fold open={open} onToggle={() => setOpen(!open)} label={open ? 'Fold' : 'Unfold'} />
        <AttrInput p={p} name={attr} label={label} placeholder={placeholder} className="font-semibold" />
      </div>
      <div hidden={!open} className="pb-3 pl-6">
        <NodeViewContent />
      </div>
    </NodeViewWrapper>
  );
}
export const DetailsView = (p: NodeViewProps) => (
  <Folding
    p={p}
    attr="summary"
    label="Title of the fold-out"
    placeholder="Title people click"
    cls="mp-details"
  />
);
export const FaqItemView = (p: NodeViewProps) => (
  <Folding p={p} attr="question" label="Question" placeholder="Question" cls="mp-details mp-faq__item" />
);

export function EmbedView(p: NodeViewProps) {
  return (
    <NodeViewWrapper data-drag-handle="" className="mp-embed">
      <Play className="size-8 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1">
        <AttrInput p={p} name="title" label="Video title" placeholder="Video title" className="font-medium" />
        <div className="truncate text-xs text-zinc-400">
          {p.node.attrs.provider === 'vimeo' ? 'Vimeo' : 'YouTube'} · {p.node.attrs.id}
        </div>
      </div>
    </NodeViewWrapper>
  );
}

export function ButtonView(p: NodeViewProps) {
  const a = p.node.attrs;
  return (
    <NodeViewWrapper data-drag-handle="" className="mp-button-wrap" data-align={a.align ?? undefined}>
      <span className={`mp-button mp-button--${a.variant}`}>
        {/* The hidden copy sizes the button to its text. */}
        <span aria-hidden className="invisible whitespace-pre">
          {a.label || 'Button text'}
        </span>
        <AttrInput
          p={p}
          name="label"
          label="Button text"
          placeholder="Button text"
          className="absolute inset-0 px-5 text-center placeholder:text-current placeholder:opacity-60"
        />
      </span>
      {!a.href && <span className="mp-badge">No link yet: set it in the block settings</span>}
    </NodeViewWrapper>
  );
}

export function HtmlView(p: NodeViewProps) {
  return (
    <NodeViewWrapper className="mp-atom">
      <div contentEditable={false} className="mb-2 flex items-center gap-2 text-xs font-medium text-zinc-500">
        <Code2 className="size-4" aria-hidden /> Custom HTML
      </div>
      <AttrInput
        p={p}
        name="html"
        label="HTML code"
        placeholder="<div>…</div>"
        multiline
        className="resize-y font-mono text-xs"
      />
    </NodeViewWrapper>
  );
}

export function ReusableView(p: NodeViewProps) {
  return (
    <NodeViewWrapper data-drag-handle="" className="mp-atom flex items-center gap-2">
      <Repeat className="size-4" aria-hidden /> Reusable block #{p.node.attrs.ref}
    </NodeViewWrapper>
  );
}
