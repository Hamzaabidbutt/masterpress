/**
 * Phase 4 end-to-end checks, run by editor.e2e.ts against the same `wrangler dev`:
 *   - the editor's SEO panel: SERP preview and the content analysis (a Web Worker under the admin CSP);
 *   - the saved SEO title/description and a JSON-LD graph on the live post;
 *   - the live sitemap index and every child sitemap validate against the sitemaps.org XSDs;
 *   - robots.txt and llms.txt are served;
 *   - a redirect created in the admin answers on the public site; the 404 monitor page loads;
 *   - a verification code saved in SEO settings appears on the home page.
 */
import { readFileSync } from 'node:fs';
import type { Browser, Page } from 'playwright';
import { validateXML } from 'xmllint-wasm';

const fixture = (p: string) => readFileSync(new URL(`../fixtures/${p}`, import.meta.url), 'utf8');

async function xsd(xml: string, schema: 'sitemap' | 'siteindex') {
  const r = await validateXML({
    xml: [{ fileName: 'doc.xml', contents: xml }],
    schema: [{ fileName: `${schema}.xsd`, contents: fixture(`xsd/${schema}.xsd`) }],
    preload: [{ fileName: 'sitemap-image.xsd', contents: fixture('xsd/sitemap-image.xsd') }],
  });
  return r.valid ? [] : r.errors.map((e) => e.rawMessage);
}

export interface SeoEnv {
  browser: Browser;
  admin: Page;
  origin: string;
  postPath: string;
  postId: number;
  step: (s: string) => void;
}

/** A fresh (non-stale) public response body, fetched in a throwaway browser context. */
async function fetchFresh(browser: Browser, origin: string, path: string) {
  for (let i = 0; i < 4; i++) {
    const ctx = await browser.newContext({ baseURL: origin });
    const page = await ctx.newPage();
    const res = await page.goto(path);
    if (!res) throw new Error(`no response for ${path}`);
    const state = res.headers()['x-mp-cache'] ?? '';
    const out = {
      status: res.status(),
      type: res.headers()['content-type'] ?? '',
      body: await res.text(),
      url: page.url(),
      redirectedFrom: res.request().redirectedFrom(),
    };
    await ctx.close();
    if (!state.includes('STALE')) return out;
  }
  throw new Error(`${path} stayed stale`);
}

