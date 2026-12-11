import { post } from './api';
import { buildUploadForm, encodeVariants, preflight } from './images';
import type { MediaItem } from './types';

/** Encode in the browser (when possible), then ONE multipart request. */
export async function uploadFile(
  file: File,
  onProgress?: (msg: string) => void,
  extra: { alt?: string; title?: string; caption?: string } = {},
): Promise<MediaItem> {
  const problem = preflight(file);
  if (problem) throw new Error(problem);
  onProgress?.(`Optimizing ${file.name}…`);
  let enc: Awaited<ReturnType<typeof encodeVariants>> = null;
  try {
    enc = await encodeVariants(file, (d, t) => onProgress?.(`Optimizing ${file.name} (${d}/${t})…`));
  } catch (e) {
    // Encoding is an optimization: fall back to the original alone (still sniffed server-side).
    console.warn('image encoding failed', e);
  }
  onProgress?.(`Uploading ${file.name}…`);
  const form = buildUploadForm(
    { filename: file.name, width: enc?.width, height: enc?.height, lqip: enc?.lqip, ...extra },
    file,
    enc?.variants ?? [],
  );
  return (await post<{ media: MediaItem }>('/site/media', form)).media;
}
