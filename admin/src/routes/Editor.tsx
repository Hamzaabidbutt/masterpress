import type { FieldDef } from '@masterpress/shared/content';
import { EditorContent, type JSONContent, useEditor } from '@tiptap/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'wouter';
import { PostPreview, type PreviewEdits } from '../components/PostPreview';
import {
  Alert,
  Badge,
  Button,
  Card,
  Field,
  fmtDate,
  Input,
  Select,
  Spinner,
  Textarea,
} from '../components/ui';
import { extensions, imageAttrs } from '../editor/extensions';
import { MediaPicker, thumb } from '../editor/MediaPicker';
import { Toolbar } from '../editor/Toolbar';
import { AiSuggestButton } from '../lib/ai';
import { ApiError, errorMessage, get, post, put } from '../lib/api';
import { clearDraft, draftKey, type LocalDraft, readDraft, writeDraft } from '../lib/drafts';
import { useLoad, useSession } from '../lib/session';
import type { FieldGroup, MediaItem, PostListItem, PostStatus, PostType, Taxonomy, Term } from '../lib/types';
import type { AnalyzeResult } from '../seo/analyze';
import { SeoPanel } from '../seo/SeoPanel';
import {
  type LoadedSeo,
  type SeoState,
  type Snippet,
  seoFromLoaded,
  seoProblems,
  seoToInput,
} from '../seo/state';

interface Loaded {
  post: {
    id: number;
    type: string;
    status: PostStatus;
    slug: string;
    path: string | null;
    title: string;
    excerpt: string | null;
    content: JSONContent;
    parentId: number | null;
    menuOrder: number;
    featuredMediaId: number | null;
    commentStatus: 'open' | 'closed';
    publishedAt: number | null;
    scheduledFor: number | null;
    updatedAt: number;
  };
  termIds: number[];
  meta: Record<string, string>;
  seo: LoadedSeo;
  autosave: { title: string | null; excerpt: string | null; content: JSONContent; createdAt: number } | null;
  can: { edit: boolean; publish: boolean; delete: boolean };
}

const EMPTY_DOC: JSONContent = { type: 'doc', content: [{ type: 'paragraph' }] };
const LOCAL_EVERY_MS = 5_000;
const SERVER_EVERY_MS = 60_000;

type Notice = { tone: 'error' | 'success' | 'info'; text: string };
/** One-shot message handed from the "new post" editor to the "edit post" editor after the first save. */
let flash: { postId: number; notice: Notice } | null = null;
/** Set when "Preview" on a new post saved its first draft: the next editor opens the preview itself. */
let previewAfterSave: number | null = null;
function takeFlash(postId: number | undefined): Notice | null {
  if (!flash || flash.postId !== postId) return null;
  const n = flash.notice;
  flash = null;
  return n;
}

export default function EditorRoute({ id, type }: { id?: number; type?: string }) {
  const { site, can } = useSession();
  const data = useLoad(async () => {
    const loaded = id ? await get<Loaded>(`/site/posts/${id}`) : null;
    const t = loaded?.post.type ?? type ?? 'post';
    const [types, taxes, groups, snippet] = await Promise.all([
      get<{ types: PostType[] }>('/site/types'),
      get<{ taxonomies: Taxonomy[] }>('/site/taxonomies'),
      get<{ groups: FieldGroup[] }>('/site/field-groups'),
      can('seo.edit_post') ? get<Snippet>('/site/seo/snippet').catch(() => null) : Promise.resolve(null),
    ]);
    const typeInfo = types.types.find((x) => x.name === t);
    if (!typeInfo) throw new Error(`Unknown post type ${t}`);
    const myTaxes = taxes.taxonomies.filter((x) => x.objectTypes.includes(t));
    const terms = Object.fromEntries(
      await Promise.all(
        myTaxes.map(
          async (x) =>
            [x.name, (await get<{ terms: Term[] }>(`/site/terms?taxonomy=${x.name}`)).terms] as const,
        ),
      ),
    );
    const fields = groups.groups.filter((g) => g.location.postTypes.includes(t)).flatMap((g) => g.fields);
    const parents = typeInfo.hierarchical
      ? (await get<{ posts: PostListItem[] }>(`/site/posts?type=${t}&limit=100`)).posts.filter(
          (p) => p.id !== id,
        )
      : [];
    const featured = loaded?.post.featuredMediaId
      ? await get<{ media: MediaItem }>(`/site/media/${loaded.post.featuredMediaId}`).then(
          (r) => r.media,
          () => null,
        )
      : null;
    return { loaded, typeInfo, myTaxes, terms, fields, parents, featured, snippet };
  }, [id, type, site?.id]);

  if (data.loading) return <Spinner />;
  if (data.error || !data.data) return <Alert>{errorMessage(data.error)}</Alert>;
  return <EditorForm {...data.data} siteId={site!.id} />;
}

