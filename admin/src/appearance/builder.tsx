/**
 * Header / footer / sidebar / hook builders. Elements live in "zones" (a header slot or a footer
 * column), addressed by a path into the part's data. Zones accept drag-and-drop; every move also has a
 * keyboard path (arrow buttons and a "Move to" select).
 */
import {
  type ElementType,
  FOOTER_LAYOUTS,
  type HeaderRow,
  HOOKS,
  type HookName,
  ROWS,
  SLOTS,
} from '@masterpress/theme-atlas/schema';
import { createContext, type ReactNode, useContext, useState } from 'react';
import { Button, Card, cx, Select } from '../components/ui';
import {
  ColorRefInput,
  ConditionsEditor,
  NumberField,
  RichText,
  SelectField,
  TextField,
  Toggle,
} from './fields';
import {
  ELEMENTS,
  type Element,
  getIn,
  HOOK_LABEL,
  makeElement,
  makeWidget,
  type Part,
  setIn,
  WIDGETS,
  type Widget,
  type WidgetType,
} from './model';

type Path = Array<string | number>;

export interface BuilderEnv {
  palette: string[];
  /** Menu handles: locations and "menu-<id>". */
  menus: Array<{ handle: string; label: string }>;
  sidebars: string[];
  types: string[];
}

interface ZoneCtx {
  data: Record<string, unknown>;
  set: (path: Path, value: unknown) => void;
  zones: Array<{ path: Path; label: string }>;
  selected: string | null;
  select: (id: string | null) => void;
  env: BuilderEnv;
}
const Ctx = createContext<ZoneCtx | null>(null);
const useZone = () => useContext(Ctx)!;

let dragging: { from: Path; index: number } | null = null;
const key = (p: Path) => p.join('.');

function moveElement(z: ZoneCtx, from: Path, index: number, to: Path, toIndex: number) {
  const src = [...((getIn(z.data, from) as Element[]) ?? [])];
  const [el] = src.splice(index, 1);
  if (!el) return;
  let data = setIn(z.data, from, src);
  const dst = [...((getIn(data, to) as Element[]) ?? [])];
  dst.splice(Math.min(toIndex, dst.length), 0, el);
  data = setIn(data, to, dst);
  z.set([], data);
}

function Zone({ path, label, vertical = false }: { path: Path; label: string; vertical?: boolean }) {
  const z = useZone();
  const items = (getIn(z.data, path) as Element[] | undefined) ?? [];
  const [over, setOver] = useState(false);
  const [adding, setAdding] = useState(false);
  const drop = (e: React.DragEvent, at: number) => {
    e.preventDefault();
    e.stopPropagation();
    setOver(false);
    if (dragging) moveElement(z, dragging.from, dragging.index, path, at);
    dragging = null;
  };
  return (
    <fieldset
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => drop(e, items.length)}
      className={cx(
        'flex min-h-11 flex-1 flex-wrap items-center gap-1 rounded-md border border-dashed p-1',
        vertical && 'flex-col items-stretch',
        over ? 'border-blue-500 bg-blue-50' : 'border-zinc-300 bg-zinc-50',
      )}
    >
      <legend className="sr-only">{label}</legend>
      {items.map((el, i) => (
        // biome-ignore lint/a11y/noStaticElementInteractions: drop target between chips (keyboard path: Move controls)
        <div
          key={el.id}
          draggable
          onDragStart={() => {
            dragging = { from: path, index: i };
          }}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => drop(e, i)}
          className={cx(
            'flex items-center rounded border bg-white text-xs shadow-xs',
            z.selected === el.id ? 'border-blue-600 ring-2 ring-blue-600/20' : 'border-zinc-300',
          )}
        >
          <button
            type="button"
            className="cursor-grab px-2 py-1"
            aria-pressed={z.selected === el.id}
            onClick={() => z.select(z.selected === el.id ? null : el.id)}
          >
            {ELEMENTS[el.type].label}
            {el.type === 'nav' && <span className="text-zinc-500"> · {el.menu}</span>}
            {el.type === 'button' && <span className="text-zinc-500"> · {el.label}</span>}
          </button>
        </div>
      ))}
      {adding ? (
        <Select
          aria-label={`Add element to ${label}`}
          autoFocus
          className="h-7 w-auto text-xs"
          value=""
          onBlur={() => setAdding(false)}
          onChange={(e) => {
            const el = makeElement(e.target.value as ElementType, z.env.menus[0]?.handle);
            z.set(path, [...items, el]);
            z.select(el.id);
            setAdding(false);
          }}
        >
          <option value="">Add…</option>
          {Object.entries(ELEMENTS).map(([t, d]) => (
            <option key={t} value={t}>
              {d.label}
            </option>
          ))}
        </Select>
      ) : (
        <button
          type="button"
          aria-label={`Add element to ${label}`}
          onClick={() => setAdding(true)}
          className="rounded px-2 py-1 text-xs text-zinc-500 hover:bg-zinc-200"
        >
          +
        </button>
      )}
    </fieldset>
  );
}

