/**
 * A page rendered by the Worker, in a sandboxed srcdoc frame without scripts. The frame inherits the admin
 * CSP, which forbids inline <style>; the page's critical CSS is applied through a constructed stylesheet
 * instead (CSSOM is not subject to style-src).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { cx } from './ui';

export const DEVICES = [
  { key: 'desktop', label: 'Desktop', width: null },
  { key: 'tablet', label: 'Tablet', width: 820 },
  { key: 'mobile', label: 'Mobile', width: 390 },
] as const;
/** Narrower than this the theme shows its tablet layout, so "Desktop" is drawn this wide and scaled down. */
const DESKTOP_PX = 1280;
export type Device = (typeof DEVICES)[number]['key'];

/** Splits inline <style> blocks out of the page (applied via CSSOM) and drops scripts. */
export function splitPage(html: string): { html: string; css: string } {
  let css = '';
  const body = html
    .replace(/<style\b[^>]*>([\s\S]*?)<\/style>/g, (_m, c: string) => {
      css += c;
      return '';
    })
    .replace(/<script\b[\s\S]*?<\/script>/g, '');
  return { html: body, css };
}

export function DevicePicker({ value, onChange }: { value: Device; onChange: (d: Device) => void }) {
  return (
    <fieldset className="flex rounded-md border border-zinc-300 p-0.5" aria-label="Device">
      {DEVICES.map((d) => (
        <button
          key={d.key}
          type="button"
          aria-pressed={value === d.key}
          onClick={() => onChange(d.key)}
          className={cx(
            'rounded px-2 py-1 text-xs',
            value === d.key ? 'bg-zinc-900 text-white' : 'text-zinc-600 hover:bg-zinc-100',
          )}
        >
          {d.label}
        </button>
      ))}
    </fieldset>
  );
}

export function PageFrame({
  html,
  title,
  device,
  onLink,
  onSearch,
}: {
  /** The whole page, or undefined while the first one loads. */
  html: string | undefined;
  title: string;
  device: Device;
  /** A click on a link to a page of this site; without it links do nothing. */
  onLink?: (path: string) => void;
  onSearch?: (q: string) => void;
}) {
  const page = useMemo(() => (html === undefined ? null : splitPage(html)), [html]);
  const [room, setRoom] = useState<{ w: number; h: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!box.current) return;
    const o = new ResizeObserver(([e]) => e && setRoom({ w: e.contentRect.width, h: e.contentRect.height }));
    o.observe(box.current);
    return () => o.disconnect();
  }, []);
  const frame = useRef<HTMLIFrameElement>(null);
  const sheet = useRef<CSSStyleSheet | null>(null);
  /** Where the reader was: a re-render keeps the scroll position of the same page. */
  const scroll = useRef(0);
  const act = useRef({ onLink, onSearch });
  act.current = { onLink, onSearch };

  // Same HTML, new CSS: srcDoc does not change, so the frame does not reload; restyle it in place.
  const css = page?.css;
  useEffect(() => {
    if (
      css !== undefined &&
      sheet.current &&
      frame.current?.contentDocument?.adoptedStyleSheets.includes(sheet.current)
    )
      sheet.current.replaceSync(css);
  }, [css]);

  const onLoad = () => {
    const win = frame.current?.contentWindow as (Window & typeof globalThis) | null;
    const doc = frame.current?.contentDocument;
    if (!win || !doc || !page) return;
    const s = new win.CSSStyleSheet();
    s.replaceSync(page.css);
    doc.adoptedStyleSheets = [s];
    sheet.current = s;
    win.scrollTo(0, scroll.current);
    win.addEventListener('scroll', () => {
      scroll.current = win.scrollY;
    });
    doc.addEventListener('click', (e) => {
      const a = (e.target as Element | null)?.closest?.('a[href]');
      const href = a?.getAttribute('href') ?? '';
      if (!a || href.startsWith('#')) return;
      e.preventDefault();
      if (!href.startsWith('/') || href.startsWith('//') || !act.current.onLink) return;
      scroll.current = 0;
      act.current.onLink(href.split('#')[0]!.split('?')[0]!);
    });
    doc.addEventListener('submit', (e) => {
      e.preventDefault();
      const q = new FormData(e.target as HTMLFormElement).get('q');
      act.current.onSearch?.(typeof q === 'string' ? q : '');
    });
  };
  const wanted = DEVICES.find((d) => d.key === device)?.width ?? Math.max(room?.w ?? 0, DESKTOP_PX);
  const scale = room ? Math.min(1, room.w / wanted) : 1;
  return (
    <div ref={box} className="relative h-full w-full overflow-hidden">
      {page && room && (
        <iframe
          ref={frame}
          title={title}
          sandbox="allow-same-origin"
          srcDoc={page.html}
          onLoad={onLoad}
          className="absolute top-0 origin-top-left bg-white"
          style={{
            width: wanted,
            height: room.h / scale,
            left: (room.w - wanted * scale) / 2,
            transform: scale < 1 ? `scale(${scale})` : undefined,
          }}
        />
      )}
    </div>
  );
}
