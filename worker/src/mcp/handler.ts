/**
 * The MCP endpoint, POST /mcp on the admin host: Streamable HTTP, JSON responses only (no SSE), no
 * sessions. Dual-era (docs/MCP.md):
 *
 *  - Modern (2026-07-28): stateless. Each request carries its protocol version in `_meta` and mirrors
 *    method and name in headers, which must match the body.
 *  - Legacy (2025-03-26 … 2025-11-25): an `initialize` handshake first. We keep no session, so the
 *    handshake only negotiates the version; every later request stands alone.
 *
 * Every request needs a bearer token from /oauth/token bound to this resource (RFC 8707). Tools run as
 * the user who approved the connection (see tools.ts).
 */
import type { Context } from 'hono';
import { type AppEnv, internalRequest } from '../api/context';
import { ALL_SCOPES, issuer, resourceUrl, sameResource } from '../oauth/config';
import { type Principal, verifyAccessToken } from '../oauth/tokens';
import { type ApiCall, ApiError, type ToolDef } from './kit';
import { inputSchema, TOOL_BY_NAME, TOOLS } from './tools';

export const MODERN_VERSIONS = ['2026-07-28'] as const;
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
const ALL_VERSIONS: readonly string[] = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];
const SERVER_INFO = { name: 'masterPress', title: 'masterPress', version: '1.0.0' };
/** Room for one 4 MB image as base64 (upload_media). */
const MAX_BODY = 6 * 1024 * 1024;
const LIST_TTL_MS = 3_600_000;

/** Per grant, per isolate: a runaway agent loop shouldn't burn the day's request budget. */
const RATE = { limit: 120, windowMs: 60_000 };
const rate = new Map<number, { start: number; n: number }>();

const ERR = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  HEADER_MISMATCH: -32020,
  UNSUPPORTED_VERSION: -32022,
} as const;

export const INSTRUCTIONS = `masterPress is a multi-site CMS. Tools act as the user who connected you, with their role on each site.
Start with list_sites; every other tool takes a site id. Call describe_site before writing, to learn its content types and taxonomies.
Content is Markdown by default. format "html" keeps sections, details, columns, buttons, classes and FAQ blocks; "json" is the exact editor document. New posts are drafts unless you set status.
update_post changes only the fields you pass. Prefer drafts and let the user publish unless they asked you to.
Use analyze_seo after writing to check the focus keyphrase, title and readability.
The whole site can be changed too: get_site_settings / update_site_settings (name, tagline, logo, favicon, front page), save_menu, get_theme, update_theme, set_custom_css, save_theme_part (header, footer, sidebar widgets), upload_media, set_site_code (analytics, ads). Read the current value before changing it, and check the result with render_page.
If a page looks out of date, call clear_cache.`;

type Id = string | number | null;
interface RpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

const rpcError = (id: Id, code: number, message: string, data?: unknown) => ({
  jsonrpc: '2.0' as const,
  id,
  error: data === undefined ? { code, message } : { code, message, data },
});
const rpcResult = (id: Id, result: unknown) => ({ jsonrpc: '2.0' as const, id, result });

/** MCP's Base64 sentinel for header values (=?base64?…?=). */
function decodeHeader(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const m = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(v);
  if (!m) return v;
  try {
    const bin = atob(m[1]!);
    return new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
  } catch {
    return undefined;
  }
}

/** Accept no Origin (non-browser clients), https origins, and http loopback (local tools). */
function originAllowed(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  try {
    const u = new URL(origin);
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

export function corsHeaders(h: Headers) {
  h.set('access-control-allow-origin', '*');
  h.set('access-control-allow-methods', 'POST, OPTIONS');
  h.set(
    'access-control-allow-headers',
    'authorization, content-type, accept, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id, last-event-id',
  );
  h.set('access-control-expose-headers', 'www-authenticate');
  h.set('access-control-max-age', '86400');
}

function json(body: unknown, status = 200, extra?: Record<string, string>): Response {
  const h = new Headers({ 'content-type': 'application/json' });
  corsHeaders(h);
  for (const [k, v] of Object.entries(extra ?? {})) h.set(k, v);
  return new Response(body === null ? null : JSON.stringify(body), { status, headers: h });
}

function challenge(
  c: Context<AppEnv>,
  error?: 'invalid_token' | 'insufficient_scope',
  scope?: string,
): string {
  const meta = `${issuer(c.env, c.req.url)}/.well-known/oauth-protected-resource/mcp`;
  let v = `Bearer resource_metadata="${meta}", scope="${scope ?? ALL_SCOPES.join(' ')}"`;
  if (error) v += `, error="${error}"`;
  return v;
}

function unauthorized(c: Context<AppEnv>, invalid: boolean, id: Id = null) {
  return json(
    rpcError(id, ERR.INVALID_REQUEST, invalid ? 'Invalid or expired access token' : 'Authorization required'),
    401,
    {
      'www-authenticate': challenge(c, invalid ? 'invalid_token' : undefined),
    },
  );
}

function toolList(p: Principal) {
  return TOOLS.filter((t) => p.scopes.includes(t.scope)).map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: inputSchema(t),
    annotations: { title: t.title, ...t.annotations },
  }));
}

