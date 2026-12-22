/** Form controls for the builder: colour references, toggles, numbers, rich text and display conditions. */
import { RULE_RE } from '@masterpress/theme-atlas/schema';
import { EditorContent, type JSONContent, useEditor } from '@tiptap/react';
import { useEffect, useId, useState } from 'react';
import { Button, Input, Select } from '../components/ui';
import { LinkDialog } from '../editor/dialogs';
import { extensions } from '../editor/extensions';
import type { Conditions } from './model';

export const PALETTE_NAMES = [
  'Accent',
  'Accent hover',
  'Headings',
  'Body text',
  'Muted text',
  'Borders',
  'Subtle background',
  'Background',
  'Text on accent',
];

/** A palette slot ("p1"…"p9"), a literal #rrggbb, or empty (inherit). */
export function ColorRefInput({
  label,
  value,
  onChange,
  palette,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  palette: string[];
}) {
  const id = useId();
  const custom = value.startsWith('#');
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm font-medium text-zinc-700">
        {label}
      </label>
      <div className="flex gap-2">
        <Select
          id={id}
          value={custom ? 'custom' : value}
          onChange={(e) => onChange(e.target.value === 'custom' ? palette[0] || '#000000' : e.target.value)}
        >
          <option value="">Default</option>
          {PALETTE_NAMES.map((n, i) => (
            <option key={n} value={`p${i + 1}`}>
              {n}
            </option>
          ))}
          <option value="custom">Custom colour…</option>
        </Select>
        {custom && (
          <input
            type="color"
            aria-label={`${label} colour`}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className="h-9 w-12 shrink-0 cursor-pointer rounded border border-zinc-300"
          />
        )}
      </div>
    </div>
  );
}

export function Toggle({
  label,
  checked,
  onChange,
  hint,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  hint?: string;
}) {
  return (
    <label className="flex items-start gap-2 text-sm">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 size-4 rounded border-zinc-300"
      />
      <span>
        {label}
        {hint && <span className="block text-xs text-zinc-500">{hint}</span>}
      </span>
    </label>
  );
}

export function NumberField({
  label,
  value,
  onChange,
  min,
  max,
  step = 1,
  unit,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  step?: number;
  unit?: string;
}) {
  const id = useId();
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm font-medium text-zinc-700">
        {label}
        {unit && <span className="ml-1 font-normal text-zinc-500">({unit})</span>}
      </label>
      <Input
        id={id}
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => {
          const n = Number(e.target.value);
          if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n)));
        }}
      />
    </div>
  );
}

export function SelectField<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<readonly [T, string]>;
  onChange: (v: T) => void;
}) {
  const id = useId();
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm font-medium text-zinc-700">
        {label}
      </label>
      <Select id={id} value={value} onChange={(e) => onChange(e.target.value as T)}>
        {options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </Select>
    </div>
  );
}

