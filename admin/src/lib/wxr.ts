import { parseWxr, type WxrData } from '@masterpress/shared/import';

export type WxrMessage = { data: WxrData } | { error: string };

/** WordPress exports are rarely above a few tens of MB; past this the tab would struggle. */
export const MAX_WXR_BYTES = 100 * 1024 * 1024;

/** Reads and parses a WXR file in a worker (falls back to the main thread where workers are unavailable). */
export async function parseWxrFile(file: File): Promise<WxrData> {
  if (file.size > MAX_WXR_BYTES)
    throw new Error(
      'This file is larger than 100 MB. Split the export in WordPress (Tools › Export, by post type or date) and import each part.',
    );
  const text = await file.text();
  let worker: Worker | null = null;
  try {
    if (typeof Worker !== 'undefined')
      worker = new Worker(new URL('./wxr.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    worker = null;
  }
  if (!worker) return parseWxr(text);
  const w = worker;
  return new Promise<WxrData>((resolve, reject) => {
    w.onmessage = (ev: MessageEvent<WxrMessage>) => {
      w.terminate();
      if ('error' in ev.data) reject(new Error(ev.data.error));
      else resolve(ev.data.data);
    };
    w.onerror = (e) => {
      w.terminate();
      reject(new Error(e.message || 'Could not read the file'));
    };
    w.postMessage(text);
  });
}