/** Finds the selected element's zone and index. */
function locate(z: ZoneCtx): { path: Path; index: number; el: Element } | null {
  if (!z.selected) return null;
  for (const zone of z.zones) {
    const list = (getIn(z.data, zone.path) as Element[] | undefined) ?? [];
    const i = list.findIndex((e) => e.id === z.selected);
    if (i >= 0) return { path: zone.path, index: i, el: list[i]! };
  }
  return null;
}

function ElementSettings() {
  const z = useZone();
  const at = locate(z);
  if (!at) return null;
  const { el, path, index } = at;
  const list = (getIn(z.data, path) as Element[]) ?? [];
  const upd = (patch: Partial<Element>) => z.set([...path, index], { ...el, ...patch });
  const menus = z.env.menus.map((m) => [m.handle, m.label] as const);
  return (
    <Card
      title={`${ELEMENTS[el.type].label} settings`}
      actions={
        <div className="flex gap-1">
          <Button
            size="sm"
            variant="ghost"
            aria-label="Move earlier"
            disabled={index === 0}
            onClick={() => moveElement(z, path, index, path, index - 1)}
          >
            ←
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label="Move later"
            disabled={index === list.length - 1}
            onClick={() => moveElement(z, path, index, path, index + 2)}
          >
            →
          </Button>
          <Button
            size="sm"
            variant="danger"
            onClick={() => {
              z.set(
                path,
                list.filter((_, i) => i !== index),
              );
              z.select(null);
            }}
          >
            Remove
          </Button>
        </div>
      }
    >
      <div className="grid gap-3 @sm:grid-cols-2">
        <p className="text-xs text-zinc-500 @sm:col-span-2">{ELEMENTS[el.type].help}</p>
        <div className="space-y-1">
          <label htmlFor="el-move" className="block text-sm font-medium text-zinc-700">
            Move to
          </label>
          <Select
            id="el-move"
            value={key(path)}
            onChange={(e) => {
              const to = z.zones.find((x) => key(x.path) === e.target.value);
              if (to) moveElement(z, path, index, to.path, Number.MAX_SAFE_INTEGER);
            }}
          >
            {z.zones.map((x) => (
              <option key={key(x.path)} value={key(x.path)}>
                {x.label}
              </option>
            ))}
          </Select>
        </div>
        {el.type === 'logo' && (
          <Toggle label="Show tagline" checked={el.showTagline} onChange={(v) => upd({ showTagline: v })} />
        )}
        {el.type === 'nav' && (
          <>
            <SelectField label="Menu" value={el.menu} options={menus} onChange={(v) => upd({ menu: v })} />
            <TextField label="Accessible name" value={el.label} onChange={(v) => upd({ label: v })} />
          </>
        )}
        {el.type === 'search' && (
          <SelectField
            label="Style"
            value={el.style}
            options={[
              ['icon', 'Icon (opens a search box)'],
              ['form', 'Inline form'],
            ]}
            onChange={(v) => upd({ style: v })}
          />
        )}
        {el.type === 'button' && (
          <>
            <TextField label="Label" value={el.label} onChange={(v) => upd({ label: v })} />
            <TextField label="Link" value={el.url} onChange={(v) => upd({ url: v })} placeholder="/contact" />
            <SelectField
              label="Style"
              value={el.style}
              options={[
                ['primary', 'Primary'],
                ['secondary', 'Secondary'],
              ]}
              onChange={(v) => upd({ style: v })}
            />
          </>
        )}
        {el.type === 'html' && (
          <div className="@sm:col-span-2">
            <RichText
              key={el.id}
              label="Content"
              doc={el.doc}
              onChange={(doc) => upd({ doc } as Partial<Element>)}
            />
          </div>
        )}
        {el.type === 'contact' && (
          <fieldset className="space-y-1">
            <legend className="text-sm font-medium text-zinc-700">Show</legend>
            {(['phone', 'email', 'address'] as const).map((k) => (
              <Toggle
                key={k}
                label={k}
                checked={el.items.includes(k)}
                onChange={(v) => upd({ items: v ? [...el.items, k] : el.items.filter((x) => x !== k) })}
              />
            ))}
          </fieldset>
        )}
        {el.type === 'widgets' && (
          <SelectField
            label="Sidebar"
            value={el.sidebar}
            options={z.env.sidebars.map((s) => [s, s] as const)}
            onChange={(v) => upd({ sidebar: v })}
          />
        )}
        {el.type === 'toggle' && (
          <TextField label="Label" value={el.label} onChange={(v) => upd({ label: v })} />
        )}
        {el.type === 'copyright' && (
          <TextField
            label="Text"
            hint="{year}, {site_title}"
            value={el.text}
            onChange={(v) => upd({ text: v })}
          />
        )}
      </div>
    </Card>
  );
}

