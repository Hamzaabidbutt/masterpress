/** SEO › Broken links: what the link checker found, with the post each link is in. */
import { useState } from 'react';
import { Link } from 'wouter';
import { Alert, Badge, Button, Empty, fmtDate, PageHeader, Spinner } from '../components/ui';
import { errorMessage, get, post } from '../lib/api';
import { useLoad } from '../lib/session';

interface Row {
  postId: number;
  hash: string;
  url: string;
  internal: boolean;
  status: number | null;
  error: string | null;
  checkedAt: number | null;
  title: string;
  type: string;
  postStatus: string;
}
interface Report {
  broken: Row[];
  unreachable: Row[];
  summary: { total: number; broken: number; unreachable: number; pending: number };
}

const REASON: Record<number, string> = {
  404: 'Not found',
  410: 'Gone',
  403: 'Forbidden',
  401: 'Needs login',
  500: 'Server error',
};

function Table({ rows, onRecheck, busy }: { rows: Row[]; onRecheck: (r: Row) => void; busy: string | null }) {
  return (
    <table className="w-full text-left text-sm">
      <thead className="border-b border-zinc-200 text-xs uppercase text-zinc-500">
        <tr>
          <th className="py-2 pr-3 font-medium">Link</th>
          <th className="py-2 pr-3 font-medium">Problem</th>
          <th className="py-2 pr-3 font-medium">In</th>
          <th className="py-2 pr-3 font-medium">Checked</th>
          <th className="py-2 font-medium">
            <span className="sr-only">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr
            key={`${r.postId}:${r.hash}`}
            className="border-b border-zinc-100 align-top"
            data-testid="link-row"
          >
            <td className="max-w-md break-all py-2 pr-3">
              {r.internal && <Badge>internal</Badge>} <span className="font-mono text-xs">{r.url}</span>
            </td>
            <td className="py-2 pr-3">
              {r.status ? `${r.status} ${REASON[r.status] ?? ''}` : (r.error ?? 'Unknown')}
            </td>
            <td className="py-2 pr-3">
              <Link href={`/edit/${r.postId}`} className="text-blue-700 hover:underline">
                {r.title || '(no title)'}
              </Link>
              {r.postStatus !== 'published' && (
                <span className="ml-1 text-xs text-zinc-500">({r.postStatus})</span>
              )}
            </td>
            <td className="py-2 pr-3 whitespace-nowrap">{fmtDate(r.checkedAt)}</td>
            <td className="py-2 text-right">
              <Button
                size="sm"
                variant="ghost"
                disabled={busy === `${r.postId}:${r.hash}`}
                onClick={() => onRecheck(r)}
              >
                Recheck
              </Button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function Links() {
  const report = useLoad(() => get<Report>('/site/links'), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);

  const recheck = async (r?: Row) => {
    setBusy(r ? `${r.postId}:${r.hash}` : 'all');
    setMsg(null);
    try {
      const { queued } = await post<{ queued: number }>(
        '/site/links/recheck',
        r ? { postId: r.postId, hash: r.hash } : {},
      );
      setMsg({
        tone: 'success',
        text: `${queued} link${queued === 1 ? '' : 's'} will be checked again within 5 minutes.`,
      });
    } catch (e) {
      setMsg({ tone: 'error', text: errorMessage(e) });
    } finally {
      setBusy(null);
    }
  };

  const d = report.data;
  return (
    <>
      <PageHeader
        title="Broken links"
        actions={
          <Button
            variant="secondary"
            disabled={busy === 'all' || !d || d.broken.length + d.unreachable.length === 0}
            onClick={() => void recheck()}
          >
            Recheck all
          </Button>
        }
      />
      <p className="mb-4 max-w-2xl text-sm text-zinc-600">
        Links in your posts are checked in the background: links to this site against its own pages and
        redirects, other sites with a quick request. Working links are rechecked weekly, problems daily.
      </p>
      {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
      {report.error ? <Alert>{errorMessage(report.error)}</Alert> : null}
      {!d ? (
        <Spinner />
      ) : (
        <>
          <dl className="mb-6 grid max-w-xl grid-cols-4 gap-3 text-sm" data-testid="link-summary">
            {(
              [
                ['Links', d.summary.total],
                ['Broken', d.summary.broken],
                ['Unreachable', d.summary.unreachable],
                ['Not checked yet', d.summary.pending],
              ] as const
            ).map(([k, v]) => (
              <div key={k} className="rounded-md border border-zinc-200 p-3">
                <dt className="text-zinc-500">{k}</dt>
                <dd className="text-lg font-semibold tabular-nums">{v.toLocaleString()}</dd>
              </div>
            ))}
          </dl>
          <h2 className="mb-2 font-semibold">Broken</h2>
          {d.broken.length ? (
            <Table rows={d.broken} busy={busy} onRecheck={(r) => void recheck(r)} />
          ) : (
            <Empty>No broken links found.</Empty>
          )}
          <h2 className="mt-8 mb-2 font-semibold">Unreachable</h2>
          {d.unreachable.length ? (
            <Table rows={d.unreachable} busy={busy} onRecheck={(r) => void recheck(r)} />
          ) : (
            <Empty>Every checked site answered.</Empty>
          )}
        </>
      )}
    </>
  );
}
