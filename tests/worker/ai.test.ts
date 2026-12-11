/**
 * AI helper: off without the binding, capped per UTC day (counted before the model is called), both
 * response shapes parsed, output tidied, failures mapped to plain errors. The model is always a fake.
 */
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildMessages, firstJson, responseText, tidy } from '../../worker/src/api/ai';
import { utcDay } from '../../worker/src/core/usage';
import worker from '../../worker/src/index';
import { AdminClient } from './authenticator';
import { signUp } from './users';

type Client = Awaited<ReturnType<typeof signUp>>['client'];
let root: Client;
let contributor: Client;
let siteId: number;

interface Call {
  model: string;
  input: { messages: Array<{ role: string; content: string }>; max_tokens: number };
}
let calls: Call[] = [];
let answer: unknown = { response: '{"title":"Kites","description":"All about kites."}' };

const fakeAi = {
  run: async (model: string, input: Call['input']) => {
    calls.push({ model, input });
    if (answer instanceof Error) throw answer;
    return answer;
  },
};

/** A client whose requests reach the worker with extra bindings (the real env otherwise). */
function withEnv(from: Client, extra: Record<string, unknown>): Client {
  const c = new AdminClient({
    fetch: async (input: string, init?: RequestInit) => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(
        new Request(input, init) as Request<unknown, IncomingRequestCfProperties>,
        { ...env, ...extra } as typeof env,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      return res;
    },
  });
  for (const [k, v] of from.cookies) c.cookies.set(k, v);
  c.site = from.site;
  Object.defineProperty(c, 'ip', { value: from.ip });
  return c;
}

const today = () => utcDay(Math.floor(Date.now() / 1000));
const used = async () =>
  (
    await env.DB.prepare("SELECT value FROM usage_daily WHERE day = ? AND metric = 'ai.requests'")
      .bind(today())
      .first<{ value: number }>()
  )?.value ?? 0;

beforeAll(async () => {
  root = (await signUp({ email: 'root-ai@example.com', isSuperadmin: true })).client;
  siteId = (
    await root.json<{ site: { id: number } }>('POST', '/api/v1/network/sites', {
      name: 'AI Blog',
      handle: 'aiblog',
      primaryHostname: 'ai.test',
    })
  ).body.site.id;
  root.site = siteId;
  contributor = (await signUp({ email: 'ai-contrib@example.com', siteId, role: 'contributor' })).client;
  contributor.site = siteId;
});

beforeEach(async () => {
  calls = [];
  answer = { response: '{"title":"Kites","description":"All about kites."}' };
  await env.DB.prepare("DELETE FROM usage_daily WHERE metric = 'ai.requests'").run();
});

const body = {
  task: 'seo',
  title: 'Kite flying',
  text: 'How to fly a kite on a windy beach.',
  keyword: 'kite',
};

describe('AI helper', () => {
  it('is off without the AI binding', async () => {
    expect((await root.json('GET', '/api/v1/site/ai')).body).toEqual({ enabled: false });
    const r = await root.json('POST', '/api/v1/site/ai/suggest', body);
    expect(r.status).toBe(404);
    expect(await used()).toBe(0);
  });

  it('suggests an SEO title and description with the default free-plan model', async () => {
    const c = withEnv(root, { AI: fakeAi });
    const r = await c.json<{ title: string; description: string }>('POST', '/api/v1/site/ai/suggest', body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ title: 'Kites', description: 'All about kites.' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe('@cf/zai-org/glm-4.7-flash');
    expect(calls[0]!.input.max_tokens).toBeLessThanOrEqual(400);
    const user = calls[0]!.input.messages[1]!.content;
    expect(user).toContain('Focus keyphrase: kite');
    expect(user).toContain('How to fly a kite');
    expect(await used()).toBe(1);
    const status = await c.json('GET', '/api/v1/site/ai');
    expect(status.body).toEqual({ enabled: true, limit: 50, used: 1, remaining: 49 });
  });

  it('writes excerpts and accepts the chat-completions response shape', async () => {
    answer = {
      choices: [
        { message: { content: 'Sure!\n```json\n{"excerpt": "  “A short guide to kites.”  "}\n```' } },
      ],
    };
    const c = withEnv(contributor, { AI: fakeAi, AI_MODEL: '@cf/example/model' });
    const r = await c.json('POST', '/api/v1/site/ai/suggest', { ...body, task: 'excerpt' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ excerpt: 'A short guide to kites.' });
    expect(calls[0]!.model).toBe('@cf/example/model');
  });

  it('stops at the daily limit before calling the model', async () => {
    const c = withEnv(root, { AI: fakeAi, AI_DAILY_LIMIT: '2' });
    expect((await c.json('POST', '/api/v1/site/ai/suggest', body)).status).toBe(200);
    expect((await c.json('POST', '/api/v1/site/ai/suggest', body)).status).toBe(200);
    const third = await c.json<{ error: string }>('POST', '/api/v1/site/ai/suggest', body);
    expect(third.status).toBe(429);
    expect(third.body.error).toContain('00:00 UTC');
    expect(calls).toHaveLength(2);
    expect((await c.json('GET', '/api/v1/site/ai')).body).toMatchObject({ remaining: 0 });
  });

  it('maps model failures and unusable answers to plain errors', async () => {
    const c = withEnv(root, { AI: fakeAi });
    answer = new Error('3040: Out of capacity');
    const down = await c.json<{ error: string }>('POST', '/api/v1/site/ai/suggest', body);
    expect(down.status).toBe(502);
    expect(down.body.error).not.toContain('3040');
    answer = { response: 'I cannot help with that.' };
    expect((await c.json('POST', '/api/v1/site/ai/suggest', body)).status).toBe(502);
    expect((await c.json('POST', '/api/v1/site/ai/suggest', { ...body, title: '', text: '  ' })).status).toBe(
      400,
    );
    expect((await c.json('POST', '/api/v1/site/ai/suggest', { ...body, task: 'poem' })).status).toBe(400);
  });

  it('is refused outside a site membership (the site itself is hidden)', async () => {
    const outsider = (await signUp({ email: 'ai-outsider@example.com' })).client;
    outsider.site = siteId;
    const c = withEnv(outsider, { AI: fakeAi });
    expect((await c.json('POST', '/api/v1/site/ai/suggest', body)).status).toBe(404);
    expect(calls).toHaveLength(0);
    expect(await used()).toBe(0);
  });
});

describe('AI helper internals', () => {
  it('sends a bounded, delimited prompt', () => {
    const m = buildMessages({ task: 'seo', title: 'T', text: 'x '.repeat(10_000), keyword: '', lang: 'de' });
    expect(m[0]!.content).toContain('JSON only');
    expect(m[1]!.content).toContain('Language: de');
    expect(m[1]!.content).not.toContain('Focus keyphrase');
    expect(m[1]!.content.length).toBeLessThan(6200);
    expect(m[1]!.content).toContain('"""');
  });

  it('tidies and parses answers', () => {
    expect(tidy('  "Hello\n world"  ', 70)).toBe('Hello world');
    expect(tidy('one two three four five six', 15)).toBe('one two three…');
    expect(firstJson('x {"a":1} y')).toEqual({ a: 1 });
    expect(firstJson('{broken')).toBeNull();
    expect(responseText({ response: { title: 'a' } })).toBe('{"title":"a"}');
    expect(responseText(null)).toBe('');
  });
});