function serverCapabilities() {
  return { tools: { listChanged: false } };
}

function limited(grantId: number): boolean {
  const now = Date.now();
  const r = rate.get(grantId);
  if (!r || now - r.start >= RATE.windowMs) {
    if (rate.size > 5000) rate.clear();
    rate.set(grantId, { start: now, n: 1 });
    return false;
  }
  return ++r.n > RATE.limit;
}

/** The admin API, called in-process as the principal. */
function apiCaller(c: Context<AppEnv>, p: Principal, dispatch: (req: Request) => Promise<Response>): ApiCall {
  const origin = new URL(c.req.url).origin;
  return async (method, path, opts = {}) => {
    const url = new URL(`/api/v1${opts.site ? '/site' : ''}${path}`, origin);
    for (const [k, v] of Object.entries(opts.query ?? {}))
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { accept: 'application/json' };
    if (opts.site) headers['x-mp-site'] = String(opts.site);
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    const res = await dispatch(
      internalRequest(
        url.toString(),
        { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) },
        p,
      ),
    );
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const d = data as { error?: string; issues?: { path: string; message: string }[] } | null;
      const detail = d?.issues?.map((i) => `${i.path || 'input'}: ${i.message}`).join('; ');
      throw new ApiError(res.status, [d?.error ?? `HTTP ${res.status}`, detail].filter(Boolean).join(' — '));
    }
    return data as never;
  };
}

async function callTool(
  c: Context<AppEnv>,
  p: Principal,
  dispatch: (req: Request) => Promise<Response>,
  tool: ToolDef,
  rawArgs: unknown,
) {
  const parsed = tool.input.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; ');
    return { isError: true, content: [{ type: 'text', text: `Invalid arguments: ${msg}` }] };
  }
  try {
    const data = await tool.run(apiCaller(c, p, dispatch), parsed.data as never);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data };
  } catch (e) {
    if (e instanceof ApiError) {
      const hint =
        e.status === 404
          ? ' (not found, or not visible to you)'
          : e.status === 403
            ? ' (your role on this site does not allow it)'
            : '';
      return { isError: true, content: [{ type: 'text', text: `${e.message}${hint}` }] };
    }
    if (e instanceof Error && !(e instanceof TypeError)) {
      // Content conversion and validation problems are the model's to fix.
      return { isError: true, content: [{ type: 'text', text: e.message }] };
    }
    throw e;
  }
}

