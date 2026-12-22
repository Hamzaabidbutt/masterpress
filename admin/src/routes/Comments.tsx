/** Comments of the site: approve, answer, edit, or put away. */
import { useState } from 'react';
import { Link } from 'wouter';
import { attempt } from '../components/toast';
import { Alert, Button, cx, Empty, fmtDate, PageHeader, Spinner, Textarea } from '../components/ui';
import { errorMessage, get, post, put } from '../lib/api';
import { useLoad, useSession } from '../lib/session';

interface Row {
  id: number;
  postId: number;
  parentId: number | null;
  author: string;
  url: string | null;
  body: string;
  status: 'pending' | 'approved' | 'spam' | 'trash';
  createdAt: number;
  postTitle: string | null;
  postPath: string | null;
}
interface Page {
  comments: Row[];
  more: boolean;
  counts: Record<Row['status'], number>;
}
type Action = 'approve' | 'pending' | 'spam' | 'trash' | 'delete';

const TABS = [
  ['pending', 'Waiting'],
  ['approved', 'Approved'],
  ['spam', 'Spam'],
  ['trash', 'Trash'],
] as const;
const DONE: Record<Action, string> = {
  approve: 'Approved',
  pending: 'Hidden from the page again',
  spam: 'Marked as spam',
  trash: 'Moved to the trash',
  delete: 'Deleted for good',
};
const ACTIONS: Record<Row['status'], Array<[Action, string]>> = {
  pending: [
    ['approve', 'Approve'],
    ['spam', 'Spam'],
    ['trash', 'Trash'],
  ],
  approved: [
    ['pending', 'Hide'],
    ['spam', 'Spam'],
    ['trash', 'Trash'],
  ],
  spam: [
    ['approve', 'Not spam'],
    ['delete', 'Delete for good'],
  ],
  trash: [
    ['pending', 'Restore'],
    ['delete', 'Delete for good'],
  ],
};

export default function Comments() {
  const { site, can } = useSession();
  const [status, setStatus] = useState<Row['status']>('pending');
  const [page, setPage] = useState(1);
  const [sel, setSel] = useState<number[]>([]);
  const [writing, setWriting] = useState<{ id: number; mode: 'reply' | 'edit'; text: string } | null>(null);
  const list = useLoad(
    () => get<Page>(`/site/comments?status=${status}&page=${page}`),
    [site?.id, status, page],
  );
  const settings = useLoad(
    () => get<{ discussion: { enabled: boolean } }>('/site/settings/discussion'),
    [site?.id],
  );
  const rows = list.data?.comments ?? [];
  const act = async (ids: number[], action: Action) => {
    if (action === 'delete' && !confirm('Delete for good? This cannot be undone.')) return;
    if (await attempt(() => post('/site/comments/bulk', { ids, action }), DONE[action])) {
      setSel([]);
      list.reload();
    }
  };
  const send = async () => {
    if (!writing) return;
    const { id, mode, text } = writing;
    const ok = await attempt(
      () =>
        mode === 'reply'
          ? post(`/site/comments/${id}/reply`, { body: text })
          : put(`/site/comments/${id}`, { body: text }),
      mode === 'reply' ? 'Reply published' : 'Comment changed',
    );
    if (ok) {
      setWriting(null);
      list.reload();
    }
  };
  return (
    <>
      <PageHeader title="Comments" />
      {settings.data && !settings.data.discussion.enabled && (
        <div className="mb-4">
          <Alert tone="info">
            Comments are switched off on this site.{' '}
            {can('settings.manage') && (
              <Link href="/settings/discussion" className="font-medium underline">
                Switch them on
              </Link>
            )}
          </Alert>
        </div>
      )}
      <div className="mb-3 flex flex-wrap items-center gap-1" role="tablist" aria-label="Comment status">
        {TABS.map(([k, l]) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={status === k}
            onClick={() => {
              setStatus(k);
              setPage(1);
              setSel([]);
            }}
            className={cx(
              'rounded-md px-2.5 py-1 text-sm',
              status === k ? 'bg-zinc-900 text-white' : 'text-zinc-600 hover:bg-zinc-200',
            )}
          >
            {l}
            {!!list.data?.counts[k] && <span className="ml-1 opacity-70">{list.data.counts[k]}</span>}
          </button>
        ))}
        {sel.length > 0 && (
          <span className="ml-auto flex items-center gap-1 text-sm">
            {sel.length} chosen
            {ACTIONS[status].map(([a, l]) => (
              <Button key={a} size="sm" variant="secondary" onClick={() => void act(sel, a)}>
                {l}
              </Button>
            ))}
          </span>
        )}
      </div>
      <div className="rounded-lg border border-zinc-200 bg-white">
        {list.error ? (
          <Alert>{errorMessage(list.error)}</Alert>
        ) : list.loading && !rows.length ? (
          <div className="p-6">
            <Spinner />
          </div>
        ) : !rows.length ? (
          <Empty>{status === 'pending' ? 'Nothing is waiting for you.' : 'No comments here.'}</Empty>
        ) : (
          <ul className="divide-y divide-zinc-100">
            {rows.map((r) => (
              <li key={r.id} className="flex gap-3 p-4">
                <input
                  type="checkbox"
                  aria-label={`Choose the comment by ${r.author}`}
                  className="mt-1 self-start"
                  checked={sel.includes(r.id)}
                  onChange={(e) => setSel(e.target.checked ? [...sel, r.id] : sel.filter((x) => x !== r.id))}
                />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="text-sm text-zinc-500">
                    <strong className="font-medium text-zinc-900">{r.author}</strong> on{' '}
                    <Link href={`/edit/${r.postId}`} className="text-blue-700 hover:underline">
                      {r.postTitle || 'a post'}
                    </Link>{' '}
                    · {fmtDate(r.createdAt)}
                    {r.parentId && ' · a reply'}
                  </div>
                  <p className="text-sm break-words whitespace-pre-wrap">{r.body}</p>
                  {r.url && <p className="truncate text-xs text-zinc-500">{r.url}</p>}
                  {writing?.id === r.id ? (
                    <div className="space-y-2">
                      <Textarea
                        autoFocus
                        rows={3}
                        aria-label={writing.mode === 'reply' ? 'Your reply' : 'Comment text'}
                        value={writing.text}
                        onChange={(e) => setWriting({ ...writing, text: e.target.value })}
                      />
                      <div className="flex gap-2">
                        <Button size="sm" disabled={!writing.text.trim()} onClick={() => void send()}>
                          {writing.mode === 'reply' ? 'Publish reply' : 'Save'}
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setWriting(null)}>
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="-ml-2.5 flex flex-wrap gap-0.5">
                      {ACTIONS[r.status].map(([a, l]) => (
                        <Button key={a} size="sm" variant="ghost" onClick={() => void act([r.id], a)}>
                          {l}
                        </Button>
                      ))}
                      {(r.status === 'pending' || r.status === 'approved') && (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setWriting({ id: r.id, mode: 'reply', text: '' })}
                          >
                            Reply
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setWriting({ id: r.id, mode: 'edit', text: r.body })}
                          >
                            Edit
                          </Button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      {(page > 1 || list.data?.more) && (
        <div className="mt-3 flex justify-center gap-2">
          <Button variant="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>
            Newer
          </Button>
          <Button variant="secondary" disabled={!list.data?.more} onClick={() => setPage(page + 1)}>
            Older
          </Button>
        </div>
      )}
    </>
  );
}
