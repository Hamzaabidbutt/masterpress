/**
 * Customizer → CSS custom properties. Output is a few hundred bytes, inlined in <head> (the page's
 * only inline style; its hash goes in the CSP). Header/footer row variables are appended per layout.
 */
import {
  type ColorRef,
  type Customizer,
  FONT_STACKS,
  type FooterData,
  type HeaderData,
  type HeaderRow,
  ROWS,
  type RowName,
} from './schema';

export function colorValue(c: ColorRef | undefined): string | null {
  if (!c) return null;
  return c.startsWith('#') ? c.toLowerCase() : `var(--${c})`;
}

const px = (n: number) => `${Math.round(n * 100) / 100}px`;

/** Fluid size between 360px and 1200px viewports. */
function fluid(min: number, max: number): string {
  if (max - min < 0.5) return px(max);
  const slope = (max - min) / 840;
  const intercept = min - slope * 360;
  return `clamp(${px(min)},${px(intercept)} + ${Math.round(slope * 10000) / 100}vw,${px(max)})`;
}

export function customizerCss(c: Customizer): string {
  const { colors: k, typography: t, layout: l } = c;
  let css = ':root{';
  k.palette.forEach((v, i) => {
    css += `--p${i + 1}:${v};`;
  });
  css += `--link:${colorValue(k.link) ?? 'var(--p1)'};--link-h:${colorValue(k.linkHover) ?? 'var(--p2)'};`;
  css += `--btn-bg:${colorValue(k.buttonBg) ?? 'var(--p1)'};--btn-fg:${colorValue(k.buttonText) ?? 'var(--p9)'};`;
  css += `--font:${FONT_STACKS[t.body]};--font-h:${FONT_STACKS[t.heading]};`;
  css += `--fs:${px(t.baseSize)};--lh:${t.lineHeight};--hw:${t.headingWeight};`;
  const sizes = [4, 3, 2, 1, 0.5, 0];
  sizes.forEach((n, i) => {
    const max = t.baseSize * t.scale ** n;
    const min = t.baseSize * t.scale ** (n * 0.6);
    css += `--h${i + 1}:${fluid(min, max)};`;
  });
  css += `--container:${px(l.container)};--narrow:${px(l.narrow)};--sidebar:${px(l.sidebar)};--gap:${px(l.gap)};--radius:${px(l.radius)}`;
  css += '}';
  if (k.darkMode === 'auto') {
    css += '@media (prefers-color-scheme:dark){:root{color-scheme:dark;';
    k.dark.forEach((v, i) => {
      css += `--p${i + 1}:${v};`;
    });
    css += '}}';
  }
  return css;
}

function rowVars(sel: string, r: Pick<HeaderRow, 'background' | 'text'> & { height?: number }): string {
  let v = '';
  if (r.height !== undefined) v += `--rh:${r.height}px;`;
  const bg = colorValue(r.background);
  const fg = colorValue(r.text);
  if (bg) v += `--row-bg:${bg};`;
  if (fg) v += `--row-fg:${fg};`;
  return v ? `${sel}{${v}}` : '';
}

const rowUsed = (r: HeaderRow) => Object.values(r.slots).some((x) => x.length > 0);

/** Height of the rendered rows, and the sticky offset that keeps the chosen row pinned. */
function headerMetrics(set: HeaderData['desktop'], sticky: HeaderData['sticky']) {
  const h = (n: RowName) => (rowUsed(set[n]) ? set[n].height : 0);
  const total = h('top') + h('main') + h('bottom');
  const st = sticky === 'main' ? -h('top') : sticky === 'bottom' ? -(h('top') + h('main')) : 0;
  return { total, st };
}

/** Row heights and colours of the header and footer actually used on the page, plus logo width. */
export function layoutCss(header: HeaderData | null, footer: FooterData | null, logoWidth = 160): string {
  let css = `:root{--logo-w:${logoWidth}px}`;
  if (header) {
    for (const r of ROWS) {
      css += rowVars(`.hd-d .hr-${r}`, header.desktop[r]);
      css += rowVars(`.hd-m .hr-${r}`, header.mobile[r]);
    }
    const d = headerMetrics(header.desktop, header.sticky);
    const m = headerMetrics(header.mobile, header.sticky);
    css += `.site-header{--st:${d.st}px}body{--hh:${d.total}px}`;
    css += `@media (max-width:1023.98px){.site-header{--st:${m.st}px}body{--hh:${m.total}px}}`;
  }
  if (footer) for (const r of ROWS) css += rowVars(`.fr-${r}`, footer[r]);
  return css;
}
