/** SEO › Settings: title templates, per-type indexing, publisher entity, social, verification, crawler files. */
import {
  ARTICLE_SCHEMA_TYPES,
  PAGE_SCHEMA_TYPES,
  renderTitle,
  SEPARATORS,
  type SeoSettings as Settings,
} from '@masterpress/shared/seo';
import { useEffect, useState } from 'react';
import { Alert, Button, Card, Field, Input, PageHeader, Select, Spinner, Textarea } from '../components/ui';
import { MediaPicker, thumb } from '../editor/MediaPicker';
import { errorMessage, get, put } from '../lib/api';
import { useLoad, useSession } from '../lib/session';
import type { MediaItem } from '../lib/types';
import type { Snippet } from '../seo/state';

interface Loaded {
  settings: Settings;
  types: Array<{ name: string; label: string }>;
  taxonomies: Array<{ name: string; label: string }>;
}
const TITLE_LABELS: Record<keyof Settings['titles'], string> = {
  home: 'Home page',
  single: 'Posts and pages',
  archive: 'Archives (categories, tags, authors)',
  search: 'Search results',
  notFound: 'Page not found',
};

export default function SeoSettings() {
  const { site } = useSession();
  const data = useLoad(
    () => Promise.all([get<Loaded>('/site/seo/settings'), get<Snippet>('/site/seo/snippet')]),
    [site?.id],
  );
  const [v, setV] = useState<Settings | null>(null);
  const [notice, setNotice] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [picker, setPicker] = useState(false);
  const [image, setImage] = useState<MediaItem | null>(null);

  useEffect(() => {
    if (data.data) setV(data.data[0].settings);
  }, [data.data]);
  useEffect(() => {
    const id = v?.social.imageId;
    if (!id || image?.id === id) return;
    get<{ media: MediaItem }>(`/site/media/${id}`).then(
      (r) => setImage(r.media),
      () => setImage(null),
    );
  }, [v?.social.imageId, image?.id]);

  if (data.error) return <Alert>{errorMessage(data.error)}</Alert>;
  if (!v || !data.data) return <Spinner />;
  const [{ types, taxonomies }, snippet] = data.data;
  const origin = snippet.host ? `https://${snippet.host}` : '';
  const patch = <K extends keyof Settings>(k: K, val: Partial<Settings[K]>) =>
    setV({
      ...v,
      [k]: typeof val === 'object' && !Array.isArray(val) ? { ...(v[k] as object), ...val } : val,
    });

  const save = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const r = await put<{ settings: Settings }>('/site/seo/settings', v);
      setV(r.settings);
      setNotice({ tone: 'success', text: 'Saved. Pages pick up the change on their next request.' });
    } catch (e) {
      setNotice({ tone: 'error', text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  const example = (tpl: string, title = 'Example post') =>
    renderTitle(tpl, {
      title,
      sitename: snippet.siteName,
      tagline: snippet.tagline,
      sep: v.separator,
      page: 2,
      pages: 5,
      query: 'kites',
    });

  return (
    <div className="max-w-4xl space-y-6">
      <PageHeader
        title="SEO settings"
        actions={
          <Button disabled={busy} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Save changes'}
          </Button>
        }
      />
      {notice && <Alert tone={notice.tone}>{notice.text}</Alert>}

      <Card title="Titles">
        <div className="space-y-4">
          <fieldset>
            <legend className="mb-1 text-sm font-medium text-zinc-700">Separator</legend>
            <div className="flex flex-wrap gap-1">
              {SEPARATORS.map((s) => (
                <label
                  key={s}
                  className={`grid size-9 cursor-pointer place-items-center rounded-md border text-lg has-focus-visible:ring-2 has-focus-visible:ring-zinc-400 ${v.separator === s ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-300 bg-white'}`}
                >
                  <input
                    type="radio"
                    name="separator"
                    className="sr-only"
                    checked={v.separator === s}
                    onChange={() => setV({ ...v, separator: s })}
                  />
                  <span aria-hidden="true">{s}</span>
                  <span className="sr-only">Separator {s}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <p className="text-xs text-zinc-500">
            Variables: %title% %sitename% %tagline% %sep% %page% (page 2 onwards) %query% (search).
          </p>
          {(Object.keys(TITLE_LABELS) as Array<keyof Settings['titles']>).map((k) => (
            <Field key={k} label={TITLE_LABELS[k]} id={`t-${k}`} hint={`→ ${example(v.titles[k])}`}>
              <Input
                id={`t-${k}`}
                value={v.titles[k]}
                maxLength={200}
                onChange={(e) => patch('titles', { [k]: e.target.value })}
              />
            </Field>
          ))}
          <Field label="Home page description" id="home-desc" hint="(when the home page lists posts)">
            <Textarea
              id="home-desc"
              rows={2}
              maxLength={300}
              value={v.homeDescription}
              onChange={(e) => setV({ ...v, homeDescription: e.target.value })}
            />
          </Field>
        </div>
      </Card>

      <Card title="Content types">
        <table className="w-full text-sm">
          <thead className="text-left text-zinc-500">
            <tr>
              <th className="py-1 font-medium">Type</th>
              <th className="py-1 font-medium">Title template</th>
              <th className="py-1 font-medium">Schema</th>
              <th className="py-1 font-medium">In search results</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100">
            {types.map((t) => {
              const cfg = v.types[t.name] ?? { noindex: false };
              const setCfg = (c: Partial<typeof cfg>) =>
                setV({ ...v, types: { ...v.types, [t.name]: { ...cfg, ...c } } });
              return (
                <tr key={t.name}>
                  <td className="py-2 pr-3 font-medium">{t.label}</td>
                  <td className="py-2 pr-3">
                    <Input
                      aria-label={`${t.label} title template`}
                      value={cfg.title ?? ''}
                      placeholder={v.titles.single}
                      maxLength={200}
                      onChange={(e) => setCfg({ title: e.target.value || undefined })}
                    />
                  </td>
                  <td className="py-2 pr-3">
                    <Select
                      aria-label={`${t.label} schema type`}
                      value={cfg.schemaType ?? ''}
                      onChange={(e) =>
                        setCfg({ schemaType: (e.target.value || undefined) as typeof cfg.schemaType })
                      }
                    >
                      <option value="">{t.name === 'page' ? 'WebPage' : 'BlogPosting'} (default)</option>
                      {[...ARTICLE_SCHEMA_TYPES, ...PAGE_SCHEMA_TYPES].map((s) => (
                        <option key={s}>{s}</option>
                      ))}
                    </Select>
                  </td>
                  <td className="py-2">
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={!cfg.noindex}
                        onChange={(e) => setCfg({ noindex: !e.target.checked })}
                      />
                      Index
                    </label>
                  </td>
                </tr>
              );
            })}
            {taxonomies.map((t) => (
              <tr key={`tax-${t.name}`}>
                <td className="py-2 pr-3 font-medium">{t.label}</td>
                <td className="py-2 pr-3 text-zinc-500" colSpan={2}>
                  Archive pages
                </td>
                <td className="py-2">
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={!v.taxonomies[t.name]?.noindex}
                      onChange={(e) =>
                        setV({
                          ...v,
                          taxonomies: { ...v.taxonomies, [t.name]: { noindex: !e.target.checked } },
                        })
                      }
                    />
                    Index
                  </label>
                </td>
              </tr>
            ))}
            <tr>
              <td className="py-2 pr-3 font-medium">Authors</td>
              <td className="py-2 pr-3 text-zinc-500" colSpan={2}>
                Author archive pages
              </td>
              <td className="py-2">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={!v.authors.noindex}
                    onChange={(e) => setV({ ...v, authors: { noindex: !e.target.checked } })}
                  />
                  Index
                </label>
              </td>
            </tr>
          </tbody>
        </table>
        <p className="mt-2 text-xs text-zinc-500">
          Types and archives that are not indexed also leave the sitemap.
        </p>
      </Card>

      <div className="grid gap-6 md:grid-cols-2">
        <Card title="Publisher (structured data)">
          <div className="space-y-3">
            <fieldset className="flex gap-4 text-sm">
              <legend className="sr-only">The site represents</legend>
              {(['organization', 'person'] as const).map((k) => (
                <label key={k} className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="entity"
                    checked={v.entity.kind === k}
                    onChange={() => patch('entity', { kind: k })}
                  />
                  {k === 'organization' ? 'An organization' : 'A person'}
                </label>
              ))}
            </fieldset>
            <Field label="Name" id="entity-name" hint="(empty = site name)">
              <Input
                id="entity-name"
                maxLength={200}
                value={v.entity.name}
                placeholder={snippet.siteName}
                onChange={(e) => patch('entity', { name: e.target.value })}
              />
            </Field>
          </div>
        </Card>

        <Card title="Social">
          <div className="space-y-3">
            <div className="space-y-2">
              <span className="block text-sm font-medium text-zinc-700">Default share image</span>
              {v.social.imageId && image ? (
                <img src={thumb(image)} alt="" className="aspect-[1.91/1] w-full rounded-md object-cover" />
              ) : (
                <p className="text-xs text-zinc-500">Used when a page has no featured or social image.</p>
              )}
              <div className="flex gap-2">
                <Button size="sm" variant="secondary" onClick={() => setPicker(true)}>
                  Choose image
                </Button>
                {v.social.imageId && (
                  <Button size="sm" variant="ghost" onClick={() => patch('social', { imageId: null })}>
                    Remove
                  </Button>
                )}
              </div>
            </div>
            <Field label="X (Twitter) account" id="tw-site">
              <Input
                id="tw-site"
                placeholder="@example"
                value={v.social.twitterSite}
                onChange={(e) => patch('social', { twitterSite: e.target.value })}
              />
            </Field>
          </div>
        </Card>
      </div>

      <Card title="Search engine verification">
        <p className="mb-3 text-xs text-zinc-500">
          Paste only the content value of the verification meta tag. Tags appear on the home page only.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          {(['google', 'bing', 'yandex', 'pinterest'] as const).map((k) => (
            <Field key={k} label={k[0]!.toUpperCase() + k.slice(1)} id={`verify-${k}`}>
              <Input
                id={`verify-${k}`}
                value={v.verification[k]}
                onChange={(e) => patch('verification', { [k]: e.target.value })}
              />
            </Field>
          ))}
        </div>
      </Card>

      <Card title="Crawlers">
        <div className="space-y-5">
          <div className="space-y-1 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={v.sitemap.enabled}
                onChange={(e) => patch('sitemap', { enabled: e.target.checked })}
              />
              XML sitemap
              {origin && v.sitemap.enabled && (
                <a
                  className="text-blue-700 underline"
                  href={`${origin}/sitemap.xml`}
                  target="_blank"
                  rel="noreferrer"
                >
                  /sitemap.xml
                </a>
              )}
            </label>
            <label className="flex items-center gap-2 pl-6">
              <input
                type="checkbox"
                disabled={!v.sitemap.enabled}
                checked={v.sitemap.images}
                onChange={(e) => patch('sitemap', { images: e.target.checked })}
              />
              Include images
            </label>
          </div>
          <Field label="Extra robots.txt rules" id="robots" hint="(added after the built-in rules)">
            <Textarea
              id="robots"
              rows={4}
              className="font-mono text-xs"
              placeholder={'User-agent: GPTBot\nDisallow: /'}
              value={v.robotsTxt}
              onChange={(e) => setV({ ...v, robotsTxt: e.target.value })}
            />
          </Field>
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={v.feeds.enabled}
                onChange={(e) => patch('feeds', { enabled: e.target.checked })}
              />
              Feeds (RSS, Atom and JSON Feed for the site, categories, tags and authors)
              {origin && v.feeds.enabled && (
                <a
                  className="text-blue-700 underline"
                  href={`${origin}/feed`}
                  target="_blank"
                  rel="noreferrer"
                >
                  /feed
                </a>
              )}
            </label>
            {v.feeds.enabled && (
              <div className="flex flex-wrap items-end gap-4 pl-6">
                <Field label="Items per feed" id="feed-items">
                  <Input
                    id="feed-items"
                    type="number"
                    min={1}
                    max={50}
                    className="w-24"
                    value={v.feeds.items}
                    onChange={(e) =>
                      patch('feeds', { items: Math.min(50, Math.max(1, Number(e.target.value) || 1)) })
                    }
                  />
                </Field>
                <label className="flex items-center gap-2 pb-2 text-sm">
                  <input
                    type="checkbox"
                    checked={v.feeds.fullText}
                    onChange={(e) => patch('feeds', { fullText: e.target.checked })}
                  />
                  Full text (otherwise a summary)
                </label>
              </div>
            )}
          </div>
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={v.llms.enabled}
                onChange={(e) => patch('llms', { enabled: e.target.checked })}
              />
              Publish /llms.txt (a Markdown map of the site for AI assistants)
            </label>
            {v.llms.enabled && (
              <Field label="Site summary for llms.txt" id="llms-summary">
                <Textarea
                  id="llms-summary"
                  rows={2}
                  maxLength={1000}
                  value={v.llms.summary}
                  placeholder={snippet.tagline}
                  onChange={(e) => patch('llms', { summary: e.target.value })}
                />
              </Field>
            )}
          </div>
          <div className="space-y-1 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={v.indexNow.enabled}
                onChange={(e) => patch('indexNow', { enabled: e.target.checked })}
              />
              IndexNow: tell Bing, Yandex and others about new and changed URLs (sent every 5 minutes)
            </label>
            {v.indexNow.enabled && (
              <p className="pl-6 text-xs text-zinc-500">
                {v.indexNow.key ? (
                  <>
                    Key file: <code>/{v.indexNow.key}.txt</code>
                  </>
                ) : (
                  'A key is generated when you save.'
                )}
              </p>
            )}
          </div>
        </div>
      </Card>

      <MediaPicker
        open={picker}
        onClose={() => setPicker(false)}
        onPick={(m) => {
          setImage(m);
          patch('social', { imageId: m.id });
          setPicker(false);
        }}
      />
    </div>
  );
}
