import { createExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { adminApp } from '../../worker/src/api';
import { internalRequest } from '../../worker/src/api/context';
import { contentFromInput, docToMarkdown } from '../../worker/src/mcp/markdown';
import type { Principal } from '../../worker/src/oauth/tokens';
import { type Client, connect, worker } from './oauth';
import { signUp } from './users';

const MODERN = '2026-07-28';
let siteId: number;
let otherSite: number;
let editorRead: string;
let editorWrite: string;
let contributorWrite: string;

interface Rpc<T = Record<string, unknown>> {
  status: number;
  headers: Headers;
  body: {
    jsonrpc: string;
    id: unknown;
    result?: T;
    error?: { code: number; message: string; data?: unknown };
  } | null;
}

/** A modern (2026-07-28) request with its mirrored headers and _meta. */
async function modern<T = Record<string, unknown>>(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<Rpc<T>> {
  const h: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': MODERN,
    'mcp-method': method,
  };
  if (typeof params.name === 'string') h['mcp-name'] = params.name;
  const res = await worker('/mcp', {
    method: 'POST',
    headers: { ...h, ...headers },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
        },
      },
    }),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

async function legacy(token: string, body: Record<string, unknown>, version?: string): Promise<Rpc> {
  const h: Record<string, string> = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  if (version) h['mcp-protocol-version'] = version;
  const res = await worker('/mcp', {
    method: 'POST',
    headers: h,
    body: JSON.stringify({ jsonrpc: '2.0', ...body }),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}
async function call(token: string, name: string, args: Record<string, unknown>) {
  const r = await modern<ToolResult>(token, 'tools/call', { name, arguments: args });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body!.result!;
}
async function ok(token: string, name: string, args: Record<string, unknown>) {
  const r = await call(token, name, args);
  expect(r.isError, r.content[0]?.text).toBeFalsy();
  // Tool outputs are checked field by field below; a loose type keeps the assertions readable.
  // biome-ignore lint/suspicious/noExplicitAny: test helper
  return r.structuredContent as Record<string, any>;
}

beforeAll(async () => {
  const root = (await signUp({ email: 'mcp-root@example.com', isSuperadmin: true })).client;
  const mk = async (name: string, handle: string) =>
    (await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', { name, handle })).body.site
      .id;
  siteId = await mk('MCP Site', 'mcp-site');
  otherSite = await mk('MCP Other', 'mcp-other');
  const editor: Client = (await signUp({ email: 'mcp-editor@example.com', siteId, role: 'editor' })).client;
  const contributor: Client = (
    await signUp({ email: 'mcp-contrib@example.com', siteId, role: 'contributor' })
  ).client;
  editorRead = (await connect(editor, 'read')).access;
  editorWrite = (await connect(editor, 'write')).access;
  contributorWrite = (await connect(contributor, 'write')).access;
});

describe('transport', () => {
  it('asks for a token, pointing at the resource metadata', async () => {
    const res = await worker('/mcp', { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(
      'Bearer resource_metadata="https://admin.test/.well-known/oauth-protected-resource/mcp", scope="content:read content:write site:manage"',
    );
    const bad = await modern(`mp_at_${'x'.repeat(43)}`, 'tools/list');
    expect(bad.status).toBe(401);
    expect(bad.headers.get('www-authenticate')).toContain('error="invalid_token"');
    // A session cookie is not a token.
    const cookie = await worker('/mcp', {
      method: 'POST',
      headers: { cookie: '__Host-mp_sess=abc' },
      body: '{}',
    });
    expect(cookie.status).toBe(401);
  });

  it('refuses tokens issued for another resource (audience binding)', async () => {
    const editor = (await signUp({ email: 'mcp-aud@example.com', siteId, role: 'editor' })).client;
    const t = await connect(editor, 'read');
    expect((await modern(t.access, 'tools/list')).status).toBe(200);
    await env.DB.prepare(
      "UPDATE oauth_grants SET resource = 'https://other.test/mcp' WHERE id = (SELECT grant_id FROM oauth_tokens ORDER BY rowid DESC LIMIT 1)",
    ).run();
    const r = await modern(t.access, 'tools/list');
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  it('refuses GET and DELETE, foreign origins, and answers preflight', async () => {
    expect((await worker('/mcp')).status).toBe(405);
    expect((await worker('/mcp', { method: 'DELETE' })).status).toBe(405);
    const pre = await worker('/mcp', { method: 'OPTIONS' });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-headers')).toContain('mcp-protocol-version');
    const evil = await modern(editorRead, 'tools/list', {}, { origin: 'http://evil.example' });
    expect(evil.status).toBe(403);
    expect((await modern(editorRead, 'tools/list', {}, { origin: 'http://localhost:6274' })).status).toBe(
      200,
    );
  });

  it('serves modern clients statelessly, with discovery and strict header checks', async () => {
    const d = await modern(editorRead, 'server/discover');
    expect(d.status).toBe(200);
    expect(d.body!.result).toMatchObject({
      resultType: 'complete',
      supportedVersions: expect.arrayContaining([MODERN, '2025-11-25', '2025-06-18', '2025-03-26']),
      capabilities: { tools: {} },
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'masterPress' } },
      cacheScope: 'public',
    });
    expect(String(d.body!.result!.instructions)).toContain('list_sites');

    const mismatch = await modern(editorRead, 'tools/list', {}, { 'mcp-method': 'tools/call' });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body!.error!.code).toBe(-32020);
    const name = await modern(
      editorRead,
      'tools/call',
      { name: 'list_sites', arguments: {} },
      { 'mcp-name': 'get_post' },
    );
    expect(name.body!.error!.code).toBe(-32020);
    // Base64-sentinel names are decoded before comparing.
    const b64 = await modern(
      editorRead,
      'tools/call',
      { name: 'list_sites', arguments: {} },
      {
        'mcp-name': `=?base64?${btoa('list_sites')}?=`,
      },
    );
    expect(b64.status).toBe(200);
    const version = await modern(editorRead, 'tools/list', {}, { 'mcp-protocol-version': '2099-01-01' });
    expect(version.status).toBe(400);
    expect(version.body!.error).toMatchObject({ code: -32022, data: { requested: '2099-01-01' } });
    const unknown = await modern(editorRead, 'resources/list');
    expect(unknown.status).toBe(404);
    expect(unknown.body!.error!.code).toBe(-32601);
    expect((await modern(editorRead, 'ping')).status).toBe(404);
  });

  it('serves legacy clients after initialize, without sessions', async () => {
    const init = await legacy(editorRead, {
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old', version: '1' } },
    });
    expect(init.status).toBe(200);
    expect(init.body!.result).toMatchObject({
      protocolVersion: '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'masterPress' },
    });
    expect(init.headers.get('mcp-session-id')).toBeNull();
    const newer = await legacy(editorRead, {
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2030-01-01' },
    });
    expect((newer.body!.result as { protocolVersion: string }).protocolVersion).toBe('2025-11-25');
    const note = await legacy(editorRead, { method: 'notifications/initialized' }, '2025-06-18');
    expect(note.status).toBe(202);
    expect(note.body).toBeNull();
    expect((await legacy(editorRead, { id: 2, method: 'ping' }, '2025-06-18')).body!.result).toEqual({});
    // 2025-03-26 clients send no version header.
    const list = await legacy(editorRead, { id: 3, method: 'tools/list' });
    expect(list.status).toBe(200);
    expect(list.body!.result).not.toHaveProperty('resultType');
    const batch = await worker('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${editorRead}`, 'content-type': 'application/json' },
      body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]),
    });
    expect(batch.status).toBe(400);
  });
});

describe('scopes', () => {
  it('lists only what the grant allows, in a stable order', async () => {
    const read = await modern<{
      tools: { name: string; annotations: { readOnlyHint: boolean } }[];
      cacheScope: string;
    }>(editorRead, 'tools/list');
    const names = read.body!.result!.tools.map((t) => t.name);
    expect(names).toContain('get_post');
    expect(names).not.toContain('create_post');
    expect(read.body!.result!.tools.every((t) => t.annotations.readOnlyHint)).toBe(true);
    expect(read.body!.result!.cacheScope).toBe('private');
    const write = await modern<{ tools: { name: string; inputSchema: { type: string } }[] }>(
      editorWrite,
      'tools/list',
    );
    const all = write.body!.result!.tools;
    expect(all.map((t) => t.name)).toEqual(
      expect.arrayContaining(['create_post', 'update_post', 'trash_post']),
    );
    expect(all.every((t) => t.inputSchema.type === 'object')).toBe(true);
    expect(
      (await modern<{ tools: { name: string }[] }>(editorWrite, 'tools/list')).body!.result!.tools.map(
        (t) => t.name,
      ),
    ).toEqual(all.map((t) => t.name));
  });

  it('asks a read-only connection to step up before writing', async () => {
    const r = await modern(editorRead, 'tools/call', {
      name: 'create_post',
      arguments: { site: siteId, title: 'x', content: 'y' },
    });
    expect(r.status).toBe(403);
    expect(r.headers.get('www-authenticate')).toContain('error="insufficient_scope"');
    const unknownTool = await modern(editorRead, 'tools/call', { name: 'drop_database', arguments: {} });
    expect(unknownTool.status).toBe(200);
    expect(unknownTool.body!.error!.code).toBe(-32602);
  });

  it('keeps connected apps inside site content', async () => {
    const p: Principal = {
      grantId: 1,
      userId: 1,
      email: 'x@example.com',
      displayName: 'x',
      isSuperadmin: true,
      scopes: ['content:read', 'content:write'],
      resource: 'https://admin.test/mcp',
      clientId: 'c',
      clientName: 'c',
    };
    const ctx = createExecutionContext();
    const go = (path: string, method = 'GET') =>
      adminApp.fetch(internalRequest(`https://admin.test${path}`, { method }, p), env, ctx);
    expect((await go('/api/v1/network/sites')).status).toBe(403);
    expect((await go('/api/v1/oauth/grants')).status).toBe(403);
    expect((await go('/api/v1/auth/passkeys')).status).toBe(403);
    expect((await go('/api/v1/auth/me')).status).toBe(200);
    // A read-only principal can't write even where it may read.
    const ro = { ...p, scopes: ['content:read'] as Principal['scopes'] };
    const res = await adminApp.fetch(
      internalRequest(
        'https://admin.test/api/v1/site/posts',
        { method: 'POST', headers: { 'x-mp-site': String(siteId) } },
        ro,
      ),
      env,
      ctx,
    );
    expect(res.status).toBe(403);
    // And an ordinary request with the same shape still needs CSRF and a session.
    const plain = await adminApp.fetch(new Request('https://admin.test/api/v1/auth/me'), env, ctx);
    expect(plain.status).toBe(401);
  });
});

describe('tools', () => {
  it('lists sites and describes one', async () => {
    const s = await ok(editorRead, 'list_sites', {});
    expect(s.sites).toEqual([expect.objectContaining({ id: siteId, name: 'MCP Site', role: 'editor' })]);
    const d = await ok(editorRead, 'describe_site', { site: siteId });
    expect(d.name).toBe('MCP Site');
    expect(d.types.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(['post', 'page']));
    expect(d.taxonomies.map((t: { name: string }) => t.name)).toEqual(
      expect.arrayContaining(['category', 'post_tag']),
    );
    // Not a member: same answer as a missing site.
    const other = await call(editorRead, 'describe_site', { site: otherSite });
    expect(other.isError).toBe(true);
    expect(other.content[0]!.text).toMatch(/not found/i);
  });

  it('writes Markdown, reads it back, updates only what changes, and publishes', async () => {
    const tag = await ok(editorWrite, 'create_term', { site: siteId, taxonomy: 'post_tag', name: 'Agents' });
    expect(tag.id).toBeTypeOf('number');
    const md = [
      'Intro with **bold**, _italic_ and a [link](https://example.com/page).',
      '',
      '## Setup steps',
      '',
      '1. First',
      '2. Second',
      '',
      '```ts',
      'const x = 1;',
      '```',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
    ].join('\n');
    const created = await ok(editorWrite, 'create_post', {
      site: siteId,
      title: 'Written by an agent',
      content: md,
      termIds: [tag.id],
      seo: { description: 'A post an AI app wrote.', focusKeyword: 'agent' },
    });
    expect(created).toMatchObject({ status: 'draft', slug: 'written-by-an-agent', path: null });
    const id = created.id as number;

    const read = await ok(editorRead, 'get_post', { site: siteId, id });
    expect(read.content).toContain('**bold**');
    expect(read.content).toContain('[link](https://example.com/page)');
    expect(read.content).toContain('## Setup steps');
    expect(read.content).toContain('1. First');
    expect(read.content).toContain('```ts\nconst x = 1;\n```');
    expect(read.content).toContain('| A | B |');
    expect(read.termIds).toContain(tag.id);
    expect(read.seo).toMatchObject({ description: 'A post an AI app wrote.', focusKeyword: 'agent' });
    const html = await ok(editorRead, 'get_post', { site: siteId, id, format: 'html' });
    expect(html.content).toContain('<strong>bold</strong>');
    const json = await ok(editorRead, 'get_post', { site: siteId, id, format: 'json' });
    expect(json.content.type).toBe('doc');

    // Title only: content, terms and SEO stay.
    const renamed = await ok(editorWrite, 'update_post', { site: siteId, id, title: 'Renamed by an agent' });
    expect(renamed.slug).toBe('written-by-an-agent');
    const after = await ok(editorRead, 'get_post', { site: siteId, id });
    expect(after.title).toBe('Renamed by an agent');
    expect(after.content).toBe(read.content);
    expect(after.termIds).toEqual(read.termIds);
    expect(after.seo).toMatchObject({ focusKeyword: 'agent' });

    // A stale expectedUpdatedAt fails instead of overwriting.
    const stale = await call(editorWrite, 'update_post', {
      site: siteId,
      id,
      title: 'x',
      expectedUpdatedAt: '2001-01-01T00:00:00Z',
    });
    expect(stale.isError).toBe(true);

    const pub = await ok(editorWrite, 'update_post', { site: siteId, id, status: 'published' });
    expect(pub.status).toBe('published');
    expect(pub.path).toBe('/written-by-an-agent');
    const listed = await ok(editorRead, 'list_posts', { site: siteId, status: 'published' });
    expect(listed.posts.map((p: { id: number }) => p.id)).toContain(id);

    const seo = await ok(editorRead, 'analyze_seo', { site: siteId, id });
    expect(seo.keyword).toBe('agent');
    expect(seo.seoScore).toBeTypeOf('number');
    expect(seo.checks.length).toBeGreaterThan(3);

    const audit = await env.DB.prepare(
      "SELECT COUNT(*) n FROM audit_log WHERE site_id = ? AND entity_type = 'post' AND entity_id = ?",
    )
      .bind(siteId, String(id))
      .first<{ n: number }>();
    expect(audit!.n).toBeGreaterThan(0);

    const trashed = await ok(editorWrite, 'trash_post', { site: siteId, id });
    expect(trashed.trashed).toBe(true);
    const gone = await ok(editorRead, 'list_posts', { site: siteId, status: 'published' });
    expect(gone.posts.map((p: { id: number }) => p.id)).not.toContain(id);
  });

  it('keeps each user’s role: a contributor can draft but not publish', async () => {
    const draft = await ok(contributorWrite, 'create_post', {
      site: siteId,
      title: 'Contributor draft',
      content: 'Hello',
    });
    expect(draft.status).toBe('draft');
    const pub = await call(contributorWrite, 'create_post', {
      site: siteId,
      title: 'Contributor publish',
      content: 'Hello',
      status: 'published',
    });
    expect(pub.isError).toBe(true);
    expect(pub.content[0]!.text).toMatch(/cannot publish/i);
    const redirect = await call(contributorWrite, 'create_redirect', {
      site: siteId,
      source: '/x/',
      target: '/y/',
    });
    expect(redirect.isError).toBe(true);
  });

  it('creates redirects and lists 404s', async () => {
    const r = await ok(editorWrite, 'create_redirect', {
      site: siteId,
      source: '/old-agent/',
      target: '/new-agent/',
    });
    expect(r.redirect).toMatchObject({ source: '/old-agent', target: '/new-agent', status: 301 });
    const list = await ok(editorRead, 'list_redirects', { site: siteId, search: 'agent' });
    expect(list.total).toBeGreaterThanOrEqual(1);
    const nf = await ok(editorRead, 'list_not_found', { site: siteId });
    expect(nf).toHaveProperty('items');
  });

  it('reports bad arguments as tool errors the model can fix', async () => {
    const r = await call(editorWrite, 'get_post', { site: siteId, id: '../../network' });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/Invalid arguments: id/);
    const fmt = await call(editorWrite, 'create_post', {
      site: siteId,
      title: 't',
      content: { nope: 1 },
      format: 'json',
    });
    expect(fmt.isError).toBe(true);
  });
});

