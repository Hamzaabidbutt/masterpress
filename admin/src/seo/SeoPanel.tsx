/**
 * Editor SEO panel: search-result preview (pixel-accurate truncation), snippet fields, the content
 * analysis (run in a Web Worker on every pause in typing), social overrides, advanced directives and
 * internal-link suggestions. All state lives in the editor; this panel only edits it.
 */
import { ARTICLE_SCHEMA_TYPES, PAGE_SCHEMA_TYPES } from '@masterpress/shared/seo';
import type { Editor } from '@tiptap/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Badge, Button, Card, Field, Input, Select, Textarea } from '../components/ui';
import { MediaPicker, thumb } from '../editor/MediaPicker';
import { AiSuggestButton } from '../lib/ai';
import { errorMessage, get } from '../lib/api';
import type { MediaItem } from '../lib/types';
import { type AnalyzeResult, type Analyzer, createAnalyzer } from './analyze';
import {
  DESC_FONT,
  DESC_MAX_PX,
  displayUrl,
  fallbackDescription,
  TITLE_FONT,
  TITLE_MAX_PX,
  textWidth,
  truncateToWidth,
} from './serp';
import { finalTitle, type SeoState, type Snippet } from './state';

const ANALYZE_DELAY_MS = 600;
type Tab = 'snippet' | 'analysis' | 'social' | 'advanced' | 'links';
const TABS: Array<[Tab, string]> = [
  ['snippet', 'Snippet'],
  ['analysis', 'Analysis'],
  ['social', 'Social'],
  ['advanced', 'Advanced'],
  ['links', 'Links'],
];

export interface SeoPanelProps {
  value: SeoState;
  onChange: (v: SeoState) => void;
  onAnalysis: (a: AnalyzeResult | null) => void;
  editor: Editor;
  postId: number | null;
  postType: string;
  title: string;
  slug: string;
  path: string | null;
  excerpt: string;
  snippet: Snippet | null;
  featured: MediaItem | null;
  primaryOptions: Array<{ id: number; name: string }>;
}