export async function seoChecks(env: SeoEnv) {
  const { browser, admin, origin, postPath, postId, step } = env;

  step('editor: SEO panel previews the result and analyses the content in a worker');
  await admin.goto(`/admin/edit/${postId}`);
  await admin.getByRole('tab', { name: 'Snippet' }).waitFor();
  await admin.getByLabel('Focus keyphrase').fill('robot');
  await admin.getByLabel('SEO title').fill('Robots writing blogs %sep% %sitename%');
  await admin
    .getByLabel('Meta description')
    .fill('A robot wrote this post to prove that the editor, the SEO panel and the public site agree.');
  await admin.getByTestId('serp-title').getByText('Robots writing blogs – E2E Blog').waitFor();
  await admin.getByTestId('seo-scores').waitFor({ timeout: 15_000 });
  await admin.getByRole('tab', { name: 'Analysis' }).click();
  await admin.locator('[data-check="kw-title"][data-status="good"]').waitFor();
  await admin.locator('[data-check="kw-intro"][data-status="good"]').waitFor();
  if (process.env.E2E_SHOTS)
    await admin.screenshot({ path: `${process.env.E2E_SHOTS}/seo-panel.png`, fullPage: true });
  const extra = await admin.evaluate(() => document.documentElement.scrollHeight - innerHeight);
  if (extra > 1) throw new Error(`the editor page scrolls ${extra}px past its end`);
  await admin.getByRole('button', { name: 'Update' }).click();
  await admin
    .getByText(/^Published\.|Someone else|must|invalid|Invalid|error/)
    .first()
    .waitFor();
  if (!(await admin.getByText(/^Published\./).isVisible())) throw new Error('saving SEO fields failed');

  step('public: SEO title, description and JSON-LD graph on the post');
  const post = await fetchFresh(browser, origin, postPath);
  if (!post.body.includes('<title>Robots writing blogs – E2E Blog</title>'))
    throw new Error(`title not applied: ${/<title>[^<]*<\/title>/.exec(post.body)?.[0]}`);
  if (!post.body.includes('<meta name="description" content="A robot wrote this post'))
    throw new Error('meta description not applied');
  const ld = /<script type="application\/ld\+json">(.*?)<\/script>/.exec(post.body)?.[1];
  const graph = ld ? (JSON.parse(ld) as { '@graph': Array<{ '@type': string | string[] }> })['@graph'] : [];
  const types = graph.flatMap((n) => n['@type']);
  for (const t of ['WebSite', 'WebPage', 'BlogPosting', 'BreadcrumbList'])
    if (!types.includes(t)) throw new Error(`JSON-LD graph lacks ${t}: ${types.join(', ')}`);

  step('public: the sitemap index and every child sitemap pass XSD validation');
  const index = await fetchFresh(browser, origin, '/sitemap.xml');
  if (index.status !== 200 || !index.type.includes('xml')) throw new Error(`sitemap.xml ${index.status}`);
  const indexErrors = await xsd(index.body, 'siteindex');
  if (indexErrors.length) throw new Error(`sitemap.xml invalid:\n${indexErrors.join('\n')}`);
  const children = [...index.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]!).pathname);
  if (!children.length) throw new Error('sitemap index lists no sitemaps');
  let listed = false;
  for (const child of children) {
    const c = await fetchFresh(browser, origin, child);
    const errors = await xsd(c.body, 'sitemap');
    if (c.status !== 200 || errors.length)
      throw new Error(`${child} (${c.status}) invalid:\n${errors.join('\n')}`);
    if (c.body.includes(`${postPath}</loc>`)) listed = true;
  }
  if (!listed) throw new Error(`${postPath} is in no sitemap`);

  step('public: robots.txt and llms.txt');
  const robots = await fetchFresh(browser, origin, '/robots.txt');
  if (!/Sitemap: https?:\/\/[^\s]+\/sitemap\.xml/.test(robots.body))
    throw new Error('robots.txt lacks the sitemap');
  const llms = await fetchFresh(browser, origin, '/llms.txt');
  if (!llms.body.startsWith('# E2E Blog') || !llms.body.includes(postPath))
    throw new Error('llms.txt incomplete');

  step('admin: a redirect created in the admin answers on the site');
  await admin.goto('/admin/redirects');
  await admin.getByRole('button', { name: 'Add redirect' }).click();
  await admin.getByLabel('From').fill('/old-robots');
  await admin.getByLabel('To', { exact: true }).fill(postPath);
  await admin.getByRole('button', { name: 'Save redirect' }).click();
  await admin.locator('td code', { hasText: '/old-robots' }).first().waitFor();
  const moved = await fetchFresh(browser, origin, '/old-robots');
  if (new URL(moved.url).pathname !== postPath || moved.redirectedFrom === null)
    throw new Error(`/old-robots did not redirect (landed on ${moved.url})`);
  await admin.getByRole('tab', { name: '404 monitor' }).click();
  await admin.getByRole('combobox', { name: 'Sort 404s' }).waitFor();

  step('admin: SEO settings reach the site (verification tag on the home page)');
  await admin.goto('/admin/seo');
  await admin.getByLabel('Google').fill('e2e-google-token_123');
  await admin.getByRole('button', { name: 'Save changes' }).click();
  await admin.getByText(/^Saved\./).waitFor();
  const home = await fetchFresh(browser, origin, '/');
  if (!home.body.includes('<meta name="google-site-verification" content="e2e-google-token_123">'))
    throw new Error('verification tag missing on the home page');
}
