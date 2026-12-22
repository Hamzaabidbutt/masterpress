/**
 * Appearance, in its own tab: settings on the left, the real site on the right, showing the draft as it
 * changes. Nothing reaches visitors until Save.
 */
import {
  ArrowLeft,
  ChevronRight,
  CodeXml,
  Fingerprint,
  Gauge,
  LayoutGrid,
  type LucideIcon,
  Newspaper,
  Palette,
  PanelBottom,
  PanelRight,
  PanelTop,
  Puzzle,
  Ruler,
  Sparkles,
  Type,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { FooterBuilder, HeaderBuilder, HookEditor, PartMeta, SidebarEditor } from '../appearance/builder';
import { CustomizerForm, type CustomizerSection, IdentityForm } from '../appearance/Customize';
import {
  type AppearanceData,
  describeConditions,
  forSave,
  HOOK_LABEL,
  makePart,
  normalizeData,
  PART_LABEL,
  type Part,
  type PartKind,
  samePart,
} from '../appearance/model';
import { type Draft, Preview } from '../appearance/Preview';
import { attempt, toast } from '../components/toast';
import { Alert, Button, Card, cx, Spinner } from '../components/ui';
import { del, errorMessage, get, post, put } from '../lib/api';
import { useLoad } from '../lib/session';
import type { PostType } from '../lib/types';

const SECTIONS: Array<[string, Array<[string, string, string, LucideIcon]>]> = [
  [
    'Look',
    [
      ['identity', 'Logo & site identity', 'Logo, icon, tagline, social profiles', Fingerprint],
      ['colors', 'Colours', 'Palette, links, buttons, dark mode', Palette],
      ['type', 'Fonts', 'Text and heading fonts, sizes', Type],
      ['layout', 'Widths & spacing', 'Page width, gaps, corners', Ruler],
      ['presets', 'Ready-made designs', 'Start again from a finished look', Sparkles],
    ],
  ],
  [
    'Parts',
    [
      ['header', 'Header', 'Logo, menu, buttons', PanelTop],
      ['footer', 'Footer', 'Columns, widgets, copyright', PanelBottom],
      ['sidebar', 'Sidebars', 'Widgets next to your content', PanelRight],
      ['hook', 'Inserted content', 'A banner or note at fixed places', Puzzle],
    ],
  ],
  [
    'Pages',
    [
      ['single', 'Posts & pages', 'Title, image, author box, related posts', Newspaper],
      ['archive', 'Lists & search', 'Blog, categories, search results', LayoutGrid],
    ],
  ],
  [
    'More',
    [
      ['css', 'Your own CSS', 'Fine-tune anything', CodeXml],
      ['speed', 'Speed', 'Loading links ahead', Gauge],
    ],
  ],
];
const TITLE = Object.fromEntries(SECTIONS.flatMap(([, l]) => l.map(([k, t]) => [k, t])));
/** Builders need more room than plain settings. */
const WIDE = ['header', 'footer', 'sidebar', 'hook'];
const isPart = (s: string): s is PartKind => WIDE.includes(s);

const load = () =>
  Promise.all([get<AppearanceData>('/site/appearance'), get<{ types: PostType[] }>('/site/types')]).then(
    ([a, t]) => ({
      ...a,
      parts: a.parts.map((p) => ({ ...p, data: normalizeData(p.kind, p.data) })),
      types: t.types,
    }),
  );

function PartsTab({
  kind,
  draft,
  setParts,
  env,
  types,
}: {
  kind: PartKind;
  draft: Draft;
  setParts: (fn: (parts: Part[]) => Part[]) => void;
  env: Parameters<typeof HeaderBuilder>[0]['env'];
  types: string[];
}) {
  const list = draft.parts.filter((p) => p.kind === kind);
  const [sel, setSel] = useState<number | null>(list[0]?.id ?? null);
  const part = list.find((p) => p.id === sel) ?? list[0];
  const update = (p: Part) => setParts((all) => all.map((x) => (x.id === p.id ? p : x)));
  const add = () => {
    const id = -Date.now();
    const p = makePart(kind, id, kind === 'sidebar' ? `sidebar-${list.length + 1}` : undefined);
    if (kind !== 'hook' && list.length) p.conditions = { include: ['front'], exclude: [] };
    setParts((all) => [...all, p]);
    setSel(id);
  };
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <ul className="flex flex-wrap gap-1" aria-label={`${PART_LABEL[kind]}s`}>
          {list.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                aria-pressed={part?.id === p.id}
                onClick={() => setSel(p.id)}
                className={cx(
                  'rounded-md border px-3 py-1.5 text-left text-sm',
                  part?.id === p.id
                    ? 'border-zinc-900 bg-zinc-900 text-white'
                    : 'border-zinc-300 bg-white hover:bg-zinc-50',
                  !p.active && 'opacity-60',
                )}
              >
                {p.name}
                <span className={cx('block text-xs', part?.id === p.id ? 'text-zinc-300' : 'text-zinc-500')}>
                  {kind === 'hook' && p.hook ? `${HOOK_LABEL[p.hook]} · ` : ''}
                  {describeConditions(p.conditions)}
                </span>
              </button>
            </li>
          ))}
        </ul>
        <Button size="sm" variant="secondary" onClick={add}>
          Add {PART_LABEL[kind].toLowerCase()}
        </Button>
      </div>
      {kind !== 'hook' && list.length > 1 && (
        <p className="text-xs text-zinc-500">
          When several {kind}s match a page, the one with the most specific rule wins (a post beats a
          category, a category beats a post type, which beats “all”). Ties go to the lower priority number.
        </p>
      )}
      {part ? (
        <>
          <Card
            title="Settings"
            actions={
              <Button
                size="sm"
                variant="danger"
                onClick={() => setParts((all) => all.filter((x) => x.id !== part.id))}
              >
                Delete
              </Button>
            }
          >
            <PartMeta part={part} onChange={update} types={types} />
          </Card>
          {kind === 'header' && <HeaderBuilder key={part.id} part={part} onChange={update} env={env} />}
          {kind === 'footer' && <FooterBuilder key={part.id} part={part} onChange={update} env={env} />}
          {kind === 'sidebar' && <SidebarEditor key={part.id} part={part} onChange={update} env={env} />}
          {kind === 'hook' && <HookEditor key={part.id} part={part} onChange={update} />}
        </>
      ) : (
        <p className="text-sm text-zinc-500">
          No {kind}s yet.{' '}
          {kind === 'hook'
            ? 'Hooks insert content at fixed points, e.g. a banner before every post.'
            : `Without one, the site shows no ${kind}.`}
        </p>
      )}
    </div>
  );
}

