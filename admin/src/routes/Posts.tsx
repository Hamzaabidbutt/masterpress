/** The list of posts (or pages, or any type), with search, filters and actions on many at once. */
import { Copy, ExternalLink, Eye, Trash2 } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { Link, useLocation } from 'wouter';
import { attempt, toast } from '../components/toast';
import {
  Alert,
  Badge,
  Button,
  cx,
  Dialog,
  Empty,
  fmtDate,
  Input,
  PageHeader,
  Select,
  Spinner,
} from '../components/ui';
import { del, errorMessage, get, post } from '../lib/api';
import { openPreview } from '../lib/preview';
import { useLoad, useSession } from '../lib/session';
import type { PostListItem, PostStatus, PostType, Taxonomy, Term } from '../lib/types';

const TABS: Array<{ key: PostStatus | ''; label: string }> = [
  { key: '', label: 'All' },
  { key: 'published', label: 'Published' },
  { key: 'scheduled', label: 'Scheduled' },
  { key: 'draft', label: 'Drafts' },
  { key: 'pending', label: 'Pending' },
  { key: 'trash', label: 'Trash' },
];

type BulkInput = { action: string } & Record<string, unknown>;
interface BulkResult {
  done: number[] | number;
  failed: Array<{ id: number; title: string; error: string }>;
  remaining: number[];
}
const MAX_IDS = 50;
const DONE: Record<string, string> = {
  publish: 'Published',
  draft: 'Switched to draft',
  trash: 'Moved to the trash',
  restore: 'Restored',
  delete: 'Deleted for good',
  terms: 'Categories and tags changed',
  comments: 'Comments changed',
};

/** Runs one action over any number of posts, in the portions the server takes. */
async function bulk(ids: number[], input: BulkInput) {
  const failed: BulkResult['failed'] = [];
  let left = ids;
  while (left.length) {
    const now = left.slice(0, MAX_IDS);
    const r = await post<BulkResult>('/site/posts/bulk', { ids: now, ...input });
    failed.push(...r.failed);
    // The server must make progress; if it can't, stop instead of asking forever.
    if (r.remaining.length >= now.length) throw new Error('The server could not finish. Try again.');
    left = [...r.remaining, ...left.slice(MAX_IDS)];
  }
  return failed;
}