export function TextField({
  label,
  value,
  onChange,
  placeholder,
  hint,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  hint?: string;
}) {
  const id = useId();
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm font-medium text-zinc-700">
        {label}
        {hint && <span className="ml-1 font-normal text-zinc-500">{hint}</span>}
      </label>
      <Input id={id} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

const EMPTY: JSONContent = { type: 'doc', content: [{ type: 'paragraph' }] };

/** Compact block editor for HTML elements, widgets and hooks. Saves editor JSON; the server renders it. */
export function RichText({
  label,
  doc,
  onChange,
}: {
  label: string;
  doc: unknown;
  onChange: (doc: JSONContent) => void;
}) {
  const [linking, setLinking] = useState(false);
  const editor = useEditor({
    extensions: extensions('Write something…'),
    content: (doc as JSONContent) ?? EMPTY,
    injectCSS: false,
    editorProps: {
      attributes: {
        class: 'prose-sm min-h-24 px-3 py-2',
        'aria-label': label,
        role: 'textbox',
        'aria-multiline': 'true',
      },
    },
    onUpdate: ({ editor: e }) => onChange(e.getJSON()),
  });
  return (
    <div className="space-y-1">
      <span className="block text-sm font-medium text-zinc-700">{label}</span>
      <div className="mp-content rounded-md border border-zinc-300 bg-white focus-within:border-blue-600">
        {editor && (
          <div className="flex gap-1 border-b border-zinc-200 p-1">
            {(
              [
                ['Bold', () => editor.chain().focus().toggleBold().run()],
                ['Italic', () => editor.chain().focus().toggleItalic().run()],
                [
                  'Link',
                  () => {
                    setLinking(true);
                  },
                ],
                ['List', () => editor.chain().focus().toggleBulletList().run()],
              ] as const
            ).map(([l, fn]) => (
              <Button key={l} size="sm" variant="ghost" onClick={fn}>
                {l}
              </Button>
            ))}
          </div>
        )}
        <EditorContent editor={editor} />
        {linking && editor && <LinkDialog editor={editor} onClose={() => setLinking(false)} />}
      </div>
    </div>
  );
}

// ── display conditions ─────────────────────────────────────────────────────────────────

const RULES: ReadonlyArray<readonly [string, string, 'none' | 'type' | 'id']> = [
  ['front', 'Front page', 'none'],
  ['home', 'Blog index', 'none'],
  ['singular', 'Any single post or page', 'none'],
  ['archive', 'Any archive', 'none'],
  ['single', 'Single of a type…', 'type'],
  ['archive:', 'Archive of a type…', 'type'],
  ['post', 'A specific post (id)…', 'id'],
  ['in-term', 'Posts in a category/tag (id)…', 'id'],
  ['term', 'A category/tag archive (id)…', 'id'],
  ['author', 'Author archives', 'none'],
  ['search', 'Search results', 'none'],
  ['404', 'Not found page', 'none'],
];

function RuleAdder({ onAdd, types }: { onAdd: (rule: string) => void; types: string[] }) {
  const [rule, setRule] = useState('front');
  const [arg, setArg] = useState('');
  const def = RULES.find((r) => r[0] === rule)!;
  const value =
    def[2] === 'none' ? rule : `${rule === 'archive:' ? 'archive' : rule}:${arg.trim()}`.replace(/:$/, '');
  const valid = RULE_RE.test(value);
  return (
    <div className="flex flex-wrap gap-2">
      <Select aria-label="Rule" value={rule} onChange={(e) => setRule(e.target.value)} className="w-auto">
        {RULES.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </Select>
      {def[2] === 'type' && (
        <Select
          aria-label="Post type"
          value={arg}
          onChange={(e) => setArg(e.target.value)}
          className="w-auto"
        >
          <option value="">Choose…</option>
          {types.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </Select>
      )}
      {def[2] === 'id' && (
        <Input
          aria-label="Id"
          value={arg}
          onChange={(e) => setArg(e.target.value)}
          className="w-24"
          inputMode="numeric"
        />
      )}
      <Button size="sm" variant="secondary" disabled={!valid} onClick={() => onAdd(value)}>
        Add
      </Button>
    </div>
  );
}

export function ConditionsEditor({
  value,
  onChange,
  types,
}: {
  value: Conditions;
  onChange: (c: Conditions) => void;
  types: string[];
}) {
  const all = 'all' in value;
  const include = all ? [] : value.include;
  const exclude = all ? [] : value.exclude;
  const set = (inc: string[], exc: string[]) =>
    onChange(inc.length ? { include: inc, exclude: exc } : { all: true });
  const chips = (list: string[], remove: (r: string) => void) => (
    <ul className="flex flex-wrap gap-1">
      {list.map((r) => (
        <li key={r} className="flex items-center gap-1 rounded-full bg-zinc-100 px-2 py-0.5 text-xs">
          {r}
          <button
            type="button"
            aria-label={`Remove ${r}`}
            onClick={() => remove(r)}
            className="text-zinc-500"
          >
            ✕
          </button>
        </li>
      ))}
    </ul>
  );
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium text-zinc-700">Display on</legend>
      <p className="text-xs text-zinc-500">
        {all
          ? 'Entire site. Add rules to limit where this shows; the most specific match wins.'
          : 'Only where a rule matches.'}
      </p>
      {chips(include, (r) =>
        set(
          include.filter((x) => x !== r),
          exclude,
        ),
      )}
      <RuleAdder types={types} onAdd={(r) => !include.includes(r) && set([...include, r], exclude)} />
      {!all && (
        <>
          <span className="block pt-1 text-sm font-medium text-zinc-700">Except</span>
          {chips(exclude, (r) =>
            set(
              include,
              exclude.filter((x) => x !== r),
            ),
          )}
          <RuleAdder types={types} onAdd={(r) => !exclude.includes(r) && set(include, [...exclude, r])} />
        </>
      )}
    </fieldset>
  );
}

/** Keeps a local copy of `value` and calls `onCommit` on blur (for inputs that would re-render a preview). */
export function useCommitted<T>(value: T) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return [v, setV] as const;
}
