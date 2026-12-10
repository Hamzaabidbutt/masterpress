import { describe, expect, it } from 'vitest';
import { isSiteKey, mediaBaseName, mediaPrefix, sniff, variantKey } from '../src/media';

const b = (...parts: Array<number[] | string>) =>
  new Uint8Array([
    ...parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)),
    ...new Array(16).fill(0),
  ]);

describe('sniff', () => {
  it.each([
    [b([0xff, 0xd8, 0xff, 0xdb]), 'image/jpeg'],
    [b([0x89], 'PNG', [0x0d, 0x0a]), 'image/png'],
    [b('GIF89a'), 'image/gif'],
    [b('RIFF', [1, 2, 3, 4], 'WEBP'), 'image/webp'],
    [b([0, 0, 0, 0x20], 'ftypavif'), 'image/avif'],
    [b([0, 0, 0, 0x20], 'ftypisom'), 'video/mp4'],
    [b([0x1a, 0x45, 0xdf, 0xa3]), 'video/webm'],
    [b('ID3'), 'audio/mpeg'],
    [b('OggS'), 'audio/ogg'],
    [b('RIFF', [1, 2, 3, 4], 'WAVE'), 'audio/wav'],
    [b('%PDF-1.7'), 'application/pdf'],
  ])('detects %#', (head, mime) => {
    expect(sniff(head)?.mime).toBe(mime);
  });

  it('rejects SVG, HTML, text and short input', () => {
    expect(sniff(b('<svg xmlns="http://www.w3.org/2000/svg">'))).toBeNull();
    expect(sniff(b('<!doctype html><script>'))).toBeNull();
    expect(sniff(b('<?xml version="1.0"?><svg'))).toBeNull();
    expect(sniff(b('hello world'))).toBeNull();
    expect(sniff(new Uint8Array([0xff, 0xd8]))).toBeNull();
    expect(sniff(b([0, 0, 0, 0x20], 'ftypheic'))).toBeNull();
  });
});

describe('keys', () => {
  it('builds site-prefixed, SEO-readable keys', () => {
    const p = mediaPrefix(7, new Date(Date.UTC(2026, 11, 10)), 'a1b2c3d4e5f60718');
    expect(p).toBe('s/7/2026/12/a1b2c3d4e5f60718/');
    expect(variantKey(p, mediaBaseName('Café Terrace.JPEG'), 640, 'jpeg')).toBe(`${p}cafe-terrace-640.jpg`);
    expect(mediaBaseName('.jpg')).toBe('file');
    expect(isSiteKey(7, p)).toBe(true);
    expect(isSiteKey(70, p)).toBe(false);
    expect(() => mediaPrefix(0, new Date(), 'a1b2c3d4')).toThrow();
    expect(() => mediaPrefix(1, new Date(), '../../x')).toThrow();
  });
});