export default function Posts({ type }: { type: string }) {
  const { site, can } = useSession();
  const [, navigate] = useLocation();
  const [status, setStatus] = useState<PostStatus | ''>('');
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [pages, setPages] = useState<PostListItem[][]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [sel, setSel] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [terms, setTerms] = useState(false);
  const [failed, setFailed] = useState<BulkResult['failed']>([]);
  const typeInfo = useLoad(() => get<{ types: PostType[] }>('/site/types'), [site?.id]);
  // Counts change with every action, so they are asked for together with the list.
  const counts = useLoad(
    () => get<{ counts: Record<string, number> }>(`/site/posts/counts?type=${type}`),
    [type],
  );
  const qs = (c?: string | null) =>
    new URLSearchParams({
      type,
      limit: '20',
      ...(status ? { status } : {}),
      ...(search ? { q: search } : {}),
      ...(c ? { cursor: c } : {}),
    });
  const list = useLoad(async () => {
    const r = await get<{ posts: PostListItem[]; nextCursor: string | null }>(`/site/posts?${qs()}`);
    setPages([r.posts]);
    setCursor(r.nextCursor);
    return r;
  }, [type, status, search]);
  useEffect(() => {
    const t = setTimeout(() => setSearch(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: what was chosen belongs to the list it was chosen in
  useEffect(() => setSel([]), [status, search]);
  const more = async () => {
    const r = await get<{ posts: PostListItem[]; nextCursor: string | null }>(`/site/posts?${qs(cursor)}`);
    setPages((p) => [...p, r.posts]);
    setCursor(r.nextCursor);
  };
  const refresh = () => {
    list.reload();
    counts.reload();
  };
  const run = async (ids: number[], input: BulkInput) => {
    if (input.action === 'delete' && !confirm('Delete for good? This cannot be undone.')) return;
    setBusy(true);
    setFailed([]);
    await attempt(async () => {
      const bad = await bulk(ids, input);
      setFailed(bad);
      const ok = ids.length - bad.length;
      if (ok) toast(`${DONE[input.action] ?? 'Done'}${ids.length > 1 ? `: ${ok}` : ''}`);
    });
    setSel([]);
    setBusy(false);
    refresh();
  };
  const duplicate = (id: number) =>
    attempt(async () => {
      const r = await post<{ post: { id: number } }>(`/site/posts/${id}/duplicate`);
      toast('Copied as a draft');
      navigate(`/edit/${r.post.id}`);
    });

  const label = typeInfo.data?.types.find((t) => t.name === type);
  const rows = pages.flat();
  const all = rows.length > 0 && rows.every((r) => sel.includes(r.id));
  const inTrash = status === 'trash';
  const bulkButton = (l: string, input: BulkInput, variant: 'secondary' | 'danger' = 'secondary') => (
    <Button size="sm" variant={variant} disabled={busy} onClick={() => void run(sel, input)}>
      {l}
    </Button>
  );
  return (
    <>
      <PageHeader
        title={label?.labelPlural ?? type}
        actions={
          <Link
            href={`/new/${type}`}
            className="inline-flex h-9 items-center rounded-md bg-zinc-900 px-3.5 text-sm font-medium text-white hover:bg-zinc-800"
          >
            Add {label?.labelSingular?.toLowerCase() ?? 'new'}
          </Link>
        }
      />
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1" role="tablist" aria-label="Status">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={status === t.key}
              onClick={() => setStatus(t.key)}
              className={cx(
                'rounded-md px-2.5 py-1 text-sm',
                status === t.key ? 'bg-zinc-900 text-white' : 'text-zinc-600 hover:bg-zinc-200',
              )}
            >
              {t.label}
              {t.key && counts.data?.counts[t.key] ? (
                <span className="ml-1 opacity-70">{counts.data.counts[t.key]}</span>
              ) : null}
            </button>
          ))}
        </div>
        <Input
          type="search"
          placeholder="Search titles"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          aria-label="Search titles"
          className="w-56"
        />
      </div>
      {failed.length > 0 && (
        <div className="mb-3">
          <Alert>
            <ul className="space-y-1">
              {failed.map((f) => (
                <li key={f.id}>
                  <strong className="font-medium">{f.title || '(no title)'}</strong>: {f.error}
                </li>
              ))}
            </ul>
          </Alert>
        </div>
      )}
      {sel.length > 0 && (
        <section
          aria-label="Actions for the chosen ones"
          className="sticky top-2 z-10 mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm"
        >
          <span className="mr-1 font-medium">{sel.length} chosen</span>
          {inTrash ? (
            <>
              {bulkButton('Restore', { action: 'restore' })}
              {bulkButton('Delete for good', { action: 'delete' }, 'danger')}
            </>
          ) : (
            <>
              {can('posts.publish') && bulkButton('Publish', { action: 'publish' })}
              {bulkButton('Switch to draft', { action: 'draft' })}
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => setTerms(true)}>
                Categories &amp; tags
              </Button>
              {type === 'post' && can('comments.moderate') && (
                <>
                  {bulkButton('Allow comments', { action: 'comments', status: 'open' })}
                  {bulkButton('Close comments', { action: 'comments', status: 'closed' })}
                </>
              )}
              {bulkButton('Trash', { action: 'trash' })}
            </>
          )}
          {busy && <Spinner />}
          <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setSel([])}>
            Clear
          </Button>
        </section>
      )}
      <div className="overflow-x-auto rounded-lg border border-zinc-200 bg-white">
        {list.error ? (
          <Alert>{errorMessage(list.error)}</Alert>
        ) : list.loading && !rows.length ? (
          <div className="p-6">
            <Spinner />
          </div>
        ) : !rows.length ? (
          <Empty>
            {search
              ? 'Nothing with that title.'
              : status
                ? 'Nothing here.'
                : `No ${label?.labelPlural.toLowerCase() ?? 'posts'} yet.`}
          </Empty>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-zinc-50 text-left text-zinc-500">
              <tr>
                <th className="w-8 py-2 pl-4">
                  <input
                    type="checkbox"
                    aria-label="Choose all"
                    checked={all}
                    onChange={() => setSel(all ? [] : rows.map((r) => r.id))}
                  />
                </th>
                <th className="px-4 py-2 font-medium">Title</th>
                <th className="px-4 py-2 font-medium">Status</th>
                <th className="px-4 py-2 font-medium max-md:hidden">Date</th>
                <th className="px-4 py-2">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100">
              {rows.map((p) => {
                const title = p.title || '(no title)';
                return (
                  <tr key={p.id} className={sel.includes(p.id) ? 'bg-blue-50/50' : 'hover:bg-zinc-50'}>
                    <td className="py-2 pl-4">
                      <input
                        type="checkbox"
                        aria-label={`Choose ${title}`}
                        checked={sel.includes(p.id)}
                        onChange={(e) =>
                          setSel(e.target.checked ? [...sel, p.id] : sel.filter((x) => x !== p.id))
                        }
                      />
                    </td>
                    <td className="px-4 py-2">
                      {p.status === 'trash' ? (
                        <span className="font-medium">{title}</span>
                      ) : (
                        <Link href={`/edit/${p.id}`} className="font-medium hover:underline">
                          {title}
                        </Link>
                      )}
                      {p.path && <div className="text-xs break-all text-zinc-500">{p.path}</div>}
                    </td>
                    <td className="px-4 py-2">
                      <Badge tone={p.status}>{p.status}</Badge>
                    </td>
                    <td className="px-4 py-2 whitespace-nowrap text-zinc-500 max-md:hidden">
                      {fmtDate(p.status === 'scheduled' ? p.scheduledFor : (p.publishedAt ?? p.updatedAt))}
                    </td>
                    <td className="px-4 py-2 text-right">
                      <span className="flex justify-end gap-0.5">
                        {p.status === 'trash' ? (
                          <>
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => void run([p.id], { action: 'restore' })}
                            >
                              Restore
                            </Button>
                            <Button
                              size="sm"
                              variant="danger"
                              onClick={() =>
                                confirm('Delete for good? This cannot be undone.') &&
                                void attempt(() => del(`/site/posts/${p.id}`), DONE.delete).then(refresh)
                              }
                            >
                              Delete
                            </Button>
                          </>
                        ) : (
                          <>
                            <RowAction label={`Preview ${title}`} onClick={() => openPreview(site!.id, p.id)}>
                              <Eye className="size-4" />
                            </RowAction>
                            {p.status === 'published' && p.path && site?.origin && (
                              <a
                                href={site.origin + p.path}
                                target="_blank"
                                rel="noreferrer"
                                aria-label={`View ${title} on the site`}
                                title="View on the site"
                                className="inline-flex size-8 items-center justify-center rounded-md text-zinc-600 hover:bg-zinc-200 hover:text-zinc-900"
                              >
                                <ExternalLink className="size-4" />
                              </a>
                            )}
                            <RowAction label={`Duplicate ${title}`} onClick={() => void duplicate(p.id)}>
                              <Copy className="size-4" />
                            </RowAction>
                            <RowAction
                              label={`Trash ${title}`}
                              onClick={() => void run([p.id], { action: 'trash' })}
                            >
                              <Trash2 className="size-4" />
                            </RowAction>
                          </>
                        )}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      {cursor && (
        <div className="mt-3 text-center">
          <Button variant="secondary" onClick={() => void more()}>
            Load more
          </Button>
        </div>
      )}
      {terms && (
        <TermsDialog
          type={type}
          count={sel.length}
          onClose={() => setTerms(false)}
          onApply={(add, remove) => {
            setTerms(false);
            void run(sel, { action: 'terms', add, remove });
          }}
        />
      )}
    </>
  );
}

function RowAction({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label.split(' ')[0]}
      onClick={onClick}
      className="inline-flex size-8 items-center justify-center rounded-md text-zinc-600 hover:bg-zinc-200 hover:text-zinc-900"
    >
      {children}
    </button>
  );
}

/** Adds or takes away categories and tags on every chosen post. */
function TermsDialog({
  type,
  count,
  onClose,
  onApply,
}: {
  type: string;
  count: number;
  onClose: () => void;
  onApply: (add: number[], remove: number[]) => void;
}) {
  const data = useLoad(async () => {
    const { taxonomies } = await get<{ taxonomies: Taxonomy[] }>('/site/taxonomies');
    const mine = taxonomies.filter((t) => t.objectTypes.includes(type));
    return Promise.all(
      mine.map(async (t) => ({
        ...t,
        terms: (await get<{ terms: Term[] }>(`/site/terms?taxonomy=${t.name}`)).terms,
      })),
    );
  }, [type]);
  const [pick, setPick] = useState<Record<number, 'add' | 'remove'>>({});
  const of = (k: 'add' | 'remove') =>
    Object.entries(pick)
      .filter(([, v]) => v === k)
      .map(([id]) => Number(id));
  return (
    <Dialog open size="sm" title={`Categories and tags of ${count}`} onClose={onClose}>
      {data.error ? (
        <Alert>{errorMessage(data.error)}</Alert>
      ) : !data.data ? (
        <Spinner />
      ) : !data.data.some((t) => t.terms.length) ? (
        <Empty>No categories or tags yet.</Empty>
      ) : (
        <div className="space-y-4">
          {data.data.map((t) => (
            <fieldset key={t.name} className="space-y-1">
              <legend className="text-sm font-medium">{t.labelPlural}</legend>
              <div className="max-h-52 space-y-1 overflow-y-auto">
                {t.terms.map((x) => (
                  <div key={x.id} className="flex items-center justify-between gap-2 text-sm">
                    <label htmlFor={`bulk-${x.id}`}>{x.name}</label>
                    <Select
                      id={`bulk-${x.id}`}
                      className="h-8 w-32"
                      value={pick[x.id] ?? ''}
                      onChange={(e) => {
                        const { [x.id]: _, ...rest } = pick;
                        const v = e.target.value as 'add' | 'remove' | '';
                        setPick(v ? { ...rest, [x.id]: v } : rest);
                      }}
                    >
                      <option value="">Leave</option>
                      <option value="add">Add</option>
                      <option value="remove">Take away</option>
                    </Select>
                  </div>
                ))}
              </div>
            </fieldset>
          ))}
          <Button disabled={!Object.keys(pick).length} onClick={() => onApply(of('add'), of('remove'))}>
            Apply to {count}
          </Button>
        </div>
      )}
    </Dialog>
  );
}
