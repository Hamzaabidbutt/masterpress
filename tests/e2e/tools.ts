/**
 * Phase 5 end-to-end checks, run by editor.e2e.ts against the same `wrangler dev`:
 *   - Tools › Import: the real WordPress theme unit test export is read in the browser (Web Worker under
 *     the admin CSP), reviewed and imported (media off: the old site's files are not fetched), and the
 *     imported content, its old permalinks and the search results are live on the public site;
 *   - search filters and paging links on the public site;
 *   - the RSS feed and its discovery link;
 *   - Tools › Backups runs a backup to completion while the page is open;
 *   - the Broken links and Usage pages load.
 */
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from 'playwright';

export interface ToolsEnv {
  browser: Browser;
  admin: Page;
  origin: string;
  step: (s: string) => void;
}

const FIXTURE = fileURLToPath(new URL('../fixtures/wxr/themeunittestdata.wordpress.xml', import.meta.url));

/** A fresh public response (retries past stale-while-revalidate copies). */
async function fresh(browser: Browser, origin: string, path: string) {
  for (let i = 0; i < 5; i++) {
    const ctx = await browser.newContext({ baseURL: origin });
    const page = await ctx.newPage();
    const res = await page.goto(path);
    if (!res) throw new Error(`no response for ${path}`);
    const out = {
      status: res.status(),
      type: res.headers()['content-type'] ?? '',
      body: await res.text(),
      url: page.url(),
      state: res.headers()['x-mp-cache'] ?? '',
    };
    await ctx.close();
    if (!out.state.includes('STALE')) return out;
  }
  throw new Error(`${path} stayed stale`);
}

function expect(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

export async function toolsChecks(env: ToolsEnv) {
  const { browser, admin, origin, step } = env;

  step('import: reading the WordPress theme unit test export in the browser');
  await admin.goto('/admin/import');
  await admin.getByRole('heading', { name: 'Import from WordPress' }).waitFor();
  await admin.getByLabel('WordPress export file').setInputFiles(FIXTURE);
  const summary = admin.getByTestId('import-summary');
  await summary.waitFor({ timeout: 30_000 });
  await summary.getByText('Theme Unit Test Data').first().waitFor();
  const media = admin.getByRole('checkbox', { name: /Download and optimize media files/ });
  if (await media.isChecked()) await media.uncheck();

  step('import: running it (terms, posts by depth, menus, finish)');
  await admin.getByRole('button', { name: 'Import', exact: true }).click();
  const report = admin.getByTestId('import-report');
  await report.waitFor({ timeout: 180_000 });
  const created = Number(
    (
      await report.locator('li', { hasText: 'Posts and pages' }).locator('span').last().textContent()
    )?.replace(/\D/g, ''),
  );
  expect(created > 40, `only ${created} posts and pages imported`);
  await admin.getByTestId('import-row').first().getByText('done').waitFor();

  step('import: content, old permalinks and nested pages are live');
  const post = await fresh(browser, origin, '/markup-image-alignment');
  expect(post.status === 200, `imported post: ${post.status}`);
  expect(post.body.includes('Markup: Image Alignment'), 'imported post title missing');
  const old = await fresh(browser, origin, '/2013/01/10/markup-image-alignment/');
  expect(old.url.endsWith('/markup-image-alignment'), `old permalink went to ${old.url}`);
  expect((await fresh(browser, origin, '/level-1/level-2/level-3')).status === 200, 'nested page missing');

  step('search: ranked results, type filters and paging links');
  const s = await fresh(browser, origin, '/search?q=markup');
  expect(s.status === 200, `search: ${s.status}`);
  expect(s.body.includes('Markup: Image Alignment'), 'search misses an imported post');
  expect(s.body.includes('aria-label="Filter results"'), 'search filters missing');
  const pages = await fresh(browser, origin, '/search?q=page&type=page');
  expect(/aria-current="true">Pages</.test(pages.body), 'page filter not marked current');
  expect(pages.body.includes('name="type" value="page"'), 'search form drops the filter');
  const many = await fresh(browser, origin, '/search?q=post');
  if (/More than|[2-9]\d results/.test(many.body))
    expect(many.body.includes('href="/search?q=post&amp;page=2"'), 'search paging link missing');

  step('feeds: RSS with a discovery link on the home page');
  const home = await fresh(browser, origin, '/');
  expect(
    /<link rel="alternate" type="application\/rss\+xml"[^>]+href="[^"]*\/feed"/.test(home.body),
    'no feed link',
  );
  const feed = await fresh(browser, origin, '/feed');
  expect(feed.status === 200 && /xml/.test(feed.type), `feed: ${feed.status} ${feed.type}`);
  expect(feed.body.includes('<rss') && feed.body.includes('<item>'), 'feed has no items');

  step('backups: a backup runs to completion while the page is open');
  await admin.goto('/admin/backups');
  await admin.getByRole('button', { name: 'Back up now' }).click();
  await admin.getByTestId('backup-row').first().getByText('done').waitFor({ timeout: 120_000 });
  await admin.getByTestId('backup-row').first().getByRole('button', { name: 'Download' }).waitFor();

  step('broken links and usage pages load');
  await admin.goto('/admin/links');
  await admin.getByRole('heading', { name: 'Broken links' }).waitFor();
  await admin.goto('/admin/usage');
  await admin.getByRole('heading', { name: 'Usage', exact: true }).waitFor();
}
