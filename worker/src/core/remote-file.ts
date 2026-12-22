/** Fetches a file from another site for the importer and "add image from a link": public http(s) only. */
import { MAX_ORIGINAL_BYTES } from '@masterpress/shared/media';
import { HTTPException } from 'hono/http-exception';
import { blockedHost } from './links';

const MAX_HOPS = 4;
const bad = (message: string, status: 400 | 413 | 502 = 400) => new HTTPException(status, { message });

/** Follows redirects by hand so every hop is checked against private and local addresses. */
export async function fetchRemoteFile(raw: string, userAgent: string): Promise<Response> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw bad('Invalid URL');
  }
  for (let hop = 0; ; hop++) {
    if (
      !/^https?:$/.test(url.protocol) ||
      url.username ||
      url.password ||
      (url.port && url.port !== '80' && url.port !== '443') ||
      blockedHost(url.href)
    )
      throw bad('That address cannot be fetched');
    let res: Response;
    try {
      res = await fetch(url.href, {
        redirect: 'manual',
        headers: {
          'user-agent': userAgent,
          accept: 'image/*,video/*,audio/*,application/pdf;q=0.9,*/*;q=0.1',
        },
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw bad('That address did not answer', 502);
    }
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel();
      if (hop >= MAX_HOPS) throw bad('Too many redirects', 502);
      url = new URL(location, url);
      continue;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw bad(`The other site answered ${res.status}`, 502);
    }
    if (Number(res.headers.get('content-length') ?? 0) > MAX_ORIGINAL_BYTES) {
      await res.body.cancel();
      throw bad('File is larger than 20 MB', 413);
    }
    // Content-Length can be absent or wrong: the cap holds while streaming too.
    let seen = 0;
    const cap = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        seen += chunk.byteLength;
        if (seen > MAX_ORIGINAL_BYTES) ctl.error(new Error('File is larger than 20 MB'));
        else ctl.enqueue(chunk);
      },
    });
    return new Response(res.body.pipeThrough(cap), { headers: res.headers });
  }
}