export function SeoPanel(props: SeoPanelProps) {
  const { value: s, onChange, editor, snippet } = props;
  const [tab, setTab] = useState<Tab>('snippet');
  const [analysis, setAnalysis] = useState<AnalyzeResult | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [docTick, setDocTick] = useState(0);
  const analyzer = useRef<Analyzer | null>(null);
  const set = <K extends keyof SeoState>(k: K, v: SeoState[K]) => onChange({ ...s, [k]: v });

  const title = finalTitle(snippet, props.postType, props.title, s.title);
  const path = props.path ?? `/${props.slug || 'your-post'}`;
  const host = snippet?.host ?? location.host;
  const lang = (snippet?.locale ?? 'en').slice(0, 2);

  // Re-analyse after a pause in typing (the editor's own updates arrive here, not via props).
  useEffect(() => {
    const bump = () => setDocTick((n) => n + 1);
    editor.on('update', bump);
    return () => {
      editor.off('update', bump);
    };
  }, [editor]);
  useEffect(() => {
    analyzer.current = createAnalyzer();
    return () => analyzer.current?.dispose();
  }, []);
  const { onAnalysis } = props;
  // biome-ignore lint/correctness/useExhaustiveDependencies: docTick is the editor-change signal
  useEffect(() => {
    const t = setTimeout(() => {
      analyzer.current
        ?.run({
          doc: editor.getJSON(),
          keyword: s.keyword,
          title,
          description: s.description,
          slug: props.slug,
          lang,
          siteHosts: snippet?.host ? [snippet.host] : [],
        })
        .then(
          (r) => {
            setAnalysis(r);
            setFailed(null);
            onAnalysis(r);
          },
          (e: Error) => {
            if (e.message !== 'superseded') setFailed(e.message);
          },
        );
    }, ANALYZE_DELAY_MS);
    return () => clearTimeout(t);
  }, [docTick, s.keyword, title, s.description, props.slug, lang, editor, snippet?.host, onAnalysis]);

  const description = s.description || fallbackDescription(props.excerpt, analysis?.text ?? '');

  return (
    <Card
      title="SEO"
      actions={
        analysis && (
          <div className="flex gap-2 text-xs" data-testid="seo-scores">
            <ScoreBadge label="SEO" score={analysis.score} />
            <ScoreBadge label="Readability" score={analysis.readability} />
          </div>
        )
      }
    >
      <div
        role="tablist"
        aria-label="SEO sections"
        className="-mt-1 mb-4 flex flex-wrap gap-1 border-b border-zinc-200"
      >
        {TABS.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={`seo-tab-${id}`}
            aria-selected={tab === id}
            aria-controls={`seo-panel-${id}`}
            onClick={() => setTab(id)}
            className={`-mb-px border-b-2 px-3 py-1.5 text-sm ${
              tab === id
                ? 'border-zinc-900 font-medium'
                : 'border-transparent text-zinc-500 hover:text-zinc-800'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`seo-panel-${tab}`} aria-labelledby={`seo-tab-${tab}`}>
        {tab === 'snippet' && (
          <div className="space-y-4">
            <SerpPreview title={title} url={displayUrl(host, path)} description={description} />
            <AiSuggestButton<{ title: string; description: string }>
              task="seo"
              label="Suggest title and description"
              input={() => ({ title: props.title, text: editor.getText(), keyword: s.keyword, lang })}
              apply={(a) => {
                const before = s;
                onChange({ ...s, title: a.title, description: a.description });
                return () => onChange(before);
              }}
            />
            <Field label="Focus keyphrase" id="seo-kw" hint="(the search phrase this page should rank for)">
              <Input id="seo-kw" value={s.keyword} onChange={(e) => set('keyword', e.target.value)} />
            </Field>
            <Field
              label="SEO title"
              id="seo-title"
              hint={snippet ? `(template variables: %title% %sep% %sitename% %tagline%)` : undefined}
            >
              <Input
                id="seo-title"
                value={s.title}
                maxLength={300}
                placeholder={snippet?.types[props.postType]?.title ?? snippet?.titles.single ?? props.title}
                onChange={(e) => set('title', e.target.value)}
              />
              <WidthMeter text={title} font={TITLE_FONT} max={TITLE_MAX_PX} label="Title width" />
            </Field>
            <Field label="Meta description" id="seo-desc">
              <Textarea
                id="seo-desc"
                rows={3}
                maxLength={500}
                value={s.description}
                placeholder="Leave empty to use the excerpt or the opening text."
                onChange={(e) => set('description', e.target.value)}
              />
              <WidthMeter text={description} font={DESC_FONT} max={DESC_MAX_PX} label="Description width" />
            </Field>
          </div>
        )}

        {tab === 'analysis' && (
          <AnalysisView analysis={analysis} failed={failed} hasKeyword={!!s.keyword.trim()} />
        )}

        {tab === 'social' && (
          <SocialTab
            s={s}
            set={set}
            title={title}
            description={description}
            host={host}
            featured={props.featured}
          />
        )}

        {tab === 'advanced' && (
          <div className="grid gap-4 sm:grid-cols-2">
            <fieldset className="space-y-1 sm:col-span-2">
              <legend className="mb-1 text-sm font-medium text-zinc-700">Search engines</legend>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={s.index} onChange={(e) => set('index', e.target.checked)} />
                Show this page in search results (index)
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={s.follow} onChange={(e) => set('follow', e.target.checked)} />
                Follow the links on this page
              </label>
              {snippet?.types[props.postType]?.noindex && (
                <p className="text-xs text-amber-700">
                  This content type is set to noindex in SEO settings, so the page stays out of search
                  results.
                </p>
              )}
            </fieldset>
            <Field label="Canonical URL" id="seo-canonical" hint="(empty = this page)">
              <Input
                id="seo-canonical"
                type="url"
                value={s.canonical}
                placeholder={`https://${host}${path}`}
                onChange={(e) => set('canonical', e.target.value)}
              />
            </Field>
            <Field label="Schema type" id="seo-schema">
              <Select
                id="seo-schema"
                value={s.schemaType}
                onChange={(e) => set('schemaType', e.target.value as SeoState['schemaType'])}
              >
                <option value="">Default for this content type</option>
                <optgroup label="Article">
                  {ARTICLE_SCHEMA_TYPES.map((t) => (
                    <option key={t}>{t}</option>
                  ))}
                </optgroup>
                <optgroup label="Page">
                  {PAGE_SCHEMA_TYPES.map((t) => (
                    <option key={t}>{t}</option>
                  ))}
                </optgroup>
              </Select>
            </Field>
            {props.primaryOptions.length > 1 && (
              <Field label="Primary category" id="seo-primary" hint="(used in breadcrumbs)">
                <Select
                  id="seo-primary"
                  value={s.primaryTermId ?? ''}
                  onChange={(e) => set('primaryTermId', e.target.value ? Number(e.target.value) : null)}
                >
                  <option value="">First selected</option>
                  {props.primaryOptions.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
            <Field label="Breadcrumb title" id="seo-crumb" hint="(empty = post title)">
              <Input
                id="seo-crumb"
                maxLength={120}
                value={s.breadcrumbTitle}
                onChange={(e) => set('breadcrumbTitle', e.target.value)}
              />
            </Field>
            <label className="flex items-center gap-2 self-end text-sm">
              <input
                type="checkbox"
                checked={s.cornerstone}
                onChange={(e) => set('cornerstone', e.target.checked)}
              />
              Cornerstone content (your most important pages)
            </label>
          </div>
        )}

        {tab === 'links' && (
          <LinkSuggestions editor={editor} postId={props.postId} query={s.keyword || props.title} />
        )}
      </div>
    </Card>
  );
}

function ScoreBadge({ label, score }: { label: string; score: number }) {
  const tone =
    score >= 70
      ? 'bg-green-100 text-green-800'
      : score >= 40
        ? 'bg-amber-100 text-amber-800'
        : 'bg-red-100 text-red-800';
  return (
    <span className={`rounded-full px-2 py-0.5 font-medium ${tone}`}>
      {label} {score}
    </span>
  );
}

export function SerpPreview({
  title,
  url,
  description,
}: {
  title: string;
  url: string;
  description: string;
}) {
  const t = truncateToWidth(title, TITLE_FONT, TITLE_MAX_PX);
  const d = truncateToWidth(description, DESC_FONT, DESC_MAX_PX);
  return (
    <figure className="rounded-md border border-zinc-200 bg-white p-4" aria-label="Search result preview">
      <div className="truncate text-xs text-zinc-700" style={{ fontFamily: 'Arial, sans-serif' }}>
        {url}
      </div>
      <div
        className="mt-1 text-[#1a0dab]"
        style={{ font: TITLE_FONT, maxWidth: TITLE_MAX_PX }}
        data-testid="serp-title"
      >
        {t.text}
      </div>
      <div
        className="mt-1 text-[#4d5156]"
        style={{ font: DESC_FONT, lineHeight: '22px', maxWidth: DESC_MAX_PX / 2 + 40 }}
      >
        {d.text || (
          <span className="text-zinc-400">No description: search engines will pick text from the page.</span>
        )}
      </div>
    </figure>
  );
}

function WidthMeter({ text, font, max, label }: { text: string; font: string; max: number; label: string }) {
  const w = useMemo(() => textWidth(text, font), [text, font]);
  const pct = Math.min(100, Math.round((w / max) * 100));
  const tone = w > max ? 'bg-red-500' : pct < 40 ? 'bg-amber-400' : 'bg-green-500';
  return (
    <div className="mt-1 flex items-center gap-2 text-xs text-zinc-500">
      <div className="h-1.5 flex-1 overflow-hidden rounded bg-zinc-100" aria-hidden="true">
        <div className={`h-full ${tone}`} style={{ width: `${pct}%` }} />
      </div>
      <span>
        <span className="sr-only">{label}: </span>
        {Math.round(w)} / {max} px{w > max ? ' (will be cut off)' : ''}
      </span>
    </div>
  );
}

const DOT = { good: 'bg-green-500', ok: 'bg-amber-400', bad: 'bg-red-500' } as const;
function AnalysisView({
  analysis,
  failed,
  hasKeyword,
}: {
  analysis: AnalyzeResult | null;
  failed: string | null;
  hasKeyword: boolean;
}) {
  if (failed) return <p className="text-sm text-red-700">Analysis failed: {failed}</p>;
  if (!analysis) return <p className="text-sm text-zinc-500">Analysing…</p>;
  const order = { bad: 0, ok: 1, good: 2 };
  const groups = (['seo', 'readability'] as const).map((g) => ({
    g,
    checks: analysis.checks.filter((c) => c.group === g).sort((a, b) => order[a.status] - order[b.status]),
  }));
  return (
    <div className="space-y-4">
      {!hasKeyword && (
        <p className="text-sm text-zinc-600">
          Set a focus keyphrase on the Snippet tab to unlock the keyphrase checks.
        </p>
      )}
      <p className="text-xs text-zinc-500">
        {analysis.wordCount} words
        {analysis.flesch !== null && ` · Flesch reading ease ${analysis.flesch}`}
      </p>
      {groups.map(({ g, checks }) => (
        <section key={g}>
          <h3 className="mb-2 text-sm font-semibold">{g === 'seo' ? 'SEO' : 'Readability'}</h3>
          <ul className="space-y-1.5" aria-label={`${g} checks`}>
            {checks.map((c) => (
              <li
                key={c.id}
                className="flex items-start gap-2 text-sm"
                data-check={c.id}
                data-status={c.status}
              >
                <span className={`mt-1.5 size-2 shrink-0 rounded-full ${DOT[c.status]}`} aria-hidden="true" />
                <span>
                  <span className="sr-only">
                    {c.status === 'good' ? 'Good: ' : c.status === 'ok' ? 'Improve: ' : 'Problem: '}
                  </span>
                  {c.message}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function SocialTab({
  s,
  set,
  title,
  description,
  host,
  featured,
}: {
  s: SeoState;
  set: <K extends keyof SeoState>(k: K, v: SeoState[K]) => void;
  title: string;
  description: string;
  host: string;
  featured: MediaItem | null;
}) {
  const [picker, setPicker] = useState(false);
  const [image, setImage] = useState<MediaItem | null>(null);
  useEffect(() => {
    if (!s.ogImageId) return setImage(null);
    if (image?.id === s.ogImageId) return;
    let live = true;
    get<{ media: MediaItem }>(`/site/media/${s.ogImageId}`).then(
      (r) => live && setImage(r.media),
      () => live && setImage(null),
    );
    return () => {
      live = false;
    };
  }, [s.ogImageId, image?.id]);
  const shown = image ?? featured;
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <div className="space-y-3">
        <h3 className="text-sm font-semibold">Facebook, LinkedIn and other Open Graph sites</h3>
        <Field label="Social title" id="og-title">
          <Input
            id="og-title"
            maxLength={200}
            value={s.ogTitle}
            placeholder={title}
            onChange={(e) => set('ogTitle', e.target.value)}
          />
        </Field>
        <Field label="Social description" id="og-desc">
          <Textarea
            id="og-desc"
            rows={2}
            maxLength={500}
            value={s.ogDescription}
            placeholder={description}
            onChange={(e) => set('ogDescription', e.target.value)}
          />
        </Field>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Button size="sm" variant="secondary" onClick={() => setPicker(true)}>
            {s.ogImageId ? 'Change social image' : 'Choose social image'}
          </Button>
          {s.ogImageId && (
            <Button size="sm" variant="ghost" onClick={() => set('ogImageId', null)}>
              Use featured image
            </Button>
          )}
          {!s.ogImageId && <span className="text-xs text-zinc-500">Defaults to the featured image.</span>}
        </div>
        <h3 className="pt-2 text-sm font-semibold">X (Twitter)</h3>
        <Field label="X title" id="tw-title">
          <Input
            id="tw-title"
            maxLength={200}
            value={s.twitterTitle}
            placeholder={s.ogTitle || title}
            onChange={(e) => set('twitterTitle', e.target.value)}
          />
        </Field>
        <Field label="X description" id="tw-desc">
          <Textarea
            id="tw-desc"
            rows={2}
            maxLength={500}
            value={s.twitterDescription}
            placeholder={s.ogDescription || description}
            onChange={(e) => set('twitterDescription', e.target.value)}
          />
        </Field>
      </div>
      <figure
        className="self-start overflow-hidden rounded-lg border border-zinc-200 bg-zinc-50"
        aria-label="Share preview"
      >
        {shown ? (
          <img src={thumb(shown)} alt="" className="aspect-[1.91/1] w-full object-cover" />
        ) : (
          <div className="grid aspect-[1.91/1] place-items-center text-xs text-zinc-400">
            No image (site default is used)
          </div>
        )}
        <figcaption className="space-y-0.5 p-3">
          <div className="text-xs uppercase text-zinc-500">{host}</div>
          <div className="line-clamp-2 font-semibold">{s.ogTitle || title}</div>
          <div className="line-clamp-2 text-sm text-zinc-600">{s.ogDescription || description}</div>
        </figcaption>
        {shown && (shown.width ?? 0) < 1200 && (
          <p className="px-3 pb-3 text-xs text-amber-700">
            Images at least 1200 px wide look best when shared.
          </p>
        )}
      </figure>
      <MediaPicker
        open={picker}
        onClose={() => setPicker(false)}
        onPick={(m) => {
          setImage(m);
          set('ogImageId', m.id);
          setPicker(false);
        }}
      />
    </div>
  );
}

interface Suggestion {
  id: number;
  title: string;
  path: string;
  type: string;
}
function LinkSuggestions({
  editor,
  postId,
  query,
}: {
  editor: Editor;
  postId: number | null;
  query: string;
}) {
  const [q, setQ] = useState(query);
  const [items, setItems] = useState<Suggestion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function search() {
    setError(null);
    try {
      const r = await get<{ suggestions: Suggestion[] }>(
        `/site/seo/link-suggestions?q=${encodeURIComponent(q)}&exclude=${postId ?? 0}`,
      );
      setItems(r.suggestions);
    } catch (e) {
      setError(errorMessage(e));
    }
  }
  function insert(sg: Suggestion) {
    const { empty } = editor.state.selection;
    const chain = editor.chain().focus();
    if (empty)
      chain
        .insertContent({ type: 'text', text: sg.title, marks: [{ type: 'link', attrs: { href: sg.path } }] })
        .run();
    else chain.setLink({ href: sg.path }).run();
  }
  return (
    <div className="space-y-3">
      <p className="text-sm text-zinc-600">
        Published pages related to this one. Select text in the editor to link it, or insert the page title at
        the cursor.
      </p>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        <Input aria-label="Search related content" value={q} onChange={(e) => setQ(e.target.value)} />
        <Button type="submit" variant="secondary" disabled={!q.trim()}>
          Find
        </Button>
      </form>
      {error && <p className="text-sm text-red-700">{error}</p>}
      {items && !items.length && <p className="text-sm text-zinc-500">Nothing related found.</p>}
      {items && items.length > 0 && (
        <ul className="divide-y divide-zinc-100 text-sm">
          {items.map((sg) => (
            <li key={sg.id} className="flex items-center justify-between gap-2 py-1.5">
              <span className="min-w-0">
                <span className="block truncate font-medium">{sg.title}</span>
                <span className="block truncate text-xs text-zinc-500">
                  {sg.path} <Badge>{sg.type}</Badge>
                </span>
              </span>
              <Button size="sm" variant="ghost" onClick={() => insert(sg)}>
                Link
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
