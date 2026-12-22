/** Pixel size of an image from its first bytes (PNG, GIF, JPEG, WebP, AVIF); null when unknown. */
export function imageSize(b: Uint8Array): { width: number; height: number } | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tag = (o: number) => String.fromCharCode(b[o] ?? 0, b[o + 1] ?? 0, b[o + 2] ?? 0, b[o + 3] ?? 0);
  const ok = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : null);
  try {
    if (tag(1) === 'PNG\r') return ok(v.getUint32(16), v.getUint32(20));
    if (tag(0) === 'GIF8') return ok(v.getUint16(6, true), v.getUint16(8, true));
    if (tag(0) === 'RIFF' && tag(8) === 'WEBP') {
      if (tag(12) === 'VP8 ') return ok(v.getUint16(26, true) & 0x3fff, v.getUint16(28, true) & 0x3fff);
      if (tag(12) === 'VP8L') {
        const n = v.getUint32(21, true);
        return ok((n & 0x3fff) + 1, ((n >> 14) & 0x3fff) + 1);
      }
      if (tag(12) === 'VP8X')
        return ok(1 + (v.getUint32(24, true) & 0xffffff), 1 + (v.getUint32(26, true) >>> 8));
      return null;
    }
    if (tag(4) === 'ftyp') {
      // The first "ispe" property holds the size.
      for (let i = 8; i + 16 <= Math.min(b.length, 8192); i++)
        if (b[i] === 0x69 && tag(i) === 'ispe') return ok(v.getUint32(i + 8), v.getUint32(i + 12));
      return null;
    }
    if (b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) return null;
        const m = b[i + 1]!;
        if (m === 0xff) {
          i++;
          continue;
        }
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc)
          return ok(v.getUint16(i + 7), v.getUint16(i + 5));
        i += 2 + v.getUint16(i + 2);
      }
    }
  } catch {
    // Truncated header.
  }
  return null;
}
