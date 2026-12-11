/**
 * Browser-side image pipeline (ARCHITECTURE §2 "Images"). The Worker never decodes or resizes images:
 * the browser makes AVIF + WebP variants at the standard widths and a dominant-color placeholder, then
 * sends everything in ONE multipart request.
 */
import { MAX_ORIGINAL_BYTES, VARIANT_WIDTHS, type VariantFormat } from '@masterpress/shared/media';

/** Raster formats we re-encode. GIF is kept as-is (animation); anything else uploads without variants. */
export const ENCODABLE = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif']);
export const VARIANT_FORMATS_OUT: readonly VariantFormat[] = ['avif', 'webp'];
export const MAX_DIMENSION = 1920;

export interface VariantPlan {
  w: number;
  h: number;
  fmt: VariantFormat;
}

/** Standard widths below the source width, plus the source width itself when it is smaller than the cap. */
export function planVariants(
  width: number,
  height: number,
  formats: readonly VariantFormat[] = VARIANT_FORMATS_OUT,
): VariantPlan[] {
  if (width <= 0 || height <= 0) return [];
  const widths: number[] = VARIANT_WIDTHS.filter((w) => w < width);
  const top = Math.min(width, MAX_DIMENSION);
  if (!widths.includes(top)) widths.push(top);
  return widths.flatMap((w) =>
    formats.map((fmt) => ({ w, h: Math.max(1, Math.round((height * w) / width)), fmt })),
  );
}

/** Average color of RGBA pixels as #rrggbb (cheap placeholder; no inline image data needed). */
export function dominantColor(rgba: Uint8ClampedArray): string {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const a = rgba[i + 3]!;
    if (a < 16) continue;
    r += rgba[i]!;
    g += rgba[i + 1]!;
    b += rgba[i + 2]!;
    n++;
  }
  if (!n) return '#ffffff';
  const hex = (v: number) =>
    Math.round(v / n)
      .toString(16)
      .padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

export interface UploadMeta {
  filename: string;
  alt?: string;
  title?: string;
  caption?: string;
  width?: number;
  height?: number;
  lqip?: string;
}
export interface EncodedVariant extends VariantPlan {
  blob: Blob;
}

export function buildUploadForm(meta: UploadMeta, original: Blob, variants: EncodedVariant[]): FormData {
  const f = new FormData();
  f.set(
    'meta',
    JSON.stringify({
      ...meta,
      variants: variants.map((v, i) => ({ part: `v${i}`, w: v.w, h: v.h, fmt: v.fmt })),
    }),
  );
  f.set('original', original, meta.filename);
  variants.forEach((v, i) => {
    f.set(`v${i}`, v.blob, `${v.w}.${v.fmt}`);
  });
  return f;
}

export function preflight(file: File): string | null {
  if (file.size > MAX_ORIGINAL_BYTES) return `${file.name} is larger than 20 MB`;
  if (file.type === 'image/svg+xml') return 'SVG files are not allowed (they can carry scripts)';
  return null;
}

/** Encodes variants in a Web Worker (WASM encoders stay off the main thread). */
export async function encodeVariants(
  file: File,
  onProgress?: (done: number, total: number) => void,
): Promise<{ variants: EncodedVariant[]; width: number; height: number; lqip: string } | null> {
  if (!ENCODABLE.has(file.type)) return null;
  const bitmap = await createImageBitmap(file);
  const { width, height } = bitmap;
  const plan = planVariants(width, height);
  const worker = new Worker(new URL('./encode.worker.ts', import.meta.url), { type: 'module' });
  try {
    const variants: EncodedVariant[] = [];
    let lqip = '#ffffff';
    await new Promise<void>((resolve, reject) => {
      worker.onmessage = (ev: MessageEvent<EncodeMessage>) => {
        const m = ev.data;
        if (m.kind === 'variant') {
          variants.push({ ...m.plan, blob: new Blob([m.data], { type: `image/${m.plan.fmt}` }) });
          onProgress?.(variants.length, plan.length);
        } else if (m.kind === 'lqip') lqip = m.color;
        else if (m.kind === 'done') resolve();
        else reject(new Error(m.message));
      };
      worker.onerror = (e) => reject(new Error(e.message));
      worker.postMessage({ bitmap, plan }, [bitmap]);
    });
    return { variants, width, height, lqip };
  } finally {
    worker.terminate();
  }
}

export type EncodeMessage =
  | { kind: 'variant'; plan: VariantPlan; data: ArrayBuffer }
  | { kind: 'lqip'; color: string }
  | { kind: 'done' }
  | { kind: 'error'; message: string };
