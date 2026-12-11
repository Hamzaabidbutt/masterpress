import { describe, expect, it } from 'vitest';
import { buildUploadForm, dominantColor, planVariants, preflight } from '../src/lib/images';

describe('planVariants', () => {
  it('uses standard widths below the source, plus the capped source width', () => {
    const p = planVariants(1000, 500);
    expect([...new Set(p.map((v) => v.w))]).toEqual([320, 640, 960, 1000]);
    expect(p.filter((v) => v.w === 640).map((v) => v.fmt)).toEqual(['avif', 'webp']);
    expect(p.find((v) => v.w === 640)!.h).toBe(320);
  });
  it('caps large images at 1920 and never upscales small ones', () => {
    expect([...new Set(planVariants(4000, 3000).map((v) => v.w))]).toEqual([320, 640, 960, 1280, 1920]);
    expect(planVariants(200, 100).map((v) => v.w)).toEqual([200, 200]);
    expect(planVariants(0, 10)).toEqual([]);
  });
});

describe('dominantColor', () => {
  it('averages opaque pixels and ignores transparent ones', () => {
    const px = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255, 9, 9, 9, 0]);
    expect(dominantColor(px)).toBe('#800080');
    expect(dominantColor(new Uint8ClampedArray([1, 2, 3, 0]))).toBe('#ffffff');
  });
});

describe('upload form', () => {
  it('numbers variant parts and describes them in meta', () => {
    const f = buildUploadForm({ filename: 'a.jpg', alt: 'A' }, new Blob(['x']), [
      { w: 320, h: 160, fmt: 'avif', blob: new Blob(['a']) },
      { w: 320, h: 160, fmt: 'webp', blob: new Blob(['w']) },
    ]);
    const meta = JSON.parse(String(f.get('meta')));
    expect(meta.variants).toEqual([
      { part: 'v0', w: 320, h: 160, fmt: 'avif' },
      { part: 'v1', w: 320, h: 160, fmt: 'webp' },
    ]);
    expect(f.get('v1')).toBeInstanceOf(Blob);
    expect(f.get('original')).toBeInstanceOf(Blob);
  });
  it('rejects SVG and oversized files before encoding', () => {
    expect(preflight(new File(['<svg/>'], 'x.svg', { type: 'image/svg+xml' }))).toMatch(/SVG/);
    expect(preflight(new File(['x'], 'x.jpg', { type: 'image/jpeg' }))).toBeNull();
  });
});
