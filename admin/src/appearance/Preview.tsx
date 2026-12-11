/**
 * Live preview of the draft theme: the Worker renders a real page with the draft (nothing is saved),
 * shown in a sandboxed srcdoc frame with scripts disabled.
 *
 * A srcdoc frame inherits the admin CSP, which forbids inline <style>; the page's critical CSS is applied
 * through a constructed stylesheet instead (CSSOM is not subject to style-src). Links and the search form
 * inside the frame navigate the preview, never the admin.
 */
import { useEffect, useRef, useState } from 'react';
import { Button, cx, Input, Spinner } from '../components/ui';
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

const DEVICES = [
  { key: 'desktop', label: 'Desktop', width: null },
  { key: 'tablet', label: 'Tablet', width: 820 },
  { key: 'mobile', label: 'Mobile', width: 390 },
] as const;
type Device = (typeof DEVICES)[number]['key'];

/** Splits inline <style> blocks out of the page (applied via CSSOM) and drops scripts. */
export function splitPage(html: string): { html: string; css: string } {
  let css = '';
  const body = html
    .replace(/<style>([\s\S]*?)<\/style>/g, (_m, c: string) => {
      css += c;
      return '';
    })
    .replace(/<script\b[\s\S]*?<\/script>/g, '');
  return { html: body, css };
}

export function Preview({ draft, initialPath = '/' }: { draft: Draft; initialPath?: string }) {
  const [path, setPath] = useState(initialPath);
  const [q, setQ] = useState<string | null>(null);
  const [typed, setTyped] = useState(initialPath);
  const [device, setDevice] = useState<Device>('desktop');
  const [page, setPage] = useState<{ html: string; css: string; status: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  /** The frame's constructed stylesheet: CSS-only changes (colours, sizes) update it without a reload. */
  const sheetRef = useRef<CSSStyleSheet | null>(null);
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
          } else if (r.kind === 'page' && r.html) setPage({ ...splitPage(r.html), status: r.status });
          else setPage({ html: '<p>This URL is gone (410).</p>', css: '', status: 410 });
        })
        .catch((e) => live && setError(errorMessage(e)))
        .finally(() => live && setBusy(false));
    }, 350);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [body]);

  // Same HTML, new CSS: srcDoc does not change, so the frame does not reload; restyle it in place.
  const css = page?.css;
  useEffect(() => {
    if (
      css !== undefined &&
      sheetRef.current &&
      frame.current?.contentDocument?.adoptedStyleSheets.includes(sheetRef.current)
    )
      sheetRef.current.replaceSync(css);
  }, [css]);

  const go = (p: string, query: string | null = null) => {
    setPath(p);
    setTyped(query === null ? p : `${p}?q=${query}`);
    setQ(query);
  };

  const onLoad = () => {
    const win = frame.current?.contentWindow as (Window & typeof globalThis) | null;
    const doc = frame.current?.contentDocument;
    if (!win || !doc || !page) return;
    const sheet = new win.CSSStyleSheet();
    sheet.replaceSync(page.css);
    doc.adoptedStyleSheets = [sheet];
    sheetRef.current = sheet;
    doc.addEventListener('click', (e) => {
      const a = (e.target as Element | null)?.closest?.('a[href]');
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute('href') ?? '';
      if (href.startsWith('/') && !href.startsWith('//')) go(href.split('#')[0]!.split('?')[0]!);
    });
    doc.addEventListener('submit', (e) => {
      e.preventDefault();
      const form = e.target as HTMLFormElement;
      const v = new FormData(form).get('q');
      go('/search', typeof v === 'string' ? v : '');
    });
  };

  const width = DEVICES.find((d) => d.key === device)?.width;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <form
          className="flex min-w-48 flex-1 gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const [p, query] = typed.split('?q=');
            go(p?.startsWith('/') ? p : `/${p ?? ''}`, query ?? null);
          }}
        >
          <label htmlFor="preview-path" className="sr-only">
            Preview path
          </label>
          <Input id="preview-path" value={typed} onChange={(e) => setTyped(e.target.value)} className="h-8" />
          <Button type="submit" size="sm" variant="secondary">
            Go
          </Button>
        </form>
        <fieldset className="flex rounded-md border border-zinc-300 p-0.5" aria-label="Device">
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
        {busy && <Spinner />}
      </div>
      {error && <p className="text-sm text-red-700">{error}</p>}
      <div className="flex min-h-0 flex-1 justify-center overflow-auto rounded-lg border border-zinc-200 bg-zinc-100">
        {page && (
          <iframe
            ref={frame}
            title="Site preview"
            sandbox="allow-same-origin"
            srcDoc={page.html}
            onLoad={onLoad}
            className="h-full min-h-[600px] bg-white"
            style={{ width: width ? `${width}px` : '100%' }}
          />
        )}
      </div>
    </div>
  );
}
