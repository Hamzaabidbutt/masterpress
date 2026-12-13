import { useState } from 'react';
import { Link } from 'wouter';
import { PostPreview } from '../components/PostPreview';
import { Alert, Badge, Button, cx, Empty, fmtDate, Input, PageHeader, Spinner } from '../components/ui';
import { del, errorMessage, get, post } from '../lib/api';
import { useLoad, useSession } from '../lib/session';
import type { PostListItem, PostStatus, PostType } from '../lib/types';

const TABS: Array<{ key: PostStatus | ''; label: string }> = [
  { key: '', label: 'All' },
  { key: 'published', label: 'Published' },
  { key: 'scheduled', label: 'Scheduled' },
  { key: 'draft', label: 'Drafts' },
  { key: 'pending', label: 'Pending' },
  { key: 'trash', label: 'Trash' },
];

export default function Posts({ type }: { type: string }) {
  const { site } = useSession();
  const [status, setStatus] = useState<PostStatus | ''>('');
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [pages, setPages] = useState<PostListItem[][]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [previewId, setPreviewId] = useState<number | null>(null);
  const typeInfo = useLoad(() => get<{ types: PostType[] }>('/site/types'), [site?.id]);
  const counts = useLoad(
    () => get<{ counts: Record<string, number> }>(`/site/posts/counts?type=${type}`),
    [type, pages.length],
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
  const more = async () => {
    const r = await get<{ posts: PostListItem[]; nextCursor: string | null }>(`/site/posts?${qs(cursor)}`);
    setPages((p) => [...p, r.posts]);
    setCursor(r.nextCursor);
  };
  const act = async (fn: () => Promise<unknown>) => {
    setError('');
    try {
      await fn();
      list.reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const label = typeInfo.data?.types.find((t) => t.name === type);
  const rows = pages.flat();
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
        <div className="flex flex-wrap gap-1" role="tablist">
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
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setSearch(q.trim());
          }}
          className="flex gap-2"
        >
          <Input
            type="search"
            placeholder="Search titles"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Search titles"
            className="w-56"
          />
        </form>
      </div>
      {error && (
        <div className="mb-3">
          <Alert>{error}</Alert>
        </div>
      )}
      <div className="overflow-hidden rounded-lg border border-zinc-200 bg-white">
        {list.loading && !rows.length ? (
          <div className="p-6">
            <Spinner />
          </div>
        ) : !rows.length ? (
          <Empty>Nothing here yet.</Empty>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-zinc-50 text-left text-zinc-500">
              <tr>
                <th className="px-4 py-2 font-medium">Title</th>
                <th className="px-4 py-2 font-medium">Status</th>
                <th className="px-4 py-2 font-medium">Date</th>
                <th className="px-4 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100">
              {rows.map((p) => (
                <tr key={p.id}>
                  <td className="px-4 py-2">
                    {p.status === 'trash' ? (
                      <span className="font-medium">{p.title || '(no title)'}</span>
                    ) : (
                      <Link href={`/edit/${p.id}`} className="font-medium hover:underline">
                        {p.title || '(no title)'}
                      </Link>
                    )}
                    {p.path && <div className="text-xs text-zinc-500">{p.path}</div>}
                  </td>
                  <td className="px-4 py-2">
                    <Badge tone={p.status}>{p.status}</Badge>
                  </td>
                  <td className="px-4 py-2 text-zinc-500">
                    {fmtDate(p.status === 'scheduled' ? p.scheduledFor : (p.publishedAt ?? p.updatedAt))}
                  </td>
                  <td className="px-4 py-2 text-right">
                    {p.status === 'trash' ? (
                      <span className="flex justify-end gap-1">
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => act(() => post(`/site/posts/${p.id}/restore`))}
                        >
                          Restore
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          onClick={() =>
                            confirm('Delete permanently?') && act(() => del(`/site/posts/${p.id}`))
                          }
                        >
                          Delete
                        </Button>
                      </span>
                    ) : (
                      <span className="flex justify-end gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Preview ${p.title || 'untitled'}`}
                          onClick={() => setPreviewId(p.id)}
                        >
                          Preview
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => act(() => post(`/site/posts/${p.id}/trash`))}
                        >
                          Trash
                        </Button>
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {previewId && <PostPreview postId={previewId} onClose={() => setPreviewId(null)} />}
      {cursor && (
        <div className="mt-3 text-center">
          <Button variant="secondary" onClick={() => void more()}>
            Load more
          </Button>
        </div>
      )}
    </>
  );
}