export async function handleMcp(
  c: Context<AppEnv>,
  dispatch: (req: Request) => Promise<Response>,
): Promise<Response> {
  const method = c.req.method;
  if (method === 'OPTIONS') {
    const h = new Headers();
    corsHeaders(h);
    return new Response(null, { status: 204, headers: h });
  }
  if (!originAllowed(c.req.header('origin')))
    return json(rpcError(null, ERR.INVALID_REQUEST, 'Origin not allowed'), 403);
  if (method !== 'POST') return json(null, 405, { allow: 'POST, OPTIONS' });

  // ── authentication (before reading the body) ──
  const auth = c.req.header('authorization') ?? '';
  const token = /^Bearer\s+(\S+)$/i.exec(auth)?.[1];
  if (!token) return unauthorized(c, false);
  const db = c.env.DB.withSession('first-primary');
  const principal = await verifyAccessToken(db, token, (p) => c.executionCtx.waitUntil(p));
  if (!principal || !sameResource(principal.resource, resourceUrl(c.env, c.req.url)))
    return unauthorized(c, true);

  // ── body ──
  const len = Number(c.req.header('content-length') ?? 0);
  if (len > MAX_BODY) return json(rpcError(null, ERR.INVALID_REQUEST, 'Request too large'), 413);
  const buf = await c.req.arrayBuffer();
  if (buf.byteLength > MAX_BODY) return json(rpcError(null, ERR.INVALID_REQUEST, 'Request too large'), 413);
  let msg: RpcMessage;
  try {
    msg = JSON.parse(new TextDecoder().decode(buf)) as RpcMessage;
  } catch {
    return json(rpcError(null, ERR.PARSE, 'Parse error'), 400);
  }
  if (Array.isArray(msg)) return json(rpcError(null, ERR.INVALID_REQUEST, 'Batches are not supported'), 400);
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0')
    return json(rpcError(null, ERR.INVALID_REQUEST, 'Expected a JSON-RPC 2.0 message'), 400);
  // A response or notification from the client: nothing to answer.
  if (msg.method === undefined || msg.id === undefined || msg.id === null) {
    if (msg.method !== undefined && typeof msg.method !== 'string')
      return json(rpcError(null, ERR.INVALID_REQUEST, 'Invalid method'), 400);
    return json(null, 202);
  }
  const id = msg.id as Id;
  if ((typeof id !== 'string' && typeof id !== 'number') || typeof msg.method !== 'string')
    return json(rpcError(null, ERR.INVALID_REQUEST, 'Invalid request'), 400);
  const rpcMethod = msg.method;
  const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;

  // ── era and version ──
  const headerVersion = c.req.header('mcp-protocol-version');
  const meta = (params._meta && typeof params._meta === 'object' ? params._meta : {}) as Record<
    string,
    unknown
  >;
  const metaVersion = meta['io.modelcontextprotocol/protocolVersion'];

  if (rpcMethod === 'initialize') {
    // Legacy handshake. Answer with the client's version when we speak it, else our newest legacy one.
    const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
    const version = (LEGACY_VERSIONS as readonly string[]).includes(requested)
      ? requested
      : LEGACY_VERSIONS[0];
    return json(
      rpcResult(id, {
        protocolVersion: version,
        capabilities: serverCapabilities(),
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      }),
    );
  }

  let modern: boolean;
  if (headerVersion === undefined) {
    if (metaVersion !== undefined)
      return json(rpcError(id, ERR.HEADER_MISMATCH, 'MCP-Protocol-Version header is required'), 400);
    modern = false; // 2025-03-26 clients didn't send the header
  } else if (!ALL_VERSIONS.includes(headerVersion)) {
    return json(
      rpcError(id, ERR.UNSUPPORTED_VERSION, 'Unsupported protocol version', {
        supported: ALL_VERSIONS,
        requested: headerVersion,
      }),
      400,
    );
  } else {
    modern = (MODERN_VERSIONS as readonly string[]).includes(headerVersion);
  }

  if (modern) {
    if (metaVersion !== headerVersion)
      return json(
        rpcError(
          id,
          ERR.HEADER_MISMATCH,
          'Header mismatch: MCP-Protocol-Version does not match params._meta',
        ),
        400,
      );
    if (c.req.header('mcp-method') !== rpcMethod)
      return json(
        rpcError(id, ERR.HEADER_MISMATCH, 'Header mismatch: Mcp-Method does not match the body'),
        400,
      );
    if (rpcMethod === 'tools/call' || rpcMethod === 'resources/read' || rpcMethod === 'prompts/get') {
      const name = decodeHeader(c.req.header('mcp-name'));
      const bodyName = rpcMethod === 'resources/read' ? params.uri : params.name;
      if (name === undefined || name !== bodyName)
        return json(
          rpcError(id, ERR.HEADER_MISMATCH, 'Header mismatch: Mcp-Name does not match the body'),
          400,
        );
    }
  }
  const done = (result: Record<string, unknown>) =>
    json(rpcResult(id, modern ? { resultType: 'complete', ...result } : result));

  switch (rpcMethod) {
    case 'server/discover':
      return done({
        supportedVersions: ALL_VERSIONS,
        capabilities: serverCapabilities(),
        _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
        instructions: INSTRUCTIONS,
        ttlMs: LIST_TTL_MS,
        cacheScope: 'public',
      });
    case 'ping':
      if (modern) break;
      return done({});
    case 'tools/list':
      // The list depends on the token's scope, so it is private to this client.
      return done({
        tools: toolList(principal),
        ...(modern ? { ttlMs: LIST_TTL_MS, cacheScope: 'private' } : {}),
      });
    case 'tools/call': {
      const name = params.name;
      const tool = typeof name === 'string' ? TOOL_BY_NAME.get(name) : undefined;
      if (!tool) return json(rpcError(id, ERR.INVALID_PARAMS, `Unknown tool: ${String(name)}`));
      if (!principal.scopes.includes(tool.scope))
        return json(rpcError(id, ERR.INVALID_REQUEST, `${tool.name} needs the ${tool.scope} scope`), 403, {
          'www-authenticate': challenge(c, 'insufficient_scope', ALL_SCOPES.join(' ')),
        });
      if (limited(principal.grantId))
        return json(
          rpcResult(id, {
            ...(modern ? { resultType: 'complete' } : {}),
            isError: true,
            content: [
              { type: 'text', text: 'Too many tool calls in the last minute. Wait a little and try again.' },
            ],
          }),
        );
      return done(await callTool(c, principal, dispatch, tool, params.arguments));
    }
  }
  return json(rpcError(id, ERR.METHOD_NOT_FOUND, `Method not found: ${rpcMethod}`), modern ? 404 : 200);
}
