/**
 * Tools › Backups. "Back up now" starts an export and keeps stepping it while this page is open (each
 * step is one small, bounded request); if the page is closed, the 5-minute cron finishes it.
 */
import { useEffect, useRef, useState } from 'react';
import { Alert, Badge, Button, Empty, fmtBytes, fmtDate, PageHeader, Spinner } from '../components/ui';
import { del, download, errorMessage, get, post } from '../lib/api';
import { useLoad } from '../lib/session';

interface Backup {
  id: number;
  status: 'running' | 'done' | 'failed';
  bytes: number;
  rows: number;
  progress: number;
  startedAt: number;
  finishedAt: number | null;
}

const TONE: Record<Backup['status'], string> = { running: 'scheduled', done: 'published', failed: 'trash' };

export default function Backups() {
  const list = useLoad(() => get<{ backups: Backup[] }>('/site/backups'), []);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | 'new' | null>(null);
  const [live, setLive] = useState<Backup | null>(null);
  const stop = useRef(false);

  const running = live ?? list.data?.backups.find((b) => b.status === 'running') ?? null;

  const runningId = running?.status === 'running' ? running.id : null;
  const reload = useRef(list.reload);
  reload.current = list.reload;

  // Drive a running backup to completion while the page is open.
  useEffect(() => {
    if (runningId === null) return;
    stop.current = false;
    let t: ReturnType<typeof setTimeout>;
    const step = async () => {
      try {
        const { backup } = await post<{ backup: Backup }>(`/site/backups/${runningId}/step`);
        if (stop.current) return;
        setLive(backup);
        if (backup.status === 'running') t = setTimeout(step, 150);
        else {
          setLive(null);
          reload.current();
        }
      } catch (e) {
        if (!stop.current) setError(errorMessage(e));
      }
    };
    t = setTimeout(step, 0);
    return () => {
      stop.current = true;
      clearTimeout(t);
    };
  }, [runningId]);

  const start = async () => {
    setError(null);
    setBusy('new');
    try {
      const { backup } = await post<{ backup: Backup }>('/site/backups');
      setLive(backup);
      list.reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (b: Backup) => {
    if (!confirm(`Delete the backup from ${fmtDate(b.startedAt)}? This cannot be undone.`)) return;
    setBusy(b.id);
    try {
      await del(`/site/backups/${b.id}`);
      list.reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const save = async (b: Backup) => {
    setBusy(b.id);
    try {
      await download(`/site/backups/${b.id}/download`, `backup-${b.id}.ndjson`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const rows = (list.data?.backups ?? []).map((b) => (live && b.id === live.id ? live : b));
  return (
    <>
      <PageHeader
        title="Backups"
        actions={
          <Button onClick={() => void start()} disabled={busy === 'new' || runningId !== null}>
            {busy === 'new' ? <Spinner /> : null}Back up now
          </Button>
        }
      />
      <p className="mb-4 max-w-2xl text-sm text-zinc-600">
        A backup is a full export of this site's content, settings, menus, SEO data and redirects as one
        NDJSON file. Media files stay in your media bucket; the backup lists them. The newest 7 backups are
        kept.
      </p>
      {error && <Alert>{error}</Alert>}
      {running?.status === 'running' && (
        <div className="mb-4" data-testid="backup-progress">
          <div className="mb-1 text-sm text-zinc-700">
            Backing up… {running.rows.toLocaleString()} rows ({Math.round(running.progress * 100)}%)
          </div>
          <div className="h-2 overflow-hidden rounded bg-zinc-200" aria-hidden="true">
            <div
              className="h-full bg-blue-600 transition-all"
              style={{ width: `${running.progress * 100}%` }}
            />
          </div>
        </div>
      )}
      {list.loading && !list.data ? (
        <Spinner />
      ) : !rows.length ? (
        <Empty>No backups yet.</Empty>
      ) : (
        <table className="w-full text-left text-sm">
          <thead className="border-b border-zinc-200 text-xs uppercase text-zinc-500">
            <tr>
              <th className="py-2 pr-3 font-medium">Started</th>
              <th className="py-2 pr-3 font-medium">Status</th>
              <th className="py-2 pr-3 font-medium">Rows</th>
              <th className="py-2 pr-3 font-medium">Size</th>
              <th className="py-2 font-medium">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((b) => (
              <tr key={b.id} className="border-b border-zinc-100" data-testid="backup-row">
                <td className="py-2 pr-3">{fmtDate(b.startedAt)}</td>
                <td className="py-2 pr-3">
                  <Badge tone={TONE[b.status]}>{b.status}</Badge>
                </td>
                <td className="py-2 pr-3 tabular-nums">{b.rows.toLocaleString()}</td>
                <td className="py-2 pr-3 tabular-nums">{fmtBytes(b.bytes)}</td>
                <td className="py-2 text-right">
                  <div className="flex justify-end gap-2">
                    {b.status === 'done' && (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy === b.id}
                        onClick={() => void save(b)}
                      >
                        Download
                      </Button>
                    )}
                    {b.status !== 'running' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy === b.id}
                        onClick={() => void remove(b)}
                      >
                        Delete
                      </Button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
