import { Link } from 'wouter';
import { Badge, Card, fmtDate, PageHeader, Spinner } from '../components/ui';
import { get } from '../lib/api';
import { useLoad, useSession } from '../lib/session';
import type { PostListItem } from '../lib/types';

export default function Dashboard() {
  const { site, can } = useSession();
  const counts = useLoad(
    () => get<{ counts: Record<string, number> }>('/site/posts/counts?type=post'),
    [site?.id],
  );
  const recent = useLoad(() => get<{ posts: PostListItem[] }>('/site/posts?type=post&limit=8'), [site?.id]);
  return (
    <>
      <PageHeader title={site?.name ?? 'Dashboard'} />
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Posts">
          {counts.loading ? (
            <Spinner />
          ) : (
            <dl className="grid grid-cols-2 gap-3 text-sm">
              {['published', 'scheduled', 'draft', 'pending'].map((s) => (
                <div key={s}>
                  <dt className="capitalize text-zinc-500">{s}</dt>
                  <dd className="text-2xl font-semibold">{counts.data?.counts[s] ?? 0}</dd>
                </div>
              ))}
            </dl>
          )}
        </Card>
        <Card
          title="Recently edited"
          className="lg:col-span-2"
          actions={
            <Link href="/new/post" className="text-sm text-blue-700 hover:underline">
              New post
            </Link>
          }
        >
          <ul className="divide-y divide-zinc-100">
            {(recent.data?.posts ?? []).map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                <Link href={`/edit/${p.id}`} className="truncate font-medium hover:underline">
                  {p.title || '(no title)'}
                </Link>
                <span className="flex shrink-0 items-center gap-2 text-zinc-500">
                  <Badge tone={p.status}>{p.status}</Badge>
                  {fmtDate(p.updatedAt)}
                </span>
              </li>
            ))}
          </ul>
        </Card>
        {can('usage.view') && (
          <Card title="Free-plan budget">
            <p className="text-sm text-zinc-600">
              Usage reporting arrives with the /admin/usage page (Phase 5).
            </p>
          </Card>
        )}
      </div>
    </>
  );
}
