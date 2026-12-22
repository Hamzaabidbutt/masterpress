import { countWords } from '@masterpress/shared/blocks';
import type { FieldDef } from '@masterpress/shared/content';
import { Extension, getSchema, type JSONContent, useEditor, useEditorState } from '@tiptap/react';
import {
  ArrowLeft,
  CodeXml,
  ExternalLink,
  Eye,
  History,
  Keyboard,
  MoreVertical,
  PanelRight,
  Plus,
  Redo2,
  Search,
  Undo2,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'wouter';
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
import { currentBlock, duplicateBlock, insertBlocks, moveBlock, setBlockAttrs } from '../editor/blocks';
import { Canvas } from '../editor/Canvas';
import { LinkDialog, ShortcutsDialog, VideoDialog } from '../editor/dialogs';
import { fromHtml, openable, toHtml } from '../editor/document';
import { extensions, imageAttrs, parseVideoUrl } from '../editor/extensions';
import { FieldInput } from '../editor/FieldInput';
import { Find } from '../editor/find';
import { Inspector } from '../editor/Inspector';
import type { Insertable, Pattern } from '../editor/inserts';
import { MediaPicker, thumb } from '../editor/MediaPicker';
import { FindBar, IconButton, LeftPanel, type LeftTab, PanelTabs } from '../editor/panels';
import { Menu, MenuItem, Sep, Toolbar } from '../editor/Toolbar';
import { Translations } from '../editor/Translations';
import { AiSuggestButton } from '../lib/ai';
import { ApiError, errorMessage, get, post, put } from '../lib/api';
import { clearDraft, draftKey, type LocalDraft, readDraft, writeDraft } from '../lib/drafts';
import { openPreview, type PreviewEdits, usePreviewSource } from '../lib/preview';
import { useLoad, useSession } from '../lib/session';
import type { FieldGroup, MediaItem, PostListItem, PostStatus, PostType, Taxonomy, Term } from '../lib/types';
import { uploadFile } from '../lib/upload';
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
    locale: string | null;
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
/** The editor's schema, to make a stored document openable before the editor exists. */
const SCHEMA = getSchema(extensions());
const wide = () => matchMedia('(min-width: 1024px)').matches;

type Notice = { tone: 'error' | 'success' | 'info'; text: string };
/** One-shot message handed from the "new post" editor to the "edit post" editor after the first save. */
let flash: { postId: number; notice: Notice } | null = null;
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

  if (data.loading)
    return (
      <div className="grid min-h-screen place-items-center">
        <Spinner />
      </div>
    );
  if (data.error || !data.data)
    return (
      <div className="mx-auto max-w-lg space-y-4 p-10">
        <Alert>{errorMessage(data.error)}</Alert>
        <Link href="/" className="text-sm text-blue-700 underline">
          Back to the dashboard
        </Link>
      </div>
    );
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
  const { can, site } = useSession();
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
  const [commentStatus, setCommentStatus] = useState<'open' | 'closed'>(
    p?.commentStatus ?? (typeInfo.name === 'post' ? 'open' : 'closed'),
  );
  const [locale, setLocale] = useState<string | null>(p?.locale ?? null);
  const [scheduleAt, setScheduleAt] = useState(p?.scheduledFor ? toLocalInput(p.scheduledFor) : '');
  /** What a picked image is for; a number replaces that image block, `gallery` adds to that gallery. */
  const [picker, setPicker] = useState<
    'content' | 'gallery' | 'featured' | { replace: number } | { gallery: number } | null
  >(null);
  const [left, setLeft] = useState<LeftTab | null>(null);
  const [right, setRight] = useState<'post' | 'block' | null>(() => (wide() ? 'post' : null));
  const [finding, setFinding] = useState(false);
  const [dialog, setDialog] = useState<'link' | 'video' | 'keys' | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [uploading, setUploading] = useState('');
  const [unsaved, setUnsaved] = useState(false);
  const slashKeys = useRef<((e: KeyboardEvent) => boolean) | null>(null);
  const [saving, setSaving] = useState(false);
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
    setUnsaved(true);
  }, []);

  const insertFiles = useRef<(files: File[], at?: number) => void>(() => undefined);
  const editor = useEditor({
    extensions: [...extensions(), Find, SHORTCUTS],
    content: p?.content ? openable(SCHEMA, p.content) : EMPTY_DOC,
    injectCSS: false,
    immediatelyRender: true,
    editable: loaded ? loaded.can.edit : true,
    editorProps: {
      attributes: { 'aria-label': 'Content', role: 'textbox', 'aria-multiline': 'true' },
      handleKeyDown: (_view, e) => slashKeys.current?.(e) ?? false,
      handlePaste: (view, e) => {
        const files = imagesOf(e.clipboardData);
        if (files.length) {
          insertFiles.current(files);
          return true;
        }
        // A video link pasted on its own line becomes the video.
        const text = e.clipboardData?.getData('text/plain').trim() ?? '';
        const { $from, empty } = view.state.selection;
        const video =
          empty && $from.parent.content.size === 0 && !/\s/.test(text) ? parseVideoUrl(text) : null;
        if (!video || $from.parent.type.name !== 'paragraph') return false;
        const node = view.state.schema.nodes.embed!.create(video);
        view.dispatch(view.state.tr.replaceWith($from.before(), $from.after(), node));
        return true;
      },
      handleDrop: (view, e, _slice, moved) => {
        const files = moved ? [] : imagesOf(e.dataTransfer);
        if (!files.length) return false;
        insertFiles.current(files, view.posAtCoords({ left: e.clientX, top: e.clientY })?.pos);
        return true;
      },
    },
    onUpdate: markDirty,
  });
  insertFiles.current = (files, at) => {
    if (!editor) return;
    void (async () => {
      try {
        for (const f of files) {
          const m = await uploadFile(f, setUploading);
          if (at !== undefined && at <= editor.state.doc.content.size) editor.commands.setTextSelection(at);
          insertBlocks(editor, { type: 'image', attrs: imageAttrs(m) });
          at = undefined;
        }
      } catch (e) {
        setNotice({ tone: 'error', text: errorMessage(e) });
      } finally {
        setUploading('');
      }
    })();
  };

  const edits = useCallback(
    (): PreviewEdits => ({ title, excerpt: excerpt || undefined, content: editor?.getJSON() }),
    [title, excerpt, editor],
  );
  usePreviewSource(siteId, postId, edits, editor);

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

  /** Returns the saved post's id, or null when it could not be saved. */
  async function save(target: PostStatus): Promise<number | null> {
    if (!editor || saving) return null;
    leaveCode();
    const problems = can('seo.edit_post') ? seoProblems(seo) : [];
    if (problems.length) {
      setNotice({ tone: 'error', text: problems.join(' ') });
      return null;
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
        locale,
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
      setUnsaved(false);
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
        // /new → /edit is a different route, so this editor unmounts: carry the notice across.
        flash = {
          postId: r.post.id,
          notice: { tone: 'success', text: `${LABEL[r.post.status as PostStatus] ?? 'Saved'}.${extra}` },
        };
        navigate(`/edit/${r.post.id}`, { replace: true });
      }
      return r.post.id;
    } catch (e) {
      const conflict = e instanceof ApiError && e.status === 409 && /changed by someone else/.test(e.message);
      setNotice({
        tone: 'error',
        text: conflict
          ? 'Someone else saved this post since you opened it. Copy your changes, then reload.'
          : errorMessage(e),
      });
      return null;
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
  const viewUrl = path && site?.origin ? `${site.origin}${path}` : null;
  const future = scheduleAt && (fromLocalInput(scheduleAt) ?? 0) > Date.now() / 1000;

  /** Shows the post as HTML, or takes the edited HTML back into the blocks. */
  function leaveCode() {
    if (code === null || !editor) return;
    if (code !== toHtml(editor.getJSON())) {
      editor.commands.setContent(fromHtml(SCHEMA, code), { emitUpdate: true });
      markDirty();
    }
    setCode(null);
  }
  const insert = (b: Insertable) => {
    if (!editor) return;
    if (b.action === 'video') setDialog('video');
    else if (b.action) setPicker(b.action === 'gallery' ? 'gallery' : 'content');
    else if (b.content) insertBlocks(editor, b.content());
    if (!wide()) setLeft(null);
  };
  const insertPattern = (x: Pattern) => {
    if (editor) insertBlocks(editor, x.content());
    if (!wide()) setLeft(null);
  };
  const pick = (items: MediaItem[]) => {
    const first = items[0];
    if (!first || !editor || !picker) return;
    const images = items.map((m) => ({ type: 'image', attrs: imageAttrs(m) }));
    if (picker === 'featured') setFeatured(first);
    else if (picker === 'content') insertBlocks(editor, images);
    else if (picker === 'gallery')
      insertBlocks(editor, {
        type: 'gallery',
        attrs: { columns: Math.min(4, Math.max(2, items.length)) },
        content: images,
      });
    else if ('replace' in picker) {
      const { caption: _keep, ...attrs } = imageAttrs(first);
      setBlockAttrs(editor, picker.replace, attrs);
    } else {
      const node = editor.state.doc.nodeAt(picker.gallery);
      if (node)
        editor.view.dispatch(
          editor.state.tr.insert(
            picker.gallery + node.nodeSize - 1,
            images.map((x) => editor.schema.nodeFromJSON(x)),
          ),
        );
    }
    markDirty();
    setPicker(null);
  };
  const preview = async () => {
    // Opened now, while the click still allows it; a new post gets its address once its draft is saved.
    if (postId) return void openPreview(siteId, postId);
    const tab = window.open('', '_blank');
    const id = await save('draft');
    if (id && tab) tab.location.href = openPreview.url(siteId, id);
    else tab?.close();
  };
  const primary = canPublish ? (future ? 'scheduled' : 'published') : 'pending';
  const keep: PostStatus =
    isLive || status === 'scheduled' || status === 'private'
      ? status
      : status === 'pending'
        ? 'pending'
        : 'draft';

  const latest = useRef({ save, keep });
  latest.current = { save, keep };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 's') void latest.current.save(latest.current.keep);
      else if (k === 'f' && !e.shiftKey) setFinding(true);
      else if (k === 'k') setDialog('link');
      else return;
      e.preventDefault();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  if (!editor) return <Spinner />;
  return (
    <div className="flex h-dvh flex-col bg-white">
      <header className="flex flex-wrap items-center gap-1 border-b border-zinc-200 px-3 py-2">
        <Link
          href={`/posts/${typeInfo.name}`}
          aria-label={`Back to ${typeInfo.labelPlural}`}
          title={`Back to ${typeInfo.labelPlural}`}
          className="inline-flex size-8 items-center justify-center rounded-md hover:bg-zinc-100"
        >
          <ArrowLeft className="size-4" />
        </Link>
        <Sep />
        <IconButton
          label="Add a block"
          active={left === 'blocks' || left === 'patterns'}
          onClick={() => setLeft(left === 'blocks' || left === 'patterns' ? null : 'blocks')}
          tone="primary"
        >
          <Plus />
        </IconButton>
        <UndoRedo editor={editor} />
        <IconButton label="Find and replace" active={finding} onClick={() => setFinding(!finding)}>
          <Search />
        </IconButton>
        <span className="ml-2 flex min-w-0 items-center gap-2 text-sm text-zinc-500">
          <Badge tone={status}>{status}</Badge>
          <span role="status" className="hidden truncate sm:inline">
            {saving
              ? 'Saving…'
              : uploading || (unsaved ? 'Unsaved changes' : updatedAt ? `Saved ${fmtDate(updatedAt)}` : '')}
          </span>
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => void preview()}>
            <Eye className="size-4" aria-hidden /> Preview
          </Button>
          {status !== 'published' && (
            <Button
              size="sm"
              variant="secondary"
              disabled={saving}
              onClick={() => void save(keep === 'scheduled' ? 'draft' : keep)}
            >
              {status === 'scheduled' ? 'Switch to draft' : 'Save draft'}
            </Button>
          )}
          <Button size="sm" disabled={saving} onClick={() => void save(primary)}>
            {!canPublish ? 'Submit for review' : future ? 'Schedule' : isLive ? 'Update' : 'Publish'}
          </Button>
          <IconButton
            label="Settings"
            active={right !== null}
            onClick={() => setRight(right ? null : 'post')}
          >
            <PanelRight />
          </IconButton>
          <Menu label="More" trigger={<MoreVertical />} align="right">
            {(close) => {
              const go = (fn: () => void) => () => {
                close();
                fn();
              };
              return (
                <>
                  <MenuItem
                    onClick={go(() => (code === null ? setCode(toHtml(editor.getJSON())) : leaveCode()))}
                  >
                    <CodeXml /> {code === null ? 'Edit as HTML' : 'Back to blocks'}
                  </MenuItem>
                  <MenuItem onClick={go(() => setLeft('outline'))}>
                    <Search /> Outline
                  </MenuItem>
                  {postId && (
                    <MenuItem
                      onClick={go(() => {
                        setRight('post');
                        void loadRevisions();
                      })}
                    >
                      <History /> Revisions
                    </MenuItem>
                  )}
                  {isLive && path && viewUrl && (
                    <MenuItem onClick={go(() => void window.open(viewUrl, '_blank', 'noopener'))}>
                      <ExternalLink /> View live
                    </MenuItem>
                  )}
                  {isLive && canPublish && (
                    <MenuItem onClick={go(() => void save('draft'))}>
                      <ArrowLeft /> Switch to draft
                    </MenuItem>
                  )}
                  <MenuItem onClick={go(() => setDialog('keys'))}>
                    <Keyboard /> Keyboard shortcuts
                  </MenuItem>
                </>
              );
            }}
          </Menu>
        </div>
      </header>
      {code === null && <Toolbar editor={editor} onLink={() => setDialog('link')} />}
      {finding && code === null && <FindBar editor={editor} onClose={() => setFinding(false)} />}
      <div className="relative flex min-h-0 flex-1">
        {left && code === null && (
          <LeftPanel
            editor={editor}
            tab={left}
            onTab={setLeft}
            onInsert={insert}
            onPattern={insertPattern}
            onClose={() => setLeft(null)}
          />
        )}
        <main className="relative min-w-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-4xl px-4 pt-6 pb-24 sm:px-16">
            <div className="space-y-3 empty:hidden">
              {notice && (
                <Alert tone={notice.tone}>
                  {notice.text}
                  {notice.tone === 'success' && isLive && viewUrl && (
                    <>
                      {' '}
                      <a href={viewUrl} target="_blank" rel="noreferrer" className="font-medium underline">
                        View it
                      </a>
                    </>
                  )}
                </Alert>
              )}
              {restoreOffer && (
                <Alert tone="info">
                  There is an unsaved copy from {new Date(restoreOffer.savedAt).toLocaleString()}.{' '}
                  <button
                    type="button"
                    className="font-medium underline"
                    onClick={() => {
                      setTitle(restoreOffer.title);
                      setExcerpt(restoreOffer.excerpt);
                      editor.commands.setContent(openable(SCHEMA, restoreOffer.content as JSONContent));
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
            </div>
            <label htmlFor="title" className="sr-only">
              Title
            </label>
            <textarea
              id="title"
              rows={1}
              value={title}
              onChange={(e) => set(setTitle)(e.target.value.replace(/\n/g, ' '))}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                editor.commands.focus('start');
              }}
              placeholder="Add title"
              className="mt-4 field-sizing-content w-full resize-none bg-transparent text-4xl leading-tight font-bold tracking-tight placeholder:text-zinc-300 focus:outline-none"
            />
            <div className="mt-4">
              {code === null ? (
                <Canvas editor={editor} keys={slashKeys} onInsert={insert} onLink={() => setDialog('link')} />
              ) : (
                <div className="space-y-2">
                  <p className="text-sm text-zinc-500">
                    Sections, fold-outs, columns, classes and ids are kept. Scripts and inline styles are
                    removed; administrators can wrap their own code in &lt;mp-html&gt;…&lt;/mp-html&gt;.
                  </p>
                  <Textarea
                    aria-label="HTML of this post"
                    spellCheck={false}
                    value={code}
                    onChange={(e) => {
                      setCode(e.target.value);
                      markDirty();
                    }}
                    className="min-h-[60vh] font-mono text-xs leading-relaxed"
                  />
                  <Button size="sm" variant="secondary" onClick={leaveCode}>
                    Back to blocks
                  </Button>
                </div>
              )}
            </div>
            <div className="mt-12 space-y-6 border-t border-zinc-200 pt-8">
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
          </div>
        </main>
        {right && (
          <aside
            aria-label="Settings"
            className="absolute inset-y-0 right-0 z-20 flex w-80 max-w-full flex-col border-l border-zinc-200 bg-white shadow-lg lg:static lg:shadow-none"
          >
            <PanelTabs
              label="Settings"
              tabs={[
                ['post', typeInfo.labelSingular],
                ['block', 'Block'],
              ]}
              value={right}
              onChange={setRight}
            />
            <div className="relative min-h-0 flex-1 overflow-y-auto">
              {right === 'block' ? (
                <Inspector
                  editor={editor}
                  onReplaceImage={(pos) => setPicker({ replace: pos })}
                  onAddToGallery={(pos) => setPicker({ gallery: pos })}
                />
              ) : (
                <div className="space-y-4 p-4">
                  <Card title="Publishing">
                    <div className="space-y-3">
                      {canPublish && (
                        <Field label="Schedule for" id="schedule" hint="(empty: publish now)">
                          <Input
                            id="schedule"
                            type="datetime-local"
                            value={scheduleAt}
                            onChange={(e) => set(setScheduleAt)(e.target.value)}
                          />
                        </Field>
                      )}
                      {canPublish && (
                        <label className="flex items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={status === 'private'}
                            disabled={saving}
                            onChange={(e) => void save(e.target.checked ? 'private' : 'draft')}
                          />
                          Private: only people of this site can see it
                        </label>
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
                    {isLive && path && !slugTouched && (
                      <a
                        href={viewUrl ?? undefined}
                        target="_blank"
                        rel="noreferrer"
                        className="mt-1 block truncate text-xs text-blue-700 hover:underline"
                      >
                        {path}
                      </a>
                    )}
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
                                      e.target.checked
                                        ? [...termIds, term.id]
                                        : termIds.filter((x) => x !== term.id),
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
                  <Translations
                    postId={postId}
                    type={typeInfo.name}
                    locale={locale}
                    onLocale={set(setLocale)}
                  />
                </div>
              )}
            </div>
          </aside>
        )}
      </div>
      <Footer editor={editor} />

      <MediaPicker
        open={picker !== null}
        multiple={
          picker === 'gallery' ||
          picker === 'content' ||
          (typeof picker === 'object' && picker !== null && 'gallery' in picker)
        }
        onClose={() => setPicker(null)}
        onPick={(_first, all) => pick(all)}
      />
      {dialog === 'link' && <LinkDialog editor={editor} onClose={() => setDialog(null)} />}
      {dialog === 'video' && <VideoDialog editor={editor} onClose={() => setDialog(null)} />}
      {dialog === 'keys' && <ShortcutsDialog onClose={() => setDialog(null)} />}
    </div>
  );
}

function UndoRedo({ editor }: { editor: ReturnType<typeof useEditor> & object }) {
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({ u: e.can().undo(), r: e.can().redo() }),
  });
  return (
    <>
      <IconButton label="Undo" disabled={!s.u} onClick={() => editor.chain().focus().undo().run()}>
        <Undo2 />
      </IconButton>
      <IconButton label="Redo" disabled={!s.r} onClick={() => editor.chain().focus().redo().run()}>
        <Redo2 />
      </IconButton>
    </>
  );
}

