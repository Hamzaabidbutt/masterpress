/// <reference lib="webworker" />
import encodeAvif from '@jsquash/avif/encode.js';
import encodeWebp from '@jsquash/webp/encode.js';
import { dominantColor, type EncodeMessage, type VariantPlan } from './images';

declare const self: DedicatedWorkerGlobalScope;

function pixels(bitmap: ImageBitmap, w: number, h: number): ImageData {
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

self.onmessage = async (ev: MessageEvent<{ bitmap: ImageBitmap; plan: VariantPlan[] }>) => {
  const post = (m: EncodeMessage, transfer: Transferable[] = []) => self.postMessage(m, transfer);
  try {
    const { bitmap, plan } = ev.data;
    post({ kind: 'lqip', color: dominantColor(pixels(bitmap, 8, 8).data) });
    const cache = new Map<number, ImageData>();
    for (const p of plan) {
      let img = cache.get(p.w);
      if (!img) {
        img = pixels(bitmap, p.w, p.h);
        cache.set(p.w, img);
      }
      const data =
        p.fmt === 'avif'
          ? await encodeAvif(img, { quality: 55, speed: 8 })
          : await encodeWebp(img, { quality: 78 });
      post({ kind: 'variant', plan: p, data }, [data]);
    }
    post({ kind: 'done' });
  } catch (e) {
    post({ kind: 'error', message: e instanceof Error ? e.message : String(e) });
  }
};
