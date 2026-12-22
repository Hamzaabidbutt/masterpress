/** Settings of the block the cursor is in, with a trail to the blocks around it. */
import {
  BUTTON_VARIANTS,
  cleanClass,
  ID_RE,
  SECTION_PADS,
  SECTION_TAGS,
  SECTION_TONES,
  SPACER_SIZES,
} from '@masterpress/shared/blocks';
import { type Editor, useEditorState } from '@tiptap/react';
import { ArrowDown, ArrowUp, Copy, Trash2, Ungroup } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button, Field, Input, Select, Textarea } from '../components/ui';
import {
  type BlockRef,
  blockPath,
  deleteBlock,
  duplicateBlock,
  labelOf,
  moveBlock,
  selectBlock,
  setBlockAttrs,
  setColumnCount,
  siblings,
  unwrapBlock,
} from './blocks';
import { LinkField, LinkOptions, toHref } from './dialogs';
import { CALLOUT_VARIANTS } from './extensions';
import { IconButton } from './panels';

type Choice = readonly [string, string];
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
const SIZE: Record<string, string> = { s: 'Small', m: 'Medium', l: 'Large', xl: 'Very large' };
const TONE: Record<string, string> = {
  subtle: 'Light background',
  accent: 'Accent colour',
  dark: 'Dark',
  outline: 'Border only',
};

export function Inspector({
  editor,
  onReplaceImage,
  onAddToGallery,
}: {
  editor: Editor;
  onReplaceImage: (pos: number) => void;
  onAddToGallery: (pos: number) => void;
}) {
  const path = useEditorState({ editor, selector: ({ editor: e }) => blockPath(e.state) });
  const block = path.at(-1);
  if (!block)
    return <p className="p-4 text-sm text-zinc-500">Click a block in the text to change its settings.</p>;
  return (
    <div className="space-y-5 p-4">
      {path.length > 1 && (
        <nav aria-label="Block position" className="flex flex-wrap items-center gap-1 text-xs text-zinc-500">
          {path.map((b, i) => (
            <span key={b.pos} className="flex items-center gap-1">
              {i > 0 && '›'}
              <button
                type="button"
                className="rounded px-1 py-0.5 hover:bg-zinc-100 hover:text-zinc-900"
                aria-current={b === block ? 'true' : undefined}
                onClick={() => selectBlock(editor, b.pos)}
              >
                {labelOf(b)}
              </button>
            </span>
          ))}
        </nav>
      )}
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">{labelOf(block)}</h3>
        <BlockActions editor={editor} block={block} />
      </div>
      <BlockFields
        key={`${block.type}-${block.pos}`}
        editor={editor}
        b={block}
        onReplaceImage={onReplaceImage}
        onAddToGallery={onAddToGallery}
      />
    </div>
  );
}

const CONTAINERS = new Set(['section', 'callout', 'details', 'columns', 'blockquote', 'faq', 'gallery']);

export function BlockActions({ editor, block }: { editor: Editor; block: BlockRef }) {
  if (block.type === 'column') return null; // changed through its columns block
  const { index, count } = siblings(editor.state, block.pos);
  return (
    <div className="flex">
      <IconButton label="Move up" disabled={index === 0} onClick={() => moveBlock(editor, block.pos, -1)}>
        <ArrowUp />
      </IconButton>
      <IconButton
        label="Move down"
        disabled={index >= count - 1}
        onClick={() => moveBlock(editor, block.pos, 1)}
      >
        <ArrowDown />
      </IconButton>
      {CONTAINERS.has(block.type) && (
        <IconButton label="Take the content out of this block" onClick={() => unwrapBlock(editor, block.pos)}>
          <Ungroup />
        </IconButton>
      )}
      <IconButton label="Duplicate" onClick={() => duplicateBlock(editor, block.pos)}>
        <Copy />
      </IconButton>
      <IconButton
        label="Delete block"
        onClick={() => deleteBlock(editor, block.pos)}
        className="text-red-700"
      >
        <Trash2 />
      </IconButton>
    </div>
  );
}

