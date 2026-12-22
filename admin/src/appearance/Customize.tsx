/** Customizer (colours, typography, layout, per-type single/archive layouts) and site identity forms. */
import { FONT_STACKS, META_ITEMS, SOCIAL_NETWORKS, singleDefaults } from '@masterpress/theme-atlas/schema';
import { useState } from 'react';
import { Button, Card, Select, Textarea } from '../components/ui';
import { MediaPicker, thumb } from '../editor/MediaPicker';
import { get } from '../lib/api';
import { useLoad } from '../lib/session';
import type { MediaItem } from '../lib/types';
import { ColorRefInput, NumberField, PALETTE_NAMES, SelectField, TextField, Toggle } from './fields';
import { type Customizer, type Identity, setIn } from './model';

type SingleLayout = Customizer['single'][string];
type ArchiveLayout = Customizer['archive'];

const FONTS = Object.keys(FONT_STACKS).map((k) => [k, k[0]!.toUpperCase() + k.slice(1)] as const) as Array<
  readonly [keyof typeof FONT_STACKS, string]
>;

function Palette({
  label,
  colors,
  onChange,
}: {
  label: string;
  colors: string[];
  onChange: (c: string[]) => void;
}) {
  return (
    <fieldset>
      <legend className="mb-2 text-sm font-medium text-zinc-700">{label}</legend>
      <div className="grid grid-cols-2 gap-2 @lg:grid-cols-3">
        {colors.map((c, i) => (
          <label key={PALETTE_NAMES[i]} className="flex items-center gap-2 text-xs">
            <input
              type="color"
              value={c}
              onChange={(e) => onChange(colors.map((x, j) => (j === i ? e.target.value : x)))}
              className="h-8 w-10 shrink-0 cursor-pointer rounded border border-zinc-300"
            />
            <span>{PALETTE_NAMES[i]}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function MetaPicker({
  value,
  onChange,
}: {
  value: string[];
  onChange: (v: Array<(typeof META_ITEMS)[number]>) => void;
}) {
  return (
    <fieldset className="space-y-1">
      <legend className="text-sm font-medium text-zinc-700">Meta</legend>
      {META_ITEMS.map((m) => (
        <Toggle
          key={m}
          label={m}
          checked={value.includes(m)}
          onChange={(on) =>
            onChange(
              (on ? [...value, m] : value.filter((x) => x !== m)) as Array<(typeof META_ITEMS)[number]>,
            )
          }
        />
      ))}
    </fieldset>
  );
}

function SingleForm({
  v,
  set,
  sidebars,
}: {
  v: SingleLayout;
  set: (v: SingleLayout) => void;
  sidebars: string[];
}) {
  const u = (p: Partial<SingleLayout>) => set({ ...v, ...p });
  return (
    <div className="grid gap-3 @sm:grid-cols-2 @2xl:grid-cols-3">
      <SelectField
        label="Content width"
        value={v.style}
        options={[
          ['normal', 'Normal'],
          ['narrow', 'Narrow'],
          ['full', 'Full width'],
          ['boxed', 'Boxed'],
        ]}
        onChange={(x) => u({ style: x })}
      />
      <SelectField
        label="Sidebar"
        value={v.sidebar}
        options={[
          ['none', 'None'],
          ['right', 'Right'],
          ['left', 'Left'],
        ]}
        onChange={(x) => u({ sidebar: x })}
      />
      <SelectField
        label="Sidebar to show"
        value={v.sidebarName}
        options={sidebars.map((s) => [s, s] as const)}
        onChange={(x) => u({ sidebarName: x })}
      />
      <SelectField
        label="Title"
        value={v.title}
        options={[
          ['content', 'In the content column'],
          ['above', 'Above, full width'],
          ['hidden', 'Hidden'],
        ]}
        onChange={(x) => u({ title: x })}
      />
      <SelectField
        label="Featured image"
        value={v.featured}
        options={[
          ['below-title', 'Below the title'],
          ['above', 'Above the title (hero)'],
          ['hidden', 'Hidden'],
        ]}
        onChange={(x) => u({ featured: x })}
      />
      <MetaPicker value={v.meta} onChange={(meta) => u({ meta })} />
      <div className="space-y-1">
        <Toggle label="Breadcrumbs" checked={v.breadcrumbs} onChange={(x) => u({ breadcrumbs: x })} />
        <Toggle label="Author box" checked={v.authorBox} onChange={(x) => u({ authorBox: x })} />
        <Toggle label="Related posts" checked={v.related} onChange={(x) => u({ related: x })} />
        <Toggle label="Previous / next links" checked={v.prevNext} onChange={(x) => u({ prevNext: x })} />
      </div>
    </div>
  );
}

function ArchiveForm({
  v,
  set,
  sidebars,
}: {
  v: ArchiveLayout;
  set: (v: ArchiveLayout) => void;
  sidebars: string[];
}) {
  const u = (p: Partial<ArchiveLayout>) => set({ ...v, ...p });
  return (
    <div className="grid gap-3 @sm:grid-cols-2 @2xl:grid-cols-3">
      <SelectField
        label="Width"
        value={v.style}
        options={[
          ['normal', 'Normal'],
          ['full', 'Full width'],
          ['boxed', 'Boxed'],
        ]}
        onChange={(x) => u({ style: x })}
      />
      <SelectField
        label="Sidebar"
        value={v.sidebar}
        options={[
          ['none', 'None'],
          ['right', 'Right'],
          ['left', 'Left'],
        ]}
        onChange={(x) => u({ sidebar: x })}
      />
      <SelectField
        label="Sidebar to show"
        value={v.sidebarName}
        options={sidebars.map((s) => [s, s] as const)}
        onChange={(x) => u({ sidebarName: x })}
      />
      <SelectField
        label="Cards"
        value={v.cards}
        options={[
          ['grid', 'Grid'],
          ['list', 'List'],
        ]}
        onChange={(x) => u({ cards: x })}
      />
      <NumberField label="Columns" min={1} max={4} value={v.columns} onChange={(x) => u({ columns: x })} />
      <NumberField
        label="Excerpt length"
        unit="words"
        min={0}
        max={80}
        value={v.excerptWords}
        onChange={(x) => u({ excerptWords: x })}
      />
      <MetaPicker value={v.meta} onChange={(meta) => u({ meta })} />
      <Toggle label="Show images" checked={v.showImage} onChange={(x) => u({ showImage: x })} />
    </div>
  );
}

export type CustomizerSection = 'colors' | 'type' | 'layout' | 'single' | 'archive' | 'css' | 'speed';

export function CustomizerForm({
  section,
  value,
  onChange,
  types,
  sidebars,
}: {
  section: CustomizerSection;
  value: Customizer;
  onChange: (c: Customizer) => void;
  types: string[];
  sidebars: string[];
}) {
  const [singleType, setSingleType] = useState(types[0] ?? 'post');
  const set = (path: Array<string | number>, v: unknown) => onChange(setIn(value, path, v));
  const k = value.colors;
  const t = value.typography;
  const l = value.layout;
  return (
    <div className="space-y-4">
      {section === 'colors' && (
        <Card title="Colours">
          <div className="space-y-4">
            <Palette label="Palette" colors={k.palette} onChange={(c) => set(['colors', 'palette'], c)} />
            <div className="grid gap-3 @sm:grid-cols-2 @2xl:grid-cols-4">
              <ColorRefInput
                label="Links"
                value={k.link}
                palette={k.palette}
                onChange={(v) => set(['colors', 'link'], v)}
              />
              <ColorRefInput
                label="Link hover"
                value={k.linkHover}
                palette={k.palette}
                onChange={(v) => set(['colors', 'linkHover'], v)}
              />
              <ColorRefInput
                label="Buttons"
                value={k.buttonBg}
                palette={k.palette}
                onChange={(v) => set(['colors', 'buttonBg'], v)}
              />
              <ColorRefInput
                label="Button text"
                value={k.buttonText}
                palette={k.palette}
                onChange={(v) => set(['colors', 'buttonText'], v)}
              />
            </div>
            <SelectField
              label="Dark mode"
              value={k.darkMode}
              options={[
                ['off', 'Off'],
                ['auto', 'Follow the visitor’s system setting'],
              ]}
              onChange={(v) => set(['colors', 'darkMode'], v)}
            />
            {k.darkMode === 'auto' && (
              <Palette label="Dark palette" colors={k.dark} onChange={(c) => set(['colors', 'dark'], c)} />
            )}
          </div>
        </Card>
      )}
      {section === 'type' && (
        <Card title="Typography">
          <div className="grid gap-3 @sm:grid-cols-2 @2xl:grid-cols-3">
            <SelectField
              label="Body font"
              value={t.body}
              options={FONTS}
              onChange={(v) => set(['typography', 'body'], v)}
            />
            <SelectField
              label="Heading font"
              value={t.heading}
              options={FONTS}
              onChange={(v) => set(['typography', 'heading'], v)}
            />
            <NumberField
              label="Base size"
              unit="px"
              min={14}
              max={22}
              value={t.baseSize}
              onChange={(v) => set(['typography', 'baseSize'], v)}
            />
            <NumberField
              label="Heading scale"
              min={1.067}
              max={1.5}
              step={0.001}
              value={t.scale}
              onChange={(v) => set(['typography', 'scale'], v)}
            />
            <NumberField
              label="Line height"
              min={1.2}
              max={2}
              step={0.05}
              value={t.lineHeight}
              onChange={(v) => set(['typography', 'lineHeight'], v)}
            />
            <NumberField
              label="Heading weight"
              min={300}
              max={900}
              step={100}
              value={t.headingWeight}
              onChange={(v) => set(['typography', 'headingWeight'], v)}
            />
          </div>
          <p className="mt-2 text-xs text-zinc-500">
            System font stacks only: no web-font downloads, no layout shift.
          </p>
        </Card>
      )}
      {section === 'layout' && (
        <Card title="Layout">
          <div className="grid gap-3 @lg:grid-cols-5">
            <NumberField
              label="Container"
              unit="px"
              min={720}
              max={1920}
              value={l.container}
              onChange={(v) => set(['layout', 'container'], v)}
            />
            <NumberField
              label="Narrow"
              unit="px"
              min={480}
              max={1000}
              value={l.narrow}
              onChange={(v) => set(['layout', 'narrow'], v)}
            />
            <NumberField
              label="Sidebar"
              unit="px"
              min={200}
              max={480}
              value={l.sidebar}
              onChange={(v) => set(['layout', 'sidebar'], v)}
            />
            <NumberField
              label="Gap"
              unit="px"
              min={8}
              max={96}
              value={l.gap}
              onChange={(v) => set(['layout', 'gap'], v)}
            />
            <NumberField
              label="Corner radius"
              unit="px"
              min={0}
              max={32}
              value={l.radius}
              onChange={(v) => set(['layout', 'radius'], v)}
            />
          </div>
        </Card>
      )}
      {section === 'single' && (
        <Card
          title="Single posts and pages"
          actions={
            <Select
              aria-label="Post type"
              value={singleType}
              onChange={(e) => setSingleType(e.target.value)}
              className="h-8 w-auto"
            >
              {types.map((x) => (
                <option key={x} value={x}>
                  {x}
                </option>
              ))}
            </Select>
          }
        >
          <SingleForm
            key={singleType}
            v={value.single[singleType] ?? singleDefaults(singleType)}
            sidebars={sidebars}
            set={(v) => set(['single', singleType], v)}
          />
        </Card>
      )}
      {section === 'archive' && (
        <Card title="Archives">
          <ArchiveForm v={value.archive} sidebars={sidebars} set={(v) => set(['archive'], v)} />
        </Card>
      )}
      {section === 'archive' && (
        <Card title="Search results">
          <ArchiveForm v={value.search} sidebars={sidebars} set={(v) => set(['search'], v)} />
        </Card>
      )}
      {section === 'speed' && (
        <Card title="Performance">
          <SelectField
            label="Prefetch links (Speculation Rules)"
            value={value.prefetch}
            options={[
              ['conservative', 'On press (recommended: each prefetch is a request)'],
              ['moderate', 'On hover'],
              ['off', 'Off'],
            ]}
            onChange={(v) => set(['prefetch'], v)}
          />
        </Card>
      )}
      {section === 'css' && (
        <Card title="Your own CSS">
          <Textarea
            aria-label="Your own CSS"
            rows={18}
            spellCheck={false}
            className="font-mono text-xs"
            placeholder={'.site-title {\n  letter-spacing: 0.02em;\n}'}
            value={value.css}
            maxLength={50_000}
            onChange={(e) => set(['css'], e.target.value)}
          />
          <p className="mt-2 text-xs text-zinc-500">
            Added after the theme’s own styles on every page. To style one block, give it a CSS class in the
            editor (Block → Advanced) and use that class here.
          </p>
        </Card>
      )}
    </div>
  );
}

function MediaField({
  label,
  id,
  url,
  onPick,
  onClear,
}: {
  label: string;
  id: number | null;
  url: string | null;
  onPick: (m: MediaItem) => void;
  onClear: () => void;
}) {
  const [open, setOpen] = useState(false);
  const stored = useLoad(
    () =>
      id && !url
        ? get<{ media: MediaItem }>(`/site/media/${id}`).then((r) => thumb(r.media))
        : Promise.resolve(null),
    [id, url],
  );
  const src = url ?? stored.data;
  return (
    <div className="space-y-1">
      <span className="block text-sm font-medium text-zinc-700">{label}</span>
      <div className="flex items-center gap-2">
        {id && src ? (
          <img src={src} alt="" className="h-12 max-w-32 rounded border border-zinc-200 object-contain" />
        ) : id ? (
          <span className="text-xs text-zinc-500">Image #{id}</span>
        ) : (
          <span className="text-xs text-zinc-500">None</span>
        )}
        <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
          Choose…
        </Button>
        {id && (
          <Button size="sm" variant="ghost" onClick={onClear}>
            Remove
          </Button>
        )}
      </div>
      <MediaPicker
        open={open}
        onClose={() => setOpen(false)}
        onPick={(m) => {
          onPick(m);
          setOpen(false);
        }}
      />
    </div>
  );
}

export function IdentityForm({ value, onChange }: { value: Identity; onChange: (v: Identity) => void }) {
  const [urls, setUrls] = useState<Record<string, string>>({});
  const u = (p: Partial<Identity>) => onChange({ ...value, ...p });
  return (
    <div className="space-y-4">
      <Card title="Site identity">
        <div className="grid gap-3 @sm:grid-cols-2">
          <TextField label="Tagline" value={value.tagline} onChange={(v) => u({ tagline: v })} />
          <NumberField
            label="Logo width"
            unit="px"
            min={40}
            max={400}
            value={value.logoWidth}
            onChange={(v) => u({ logoWidth: v })}
          />
          <MediaField
            label="Logo"
            id={value.logoMediaId}
            url={urls.logo ?? null}
            onPick={(m) => {
              setUrls({ ...urls, logo: thumb(m) });
              u({ logoMediaId: m.id });
            }}
            onClear={() => u({ logoMediaId: null })}
          />
          <MediaField
            label="Site icon"
            id={value.iconMediaId}
            url={urls.icon ?? null}
            onPick={(m) => {
              setUrls({ ...urls, icon: thumb(m) });
              u({ iconMediaId: m.id });
            }}
            onClear={() => u({ iconMediaId: null })}
          />
        </div>
      </Card>
      <Card title="Contact">
        <div className="grid gap-3 @sm:grid-cols-2 @2xl:grid-cols-3">
          <TextField
            label="Phone"
            value={value.contact.phone}
            onChange={(v) => u({ contact: { ...value.contact, phone: v } })}
          />
          <TextField
            label="Email"
            value={value.contact.email}
            onChange={(v) => u({ contact: { ...value.contact, email: v } })}
          />
          <TextField
            label="Address"
            value={value.contact.address}
            onChange={(v) => u({ contact: { ...value.contact, address: v } })}
          />
        </div>
      </Card>
      <Card title="Social profiles">
        <ul className="space-y-2">
          {value.social.map((s, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows are positional and have no id
            <li key={i} className="flex gap-2">
              <Select
                aria-label="Network"
                value={s.network}
                className="w-40"
                onChange={(e) =>
                  u({
                    social: value.social.map((x, j) =>
                      j === i ? { ...x, network: e.target.value as (typeof SOCIAL_NETWORKS)[number] } : x,
                    ),
                  })
                }
              >
                {SOCIAL_NETWORKS.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </Select>
              <input
                aria-label="Profile URL"
                className="h-9 w-full rounded-md border border-zinc-300 px-3 text-sm"
                value={s.url}
                placeholder="https://…"
                onChange={(e) =>
                  u({ social: value.social.map((x, j) => (j === i ? { ...x, url: e.target.value } : x)) })
                }
              />
              <Button
                size="sm"
                variant="ghost"
                aria-label="Remove profile"
                onClick={() => u({ social: value.social.filter((_, j) => j !== i) })}
              >
                ✕
              </Button>
            </li>
          ))}
        </ul>
        <Button
          size="sm"
          variant="secondary"
          className="mt-2"
          disabled={value.social.length >= 12}
          onClick={() => u({ social: [...value.social, { network: 'x', url: '' }] })}
        >
          Add profile
        </Button>
      </Card>
    </div>
  );
}