function Footer({ editor }: { editor: ReturnType<typeof useEditor> & object }) {
  const words = useEditorState({
    editor,
    selector: ({ editor: e }) => countWords(e.state.doc.textBetween(0, e.state.doc.content.size, ' ', ' ')),
  });
  return (
    <footer className="flex justify-end gap-4 border-t border-zinc-200 px-4 py-1 text-xs text-zinc-500">
      <span>{words} words</span>
      <span>{Math.max(1, Math.round(words / 220))} min read</span>
    </footer>
  );
}

const imagesOf = (d: DataTransfer | null | undefined) =>
  [...(d?.files ?? [])].filter((f) => f.type.startsWith('image/'));

/** Block keys; the rest of the shortcuts come with the blocks themselves. */
const SHORTCUTS = Extension.create({
  name: 'mpShortcuts',
  addKeyboardShortcuts() {
    const on = (fn: (pos: number) => void) => () => {
      const b = currentBlock(this.editor.state);
      if (b) fn(b.pos);
      return !!b;
    };
    return {
      'Alt-ArrowUp': on((pos) => moveBlock(this.editor, pos, -1)),
      'Alt-ArrowDown': on((pos) => moveBlock(this.editor, pos, 1)),
      'Mod-Shift-d': on((pos) => duplicateBlock(this.editor, pos)),
    };
  },
});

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
