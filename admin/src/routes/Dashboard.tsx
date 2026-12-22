/** Where people start: what to do next, what is waiting, and what they last worked on. */
import { Check, Circle } from 'lucide-react';
import { Link } from 'wouter';
import type { AppearanceData } from '../appearance/model';
import { Badge, Card, cx, Empty, fmtDate, PageHeader, Spinner } from '../components/ui';
import { get } from '../lib/api';
import { useLoad, useSession } from '../lib/session';
import type { PostListItem } from '../lib/types';

export default function Dashboard() {
  const { site, can } = useSession();
  const counts = useLoad(
    () => get<{ counts: Record<string, number> }>('/site/posts/counts?type=post'),
    [site?.id],
  );
  const recent = useLoad(async () => {
    const lists = await Promise.all(
      ['post', 'page'].map((t) => get<{ posts: PostListItem[] }>(`/site/posts?type=${t}&limit=8`)),
    );
    return lists
      .flatMap((l) => l.posts)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 8);
  }, [site?.id]);
  return (
    <>
      <PageHeader
        title={site?.name ?? 'Dashboard'}
        actions={
          <>
            {can('pages.edit') && (
              <Link
                href="/new/page"
                className="inline-flex h-9 items-center rounded-md border border-zinc-300 bg-white px-3.5 text-sm font-medium hover:bg-zinc-50"
              >
                New page
              </Link>
            )}
            <Link
              href="/new/post"
              className="inline-flex h-9 items-center rounded-md bg-zinc-900 px-3.5 text-sm font-medium text-white hover:bg-zinc-800"
            >
              New post
            </Link>
          </>
        }
      />
      <div className="grid items-start gap-4 lg:grid-cols-3">
        <Card title="Last edited" className="lg:col-span-2">
          {recent.loading ? (
            <Spinner />
          ) : !recent.data?.length ? (
            <Empty>Nothing yet. Write your first post.</Empty>
          ) : (
            <ul className="-my-2 divide-y divide-zinc-100">
              {recent.data.map((p) => (
                <li key={p.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                  <Link href={`/edit/${p.id}`} className="truncate font-medium hover:underline">
                    {p.title || '(no title)'}
                  </Link>
                  <span className="flex shrink-0 items-center gap-2 text-zinc-500">
                    <Badge tone={p.status}>{p.status}</Badge>
                    <span className="max-sm:hidden">{fmtDate(p.updatedAt)}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <div className="space-y-4">
          <Card title="Posts">
            {counts.loading ? (
              <Spinner />
            ) : (
              <dl className="grid grid-cols-2 gap-3 text-sm">
                {['published', 'scheduled', 'draft', 'pending'].map((s) => (
                  <div key={s}>
                    <dt className="text-zinc-500 first-letter:uppercase">{s}</dt>
                    <dd className="text-2xl font-semibold tabular-nums">{counts.data?.counts[s] ?? 0}</dd>
                  </div>
                ))}
              </dl>
            )}
          </Card>
          {can('theme.manage') && can('settings.manage') && (
            <Setup key={site?.id} published={counts.data?.counts.published ?? 0} />
          )}
        </div>
      </div>
    </>
  );
}

/** First steps for a new site; the card goes away once they are done. */
function Setup({ published }: { published: number }) {
  const { site } = useSession();
  const d = useLoad(() => get<AppearanceData>('/site/appearance'), [site?.id]);
  if (!d.data || !site) return null;
  const customize = `/admin/customize?site=${site.id}`;
  const steps = [
    { done: !!site.origin, text: 'Connect a domain', href: '/network' },
    { done: !!d.data.identity.logoMediaId, text: 'Add your logo and colours', href: customize, tab: true },
    { done: d.data.menus.length > 0, text: 'Make a menu', href: '/menus' },
    { done: published > 0, text: 'Publish your first post', href: '/new/post' },
  ];
  if (steps.every((s) => s.done)) return null;
  return (
    <Card title="Set up your site">
      <ul className="space-y-2 text-sm">
        {steps.map((s) => {
          const Icon = s.done ? Check : Circle;
          const cls = cx('hover:underline', s.done ? 'text-zinc-400 line-through' : 'text-blue-700');
          return (
            <li key={s.text} className="flex items-center gap-2">
              <Icon
                className={cx('size-4 shrink-0', s.done ? 'text-green-700' : 'text-zinc-300')}
                aria-hidden
              />
              {s.tab ? (
                <a href={s.href} target="_blank" rel="noopener" className={cls}>
                  {s.text}
                </a>
              ) : (
                <Link href={s.href} className={cls}>
                  {s.text}
                </Link>
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
