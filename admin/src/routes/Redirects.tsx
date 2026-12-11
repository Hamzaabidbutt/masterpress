/** SEO › Redirects: the redirect manager and the 404 monitor (turn a 404 into a redirect). */
import { type FormEvent, useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Dialog,
  Empty,
  Field,
  fmtDate,
  Input,
  PageHeader,
  Select,
  Spinner,
} from '../components/ui';
import { del, errorMessage, get, post, put } from '../lib/api';
import { useLoad, useSession } from '../lib/session';

type Match = 'exact' | 'prefix' | 'regex';
interface Redirect {
  id: number;
  source: string;
  match: Match;
  target: string | null;
  status: number;
  origin: string;
  active: boolean;
  hits: number;
  lastHitAt: number | null;
  note: string | null;
  createdAt: number;
}
interface NotFound {
  path: string;
  hits: number;
  firstSeen: number;
  lastSeen: number;
  referrer: string | null;
}
interface Paged {
  total: number;
  page: number;
  pages: number;
}

const STATUSES: Array<[number, string]> = [
  [301, '301 Moved permanently'],
  [308, '308 Permanent (keeps method)'],
  [302, '302 Found (temporary)'],
  [307, '307 Temporary (keeps method)'],
  [410, '410 Gone (no target)'],
];
type Draft = {
  id?: number;
  source: string;
  match: Match;
  target: string;
  status: number;
  active: boolean;
  note: string;
};
const EMPTY: Draft = { source: '', match: 'exact', target: '', status: 301, active: true, note: '' };