function Builder({
  part,
  onChange,
  env,
  zones,
  children,
}: {
  part: Part;
  onChange: (p: Part) => void;
  env: BuilderEnv;
  zones: Array<{ path: Path; label: string }>;
  children: ReactNode;
}) {
  const [selected, select] = useState<string | null>(null);
  const ctx: ZoneCtx = {
    data: part.data,
    set: (path, value) => onChange({ ...part, data: setIn(part.data, path, value) }),
    zones,
    selected,
    select,
    env,
  };
  return (
    <Ctx.Provider value={ctx}>
      <div className="space-y-4">
        {children}
        <ElementSettings />
      </div>
    </Ctx.Provider>
  );
}

const SLOT_LABEL: Record<(typeof SLOTS)[number], string> = {
  left: 'Left',
  centerLeft: 'Center left',
  center: 'Center',
  centerRight: 'Center right',
  right: 'Right',
};

function RowSettings({
  row,
  set,
  palette,
}: {
  row: HeaderRow;
  set: (p: Partial<HeaderRow>) => void;
  palette: string[];
}) {
  return (
    <div className="grid gap-3 @sm:grid-cols-2 @2xl:grid-cols-4">
      <NumberField
        label="Height"
        unit="px"
        min={24}
        max={200}
        value={row.height}
        onChange={(v) => set({ height: v })}
      />
      <ColorRefInput
        label="Background"
        value={row.background}
        palette={palette}
        onChange={(v) => set({ background: v })}
      />
      <ColorRefInput label="Text" value={row.text} palette={palette} onChange={(v) => set({ text: v })} />
      <div className="space-y-2 pt-6">
        <Toggle label="Contained width" checked={row.contained} onChange={(v) => set({ contained: v })} />
        <Toggle label="Bottom border" checked={row.border} onChange={(v) => set({ border: v })} />
      </div>
    </div>
  );
}

