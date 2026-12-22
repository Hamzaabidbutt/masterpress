/**
 * Live preview of the draft theme: the Worker renders a real page with the draft (nothing is saved). Links
 * and the search form inside the frame move the preview, never the admin.
 */
import { ArrowRight, House } from 'lucide-react';
import { useEffect, useState } from 'react';
import { type Device, DevicePicker, PageFrame } from '../components/PageFrame';
import { Input, Spinner } from '../components/ui';
import { errorMessage, post } from '../lib/api';
import { type Customizer, forSave, type Identity, type Part } from './model';

export interface Draft {
  customizer: Customizer;
  identity: Identity;
  parts: Part[];
}

interface PreviewResult {
  kind: 'page' | 'redirect' | 'gone';
  status: number;
  html?: string;
  location?: string;
}

const ICON_BUTTON = 'inline-flex size-8 shrink-0 items-center justify-center rounded-md hover:bg-zinc-100';

export function Preview({ draft, initialPath = '/' }: { draft: Draft; initialPath?: string }) {
  const [path, setPath] = useState(initialPath);
  const [q, setQ] = useState<string | null>(null);
  const [typed, setTyped] = useState(initialPath);
  const [device, setDevice] = useState<Device>('desktop');
  const [html, setHtml] = useState<string>();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const body = JSON.stringify({
    path,
    q,
    customizer: draft.customizer,
    identity: draft.identity,
    parts: draft.parts.map(forSave),
  });

  // Debounced: typing in a field re-renders the preview once the user pauses.
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      setBusy(true);
      post<PreviewResult>('/site/appearance/preview', JSON.parse(body))
        .then((r) => {
          if (!live) return;
          setError(null);
          if (r.kind === 'redirect' && r.location?.startsWith('/')) {
            setPath(r.location);
            setTyped(r.location);
          } else setHtml(r.kind === 'page' && r.html ? r.html : '<p>This address is gone (410).</p>');
        })
        .catch((e) => live && setError(errorMessage(e)))
        .finally(() => live && setBusy(false));
    }, 350);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [body]);

  const go = (p: string, query: string | null = null) => {
    setPath(p);
    setTyped(query === null ? p : `${p}?q=${query}`);
    setQ(query);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-200 bg-white px-3 py-2">
        <button
          type="button"
          aria-label="Home page"
          title="Home page"
          className={ICON_BUTTON}
          onClick={() => go('/')}
        >
          <House className="size-4" />
        </button>
        <form
          className="flex min-w-40 flex-1 gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            const [p, query] = typed.split('?q=');
            go(p?.startsWith('/') ? p : `/${p ?? ''}`, query ?? null);
          }}
        >
          <Input
            aria-label="Preview path"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            className="h-8 max-w-sm"
          />
          <button type="submit" aria-label="Show this page" title="Show this page" className={ICON_BUTTON}>
            <ArrowRight className="size-4" />
          </button>
        </form>
        {busy && <Spinner />}
        <DevicePicker value={device} onChange={setDevice} />
      </div>
      {error && <p className="bg-white px-3 py-2 text-sm text-red-700">{error}</p>}
      <div className="flex min-h-0 flex-1 justify-center bg-zinc-100">
        <PageFrame
          html={html}
          title="Site preview"
          device={device}
          onLink={(p) => go(p)}
          onSearch={(query) => go('/search', query)}
        />
      </div>
    </div>
  );
}