function EditorForm({
  loaded,
  typeInfo,
  myTaxes,
  terms: initialTerms,
  fields,
  parents,
  featured: initialFeatured,
  snippet,
  siteId,
}: {
  loaded: Loaded | null;
  typeInfo: PostType;
  myTaxes: Taxonomy[];
  terms: Record<string, Term[]>;
  fields: FieldDef[];
  parents: PostListItem[];
  featured: MediaItem | null;
  snippet: Snippet | null;
  siteId: number;
}) {
  const { can } = useSession();
  const [, navigate] = useLocation();
  const p = loaded?.post;
  const [postId, setPostId] = useState<number | null>(p?.id ?? null);
  const [status, setStatus] = useState<PostStatus>(p?.status ?? 'draft');
  const [path, setPath] = useState<string | null>(p?.path ?? null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(p?.updatedAt ?? null);
  const [title, setTitle] = useState(p?.title ?? '');
  const [slug, setSlug] = useState(p?.slug ?? '');
  const [slugTouched, setSlugTouched] = useState(false);
  const [excerpt, setExcerpt] = useState(p?.excerpt ?? '');
  const [termIds, setTermIds] = useState<number[]>(loaded?.termIds ?? []);
  const [terms, setTerms] = useState(initialTerms);
  const [tagText, setTagText] = useState<Record<string, string>>({});
  const [meta, setMeta] = useState<Record<string, string>>(loaded?.meta ?? {});
  const [seo, setSeo] = useState<SeoState>(() => seoFromLoaded(loaded?.seo));
  const analysis = useRef<AnalyzeResult | null>(null);
  const onAnalysis = useCallback((a: AnalyzeResult | null) => {
    analysis.current = a;
  }, []);
  const [featured, setFeatured] = useState<MediaItem | null>(initialFeatured);
  const [parentId, setParentId] = useState<number | null>(p?.parentId ?? null);
  const [menuOrder, setMenuOrder] = useState(p?.menuOrder ?? 0);
  const [commentStatus, setCommentStatus] = useState<'open' | 'closed'>(p?.commentStatus ?? 'closed');
  const [scheduleAt, setScheduleAt] = useState(p?.scheduledFor ? toLocalInput(p.scheduledFor) : '');
  const [picker, setPicker] = useState<'content' | 'featured' | null>(null);
  const [saving, setSaving] = useState(false);
  const [previewing, setPreviewing] = useState<PreviewEdits | null>(() => {
    if (p?.id && previewAfterSave === p.id) {
      previewAfterSave = null;
      return {};
    }
    return null;
  });
  const [notice, setNotice] = useState<Notice | null>(() => takeFlash(p?.id));
  const [restoreOffer, setRestoreOffer] = useState<LocalDraft | null>(null);
  const [revisions, setRevisions] = useState<Array<{
    id: number;
    kind: string;
    title: string;
    createdAt: number;
  }> | null>(null);
  const dirty = useRef(false);
  const serverDirty = useRef(false);
  const key = draftKey(siteId, postId ?? `new-${typeInfo.name}`);

  const markDirty = useCallback(() => {
    dirty.current = true;
    serverDirty.current = true;
  }, []);

  const editor = useEditor({
    extensions: extensions(),
    content: p?.content ?? EMPTY_DOC,
    injectCSS: false,
    editable: loaded ? loaded.can.edit : true,
    editorProps: {
      attributes: { class: 'px-5 py-4', 'aria-label': 'Content', role: 'textbox', 'aria-multiline': 'true' },
    },
    onUpdate: markDirty,
  });

  // Offer newer copies: the server autosave, or the local crash copy (once, on open).
  // biome-ignore lint/correctness/useExhaustiveDependencies: must run once per opened post, not on every save
  useEffect(() => {
    void (async () => {
      const local = await readDraft(key).catch(() => undefined);
      const base = (updatedAt ?? 0) * 1000;
      const server = loaded?.autosave;
      if (local && local.savedAt > base && (!server || local.savedAt > server.createdAt * 1000))
        setRestoreOffer(local);
      else if (server)
        setRestoreOffer({
          savedAt: server.createdAt * 1000,
          title: server.title ?? '',
          excerpt: server.excerpt ?? '',
          content: server.content,
        });
    })();
  }, []);

  // Local copy every 5 s; server autosave at most once a minute (existing posts only).
  useEffect(() => {
    const local = setInterval(() => {
      if (!dirty.current || !editor) return;
      dirty.current = false;
      void writeDraft(key, { savedAt: Date.now(), title, excerpt, content: editor.getJSON() }).catch(
        () => undefined,
      );
    }, LOCAL_EVERY_MS);
    const remote = setInterval(() => {
      if (!serverDirty.current || !editor || !postId) return;
      serverDirty.current = false;
      void post(`/site/posts/${postId}/autosave`, { title, excerpt, content: editor.getJSON() }).catch(() => {
        serverDirty.current = true;
      });
    }, SERVER_EVERY_MS);
    const warn = (e: BeforeUnloadEvent) => {
      if (serverDirty.current) e.preventDefault();
    };
    addEventListener('beforeunload', warn);
    return () => {
      clearInterval(local);
      clearInterval(remote);
      removeEventListener('beforeunload', warn);
    };
  }, [editor, key, postId, title, excerpt]);

  const set =
    <T,>(fn: (v: T) => void) =>
    (v: T) => {
      fn(v);
      markDirty();
    };

  /** Tag-style taxonomies: names typed by the user → term ids (creating new terms). */
  async function resolveTagTerms(): Promise<number[]> {
    let ids = [...termIds];
    for (const tax of myTaxes.filter((t) => !t.hierarchical)) {
      const names = (tagText[tax.name] ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (!names.length) continue;
      const list = [...(terms[tax.name] ?? [])];
      for (const name of names) {
        let t = list.find((x) => x.name.toLowerCase() === name.toLowerCase());
        if (!t) {
          t = (await post<{ term: Term }>('/site/terms', { taxonomy: tax.name, name })).term;
          list.push({ ...t, name, taxonomy: tax.name });
        }
        if (!ids.includes(t.id)) ids = [...ids, t.id];
      }
      setTerms((all) => ({ ...all, [tax.name]: list }));
    }
    setTagText({});
    return ids;
  }

  async function save(target: PostStatus, opts: { preview?: boolean } = {}) {
    if (!editor) return;
    const problems = can('seo.edit_post') ? seoProblems(seo) : [];
    if (problems.length) {
      setNotice({ tone: 'error', text: problems.join(' ') });
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const ids = await resolveTagTerms();
      setTermIds(ids);
      const scheduledFor = target === 'scheduled' ? fromLocalInput(scheduleAt) : null;
      const body = {
        type: typeInfo.name,
        title,
        slug: slugTouched && slug ? slug : undefined,
        status: target,
        excerpt: excerpt || undefined,
        content: editor.getJSON(),
        termIds: ids,
        meta: fields.length || Object.keys(meta).length ? meta : undefined,
        seo: can('seo.edit_post') ? seoToInput(seo, analysis.current) : undefined,
        featuredMediaId: featured?.id ?? null,
        parentId: typeInfo.hierarchical ? parentId : undefined,
        menuOrder,
        commentStatus,
        scheduledFor: scheduledFor ?? undefined,
        baseUpdatedAt: updatedAt ?? undefined,
      };
      const r = postId
        ? await put<{ post: Saved; warnings: string[] }>(`/site/posts/${postId}`, body)
        : await post<{ post: Saved; warnings: string[] }>('/site/posts', body);
      setStatus(r.post.status as PostStatus);
      setPath(r.post.path);
      setSlug(r.post.slug);
      setSlugTouched(false);
      setUpdatedAt(r.post.updatedAt);
      dirty.current = false;
      serverDirty.current = false;
      await clearDraft(key).catch(() => undefined);
      const extra = r.warnings.includes('raw_html_removed')
        ? ' Raw HTML blocks were removed (only administrators may add them).'
        : r.warnings.includes('slug_changed')
          ? ` That slug was taken, so it is now “${r.post.slug}”.`
          : '';
      setNotice({ tone: 'success', text: `${LABEL[r.post.status as PostStatus] ?? 'Saved'}.${extra}` });
      if (!postId) {
        await clearDraft(draftKey(siteId, `new-${typeInfo.name}`)).catch(() => undefined);
        setPostId(r.post.id);
        if (opts.preview) previewAfterSave = r.post.id;
        // /new → /edit is a different route, so this editor unmounts: carry the notice across.
        flash = {
          postId: r.post.id,
          notice: { tone: 'success', text: `${LABEL[r.post.status as PostStatus] ?? 'Saved'}.${extra}` },
        };
        navigate(`/edit/${r.post.id}`, { replace: true });
      }
    } catch (e) {
      const conflict = e instanceof ApiError && e.status === 409 && /changed by someone else/.test(e.message);
      setNotice({
        tone: 'error',
        text: conflict
          ? 'Someone else saved this post since you opened it. Copy your changes, then reload.'
          : errorMessage(e),
      });
    } finally {
      setSaving(false);
    }
  }

  async function loadRevisions() {
    if (!postId) return;
    setRevisions(
      (await get<{ revisions: typeof revisions & object }>(`/site/posts/${postId}/revisions`)).revisions,
    );
  }
  async function restoreRevision(rid: number) {
    if (!postId || !confirm('Replace the current content with this revision?')) return;
    try {
      await post(`/site/posts/${postId}/revisions/${rid}/restore`);
      location.reload();
    } catch (e) {
      setNotice({ tone: 'error', text: errorMessage(e) });
    }
  }

  const canPublish = loaded ? loaded.can.publish : can('posts.publish');
  const primaryTax = myTaxes.find((t) => t.hierarchical);
  const primaryOptions = primaryTax
    ? (terms[primaryTax.name] ?? [])
        .filter((t) => termIds.includes(t.id))
        .map((t) => ({ id: t.id, name: t.name }))
    : [];
  const isLive = status === 'published';
  const future = scheduleAt && (fromLocalInput(scheduleAt) ?? 0) > Date.now() / 1000;

  if (!editor) return <Spinner />;
  return (
    <div className="grid gap-6 xl:grid-cols-[1fr_20rem]">
      <div className="min-w-0 space-y-4">
        <div className="flex items-center gap-3 text-sm text-zinc-500">
          <Badge tone={status}>{status}</Badge>
          {path && <span className="truncate">{path}</span>}
          {updatedAt && <span>Saved {fmtDate(updatedAt)}</span>}
        </div>
        {notice && <Alert tone={notice.tone}>{notice.text}</Alert>}
        {restoreOffer && (
          <Alert tone="info">
            There is an unsaved copy from {new Date(restoreOffer.savedAt).toLocaleString()}.{' '}
            <button
              type="button"
              className="font-medium underline"
              onClick={() => {
                setTitle(restoreOffer.title);
                setExcerpt(restoreOffer.excerpt);
                editor.commands.setContent(restoreOffer.content as JSONContent);
                markDirty();
                setRestoreOffer(null);
              }}
            >
              Restore it
            </button>{' '}
            ·{' '}
            <button type="button" className="underline" onClick={() => setRestoreOffer(null)}>
              Dismiss
            </button>
          </Alert>
        )}
        <label htmlFor="title" className="sr-only">
          Title
        </label>
        <input
          id="title"
          value={title}
          onChange={(e) => set(setTitle)(e.target.value)}
          placeholder="Add title"
          className="w-full bg-transparent text-3xl font-bold tracking-tight placeholder:text-zinc-300 focus:outline-none"
        />
        <div className="overflow-hidden rounded-lg border border-zinc-200 bg-white">
          <Toolbar editor={editor} onImage={() => setPicker('content')} />
          <EditorContent editor={editor} />
        </div>
        {fields.length > 0 && (
          <Card title="Fields">
            <div className="grid gap-4 sm:grid-cols-2">
              {fields.map((f) => (
                <FieldInput
                  key={f.name}
                  f={f}
                  value={meta[f.name] ?? ''}
                  onChange={(v) => set(setMeta)({ ...meta, [f.name]: v })}
                />
              ))}
            </div>
          </Card>
        )}
        {can('seo.edit_post') && (
          <SeoPanel
            value={seo}
            onChange={set(setSeo)}
            onAnalysis={onAnalysis}
            editor={editor}
            postId={postId}
            postType={typeInfo.name}
            title={title}
            slug={slug}
            path={path}
            excerpt={excerpt}
            snippet={snippet}
            featured={featured}
            primaryOptions={primaryOptions}
          />
        )}
      </div>

      <aside className="space-y-4">
        <Card title="Publish">
          <div className="space-y-3">
            {canPublish && (
              <Field label="Schedule for" id="schedule" hint="(leave empty to publish now)">
                <Input
                  id="schedule"
                  type="datetime-local"
                  value={scheduleAt}
                  onChange={(e) => set(setScheduleAt)(e.target.value)}
                />
              </Field>
            )}
            <div className="flex flex-wrap gap-2">
              {canPublish ? (
                <Button disabled={saving} onClick={() => save(future ? 'scheduled' : 'published')}>
                  {future ? 'Schedule' : isLive ? 'Update' : 'Publish'}
                </Button>
              ) : (
                <Button disabled={saving} onClick={() => save('pending')}>
                  Submit for review
                </Button>
              )}
              <Button
                variant="secondary"
                disabled={saving}
                onClick={() =>
                  save(
                    isLive || status === 'scheduled'
                      ? 'draft'
                      : status === 'pending' && !canPublish
                        ? 'pending'
                        : 'draft',
                  )
                }
              >
                {isLive || status === 'scheduled' ? 'Switch to draft' : 'Save draft'}
              </Button>
              <Button
                variant="secondary"
                disabled={saving}
                onClick={() => {
                  // A new post has nothing to render yet: save it as a draft first, then the editor opens the preview.
                  if (!postId) return void save('draft', { preview: true });
                  setPreviewing({ title, excerpt: excerpt || undefined, content: editor?.getJSON() });
                }}
              >
                Preview
              </Button>
              {saving && <Spinner />}
            </div>
            {postId && (
              <Button variant="ghost" size="sm" onClick={() => void loadRevisions()}>
                Revisions…
              </Button>
            )}
            {revisions && (
              <ul className="max-h-60 space-y-1 overflow-y-auto text-sm">
                {revisions.map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-2">
                    <span className="truncate">
                      {fmtDate(r.createdAt)} {r.kind === 'autosave' && <Badge>autosave</Badge>}
                    </span>
                    <Button size="sm" variant="ghost" onClick={() => void restoreRevision(r.id)}>
                      Restore
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Card>

        <Card title="URL">
          <Field label="Slug" id="slug">
            <Input
              id="slug"
              value={slug}
              placeholder="from the title"
              onChange={(e) => {
                setSlug(e.target.value.toLowerCase().replace(/[^\p{L}\p{N}-]+/gu, '-'));
                setSlugTouched(true);
                markDirty();
              }}
            />
          </Field>
          {isLive && slugTouched && (
            <p className="mt-1 text-xs text-zinc-500">The old URL will redirect to the new one.</p>
          )}
        </Card>

        <Card title="Featured image">
          {featured ? (
            <div className="space-y-2">
              <img src={thumb(featured)} alt={featured.alt ?? ''} className="w-full rounded-md" />
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setFeatured(null);
                  markDirty();
                }}
              >
                Remove
              </Button>
            </div>
          ) : (
            <Button size="sm" variant="secondary" onClick={() => setPicker('featured')}>
              Set featured image
            </Button>
          )}
        </Card>

        {myTaxes.map((tax) => (
          <Card key={tax.name} title={tax.labelPlural}>
            {tax.hierarchical ? (
              <ul className="max-h-56 space-y-1 overflow-y-auto text-sm">
                {treeOrder(terms[tax.name] ?? []).map(({ term, depth }) => (
                  <li key={term.id} style={{ paddingLeft: `${depth}rem` }}>
                    <label className="inline-flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={termIds.includes(term.id)}
                        onChange={(e) =>
                          set(setTermIds)(
                            e.target.checked ? [...termIds, term.id] : termIds.filter((x) => x !== term.id),
                          )
                        }
                      />
                      {term.name}
                    </label>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="space-y-2">
                <div className="flex flex-wrap gap-1">
                  {(terms[tax.name] ?? [])
                    .filter((t) => termIds.includes(t.id))
                    .map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => set(setTermIds)(termIds.filter((x) => x !== t.id))}
                        className="rounded-full bg-zinc-100 px-2 py-0.5 text-xs hover:bg-red-100"
                        aria-label={`Remove ${t.name}`}
                      >
                        {t.name} ✕
                      </button>
                    ))}
                </div>
                <Input
                  aria-label={`Add ${tax.labelPlural}`}
                  placeholder="Add, separated by commas"
                  value={tagText[tax.name] ?? ''}
                  onChange={(e) => {
                    setTagText({ ...tagText, [tax.name]: e.target.value });
                    markDirty();
                  }}
                />
              </div>
            )}
          </Card>
        ))}

        {typeInfo.supports.includes('excerpt') && (
          <Card
            title="Excerpt"
            actions={
              <AiSuggestButton<{ excerpt: string }>
                task="excerpt"
                label="Suggest"
                input={() => ({ title, text: editor?.getText() ?? '' })}
                apply={(a) => {
                  const before = excerpt;
                  set(setExcerpt)(a.excerpt);
                  return () => set(setExcerpt)(before);
                }}
              />
            }
          >
            <Textarea
              aria-label="Excerpt"
              rows={3}
              value={excerpt}
              onChange={(e) => set(setExcerpt)(e.target.value)}
            />
          </Card>
        )}

        {typeInfo.hierarchical && (
          <Card title="Page attributes">
            <div className="space-y-3">
              <Field label="Parent" id="parent">
                <Select
                  id="parent"
                  value={parentId ?? ''}
                  onChange={(e) => set(setParentId)(e.target.value ? Number(e.target.value) : null)}
                >
                  <option value="">(no parent)</option>
                  {parents.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.title || `#${x.id}`}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Order" id="order">
                <Input
                  id="order"
                  type="number"
                  value={menuOrder}
                  onChange={(e) => set(setMenuOrder)(Number(e.target.value) || 0)}
                />
              </Field>
            </div>
          </Card>
        )}

        {typeInfo.supports.includes('comments') && (
          <Card title="Discussion">
            <label className="inline-flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={commentStatus === 'open'}
                onChange={(e) => set(setCommentStatus)(e.target.checked ? 'open' : 'closed')}
              />
              Allow comments
            </label>
          </Card>
        )}
      </aside>

      <MediaPicker
        open={picker !== null}
        onClose={() => setPicker(null)}
        onPick={(m) => {
          if (picker === 'featured') setFeatured(m);
          else
            editor
              .chain()
              .focus()
              .insertContent({ type: 'image', attrs: imageAttrs(m) })
              .run();
          markDirty();
          setPicker(null);
        }}
      />
      {previewing && postId && (
        <PostPreview
          postId={postId}
          edits={Object.keys(previewing).length ? previewing : undefined}
          onClose={() => setPreviewing(null)}
        />
      )}
    </div>
  );
}

interface Saved {
  id: number;
  slug: string;
  path: string | null;
  status: string;
  updatedAt: number;
}

const LABEL: Partial<Record<PostStatus, string>> = {
  published: 'Published',
  scheduled: 'Scheduled',
  draft: 'Draft saved',
  pending: 'Submitted for review',
  private: 'Saved as private',
};

function FieldInput({ f, value, onChange }: { f: FieldDef; value: string; onChange: (v: string) => void }) {
  const id = `field-${f.name}`;
  const label = f.required ? `${f.label} *` : f.label;
  const common = { id, value, onChange: (e: { target: { value: string } }) => onChange(e.target.value) };
  switch (f.type) {
    case 'textarea':
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Textarea rows={3} {...common} />
        </Field>
      );
    case 'number':
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Input type="number" min={f.min} max={f.max} step={f.integer ? 1 : 'any'} {...common} />
        </Field>
      );
    case 'select':
      if (f.multiple) {
        const sel: string[] = value ? (JSON.parse(value) as string[]) : [];
        return (
          <Field label={label} id={id} hint={f.instructions}>
            <Select
              id={id}
              multiple
              value={sel}
              onChange={(e) => onChange(JSON.stringify([...e.target.selectedOptions].map((o) => o.value)))}
              className="h-auto"
            >
              {f.options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>
        );
      }
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Select {...common}>
            <option value="">—</option>
            {f.options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
        </Field>
      );
    case 'checkbox':
      return (
        <label className="inline-flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={value === '1'}
            onChange={(e) => onChange(e.target.checked ? '1' : '0')}
          />{' '}
          {label}
        </label>
      );
    case 'date':
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Input type="date" {...common} />
        </Field>
      );
    case 'datetime':
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Input type="datetime-local" {...common} />
        </Field>
      );
    case 'color':
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Input type="color" {...common} value={value || '#000000'} />
        </Field>
      );
    case 'url':
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Input type="url" {...common} />
        </Field>
      );
    case 'email':
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Input type="email" {...common} />
        </Field>
      );
    case 'image':
      return (
        <Field label={label} id={id} hint="media id">
          <Input inputMode="numeric" {...common} />
        </Field>
      );
    case 'relationship':
      return (
        <Field label={label} id={id} hint="JSON array of post ids, e.g. [12, 34]">
          <Input {...common} />
        </Field>
      );
    default:
      return (
        <Field label={label} id={id} hint={f.instructions}>
          <Input {...common} />
        </Field>
      );
  }
}

function treeOrder(list: Term[]): Array<{ term: Term; depth: number }> {
  const out: Array<{ term: Term; depth: number }> = [];
  const walk = (parent: number | null, depth: number) => {
    for (const t of list.filter((x) => x.parentId === parent).sort((a, b) => a.name.localeCompare(b.name))) {
      out.push({ term: t, depth });
      if (depth < 10) walk(t.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

function toLocalInput(ts: number) {
  const d = new Date(ts * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fromLocalInput(v: string): number | null {
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}