export function HeaderBuilder({
  part,
  onChange,
  env,
}: {
  part: Part;
  onChange: (p: Part) => void;
  env: BuilderEnv;
}) {
  const [mode, setMode] = useState<'desktop' | 'mobile' | 'drawer'>('desktop');
  const [rowOpen, setRowOpen] = useState<string | null>(null);
  const zones: Array<{ path: Path; label: string }> = [];
  for (const m of ['desktop', 'mobile'] as const)
    for (const r of ROWS)
      for (const s of SLOTS)
        zones.push({ path: [m, r, 'slots', s], label: `${m} · ${r} row · ${SLOT_LABEL[s]}` });
  zones.push({ path: ['drawer'], label: 'Mobile drawer' });
  const d = part.data as {
    sticky: string;
    shrink: boolean;
    transparentOn: string[];
  };
  const set = (path: Path, v: unknown) => onChange({ ...part, data: setIn(part.data, path, v) });
  return (
    <Builder part={part} onChange={onChange} env={env} zones={zones}>
      <div className="flex flex-wrap items-center gap-2">
        <fieldset className="flex rounded-md border border-zinc-300 p-0.5" aria-label="Header layout">
          {(['desktop', 'mobile', 'drawer'] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
              className={cx(
                'rounded px-3 py-1 text-sm capitalize',
                mode === m ? 'bg-zinc-900 text-white' : 'text-zinc-600 hover:bg-zinc-100',
              )}
            >
              {m === 'drawer' ? 'Mobile drawer' : m}
            </button>
          ))}
        </fieldset>
      </div>
      {mode === 'drawer' ? (
        <Zone path={['drawer']} label="Mobile drawer" vertical />
      ) : (
        <div className="space-y-2">
          {ROWS.map((r) => {
            const row = getIn(part.data, [mode, r]) as HeaderRow;
            const id = `${mode}.${r}`;
            return (
              <div key={r} className="rounded-md border border-zinc-200 bg-white p-2">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-xs font-semibold uppercase tracking-wide text-zinc-500">{r} row</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-expanded={rowOpen === id}
                    onClick={() => setRowOpen(rowOpen === id ? null : id)}
                  >
                    Row settings
                  </Button>
                </div>
                <div className="flex gap-1">
                  {SLOTS.map((s) => (
                    <Zone
                      key={s}
                      path={[mode, r, 'slots', s]}
                      label={`${mode} · ${r} row · ${SLOT_LABEL[s]}`}
                    />
                  ))}
                </div>
                {rowOpen === id && (
                  <div className="mt-2 border-t border-zinc-100 pt-2">
                    <RowSettings
                      row={row}
                      palette={env.palette}
                      set={(p) => set([mode, r], { ...row, ...p })}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      <div className="grid gap-3 @sm:grid-cols-2 @2xl:grid-cols-3">
        <SelectField
          label="Sticky"
          value={d.sticky}
          options={[
            ['none', 'Not sticky'],
            ['main', 'Main row'],
            ['top', 'Top row'],
            ['bottom', 'Bottom row'],
            ['all', 'Whole header'],
          ]}
          onChange={(v) => set(['sticky'], v)}
        />
        <div className="space-y-2 pt-6">
          <Toggle label="Shrink when scrolled" checked={d.shrink} onChange={(v) => set(['shrink'], v)} />
          <Toggle
            label="Transparent over the front page hero"
            checked={d.transparentOn.includes('front')}
            onChange={(v) =>
              set(
                ['transparentOn'],
                v ? [...d.transparentOn, 'front'] : d.transparentOn.filter((x) => x !== 'front'),
              )
            }
          />
        </div>
      </div>
    </Builder>
  );
}

export function FooterBuilder({
  part,
  onChange,
  env,
}: {
  part: Part;
  onChange: (p: Part) => void;
  env: BuilderEnv;
}) {
  type Row = {
    visible: boolean;
    columns: number;
    layout: (typeof FOOTER_LAYOUTS)[number];
    contained: boolean;
    background: string;
    text: string;
    stack: 'mobile' | 'tablet' | 'never';
    align: 'start' | 'center' | 'end';
    cols: Element[][];
  };
  const zones: Array<{ path: Path; label: string }> = [];
  for (const r of ROWS) {
    const row = getIn(part.data, [r]) as Row;
    for (let i = 0; i < row.columns; i++)
      zones.push({ path: [r, 'cols', i], label: `${r} row · column ${i + 1}` });
  }
  const set = (path: Path, v: unknown) => onChange({ ...part, data: setIn(part.data, path, v) });
  return (
    <Builder part={part} onChange={onChange} env={env} zones={zones}>
      {ROWS.map((r) => {
        const row = getIn(part.data, [r]) as Row;
        const upd = (p: Partial<Row>) => {
          const next = { ...row, ...p };
          // Keep one element list per column.
          next.cols = Array.from({ length: next.columns }, (_, i) => next.cols[i] ?? []);
          if (p.columns !== undefined && p.columns < row.columns)
            next.cols[next.columns - 1] = [
              ...next.cols[next.columns - 1]!,
              ...row.cols.slice(next.columns).flat(),
            ];
          set([r], next);
        };
        return (
          <div key={r} className="space-y-2 rounded-md border border-zinc-200 bg-white p-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Toggle
                label={`${r[0]!.toUpperCase()}${r.slice(1)} row`}
                checked={row.visible}
                onChange={(v) => upd({ visible: v })}
              />
            </div>
            {row.visible && (
              <>
                <div className="flex gap-1">
                  {Array.from({ length: row.columns }, (_, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
                    <Zone key={i} path={[r, 'cols', i]} label={`${r} row · column ${i + 1}`} vertical />
                  ))}
                </div>
                <div className="grid gap-3 @sm:grid-cols-2 @2xl:grid-cols-4">
                  <NumberField
                    label="Columns"
                    min={1}
                    max={6}
                    value={row.columns}
                    onChange={(v) => upd({ columns: v })}
                  />
                  <SelectField
                    label="Column widths"
                    value={row.layout}
                    options={FOOTER_LAYOUTS.map((l) => [l, l === 'equal' ? 'Equal' : l] as const)}
                    onChange={(v) => upd({ layout: v })}
                  />
                  <ColorRefInput
                    label="Background"
                    value={row.background}
                    palette={env.palette}
                    onChange={(v) => upd({ background: v })}
                  />
                  <ColorRefInput
                    label="Text"
                    value={row.text}
                    palette={env.palette}
                    onChange={(v) => upd({ text: v })}
                  />
                  <SelectField
                    label="Stack columns below"
                    value={row.stack}
                    options={[
                      ['tablet', 'Tablet width'],
                      ['mobile', 'Phone width'],
                      ['never', 'Never'],
                    ]}
                    onChange={(v) => upd({ stack: v })}
                  />
                  <SelectField
                    label="Align"
                    value={row.align}
                    options={[
                      ['start', 'Start'],
                      ['center', 'Center'],
                      ['end', 'End'],
                    ]}
                    onChange={(v) => upd({ align: v })}
                  />
                  <div className="pt-6">
                    <Toggle
                      label="Contained width"
                      checked={row.contained}
                      onChange={(v) => upd({ contained: v })}
                    />
                  </div>
                </div>
              </>
            )}
          </div>
        );
      })}
    </Builder>
  );
}

export function SidebarEditor({
  part,
  onChange,
  env,
}: {
  part: Part;
  onChange: (p: Part) => void;
  env: BuilderEnv;
}) {
  const d = part.data as { handle: string; widgets: Widget[]; sticky: boolean };
  const [open, setOpen] = useState<string | null>(null);
  const set = (patch: Partial<typeof d>) => onChange({ ...part, data: { ...d, ...patch } });
  const setW = (i: number, w: Widget) => set({ widgets: d.widgets.map((x, j) => (j === i ? w : x)) });
  const move = (i: number, by: number) => {
    const list = [...d.widgets];
    const [w] = list.splice(i, 1);
    list.splice(i + by, 0, w!);
    set({ widgets: list });
  };
  return (
    <div className="space-y-3">
      <div className="grid gap-3 @sm:grid-cols-2">
        <TextField
          label="Handle"
          hint="(used by layouts and widget-area elements)"
          value={d.handle}
          onChange={(v) => set({ handle: v.toLowerCase().replace(/[^a-z0-9-]/g, '-') })}
        />
        <div className="pt-6">
          <Toggle label="Sticky while scrolling" checked={d.sticky} onChange={(v) => set({ sticky: v })} />
        </div>
      </div>
      <ol className="space-y-2">
        {d.widgets.map((w, i) => (
          <li key={w.id} className="rounded-md border border-zinc-200 bg-white">
            <div className="flex items-center gap-1 px-2 py-1">
              <button
                type="button"
                className="flex-1 py-1 text-left text-sm"
                aria-expanded={open === w.id}
                onClick={() => setOpen(open === w.id ? null : w.id)}
              >
                <span className="font-medium">{WIDGETS[w.type]}</span>
                {w.title && <span className="text-zinc-500"> · {w.title}</span>}
              </button>
              <Button
                size="sm"
                variant="ghost"
                aria-label="Move up"
                disabled={i === 0}
                onClick={() => move(i, -1)}
              >
                ↑
              </Button>
              <Button
                size="sm"
                variant="ghost"
                aria-label="Move down"
                disabled={i === d.widgets.length - 1}
                onClick={() => move(i, 1)}
              >
                ↓
              </Button>
              <Button
                size="sm"
                variant="ghost"
                aria-label="Remove widget"
                onClick={() => set({ widgets: d.widgets.filter((_, j) => j !== i) })}
              >
                ✕
              </Button>
            </div>
            {open === w.id && (
              <div className="grid gap-3 border-t border-zinc-100 p-3 @sm:grid-cols-2">
                <TextField label="Title" value={w.title} onChange={(v) => setW(i, { ...w, title: v })} />
                {w.type === 'recent-posts' && (
                  <>
                    <SelectField
                      label="Post type"
                      value={w.postType}
                      options={env.types.map((t) => [t, t] as const)}
                      onChange={(v) => setW(i, { ...w, postType: v })}
                    />
                    <NumberField
                      label="Count"
                      min={1}
                      max={10}
                      value={w.count}
                      onChange={(v) => setW(i, { ...w, count: v })}
                    />
                    <Toggle
                      label="Show date"
                      checked={w.showDate}
                      onChange={(v) => setW(i, { ...w, showDate: v })}
                    />
                    <Toggle
                      label="Show image"
                      checked={w.showImage}
                      onChange={(v) => setW(i, { ...w, showImage: v })}
                    />
                  </>
                )}
                {w.type === 'terms' && (
                  <>
                    <SelectField
                      label="Taxonomy"
                      value={w.taxonomy}
                      options={[
                        ['category', 'Categories'],
                        ['post_tag', 'Tags'],
                      ]}
                      onChange={(v) => setW(i, { ...w, taxonomy: v })}
                    />
                    <SelectField
                      label="Style"
                      value={w.style}
                      options={[
                        ['list', 'List'],
                        ['cloud', 'Cloud'],
                      ]}
                      onChange={(v) => setW(i, { ...w, style: v })}
                    />
                    <Toggle
                      label="Show counts"
                      checked={w.showCount}
                      onChange={(v) => setW(i, { ...w, showCount: v })}
                    />
                  </>
                )}
                {w.type === 'menu' && (
                  <SelectField
                    label="Menu"
                    value={w.menu}
                    options={env.menus.map((m) => [m.handle, m.label] as const)}
                    onChange={(v) => setW(i, { ...w, menu: v })}
                  />
                )}
                {w.type === 'related' && (
                  <NumberField
                    label="Count"
                    min={1}
                    max={8}
                    value={w.count}
                    onChange={(v) => setW(i, { ...w, count: v })}
                  />
                )}
                {w.type === 'html' && (
                  <div className="@sm:col-span-2">
                    <RichText
                      key={w.id}
                      label="Content"
                      doc={w.doc}
                      onChange={(doc) => setW(i, { ...w, doc } as Widget)}
                    />
                  </div>
                )}
              </div>
            )}
          </li>
        ))}
      </ol>
      <Select
        aria-label="Add widget"
        value=""
        className="w-auto"
        onChange={(e) => {
          const w = makeWidget(e.target.value as WidgetType, env.menus[0]?.handle);
          set({ widgets: [...d.widgets, w] });
          setOpen(w.id);
        }}
      >
        <option value="">Add widget…</option>
        {Object.entries(WIDGETS).map(([t, l]) => (
          <option key={t} value={t}>
            {l}
          </option>
        ))}
      </Select>
    </div>
  );
}

export function HookEditor({ part, onChange }: { part: Part; onChange: (p: Part) => void }) {
  const d = part.data as { doc?: unknown };
  return (
    <div className="space-y-3">
      <SelectField
        label="Position"
        value={part.hook ?? 'before_content'}
        options={HOOKS.map((h) => [h, HOOK_LABEL[h]] as const)}
        onChange={(v) => onChange({ ...part, hook: v as HookName })}
      />
      <RichText
        key={part.id}
        label="Content"
        doc={d.doc}
        onChange={(doc) => onChange({ ...part, data: { ...part.data, doc } })}
      />
    </div>
  );
}

/** Name, display conditions, priority and on/off: shared by every part kind. */
export function PartMeta({
  part,
  onChange,
  types,
}: {
  part: Part;
  onChange: (p: Part) => void;
  types: string[];
}) {
  return (
    <div className="grid gap-3 @sm:grid-cols-[2fr_1fr]">
      <TextField label="Name" value={part.name} onChange={(v) => onChange({ ...part, name: v })} />
      <NumberField
        label="Priority"
        unit="lower wins ties"
        min={0}
        max={1000}
        value={part.priority}
        onChange={(v) => onChange({ ...part, priority: v })}
      />
      <div className="@sm:col-span-2">
        <ConditionsEditor
          value={part.conditions}
          types={types}
          onChange={(c) => onChange({ ...part, conditions: c })}
        />
      </div>
      <Toggle label="Active" checked={part.active} onChange={(v) => onChange({ ...part, active: v })} />
    </div>
  );
}
