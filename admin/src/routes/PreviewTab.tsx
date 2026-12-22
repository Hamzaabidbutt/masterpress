/** /admin/preview/:id — one post in the site's theme, in its own tab, following the editor as it changes. */
import { useCallback, useEffect, useState } from 'react';
import { type Device, DevicePicker, PageFrame } from '../components/PageFrame';
import { Alert, Spinner } from '../components/ui';
import { errorMessage, post } from '../lib/api';
import { type PreviewEdits, type PreviewMessage, previewChannel } from '../lib/preview';

const STATUS: Record<string, string> = {
  draft: 'Draft',
  pending: 'Pending review',
  scheduled: 'Scheduled',
  private: 'Private',
  published: 'Published',
};

export default function PreviewTab({ id, siteId }: { id: number; siteId: number }) {
  const [page, setPage] = useState<{ html: string; postStatus: string } | null>(null);
  const [live, setLive] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [device, setDevice] = useState<Device>('desktop');

  const render = useCallback(
    async (edits: PreviewEdits) => {
      setBusy(true);
      try {
        setPage(await post<{ html: string; postStatus: string }>(`/site/posts/${id}/preview`, edits));
        setError('');
      } catch (e) {
        setError(errorMessage(e));
      } finally {
        setBusy(false);
      }
    },
    [id],
  );

  useEffect(() => {
    document.title = 'Preview';
    const ch = previewChannel(siteId, id);
    // One render at a time; only the newest text waits.
    let running = false;
    let next: PreviewEdits | null = null;
    const run = async (edits: PreviewEdits) => {
      if (running) {
        next = edits;
        return;
      }
      running = true;
      await render(edits);
      running = false;
      const n = next;
      next = null;
      if (n) void run(n);
    };
    // The editor answers at once if it is open; otherwise the saved post is shown.
    const alone = setTimeout(() => void run({}), 300);
    ch.onmessage = (e: MessageEvent<PreviewMessage>) => {
      if (e.data.kind !== 'edits') return;
      clearTimeout(alone);
      setLive(true);
      void run(e.data.edits);
    };
    ch.postMessage({ kind: 'hello' } satisfies PreviewMessage);
    return () => {
      clearTimeout(alone);
      ch.close();
    };
  }, [id, siteId, render]);

  return (
    <div className="flex h-dvh flex-col bg-zinc-100">
      <header className="flex flex-wrap items-center gap-3 border-b border-zinc-200 bg-white px-4 py-2">
        <h1 className="font-semibold">Preview</h1>
        {page && (
          <span className="text-sm text-zinc-600">
            {STATUS[page.postStatus] ?? page.postStatus}
            {page.postStatus !== 'published' && ' · not visible to the public'}
            {live && ' · follows the editor as you type'}
          </span>
        )}
        {busy && <Spinner />}
        <span className="ml-auto">
          <DevicePicker value={device} onChange={setDevice} />
        </span>
      </header>
      {error && (
        <div className="p-3">
          <Alert>{error}</Alert>
        </div>
      )}
      <div className="flex min-h-0 flex-1 justify-center">
        <PageFrame html={page?.html} title="Post preview" device={device} />
      </div>
    </div>
  );
}