function Pick({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: unknown;
  options: readonly Choice[];
  onChange: (v: string) => void;
}) {
  const id = `block-${label.toLowerCase().replace(/\W+/g, '-')}`;
  return (
    <Field label={label} id={id}>
      <Select id={id} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)}>
        {options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/** Saved when the field is left, so half-typed values never reach the document. */
function LateInput({
  label,
  hint,
  value,
  onCommit,
}: {
  label: string;
  hint?: string;
  value: string;
  onCommit: (v: string) => void;
}) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const id = `block-${label.toLowerCase().replace(/\W+/g, '-')}`;
  return (
    <Field label={label} id={id} hint={hint}>
      <Input
        id={id}
        value={v}
        onChange={(e) => setV(e.target.value)}
        onBlur={() => v !== value && onCommit(v)}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
      />
    </Field>
  );
}

function BlockFields({
  editor,
  b,
  onReplaceImage,
  onAddToGallery,
}: {
  editor: Editor;
  b: BlockRef;
  onReplaceImage: (pos: number) => void;
  onAddToGallery: (pos: number) => void;
}) {
  const a = b.attrs;
  const set = (attrs: Record<string, unknown>) => setBlockAttrs(editor, b.pos, attrs);
  return (
    <div className="space-y-4">
      {b.type === 'image' && (
        <>
          <Field
            label="Description (alt text)"
            id="block-alt"
            hint="for people who can’t see the image, and for search"
          >
            <Textarea
              id="block-alt"
              rows={2}
              value={String(a.alt ?? '')}
              onChange={(e) => set({ alt: e.target.value })}
            />
          </Field>
          <Pick
            label="Position"
            value={a.align}
            options={[
              ['', 'Normal'],
              ['left', 'Left, text beside it'],
              ['center', 'Centred'],
              ['right', 'Right, text beside it'],
              ['wide', 'Wider than the text'],
              ['full', 'Full width of the page'],
            ]}
            onChange={(v) => set({ align: v || null })}
          />
          <HrefField
            label="Link"
            value={String(a.href ?? '')}
            onChange={(href) => set({ href: href || null })}
          />
          {!!a.href && (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={a.target === '_blank'}
                onChange={(e) => set({ target: e.target.checked ? '_blank' : null })}
              />
              Open in a new tab
            </label>
          )}
          <Button size="sm" variant="secondary" onClick={() => onReplaceImage(b.pos)}>
            Replace image
          </Button>
        </>
      )}
      {b.type === 'button' && (
        <>
          <HrefField label="Link" value={String(a.href ?? '')} onChange={(href) => set({ href })} />
          <LinkOptions
            value={{ href: '', target: a.target as string | null, rel: a.rel as string | null }}
            onChange={(v) => set({ target: v.target, rel: v.rel })}
          />
          <Pick
            label="Style"
            value={a.variant}
            options={BUTTON_VARIANTS.map((v) => [v, cap(v)] as const)}
            onChange={(variant) => set({ variant })}
          />
        </>
      )}
      {b.type === 'section' && (
        <>
          <Pick
            label="Background"
            value={a.tone}
            options={[['', 'None'], ...SECTION_TONES.map((t) => [t, TONE[t]!] as const)]}
            onChange={(v) => set({ tone: v || null })}
          />
          <Pick
            label="Inner space"
            value={a.pad}
            options={[['', 'Default'], ...SECTION_PADS.map((t) => [t, SIZE[t]!] as const)]}
            onChange={(v) => set({ pad: v || null })}
          />
          <Pick
            label="HTML element"
            value={a.tag}
            options={SECTION_TAGS.map((t) => [t, `<${t}>`] as const)}
            onChange={(tag) => set({ tag })}
          />
        </>
      )}
      {b.type === 'columns' && (
        <Pick
          label="Number of columns"
          value={a.count}
          options={['2', '3', '4'].map((n) => [n, n] as const)}
          onChange={(v) => setColumnCount(editor, b.pos, Number(v))}
        />
      )}
      {b.type === 'callout' && (
        <Pick
          label="Kind"
          value={a.variant}
          options={CALLOUT_VARIANTS.map((v) => [v, cap(v)] as const)}
          onChange={(variant) => set({ variant })}
        />
      )}
      {b.type === 'gallery' && (
        <>
          <Pick
            label="Images per row"
            value={a.columns}
            options={['2', '3', '4', '5', '6'].map((n) => [n, n] as const)}
            onChange={(v) => set({ columns: Number(v) })}
          />
          <Button size="sm" variant="secondary" onClick={() => onAddToGallery(b.pos)}>
            Add images
          </Button>
        </>
      )}
      {b.type === 'details' && (
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={a.open === true}
            onChange={(e) => set({ open: e.target.checked })}
          />
          Open when the page loads
        </label>
      )}
      {b.type === 'faq' && (
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            const node = editor.state.doc.nodeAt(b.pos);
            const item = editor.schema.nodes.faqItem!.createAndFill();
            if (node && item) editor.view.dispatch(editor.state.tr.insert(b.pos + node.nodeSize - 1, item));
          }}
        >
          Add a question
        </Button>
      )}
      {b.type === 'spacer' && (
        <Pick
          label="Height"
          value={a.size}
          options={SPACER_SIZES.map((s) => [s, SIZE[s]!] as const)}
          onChange={(size) => set({ size })}
        />
      )}
      {b.type === 'heading' && (
        <Pick
          label="Level"
          value={a.level}
          options={['2', '3', '4', '5', '6'].map((n) => [n, `Heading ${n}`] as const)}
          onChange={(v) => set({ level: Number(v) })}
        />
      )}
      {b.type === 'codeBlock' && (
        <LateInput
          label="Language"
          hint="(js, css, php …)"
          value={String(a.language ?? '')}
          onCommit={(v) => set({ language: v.trim() || null })}
        />
      )}
      {b.type === 'orderedList' && (
        <LateInput
          label="Start at"
          value={String(a.start ?? 1)}
          onCommit={(v) => set({ start: Math.max(0, Number.parseInt(v, 10) || 1) })}
        />
      )}
      {b.type === 'toc' && (
        <p className="text-sm text-zinc-500">Built from your H2 and H3 headings when the page is shown.</p>
      )}
      {b.type === 'html' && (
        <p className="text-sm text-zinc-500">
          Only administrators can publish custom HTML. Scripts run only if the site’s own code is turned on
          under Settings → Code &amp; ads.
        </p>
      )}
      {b.type !== 'image' && b.type !== 'button' && 'align' in a && (
        <Pick
          label="Text alignment"
          value={a.align}
          options={[
            ['', 'Default'],
            ['left', 'Left'],
            ['center', 'Centre'],
            ['right', 'Right'],
            ['justify', 'Justified'],
          ]}
          onChange={(v) => set({ align: v || null })}
        />
      )}
      {b.type === 'button' && (
        <Pick
          label="Position"
          value={a.align}
          options={[
            ['', 'Left'],
            ['center', 'Centre'],
            ['right', 'Right'],
          ]}
          onChange={(v) => set({ align: v || null })}
        />
      )}
      {('class' in a || 'id' in a) && (
        <details className="border-t border-zinc-200 pt-3 text-sm">
          <summary className="cursor-pointer text-zinc-600">Advanced</summary>
          <div className="mt-3 space-y-3">
            {'id' in a && (
              <LateInput
                label="Anchor"
                hint="(link here with #name)"
                value={String(a.id ?? '')}
                onCommit={(v) => {
                  const id = v.trim().replace(/^#/, '').replace(/\s+/g, '-');
                  set({ id: ID_RE.test(id) ? id : null });
                }}
              />
            )}
            {'class' in a && (
              <LateInput
                label="CSS classes"
                hint="(for your theme CSS)"
                value={String(a.class ?? '')}
                onCommit={(v) => set({ class: cleanClass(v) || null })}
              />
            )}
          </div>
        </details>
      )}
    </div>
  );
}

function HrefField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const bad = v.trim() !== '' && toHref(v) === null;
  return (
    <Field label={label} id="block-link">
      <LinkField
        id="block-link"
        value={v}
        onChange={(x) => {
          setV(x);
          const href = toHref(x);
          if (href !== null || x.trim() === '') onChange(href ?? '');
        }}
      />
      {bad && <p className="text-xs text-zinc-500">Pick a page from the list, or paste a full link.</p>}
    </Field>
  );
}
