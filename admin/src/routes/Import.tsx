/**
 * Tools › Import. A WordPress export (WXR) is read and planned in the browser, then sent in small,
 * bounded requests (terms, media, posts by depth, menus). Every step records what it created, so
 * running the same file again resumes instead of duplicating.
 */
import {
  htmlToText,
  type ImportProgress,
  type ImportReport,
  type MediaRef,
  planImport,
  runImport,
  type WxrData,
  type WxrItem,
} from '@masterpress/shared/import';
import { type ReactNode, useMemo, useRef, useState } from 'react';
import { Link } from 'wouter';
import {
  Alert,
  Badge,
  Button,
  Card,
  Empty,
  fmtBytes,
  fmtDate,
  PageHeader,
  Select,
  Spinner,
} from '../components/ui';
import { errorMessage, get, getRaw, post } from '../lib/api';
import { useLoad, useSession } from '../lib/session';
import type { MediaItem, PostType, Taxonomy } from '../lib/types';
import { uploadFile } from '../lib/upload';
import { parseWxrFile } from '../lib/wxr';

interface ImportRow {
  id: number;
  status: 'running' | 'done' | 'failed';
  stats: { base?: string; title?: string; file?: string; counts?: Record<string, number> };
  createdAt: number;
  finishedAt: number | null;
}
interface Member {
  id: number;
  email: string;
  displayName: string;
  role: string;
}

const PHASES: Record<ImportProgress['phase'], string> = {
  start: 'Starting',
  terms: 'Categories and tags',
  media: 'Media',
  posts: 'Posts and pages',
  menus: 'Menus',
  finish: 'Finishing',
  done: 'Done',
};

/** Plain-words explanations for what an import leaves out or changes. */
function describeSkip(key: string): string {
  const [kind, value] = key.split(':');
  if (kind === 'type') return `"${value}" items (this site has no "${value}" content type)`;
  if (kind === 'status') return value === 'trash' ? 'items in the trash' : `items with status "${value}"`;
  if (kind === 'taxonomy') return `terms of "${value}" (no such taxonomy here)`;
  if (key === 'password-protected') return 'password-protected items (not imported, to keep them private)';
  if (key === 'comments') return 'comments (masterPress has no comments)';
  return key;
}
function describeWarning(key: string): string {
  const [kind, value] = key.split(':');
  if (kind === 'shortcode') return `[${value}] shortcode left as text`;
  if (kind === 'block')
    return `dynamic block "${value}" (its output is produced by a WordPress plugin) dropped`;
  if (key === 'script') return 'scripts removed';
  if (key === 'form') return 'forms removed';
  if (key === 'iframe' || key === 'object') return 'embedded frames removed (except YouTube and Vimeo)';
  if (key === 'gallery-image-missing') return 'gallery images that were not in the export';
  if (key.endsWith('-file')) return `${key.replace('-file', '')} files kept as links`;
  if (key.startsWith('data')) return 'inline data: images removed';
  return key;
}

const nameFromUrl = (url: string, id: number) => {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || '') || `file-${id}`;
  } catch {
    return `file-${id}`;
  }
};