export default function Redirects() {
  const [tab, setTab] = useState<'redirects' | '404s'>('redirects');
  const [editing, setEditing] = useState<Draft | null>(null);
  const [tick, setTick] = useState(0);
  return (
    <>
      <PageHeader
        title="Redirects"
        actions={<Button onClick={() => setEditing({ ...EMPTY })}>Add redirect</Button>}
      />
      <div role="tablist" aria-label="Redirect sections" className="mb-4 flex gap-1 border-b border-zinc-200">
        {(
          [
            ['redirects', 'Redirects'],
            ['404s', '404 monitor'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`-mb-px border-b-2 px-3 py-1.5 text-sm ${tab === id ? 'border-zinc-900 font-medium' : 'border-transparent text-zinc-500'}`}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === 'redirects' ? (
        <RedirectList key={tick} onEdit={setEditing} />
      ) : (
        <NotFoundList key={tick} onRedirect={(path) => setEditing({ ...EMPTY, source: path })} />
      )}
      <RedirectDialog
        draft={editing}
        onClose={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          setTick((n) => n + 1);
        }}
      />
    </>
  );
}

function RedirectList({ onEdit }: { onEdit: (d: Draft) => void }) {
  const { site } = useSession();
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [match, setMatch] = useState('');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<number[]>([]);
  const [error, setError] = useState<string | null>(null);
  const list = useLoad(
    () =>
      get<Paged & { redirects: Redirect[] }>(
        `/site/redirects?q=${encodeURIComponent(query)}&match=${match}&page=${page}`,
      ),
    [site?.id, query, match, page],
  );
  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      setSelected([]);
      list.reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const rows = list.data?.redirects ?? [];
  return (
    <div className="space-y-3">
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setPage(1);
          setQuery(q);
        }}
      >
        <Input
          aria-label="Search redirects"
          placeholder="Search source or target"
          className="max-w-xs"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <Select
          aria-label="Match type"
          className="w-36"
          value={match}
          onChange={(e) => setMatch(e.target.value)}
        >
          <option value="">All types</option>
          <option value="exact">Exact</option>
          <option value="prefix">Prefix</option>
          <option value="regex">Regex</option>
        </Select>
        <Button type="submit" variant="secondary">
          Search
        </Button>
        {selected.length > 0 && (
          <Button
            variant="danger"
            onClick={() =>
              confirm(`Delete ${selected.length} redirect(s)?`) &&
              void run(() => post('/site/redirects/delete', { ids: selected }))
            }
          >
            Delete {selected.length}
          </Button>
        )}
      </form>
      {error && <Alert>{error}</Alert>}
      <div className="overflow-x-auto rounded-lg border border-zinc-200 bg-white">
        {list.loading ? (
          <div className="p-4">
            <Spinner />
          </div>
        ) : list.error ? (
          <div className="p-4">
            <Alert>{errorMessage(list.error)}</Alert>
          </div>
        ) : !rows.length ? (
          <Empty>No redirects{query ? ' match' : ' yet'}.</Empty>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-zinc-50 text-left text-zinc-500">
              <tr>
                <th className="w-8 px-3 py-2">
                  <input
                    type="checkbox"
                    aria-label="Select all"
                    checked={selected.length === rows.length}
                    onChange={(e) => setSelected(e.target.checked ? rows.map((r) => r.id) : [])}
                  />
                </th>
                <th className="px-3 py-2 font-medium">From</th>
                <th className="px-3 py-2 font-medium">To</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium">Hits</th>
                <th />
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100">
              {rows.map((r) => (
                <tr key={r.id} className={r.active ? '' : 'text-zinc-400'}>
                  <td className="px-3 py-2">
                    <input
                      type="checkbox"
                      aria-label={`Select ${r.source}`}
                      checked={selected.includes(r.id)}
                      onChange={(e) =>
                        setSelected(
                          e.target.checked ? [...selected, r.id] : selected.filter((x) => x !== r.id),
                        )
                      }
                    />
                  </td>
                  <td className="max-w-xs px-3 py-2">
                    <code className="break-all">{r.source}</code>{' '}
                    {r.match !== 'exact' && <Badge>{r.match}</Badge>}{' '}
                    {r.origin !== 'manual' && <Badge>{r.origin}</Badge>}
                    {!r.active && <Badge>off</Badge>}
                    {r.note && <div className="text-xs text-zinc-500">{r.note}</div>}
                  </td>
                  <td className="max-w-xs px-3 py-2">
                    {r.target ? (
                      <code className="break-all">{r.target}</code>
                    ) : (
                      <span className="text-zinc-500">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2">{r.status}</td>
                  <td className="px-3 py-2" title={r.lastHitAt ? `Last ${fmtDate(r.lastHitAt)}` : undefined}>
                    {r.hits}
                  </td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        onEdit({
                          id: r.id,
                          source: r.source,
                          match: r.match,
                          target: r.target ?? '',
                          status: r.status,
                          active: r.active,
                          note: r.note ?? '',
                        })
                      }
                    >
                      Edit
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        confirm(`Delete the redirect from ${r.source}?`) &&
                        void run(() => del(`/site/redirects/${r.id}`))
                      }
                    >
                      Delete
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <Pager page={page} pages={list.data?.pages ?? 1} total={list.data?.total ?? 0} onPage={setPage} />
    </div>
  );
}

function NotFoundList({ onRedirect }: { onRedirect: (path: string) => void }) {
  const { site } = useSession();
  const [order, setOrder] = useState<'hits' | 'recent'>('hits');
  const [page, setPage] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const list = useLoad(
    () => get<Paged & { items: NotFound[] }>(`/site/seo/404s?order=${order}&page=${page}`),
    [site?.id, order, page],
  );
  const run = async (body: { paths?: string[]; all?: boolean }) => {
    setError(null);
    try {
      await post('/site/seo/404s/delete', body);
      list.reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const rows = list.data?.items ?? [];
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Select
          aria-label="Sort 404s"
          className="w-44"
          value={order}
          onChange={(e) => {
            setOrder(e.target.value as 'hits' | 'recent');
            setPage(1);
          }}
        >
          <option value="hits">Most hits</option>
          <option value="recent">Most recent</option>
        </Select>
        {rows.length > 0 && (
          <Button
            variant="secondary"
            onClick={() => confirm('Clear the whole 404 log?') && void run({ all: true })}
          >
            Clear log
          </Button>
        )}
        <span className="text-xs text-zinc-500">
          Counted in memory and saved about once a minute; entries unseen for 90 days are removed.
        </span>
      </div>
      {error && <Alert>{error}</Alert>}
      <div className="overflow-x-auto rounded-lg border border-zinc-200 bg-white">
        {list.loading ? (
          <div className="p-4">
            <Spinner />
          </div>
        ) : !rows.length ? (
          <Empty>No 404s recorded.</Empty>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-zinc-50 text-left text-zinc-500">
              <tr>
                <th className="px-3 py-2 font-medium">Path</th>
                <th className="px-3 py-2 font-medium">Hits</th>
                <th className="px-3 py-2 font-medium">Last seen</th>
                <th className="px-3 py-2 font-medium">Referrer</th>
                <th />
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100">
              {rows.map((r) => (
                <tr key={r.path}>
                  <td className="max-w-xs px-3 py-2">
                    <code className="break-all">{r.path}</code>
                  </td>
                  <td className="px-3 py-2">{r.hits}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{fmtDate(r.lastSeen)}</td>
                  <td className="max-w-[14rem] truncate px-3 py-2 text-zinc-500">{r.referrer ?? '—'}</td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    <Button size="sm" variant="ghost" onClick={() => onRedirect(r.path)}>
                      Redirect
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => void run({ paths: [r.path] })}>
                      Ignore
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <Pager page={page} pages={list.data?.pages ?? 1} total={list.data?.total ?? 0} onPage={setPage} />
    </div>
  );
}

function Pager({
  page,
  pages,
  total,
  onPage,
}: {
  page: number;
  pages: number;
  total: number;
  onPage: (p: number) => void;
}) {
  if (pages <= 1) return <p className="text-xs text-zinc-500">{total} total</p>;
  return (
    <nav className="flex items-center gap-2 text-sm" aria-label="Pages">
      <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        Previous
      </Button>
      <span>
        Page {page} of {pages} ({total})
      </span>
      <Button size="sm" variant="secondary" disabled={page >= pages} onClick={() => onPage(page + 1)}>
        Next
      </Button>
    </nav>
  );
}

function RedirectDialog({
  draft,
  onClose,
  onSaved,
}: {
  draft: Draft | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  return (
    <Dialog open={!!draft} title={draft?.id ? 'Edit redirect' : 'Add redirect'} onClose={onClose}>
      {draft && <RedirectForm key={draft.id ?? draft.source} initial={draft} onSaved={onSaved} />}
    </Dialog>
  );
}

function RedirectForm({ initial, onSaved }: { initial: Draft; onSaved: () => void }) {
  const [d, setD] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const gone = d.status === 410;
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const body = {
      source: d.source,
      match: d.match,
      target: gone ? null : d.target,
      status: d.status,
      active: d.active,
      note: d.note || null,
    };
    try {
      if (d.id) await put(`/site/redirects/${d.id}`, body);
      else await post('/site/redirects', body);
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="space-y-4" onSubmit={(e) => void submit(e)}>
      {error && <Alert>{error}</Alert>}
      <div className="grid gap-4 sm:grid-cols-[1fr_10rem]">
        <Field
          label="From"
          id="r-source"
          hint={d.match === 'regex' ? '(regular expression, e.g. ^/blog/(\\d+)$)' : '(a path on this site)'}
        >
          <Input
            id="r-source"
            required
            value={d.source}
            placeholder={d.match === 'regex' ? '^/old/(.*)$' : '/old-page'}
            onChange={(e) => setD({ ...d, source: e.target.value })}
          />
        </Field>
        <Field label="Match" id="r-match">
          <Select
            id="r-match"
            value={d.match}
            onChange={(e) => setD({ ...d, match: e.target.value as Match })}
          >
            <option value="exact">Exact path</option>
            <option value="prefix">Path prefix</option>
            <option value="regex">Regex</option>
          </Select>
        </Field>
      </div>
      <div className="grid gap-4 sm:grid-cols-[1fr_16rem]">
        <Field
          label="To"
          id="r-target"
          hint={
            d.match === 'regex'
              ? '($1, $2… insert captured groups)'
              : d.match === 'prefix'
                ? '(the rest of the path is kept)'
                : undefined
          }
        >
          <Input
            id="r-target"
            required={!gone}
            disabled={gone}
            value={gone ? '' : d.target}
            placeholder={gone ? 'No target: the page is gone' : '/new-page or https://…'}
            onChange={(e) => setD({ ...d, target: e.target.value })}
          />
        </Field>
        <Field label="Status" id="r-status">
          <Select
            id="r-status"
            value={d.status}
            onChange={(e) => setD({ ...d, status: Number(e.target.value) })}
          >
            {STATUSES.map(([s, l]) => (
              <option key={s} value={s}>
                {l}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <Field label="Note" id="r-note" hint="(optional)">
        <Input
          id="r-note"
          maxLength={300}
          value={d.note}
          onChange={(e) => setD({ ...d, note: e.target.value })}
        />
      </Field>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={d.active}
          onChange={(e) => setD({ ...d, active: e.target.checked })}
        />
        Active
      </label>
      <p className="text-xs text-zinc-500">
        Redirects only apply where no published content exists, so a live page is never hidden by a rule.
      </p>
      <Button type="submit" disabled={busy}>
        {busy ? 'Saving…' : 'Save redirect'}
      </Button>
    </form>
  );
}