describe('markdown', () => {
  it('round-trips the common blocks', () => {
    const md =
      '# Title\n\nA *b* **c** `d` ~~e~~ [f](https://x.example/ "t")\n\n> quote\n\n- one\n- two\n  - nested\n\n---\n\n![alt](https://img.example/a.png)\n';
    const { doc } = contentFromInput('markdown', md);
    const out = docToMarkdown(doc);
    expect(out).toContain('_b_ **c** `d` ~~e~~ [f](https://x.example/)');
    expect(out).toContain('> quote');
    expect(out).toContain('- one\n- two');
    expect(out).toContain('---');
    expect(out).toContain('![alt](https://img.example/a.png)');
    // A second pass is stable.
    expect(docToMarkdown(contentFromInput('markdown', out).doc)).toBe(out);
  });

  it('drops scripts and does not treat brackets as shortcodes', () => {
    const { doc, warnings } = contentFromInput(
      'markdown',
      'Hi [gallery ids="1"]\n\n<script>alert(1)</script>\n\n<iframe src="https://x"></iframe>',
    );
    const text = JSON.stringify(doc);
    expect(text).not.toContain('alert');
    expect(text).toContain('[gallery ids=');
    expect(Object.keys(warnings).length).toBeGreaterThan(0);
  });

  it('renders editor-only blocks readably', () => {
    const md = docToMarkdown({
      type: 'doc',
      content: [
        {
          type: 'callout',
          attrs: { variant: 'warning' },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Careful' }] }],
        },
        { type: 'button', attrs: { href: 'https://x.example', label: 'Go' } },
        {
          type: 'faq',
          content: [
            {
              type: 'faqItem',
              attrs: { question: 'Why?' },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Because' }] }],
            },
          ],
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'a*b_c' }] },
      ],
    });
    // Blocks Markdown has no syntax for come out as HTML, so writing the text back keeps them.
    expect(md).toContain('mp-callout--warning');
    expect(md).toContain('Careful');
    const again = contentFromInput('markdown', md).doc as { content: Array<{ type: string }> };
    expect(again.content.map((n) => n.type)).toEqual(['callout', 'button', 'faq', 'paragraph']);
    expect(md).toContain('a\\*b\\_c');
  });
});