export default function Appearance() {
  const data = useLoad(load, []);
  const [section, setSection] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  /** On small screens the settings and the preview take turns. */
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    document.title = 'Appearance';
  }, []);

  useEffect(() => {
    if (data.data)
      setDraft({ customizer: data.data.customizer, identity: data.data.identity, parts: data.data.parts });
  }, [data.data]);

  const saved = data.data;
  const dirty = useMemo(() => {
    if (!draft || !saved)
      return { customizer: false, identity: false, parts: [] as Part[], removed: [] as Part[] };
    const changed = draft.parts.filter((p) => {
      const was = saved.parts.find((s) => s.id === p.id);
      return !was || !samePart(was, p);
    });
    return {
      customizer: JSON.stringify(draft.customizer) !== JSON.stringify(saved.customizer),
      identity: JSON.stringify(draft.identity) !== JSON.stringify(saved.identity),
      parts: changed,
      removed: saved.parts.filter((s) => !draft.parts.some((p) => p.id === s.id)),
    };
  }, [draft, saved]);
  const isDirty = dirty.customizer || dirty.identity || dirty.parts.length > 0 || dirty.removed.length > 0;

  useEffect(() => {
    if (!isDirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [isDirty]);

  if (data.error && !draft) return <Alert>{errorMessage(data.error)}</Alert>;
  if (!draft || !saved) return <Spinner />;

  const types = saved.types.map((t) => t.name);
  const sidebars = draft.parts
    .filter((p) => p.kind === 'sidebar')
    .map((p) => String((p.data as { handle: string }).handle));
  const env = {
    palette: draft.customizer.colors.palette,
    menus: [
      ...saved.locations.map((l) => ({ handle: l.handle, label: `${l.label} location` })),
      ...saved.menus.map((m) => ({ handle: `menu-${m.id}`, label: m.name })),
    ],
    sidebars,
    types,
  };
  const setParts = (fn: (p: Part[]) => Part[]) => setDraft((d) => (d ? { ...d, parts: fn(d.parts) } : d));

  const save = async () => {
    setBusy(true);
    await attempt(async () => {
      if (dirty.customizer) await put('/site/appearance/customizer', draft.customizer);
      if (dirty.identity) await put('/site/appearance/identity', draft.identity);
      for (const p of dirty.removed) await del(`/site/appearance/parts/${p.id}`);
      for (const p of dirty.parts) {
        if (p.id < 0) await post('/site/appearance/parts', forSave(p));
        else await put(`/site/appearance/parts/${p.id}`, forSave(p));
      }
      toast('Saved. Your site now looks like this.');
    });
    data.reload();
    setBusy(false);
  };

  const applyPreset = async (name: string, label: string) => {
    if (
      !confirm(
        `Apply “${label}”? This replaces your headers, footers, sidebars, hooks and customizer settings. Menus are kept.`,
      )
    )
      return;
    setBusy(true);
    if (await attempt(() => post(`/site/appearance/presets/${name}/apply`), `Applied ${label}.`))
      data.reload();
    setBusy(false);
  };

  return (
    <div className="flex h-dvh flex-col bg-white">
      <header className="flex flex-wrap items-center gap-2 border-b border-zinc-200 px-3 py-2">
        <h1 className="font-semibold">Appearance</h1>
        <span role="status" className="text-sm text-zinc-500">
          {busy ? 'Saving…' : isDirty ? 'Unsaved changes' : ''}
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          <Button size="sm" variant="ghost" className="lg:hidden" onClick={() => setPreview(!preview)}>
            {preview ? 'Settings' : 'Preview'}
          </Button>
          {saved.origin && (
            <a
              href={saved.origin}
              target="_blank"
              rel="noreferrer"
              className="px-2 text-sm text-blue-700 hover:underline max-sm:hidden"
            >
              View site
            </a>
          )}
          <Button
            size="sm"
            variant="secondary"
            disabled={!isDirty || busy}
            onClick={() =>
              setDraft({ customizer: saved.customizer, identity: saved.identity, parts: saved.parts })
            }
          >
            Discard
          </Button>
          <Button size="sm" onClick={() => void save()} disabled={!isDirty || busy}>
            Save
          </Button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1">
        <aside
          aria-label="Settings"
          className={cx(
            '@container relative min-h-0 w-full shrink-0 overflow-y-auto border-r border-zinc-200 bg-zinc-50 lg:block',
            section && isPart(section) ? 'lg:w-[42rem] lg:max-w-1/2' : 'lg:w-96',
            preview && 'hidden',
          )}
        >
          {!section ? (
            <nav aria-label="Appearance sections" className="space-y-4 p-3">
              {SECTIONS.map(([group, list]) => (
                <div key={group}>
                  <h2 className="px-1 pb-1 text-xs font-medium text-zinc-500">{group}</h2>
                  <div className="divide-y divide-zinc-100 overflow-hidden rounded-lg border border-zinc-200 bg-white">
                    {list.map(([k, title, help, Icon]) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setSection(k)}
                        className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-zinc-50"
                      >
                        <Icon className="size-4 shrink-0 text-zinc-500" aria-hidden />
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-medium">{title}</span>
                          <span className="block truncate text-xs text-zinc-500">{help}</span>
                        </span>
                        <ChevronRight className="size-4 text-zinc-400" aria-hidden />
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              <p className="px-1 text-xs text-zinc-500">
                Changes show in the preview at once. Visitors see them after you save.
              </p>
            </nav>
          ) : (
            <section aria-label={TITLE[section]}>
              <div className="sticky top-0 z-10 flex items-center gap-1 border-b border-zinc-200 bg-zinc-50 px-2 py-1.5">
                <button
                  type="button"
                  aria-label="All settings"
                  title="All settings"
                  onClick={() => setSection(null)}
                  className="inline-flex size-8 items-center justify-center rounded-md hover:bg-zinc-200"
                >
                  <ArrowLeft className="size-4" />
                </button>
                <h2 className="text-sm font-semibold">{TITLE[section]}</h2>
              </div>
              <div className="p-3">
                {section === 'identity' ? (
                  <IdentityForm
                    value={draft.identity}
                    onChange={(identity) => setDraft({ ...draft, identity })}
                  />
                ) : isPart(section) ? (
                  <PartsTab
                    key={section}
                    kind={section}
                    draft={draft}
                    setParts={setParts}
                    env={env}
                    types={types}
                  />
                ) : section === 'presets' ? (
                  <div className="space-y-3">
                    {isDirty && <Alert tone="info">Save or discard your changes first.</Alert>}
                    {saved.presets.map((p) => (
                      <Card key={p.name} title={p.label}>
                        <p className="mb-3 text-sm text-zinc-600">{p.description}</p>
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={busy || isDirty}
                          onClick={() => void applyPreset(p.name, p.label)}
                        >
                          Use this design
                        </Button>
                      </Card>
                    ))}
                  </div>
                ) : (
                  <CustomizerForm
                    section={section as CustomizerSection}
                    value={draft.customizer}
                    types={types}
                    sidebars={sidebars}
                    onChange={(customizer) => setDraft({ ...draft, customizer })}
                  />
                )}
              </div>
            </section>
          )}
        </aside>
        <main className={cx('min-w-0 flex-1 lg:block', !preview && 'hidden')} aria-label="Preview">
          <Preview draft={draft} />
        </main>
      </div>
    </div>
  );
}