export default function Import() {
  const { me, site, can } = useSession();
  const history = useLoad(() => get<{ imports: ImportRow[] }>('/site/imports'), [site?.id]);
  const model = useLoad(
    () =>
      Promise.all([
        get<{ types: PostType[] }>('/site/types'),
        get<{ taxonomies: Taxonomy[] }>('/site/taxonomies'),
      ]),
    [site?.id],
  );
  const canMembers = can('users.manage');
  const members = useLoad(
    () => (canMembers ? get<{ members: Member[] }>('/site/members') : Promise.resolve({ members: [] })),
    [site?.id, canMembers],
  );

  const [file, setFile] = useState<File | null>(null);
  const [data, setData] = useState<WxrData | null>(null);
  const [parsing, setParsing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [withMedia, setWithMedia] = useState(can('media.upload'));
  const [includeDrafts, setIncludeDrafts] = useState(true);
  const [authors, setAuthors] = useState<Record<string, number>>({});
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [report, setReport] = useState<ImportReport | null>(null);
  const [running, setRunning] = useState(false);
  const abort = useRef<AbortController | null>(null);

  const plan = useMemo(() => {
    if (!data || !model.data) return null;
    const [types, taxes] = model.data;
    return planImport(data, {
      postTypes: types.types.map((t) => t.name),
      taxonomies: taxes.taxonomies.map((t) => t.name),
      includeDrafts,
    });
  }, [data, model.data, includeDrafts]);

  const people: Member[] = useMemo(() => {
    const list = members.data?.members ?? [];
    if (me && !list.some((m) => m.id === me.user.id))
      return [{ id: me.user.id, email: me.user.email, displayName: me.user.displayName, role: '' }, ...list];
    return list;
  }, [members.data, me]);

  const pick = async (f: File | null) => {
    setFile(f);
    setData(null);
    setReport(null);
    setProgress(null);
    setError(null);
    if (!f) return;
    setParsing(true);
    try {
      setData(await parseWxrFile(f));
      setAuthors({});
    } catch (e) {
      setError(`This file could not be read as a WordPress export: ${errorMessage(e)}`);
    } finally {
      setParsing(false);
    }
  };

  const upload = async (a: WxrItem, signal: AbortSignal): Promise<MediaRef | null> => {
    if (!a.attachmentUrl) return null;
    const res = await getRaw(`/site/imports/fetch?url=${encodeURIComponent(a.attachmentUrl)}`, signal);
    const blob = await res.blob();
    const f = new File([blob], nameFromUrl(a.attachmentUrl, a.wpId), { type: blob.type });
    const m: MediaItem = await uploadFile(f, undefined, {
      alt: a.meta._wp_attachment_image_alt?.slice(0, 500) || undefined,
      title: a.title.slice(0, 300) || undefined,
      caption: htmlToText(a.excerpt).slice(0, 2000) || undefined,
    });
    return { id: m.id, url: m.url, width: m.width, height: m.height, alt: m.alt, variants: m.variants };
  };

  const start = async () => {
    if (!data || !plan || !me) return;
    const ctl = new AbortController();
    abort.current = ctl;
    setRunning(true);
    setError(null);
    setReport(null);
    try {
      const result = await runImport({
        client: { post: (path, body) => post(path, body) },
        data,
        plan,
        file: file?.name.slice(0, 200),
        authorFor: (login) => authors[login] ?? me.user.id,
        uploadAttachment: withMedia ? (a) => upload(a, ctl.signal) : undefined,
        onProgress: setProgress,
        signal: ctl.signal,
      });
      setReport(result);
    } catch (e) {
      setError(
        ctl.signal.aborted
          ? 'Import stopped. Everything imported so far is kept; import the same file again to continue.'
          : `${errorMessage(e)}. Everything imported so far is kept; import the same file again to continue.`,
      );
    } finally {
      abort.current = null;
      setRunning(false);
      history.reload();
    }
  };

  const typeCounts = useMemo(() => {
    const m: Record<string, number> = {};
    for (const p of plan?.posts ?? []) m[p.type] = (m[p.type] ?? 0) + 1;
    return m;
  }, [plan]);

  return (
    <>
      <PageHeader title="Import from WordPress" />
      <p className="mb-4 max-w-2xl text-sm text-zinc-600">
        In WordPress, go to <strong>Tools › Export</strong>, choose <em>All content</em> and download the
        file. Then choose it here. Posts, pages, categories, tags, menus, images and SEO titles and
        descriptions (Yoast, Rank Math, All in One SEO) are imported; old links redirect to the new addresses.
      </p>
      {error && <Alert>{error}</Alert>}

      <Card title="1. Choose the export file">
        <input
          type="file"
          accept=".xml,application/xml,text/xml"
          aria-label="WordPress export file"
          disabled={running}
          onChange={(e) => void pick(e.target.files?.[0] ?? null)}
          className="text-sm"
        />
        {parsing && (
          <div className="mt-3 flex items-center gap-2 text-sm text-zinc-600">
            <Spinner /> Reading {file?.name} ({fmtBytes(file?.size ?? 0)})…
          </div>
        )}
      </Card>

      {data && plan && (
        <div className="mt-4 space-y-4" data-testid="import-summary">
          <Card title="2. Review">
            <p className="mb-2 text-sm">
              <strong>{data.title || 'Untitled site'}</strong>{' '}
              <span className="text-zinc-500">{data.baseUrl}</span>
            </p>
            <ul className="mb-3 grid grid-cols-2 gap-x-6 gap-y-1 text-sm sm:grid-cols-3">
              {Object.entries(typeCounts).map(([t, n]) => (
                <Stat key={t} label={t === 'post' ? 'Posts' : t === 'page' ? 'Pages' : t}>
                  {n}
                </Stat>
              ))}
              <Stat label="Categories and tags">{plan.terms.length}</Stat>
              <Stat label="Media files">{plan.attachments.length}</Stat>
              <Stat label="Menus">{plan.menus.length}</Stat>
            </ul>
            {Object.keys(plan.skipped).length > 0 && (
              <details className="text-sm text-zinc-600">
                <summary className="cursor-pointer">Not imported</summary>
                <ul className="mt-1 list-disc pl-5">
                  {Object.entries(plan.skipped).map(([k, n]) => (
                    <li key={k}>
                      {n.toLocaleString()} {describeSkip(k)}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </Card>

          <Card title="3. Options">
            <div className="space-y-2 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={withMedia}
                  disabled={running || !can('media.upload')}
                  onChange={(e) => setWithMedia(e.target.checked)}
                />
                Download and optimize media files from {data.baseUrl || 'the old site'} (the old site must
                still be online)
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeDrafts}
                  disabled={running}
                  onChange={(e) => setIncludeDrafts(e.target.checked)}
                />
                Include drafts, pending and private items (imported as drafts or private)
              </label>
            </div>
            {data.authors.length > 0 && (
              <div className="mt-4">
                <h3 className="mb-2 text-sm font-medium">Authors</h3>
                <table className="text-sm">
                  <tbody>
                    {data.authors.map((a) => (
                      <tr key={a.login}>
                        <td className="py-1 pr-4">
                          <label htmlFor={`author-${a.login}`}>{a.displayName || a.login}</label>
                        </td>
                        <td className="py-1">
                          <Select
                            id={`author-${a.login}`}
                            value={authors[a.login] ?? me?.user.id ?? ''}
                            disabled={running}
                            onChange={(e) => setAuthors({ ...authors, [a.login]: Number(e.target.value) })}
                          >
                            {people.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.displayName || m.email}
                              </option>
                            ))}
                          </Select>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {!canMembers && (
                  <p className="mt-1 text-xs text-zinc-500">
                    Only someone who manages members can assign posts to other people; they are all yours
                    here.
                  </p>
                )}
              </div>
            )}
          </Card>

          <div className="flex items-center gap-3">
            <Button onClick={() => void start()} disabled={running || !model.data}>
              {running ? <Spinner /> : null}Import
            </Button>
            {running && (
              <Button variant="secondary" onClick={() => abort.current?.abort()}>
                Stop
              </Button>
            )}
          </div>

          {progress && running && (
            <div data-testid="import-progress">
              <div className="mb-1 text-sm text-zinc-700">
                {PHASES[progress.phase]}
                {progress.total > 0 &&
                  ` — ${progress.done.toLocaleString()} of ${progress.total.toLocaleString()}`}
                {progress.message && (
                  <span className="ml-2 text-zinc-500">{progress.message.slice(0, 80)}</span>
                )}
              </div>
              <div
                className="h-2 overflow-hidden rounded bg-zinc-200"
                role="progressbar"
                aria-label={PHASES[progress.phase]}
                aria-valuemin={0}
                aria-valuemax={progress.total || 1}
                aria-valuenow={progress.done}
              >
                <div
                  className="h-full bg-blue-600 transition-all"
                  style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%` }}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {report && <Report report={report} />}

      <h2 className="mb-2 mt-8 text-base font-semibold">Previous imports</h2>
      {history.loading && !history.data ? (
        <Spinner />
      ) : !history.data?.imports.length ? (
        <Empty>No imports yet.</Empty>
      ) : (
        <table className="w-full text-left text-sm">
          <thead className="border-b border-zinc-200 text-xs uppercase text-zinc-500">
            <tr>
              <th className="py-2 pr-3 font-medium">Started</th>
              <th className="py-2 pr-3 font-medium">Source</th>
              <th className="py-2 pr-3 font-medium">Status</th>
              <th className="py-2 font-medium">Created</th>
            </tr>
          </thead>
          <tbody>
            {history.data.imports.map((r) => (
              <tr key={r.id} className="border-b border-zinc-100" data-testid="import-row">
                <td className="py-2 pr-3">{fmtDate(r.createdAt)}</td>
                <td className="py-2 pr-3">
                  {r.stats.title || r.stats.base}
                  {r.stats.file && <span className="ml-2 text-zinc-500">{r.stats.file}</span>}
                </td>
                <td className="py-2 pr-3">
                  <Badge
                    tone={r.status === 'done' ? 'published' : r.status === 'failed' ? 'trash' : 'scheduled'}
                  >
                    {r.status === 'running' ? 'unfinished' : r.status}
                  </Badge>
                </td>
                <td className="py-2 tabular-nums">
                  {Object.entries(r.stats.counts ?? {})
                    .filter(([, n]) => n)
                    .map(([k, n]) => `${n.toLocaleString()} ${k}`)
                    .join(', ') || '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

const Stat = ({ label, children }: { label: string; children: ReactNode }) => (
  <li className="flex justify-between gap-2 border-b border-zinc-100 py-1">
    <span className="text-zinc-600">{label}</span>
    <span className="tabular-nums font-medium">{children}</span>
  </li>
);

function Report({ report }: { report: ImportReport }) {
  const warnings = Object.entries(report.warnings);
  return (
    <div className="mt-6" data-testid="import-report">
      <Card title="Import finished">
        <ul className="mb-3 grid grid-cols-2 gap-x-6 gap-y-1 text-sm sm:grid-cols-3">
          <Stat label="Posts and pages">{report.posts.created.toLocaleString()}</Stat>
          <Stat label="Already imported">{report.posts.existing.toLocaleString()}</Stat>
          <Stat label="Categories and tags">{report.terms.created.toLocaleString()}</Stat>
          <Stat label="Media files">{(report.media.imported + report.media.existing).toLocaleString()}</Stat>
          <Stat label="Menus">{(report.menus.created + report.menus.existing).toLocaleString()}</Stat>
        </ul>
        <div className="space-y-2 text-sm">
          {report.posts.tooLong.length > 0 && (
            <Problem
              title={`${report.posts.tooLong.length} items were too long to publish and were saved as drafts`}
            >
              {report.posts.tooLong}
            </Problem>
          )}
          {report.posts.errors.length > 0 && (
            <Problem title={`${report.posts.errors.length} items could not be imported`}>
              {report.posts.errors.map((e) => `${e.title}: ${e.error}`)}
            </Problem>
          )}
          {report.media.failed.length > 0 && (
            <Problem title={`${report.media.failed.length} media files could not be downloaded`}>
              {report.media.failed}
            </Problem>
          )}
          {report.terms.errors.length > 0 && (
            <Problem title={`${report.terms.errors.length} terms could not be created`}>
              {report.terms.errors}
            </Problem>
          )}
          {report.menus.dropped > 0 && (
            <p>
              {report.menus.dropped} menu items pointed to content that was not imported and were left out.
            </p>
          )}
          {warnings.length > 0 && (
            <details>
              <summary className="cursor-pointer">Content changes made while converting</summary>
              <ul className="mt-1 list-disc pl-5 text-zinc-600">
                {warnings.map(([k, n]) => (
                  <li key={k}>
                    {n.toLocaleString()} × {describeWarning(k)}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
        <p className="mt-4 text-sm">
          Next: review{' '}
          <Link href="/posts/post" className="text-blue-700 underline">
            posts
          </Link>
          , check{' '}
          <Link href="/redirects" className="text-blue-700 underline">
            redirects
          </Link>{' '}
          from the old addresses, and point your domain here when you are ready.
        </p>
      </Card>
    </div>
  );
}

function Problem({ title, children }: { title: string; children: string[] }) {
  return (
    <details className="rounded border border-amber-300 bg-amber-50 p-2">
      <summary className="cursor-pointer text-amber-900">{title}</summary>
      <ul className="mt-1 max-h-60 list-disc overflow-auto pl-5 text-zinc-700">
        {children.slice(0, 200).map((t, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static list, titles can repeat
          <li key={i}>{t}</li>
        ))}
      </ul>
    </details>
  );
}
