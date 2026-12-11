/**
 * Admin API client. Every mutation carries `X-MP-Request: 1` (CSRF, with the SameSite=Strict session
 * cookie and the Origin check on the server). `X-MP-Bookmark` keeps D1 read-your-writes across requests.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

let currentSite: number | null = null;
let bookmark: string | null = sessionStorage.getItem('mp.bookmark');

export function setApiSite(id: number | null) {
  currentSite = id;
}

type Body = unknown;

export async function api<T = Record<string, unknown>>(
  method: string,
  path: string,
  body?: Body,
): Promise<T> {
  const headers: Record<string, string> = { 'x-mp-request': '1', accept: 'application/json' };
  if (currentSite) headers['x-mp-site'] = String(currentSite);
  if (bookmark) headers['x-mp-bookmark'] = bookmark;
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`/api/v1${path}`, { method, headers, body: payload, credentials: 'same-origin' });
  const bm = res.headers.get('x-mp-bookmark');
  if (bm) {
    bookmark = bm;
    sessionStorage.setItem('mp.bookmark', bm);
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new ApiError(res.status, String(data.error ?? res.statusText), data);
  return data as T;
}

/** An authenticated GET whose body is not JSON (a file); throws ApiError on failure. */
export async function getRaw(path: string, signal?: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = { 'x-mp-request': '1' };
  if (currentSite) headers['x-mp-site'] = String(currentSite);
  if (bookmark) headers['x-mp-bookmark'] = bookmark;
  const res = await fetch(`/api/v1${path}`, { headers, credentials: 'same-origin', signal });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new ApiError(res.status, String(data.error ?? res.statusText), data);
  }
  return res;
}

/**
 * Downloads an authenticated file (the API needs the site/CSRF headers a plain link can't send) and
 * hands it to the browser as a normal download.
 */
export async function download(path: string, fallbackName: string): Promise<void> {
  const res = await getRaw(path);
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export const get = <T>(path: string) => api<T>('GET', path);
export const post = <T>(path: string, body?: Body) => api<T>('POST', path, body ?? {});
export const put = <T>(path: string, body: Body) => api<T>('PUT', path, body);
export const patch = <T>(path: string, body: Body) => api<T>('PATCH', path, body);
export const del = <T>(path: string) => api<T>('DELETE', path);

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    const fields = e.body.fields as Record<string, string> | undefined;
    if (fields)
      return `${e.message}: ${Object.entries(fields)
        .map(([k, v]) => `${k} – ${v}`)
        .join('; ')}`;
    const issues = e.body.issues as Array<{ path: string; message: string }> | undefined;
    if (issues?.length) return `${e.message}: ${issues.map((i) => `${i.path} ${i.message}`).join('; ')}`;
    return e.message;
  }
  return e instanceof Error ? e.message : String(e);
}
