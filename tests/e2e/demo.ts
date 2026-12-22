/**
 * Phase 6 end-to-end checks, run by editor.e2e.ts against the same `wrangler dev`: the demo content.
 *   - Network: two new sites (blog and business), created in the admin;
 *   - Tools › Import: seed/blog.xml and seed/business.xml loaded like any WordPress export;
 *   - Appearance › Menus: the imported menu placed in the header; the business preset applied;
 *   - Lighthouse (mobile) on real pages of both: home, a long post, an archive, search and a page
 *     with a table.
 */
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from 'playwright';
import { lighthouse } from './site';

export interface DemoEnv {
  browser: Browser;
  admin: Page;
  port: number;
  step: (s: string) => void;
}

const SEED = (f: string) => fileURLToPath(new URL(`../../seed/${f}`, import.meta.url));

function expect(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

/** A fresh public response (retries past stale-while-revalidate copies). */
async function fresh(browser: Browser, origin: string, path: string) {
  for (let i = 0; i < 5; i++) {
    const ctx = await browser.newContext({ baseURL: origin });
    const page = await ctx.newPage();
    const res = await page.goto(path);
    if (!res) throw new Error(`no response for ${path}`);
    const out = { status: res.status(), body: await res.text(), state: res.headers()['x-mp-cache'] ?? '' };
    await ctx.close();
    if (!out.state.includes('STALE')) return out;
  }
  throw new Error(`${path} stayed stale`);
}

async function demoSite(
  env: DemoEnv,
  o: { name: string; handle: string; host: string; file: string; title: string; preset?: string },
) {
  const { admin, step } = env;
  step(`demo: creating "${o.name}" and importing seed/${o.file}`);
  await admin.goto('/admin/network');
  await admin.fill('#s-name', o.name);
  await admin.fill('#s-handle', o.handle);
  await admin.fill('#s-host', o.host);
  await admin.getByRole('button', { name: 'Create site' }).click();
  await admin.getByRole('dialog', { name: o.name }).getByRole('button', { name: 'Close' }).click();
  await admin.locator('#site-switch').selectOption({ label: o.name });

  await admin.goto('/admin/import');
  await admin.getByLabel('WordPress export file').setInputFiles(SEED(o.file));
  const summary = admin.getByTestId('import-summary');
  await summary.waitFor({ timeout: 30_000 });
  await summary.getByText(o.title).first().waitFor();
  await admin.getByRole('button', { name: 'Import', exact: true }).click();
  await admin.getByTestId('import-report').waitFor({ timeout: 120_000 });
  await admin.getByTestId('import-row').first().getByText('done').waitFor();

  step(`demo: placing the imported menu in the header of "${o.name}"`);
  await admin.goto('/admin/menus');
  const menus = admin.getByRole('navigation', { name: 'Menus' });
  // New sites start with their own header menu; the imported one is the one with the seed's items.
  await menus.getByRole('button', { name: /^Main.*Not assigned/ }).click();
  // Wait for the menu to load into the editor (loading it resets the location field).
  await admin.waitForFunction(
    () => (document.querySelector('#mf4') as HTMLInputElement | null)?.value === 'Main',
  );
  await admin.getByRole('list', { name: 'Menu items' }).getByRole('listitem').first().waitFor();
  await admin.locator('#mf5').selectOption('primary');
  await admin.getByRole('button', { name: 'Save menu' }).click();
  await menus.getByRole('button', { name: /^Main.*Primary location/ }).waitFor({ timeout: 10_000 });

  if (o.preset) {
    step(`demo: applying the ${o.preset} preset`);
    admin.once('dialog', (d) => void d.accept());
    await admin.goto('/admin/customize');
    await admin.getByRole('button', { name: /^Ready-made designs/ }).click();
    await admin
      .locator('section', { has: admin.getByRole('heading', { name: o.preset }) })
      .last()
      .getByRole('button', { name: 'Use this design' })
      .click();
    await admin.getByText(`Applied ${o.preset}.`).waitFor();
  }
}

export async function demoChecks(env: DemoEnv, lighthousePort: number | null) {
  const { browser, port } = env;
  const scores: Record<string, Record<string, number>> = {};

  const blog = `http://garden.localhost:${port}`;
  await demoSite(env, {
    name: 'Balcony Harvest',
    handle: 'demo-blog',
    host: 'garden.localhost',
    file: 'blog.xml',
    title: 'Balcony Harvest',
  });
  const pages = {
    blog: [
      ['/', 'Start with five pots'],
      ['/cherry-tomatoes-in-a-bucket', 'blossom end rot'],
      ['/category/vegetables', 'Beans up the railing'],
      ['/search?q=compost', 'Compost for containers'],
      ['/start-here/planting-calendar', 'Winter salads'],
    ],
    business: [
      ['/', 'walnut desk'],
      ['/services', 'Fitted storage'],
      ['/pricing', 'Oak dining table'],
      ['/caring-for-an-oiled-table', 'maintenance oil'],
    ],
  } as const;
  for (const [path, text] of pages.blog) {
    const r = await fresh(browser, blog, path);
    expect(r.status === 200 && r.body.includes(text), `demo blog ${path}: ${r.status}, "${text}" missing`);
  }
  expect((await fresh(browser, blog, '/')).body.includes('>Start here<'), 'demo blog menu missing');

  const biz = `http://workshop.localhost:${port}`;
  await demoSite(env, {
    name: 'Alder & Pine Joinery',
    handle: 'demo-business',
    host: 'workshop.localhost',
    file: 'business.xml',
    title: 'Alder & Pine Joinery',
    preset: 'Business',
  });
  for (const [path, text] of pages.business) {
    const r = await fresh(browser, biz, path);
    expect(
      r.status === 200 && r.body.includes(text),
      `demo business ${path}: ${r.status}, "${text}" missing`,
    );
  }

  if (lighthousePort) {
    env.step('lighthouse: demo content on both presets');
    for (const [path] of pages.blog) {
      const s = await lighthouse(lighthousePort, `${blog}${path}`);
      // Search results are noindex by design (Lighthouse's "is-crawlable" audit then fails on purpose).
      if (path.startsWith('/search')) {
        const r = await fresh(browser, blog, path);
        expect(
          r.body.includes('<meta name="robots" content="noindex, follow"'),
          'search page is not noindex',
        );
        delete s.seo;
      }
      scores[`demo blog ${path}`] = s;
    }
    for (const [path] of pages.business)
      scores[`demo business ${path}`] = await lighthouse(lighthousePort, `${biz}${path}`);
  }
  return scores;
}
