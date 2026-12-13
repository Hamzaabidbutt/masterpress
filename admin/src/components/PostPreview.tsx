/**
 * Full-screen preview of one post or page in the site's theme, whatever its status. The Worker renders it
 * (nothing is saved); it is shown in a sandboxed srcdoc frame without scripts. As in the theme builder, the
 * page's critical CSS is applied through a constructed stylesheet because the admin CSP forbids inline <style>.
 * Links inside the frame do nothing: a preview is one page.
 */
import { useEffect, useRef, useState } from 'react';
import { splitPage } from '../appearance/Preview';
import { errorMessage, post } from '../lib/api';
import { Button, cx, Spinner } from './ui';

export interface PreviewEdits {
  title?: string;
  excerpt?: string;
  content?: unknown;
}

const DEVICES = [
  { key: 'desktop', label: 'Desktop', width: null },
  { key: 'tablet', label: 'Tablet', width: 820 },
  { key: 'mobile', label: 'Mobile', width: 390 },
] as const;

const STATUS_LABEL: Record<string, string> = {
  draft: 'Draft',
  pending: 'Pending review',
  scheduled: 'Scheduled',
  private: 'Private',
  published: 'Published',
};

export function PostPreview({
  postId,
  edits,
  onClose,
}: {
  postId: number;
  /** Unsaved changes from the editor to show on top of the saved post. */
  edits?: PreviewEdits;
  onClose: () => void;
}) {
  const [page, setPage] = useState<{ html: string; css: string } | null>(null);
  const [postStatus, setPostStatus] = useState('');
  const [error, setError] = useState('');
  const [device, setDevice] = useState<(typeof DEVICES)[number]['key']>('desktop');
  const rootRef = useRef<HTMLDivElement>(null);
  const editsRef = useRef(edits);

  useEffect(() => {
    let live = true;
    post<{ html: string; postStatus: string }>(`/site/posts/${postId}/preview`, editsRef.current ?? {})
      .then((r) => {
        if (!live) return;
        setPage(splitPage(r.html));
        setPostStatus(r.postStatus);
      })
      .catch((e) => live && setError(errorMessage(e)));
    return () => {
      live = false;
    };
  }, [postId]);

  useEffect(() => {
    rootRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [onClose]);

  const onLoad = (e: React.SyntheticEvent<HTMLIFrameElement>) => {
    const frame = e.currentTarget;
    const win = frame.contentWindow as (Window & typeof globalThis) | null;
    const doc = frame.contentDocument;
    if (!win || !doc || !page) return;
    const sheet = new win.CSSStyleSheet();
    sheet.replaceSync(page.css);
    doc.adoptedStyleSheets = [sheet];
    doc.addEventListener('click', (ev) => {
      const a = (ev.target as Element | null)?.closest?.('a[href]');
      if (a && !a.getAttribute('href')?.startsWith('#')) ev.preventDefault();
    });
    doc.addEventListener('submit', (ev) => ev.preventDefault());
  };

  const width = DEVICES.find((d) => d.key === device)?.width;
  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="Preview"
      className="fixed inset-0 z-50 flex flex-col bg-zinc-100 outline-none"
    >
      <header className="flex flex-wrap items-center gap-3 border-b border-zinc-200 bg-white px-4 py-2">
        <h2 className="font-semibold">Preview</h2>
        {postStatus && (
          <span className="text-sm text-zinc-600">
            {STATUS_LABEL[postStatus] ?? postStatus}
            {postStatus !== 'published' && ' · not visible to the public'}
            {edits && ' · includes your unsaved changes'}
          </span>
        )}
        <fieldset className="ml-auto flex rounded-md border border-zinc-300 p-0.5" aria-label="Device">
          {DEVICES.map((d) => (
            <button
              key={d.key}
              type="button"
              aria-pressed={device === d.key}
              onClick={() => setDevice(d.key)}
              className={cx(
                'rounded px-2 py-1 text-xs',
                device === d.key ? 'bg-zinc-900 text-white' : 'text-zinc-600 hover:bg-zinc-100',
              )}
            >
              {d.label}
            </button>
          ))}
        </fieldset>
        <Button variant="secondary" size="sm" onClick={onClose}>
          Close preview
        </Button>
      </header>
      <div className="flex min-h-0 flex-1 justify-center overflow-auto p-2">
        {error ? (
          <p role="alert" className="m-6 text-sm text-red-700">
            {error}
          </p>
        ) : !page ? (
          <div className="m-6">
            <Spinner />
          </div>
        ) : (
          <iframe
            title="Post preview"
            sandbox="allow-same-origin"
            srcDoc={page.html}
            onLoad={onLoad}
            className="h-full min-h-[600px] rounded border border-zinc-200 bg-white"
            style={{ width: width ? `${width}px` : '100%' }}
          />
        )}
      </div>
    </div>
  );
}
