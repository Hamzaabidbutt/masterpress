/**
 * Escaping-by-default HTML templating. `html\`…\`` escapes every interpolated string and number;
 * only values wrapped in `raw()` (or returned by another `html` call) pass through. Arrays are joined.
 * `null`, `undefined` and `false` render nothing, so `${cond && html\`…\`}` works.
 */
import { escapeHtml } from '@masterpress/shared/util';

export class Raw {
  constructor(readonly s: string) {}
  toString(): string {
    return this.s;
  }
}

export type Value = Raw | string | number | null | undefined | false | readonly Value[];

export const raw = (s: string): Raw => new Raw(s);
export const esc = escapeHtml;

function emit(v: Value): string {
  if (v === null || v === undefined || v === false) return '';
  if (v instanceof Raw) return v.s;
  if (typeof v === 'string') return escapeHtml(v);
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  let out = '';
  for (const x of v) out += emit(x);
  return out;
}

export function html(strings: TemplateStringsArray, ...values: Value[]): Raw {
  let out = strings[0]!;
  for (let i = 0; i < values.length; i++) out += emit(values[i]!) + strings[i + 1]!;
  return new Raw(out);
}

/** Attribute list from an object: false/null/undefined skipped, true → bare attribute. */
export function attrs(a: Record<string, string | number | boolean | null | undefined>): Raw {
  let out = '';
  for (const k in a) {
    const v = a[k];
    if (v === false || v === null || v === undefined) continue;
    out += v === true ? ` ${k}` : ` ${k}="${escapeHtml(String(v))}"`;
  }
  return new Raw(out);
}

/** Class list: falsy entries dropped. */
export const cx = (...c: Array<string | false | null | undefined>) => c.filter(Boolean).join(' ');
