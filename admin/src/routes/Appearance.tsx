/**
 * Appearance: customizer, site identity, header/footer/sidebar/hook builders and presets, with a live
 * preview of the draft. Nothing reaches the public site until Save; each saved change re-renders the
 * site's pages lazily (the next visitor gets the old copy once, then the new one).
 */
import { useEffect, useMemo, useState } from 'react';
import { FooterBuilder, HeaderBuilder, HookEditor, PartMeta, SidebarEditor } from '../appearance/builder';
import { CustomizerForm, IdentityForm } from '../appearance/Customize';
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
import { Alert, Button, Card, cx, PageHeader, Spinner } from '../components/ui';
import { del, errorMessage, get, post, put } from '../lib/api';
import { useLoad } from '../lib/session';
import type { PostType } from '../lib/types';

const TABS = [
  ['customize', 'Customize'],
  ['identity', 'Site identity'],
  ['header', 'Header'],
  ['footer', 'Footer'],
  ['sidebar', 'Sidebars'],
  ['hook', 'Hooks'],
  ['presets', 'Presets'],
] as const;
type Tab = (typeof TABS)[number][0];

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
  const [tab, setTab] = useState<Tab>('customize');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [showPreview, setShowPreview] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);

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

  if (data.loading && !draft) return <Spinner />;
  if (data.error) return <Alert>{errorMessage(data.error)}</Alert>;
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
    setNotice(null);
    try {
      if (dirty.customizer) await put('/site/appearance/customizer', draft.customizer);
      if (dirty.identity) await put('/site/appearance/identity', draft.identity);
      for (const p of dirty.removed) await del(`/site/appearance/parts/${p.id}`);
      for (const p of dirty.parts) {
        if (p.id < 0) await post('/site/appearance/parts', forSave(p));
        else await put(`/site/appearance/parts/${p.id}`, forSave(p));
      }
      setNotice({ tone: 'success', text: 'Saved. Pages update as they are next visited.' });
      data.reload();
    } catch (e) {
      setNotice({ tone: 'error', text: errorMessage(e) });
      data.reload();
    } finally {
      setBusy(false);
    }
  };

  const applyPreset = async (name: string, label: string) => {
    if (
      !confirm(
        `Apply “${label}”? This replaces your headers, footers, sidebars, hooks and customizer settings. Menus are kept.`,
      )
    )
      return;
    setBusy(true);
    try {
      await post(`/site/appearance/presets/${name}/apply`);
      setNotice({ tone: 'success', text: `Applied ${label}.` });
      data.reload();
    } catch (e) {
      setNotice({ tone: 'error', text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-[calc(100vh-4rem)] min-h-0 flex-col">
      <PageHeader
        title="Appearance"
        actions={
          <>
            {saved.origin && (
              <a
                href={saved.origin}
                target="_blank"
                rel="noreferrer"
                className="self-center text-sm text-blue-700 underline"
              >
                View site
              </a>
            )}
            <Button variant="ghost" onClick={() => setShowPreview((v) => !v)} aria-pressed={showPreview}>
              {showPreview ? 'Hide preview' : 'Show preview'}
            </Button>
            <Button
              variant="secondary"
              disabled={!isDirty || busy}
              onClick={() =>
                setDraft({ customizer: saved.customizer, identity: saved.identity, parts: saved.parts })
              }
            >
              Discard
            </Button>
            <Button onClick={() => void save()} disabled={!isDirty || busy}>
              {busy ? 'Saving…' : 'Save'}
            </Button>
          </>
        }
      />
      {notice && (
        <div className="mb-3">
          <Alert tone={notice.tone}>{notice.text}</Alert>
        </div>
      )}
      <div
        className={cx(
          'grid min-h-0 flex-1 gap-4',
          showPreview && 'xl:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]',
        )}
      >
        <div className="min-h-0 overflow-y-auto pr-1">
          <div
            role="tablist"
            aria-label="Appearance sections"
            className="mb-4 flex flex-wrap gap-1 border-b border-zinc-200"
          >
            {TABS.map(([k, l]) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={tab === k}
                onClick={() => setTab(k)}
                className={cx(
                  '-mb-px border-b-2 px-3 py-2 text-sm',
                  tab === k
                    ? 'border-zinc-900 font-medium'
                    : 'border-transparent text-zinc-600 hover:text-zinc-900',
                )}
              >
                {l}
              </button>
            ))}
          </div>
          <div role="tabpanel" aria-label={TABS.find((t) => t[0] === tab)?.[1]}>
            {tab === 'customize' && (
              <CustomizerForm
                value={draft.customizer}
                types={types}
                sidebars={sidebars}
                onChange={(customizer) => setDraft({ ...draft, customizer })}
              />
            )}
            {tab === 'identity' && (
              <IdentityForm
                value={draft.identity}
                onChange={(identity) => setDraft({ ...draft, identity })}
              />
            )}
            {(tab === 'header' || tab === 'footer' || tab === 'sidebar' || tab === 'hook') && (
              <PartsTab key={tab} kind={tab} draft={draft} setParts={setParts} env={env} types={types} />
            )}
            {tab === 'presets' && (
              <div className="grid gap-3 sm:grid-cols-2">
                {saved.presets.map((p) => (
                  <Card key={p.name} title={p.label}>
                    <p className="mb-3 text-sm text-zinc-600">{p.description}</p>
                    <Button
                      variant="secondary"
                      disabled={busy || isDirty}
                      onClick={() => void applyPreset(p.name, p.label)}
                    >
                      Apply
                    </Button>
                  </Card>
                ))}
                {isDirty && (
                  <p className="text-sm text-zinc-500 sm:col-span-2">Save or discard your changes first.</p>
                )}
              </div>
            )}
          </div>
        </div>
        {showPreview && (
          <div className="hidden min-h-0 xl:block">
            <Preview draft={draft} />
          </div>
        )}
      </div>
    </div>
  );
}
