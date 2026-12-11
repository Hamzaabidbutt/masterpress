/**
 * Search-result preview helpers. Google cuts titles and descriptions by rendered width, not by
 * characters, so the preview measures text in the result font (canvas when available, a per-glyph
 * estimate otherwise) and truncates at a word boundary with an ellipsis, as the results page does.
 */

export const TITLE_FONT = '20px Arial, sans-serif';
export const TITLE_MAX_PX = 600;
export const DESC_FONT = '14px Arial, sans-serif';
/** Two desktop lines of ~460 px. */
export const DESC_MAX_PX = 920;

let ctx: CanvasRenderingContext2D | null | undefined;
function canvas(): CanvasRenderingContext2D | null {
  if (ctx !== undefined) return ctx;
  try {
    ctx =
      typeof document === 'undefined' ? null : (document.createElement('canvas').getContext('2d') ?? null);
  } catch {
    ctx = null;
  }
  return ctx;
}

/** Arial advance widths in em for common glyph classes (fallback when there is no canvas). */
function estimate(text: string, px: number): number {
  let em = 0;
  for (const ch of text) {
    if (ch === ' ') em += 0.278;
    else if ("il.,:;|!'’`ìíj".includes(ch)) em += 0.24;
    else if ('ftrI()[]-/'.includes(ch)) em += 0.33;
    else if ('mwMW@'.includes(ch)) em += 0.87;
    else if (/[A-Z]/.test(ch)) em += 0.68;
    else if (/[　-鿿가-힯]/.test(ch)) em += 1;
    else em += 0.55;
  }
  return em * px;
}

export function textWidth(text: string, font: string): number {
  const c = canvas();
  if (c) {
    c.font = font;
    return c.measureText(text).width;
  }
  return estimate(text, Number.parseFloat(font) || 16);
}

export interface Truncated {
  text: string;
  truncated: boolean;
  width: number;
}

/** Longest word-boundary prefix that fits `maxPx` together with an ellipsis. */
export function truncateToWidth(text: string, font: string, maxPx: number): Truncated {
  const clean = text.replace(/\s+/g, ' ').trim();
  const width = textWidth(clean, font);
  if (width <= maxPx) return { text: clean, truncated: false, width };
  const words = clean.split(' ');
  let lo = 0;
  let hi = words.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textWidth(`${words.slice(0, mid).join(' ')} …`, font) <= maxPx) lo = mid;
    else hi = mid - 1;
  }
  // One very long word: cut by characters instead.
  let cut = words.slice(0, lo).join(' ');
  if (!cut) {
    let n = clean.length;
    while (n > 1 && textWidth(`${clean.slice(0, n)}…`, font) > maxPx) n--;
    cut = clean.slice(0, n);
  }
  return { text: `${cut.replace(/[\s,;:–-]+$/, '')} …`, truncated: true, width };
}

/** "example.com › blog › my-post" breadcrumb shown above a result. */
export function displayUrl(host: string, path: string): string {
  const parts = path.split('/').filter(Boolean).map(decodeURIComponentSafe);
  return [host, ...parts].join(' › ');
}
function decodeURIComponentSafe(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Description Google would likely show when none is set: the excerpt, else the opening text. */
export function fallbackDescription(excerpt: string, text: string): string {
  const src = (excerpt || text).replace(/\s+/g, ' ').trim();
  return src.length > 160 ? `${src.slice(0, 157).replace(/\s+\S*$/, '')}…` : src;
}
