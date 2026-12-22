/**
 * Media type detection by magic bytes (never trust the client's Content-Type or extension), and the
 * R2 key layout. Shared by the Worker (enforcement) and the admin (pre-checks before encoding).
 *
 * SVG, HTML and anything script-capable are deliberately NOT allowed: media is served from a public
 * bucket, and a sniffable document there would be stored XSS on the media origin.
 */
import { slugify } from '../util/html';

export type MediaKind = 'image' | 'video' | 'audio' | 'file';
export interface Sniffed {
  mime: string;
  ext: string;
  kind: MediaKind;
}

const ascii = (b: Uint8Array, from: number, len: number) =>
  String.fromCharCode(...b.subarray(from, from + len));

/** Needs the first 16 bytes. Returns null for anything not on the allow-list. */
export function sniff(head: Uint8Array): Sniffed | null {
  if (head.length < 12) return null;
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff)
    return { mime: 'image/jpeg', ext: 'jpg', kind: 'image' };
  if (head[0] === 0x89 && ascii(head, 1, 3) === 'PNG')
    return { mime: 'image/png', ext: 'png', kind: 'image' };
  if (ascii(head, 0, 4) === 'GIF8') return { mime: 'image/gif', ext: 'gif', kind: 'image' };
  if (ascii(head, 0, 4) === 'RIFF') {
    const t = ascii(head, 8, 4);
    if (t === 'WEBP') return { mime: 'image/webp', ext: 'webp', kind: 'image' };
    if (t === 'WAVE') return { mime: 'audio/wav', ext: 'wav', kind: 'audio' };
    return null;
  }
  if (ascii(head, 4, 4) === 'ftyp') {
    const brand = ascii(head, 8, 4);
    if (brand === 'avif' || brand === 'avis') return { mime: 'image/avif', ext: 'avif', kind: 'image' };
    if (/^(isom|iso2|mp41|mp42|avc1|M4V |dash)$/.test(brand))
      return { mime: 'video/mp4', ext: 'mp4', kind: 'video' };
    if (brand === 'M4A ') return { mime: 'audio/mp4', ext: 'm4a', kind: 'audio' };
    return null;
  }
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3)
    return { mime: 'video/webm', ext: 'webm', kind: 'video' };
  if (ascii(head, 0, 3) === 'ID3' || (head[0] === 0xff && (head[1]! & 0xe0) === 0xe0))
    return { mime: 'audio/mpeg', ext: 'mp3', kind: 'audio' };
  if (ascii(head, 0, 4) === 'OggS') return { mime: 'audio/ogg', ext: 'ogg', kind: 'audio' };
  if (ascii(head, 0, 5) === '%PDF-') return { mime: 'application/pdf', ext: 'pdf', kind: 'file' };
  return null;
}

/** Formats the browser may produce as responsive variants. */
export const VARIANT_FORMATS = ['avif', 'webp', 'jpeg', 'png'] as const;
export type VariantFormat = (typeof VARIANT_FORMATS)[number];
export const VARIANT_WIDTHS = [320, 640, 960, 1280, 1920] as const;
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_ORIGINAL_BYTES = 20 * 1024 * 1024;

const FMT_EXT: Record<VariantFormat, string> = { avif: 'avif', webp: 'webp', jpeg: 'jpg', png: 'png' };
export const formatMime = (f: VariantFormat) => `image/${f}`;

/**
 * R2 layout: `s/<site>/<yyyy>/<mm>/<rand>/<name>.<ext>` and `<name>-<w>.<fmt>` beside it.
 * The random directory makes keys unguessable and unique; the readable name helps image SEO.
 */
export function mediaPrefix(siteId: number, at: Date, rand: string): string {
  if (!Number.isSafeInteger(siteId) || siteId <= 0) throw new Error('invalid site id');
  if (!/^[a-f0-9]{8,32}$/.test(rand)) throw new Error('invalid random part');
  const y = at.getUTCFullYear();
  const m = String(at.getUTCMonth() + 1).padStart(2, '0');
  return `s/${siteId}/${y}/${m}/${rand}/`;
}

export function mediaBaseName(filename: string): string {
  return slugify(filename.replace(/\.[a-z0-9]{1,5}$/i, ''), 80) || 'file';
}

export const variantKey = (prefix: string, base: string, w: number, fmt: VariantFormat) =>
  `${prefix}${base}-${w}.${FMT_EXT[fmt]}`;
export const originalKey = (prefix: string, base: string, ext: string) => `${prefix}${base}.${ext}`;

/** True when a key belongs to the site (guards every R2 operation). */
export const isSiteKey = (siteId: number, key: string) => key.startsWith(`s/${siteId}/`);
export * from './size';
