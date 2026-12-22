/**
 * Phase 3 end-to-end checks on the public site and the appearance admin, run by editor.e2e.ts against
 * the same `wrangler dev`:
 *   - published content is live; zero JavaScript on public pages (only inert speculation rules and JSON-LD);
 *   - axe-core finds no WCAG 2 A/AA violations (desktop and mobile);
 *   - menus and the mobile drawer work by keyboard and with JavaScript disabled;
 *   - Appearance (customizer, hooks, presets) and Menus admin changes reach the public site;
 *   - Lighthouse scores for both presets.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Browser, BrowserContext, Page } from 'playwright';

const require = createRequire(import.meta.url);
const AXE = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

export interface SiteEnv {
  browser: Browser;
  /** Signed-in admin page. */
  admin: Page;
  origin: string;
  postPath: string;
  step: (s: string) => void;
  problems: string[];
}

function watch(page: Page, problems: string[], label: string) {
  page.on('pageerror', (e) => problems.push(`${label} pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && /Content Security Policy|Refused to/i.test(m.text()))
      problems.push(`${label} csp: ${m.text()}`);
  });
}

/**
 * Loads a public page until it is fresh: a changed page is served stale once, then re-rendered. Each
 * try uses a new browser context, since pages may be browser-cached for 60 s by design.
 */
async function fresh(browser: Browser, origin: string, url: string, problems: string[]) {
  for (let i = 0; i < 4; i++) {
    const ctx = await browser.newContext({ baseURL: origin });
    const page = await ctx.newPage();
    watch(page, problems, 'public');
    const res = await page.goto(url);
    const state = res?.headers()['x-mp-cache'] ?? '';
    if (!state.includes('STALE')) return { page, res, close: () => ctx.close() };
    await ctx.close();
  }
  throw new Error(`${url} stayed stale`);
}

async function axe(ctx: BrowserContext, url: string, width: number) {
  const page = await ctx.newPage();
  await page.setViewportSize({ width, height: 900 });
  await page.goto(url);
  // Evaluated over CDP (not a page script), so the page's CSP stays intact.
  await page.evaluate(AXE);
  const result = (await page.evaluate(() =>
    (window as unknown as { axe: { run: (o: unknown) => Promise<unknown> } }).axe.run({
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
    }),
  )) as { violations: Array<{ id: string; help: string; nodes: Array<{ target: string[] }> }> };
  await page.close();
  return result.violations.map(
    (v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`,
  );
}

/** Lighthouse (default mobile config, simulated throttling) through Chromium's remote-debugging port. */
export async function lighthouse(port: number, url: string) {
  const { default: lh } = await import('lighthouse');
  const out = await lh(
    url,
    {
      port,
      output: 'json',
      logLevel: 'error',
      onlyCategories: ['performance', 'accessibility', 'best-practices', 'seo'],
    },
    undefined,
  );
  const cats = out?.lhr.categories ?? {};
  for (const c of Object.values(cats))
    for (const ref of c.auditRefs)
      if (ref.weight > 0 && (out!.lhr.audits[ref.id]?.score ?? 1) < 1)
        console.log(
          `      ${c.id} ✗ ${ref.id}: ${out!.lhr.audits[ref.id]?.title} ${JSON.stringify(out!.lhr.audits[ref.id]?.details && 'items' in out!.lhr.audits[ref.id]!.details! ? (out!.lhr.audits[ref.id]!.details as { items: unknown[] }).items.slice(0, 2) : '')}`,
        );
  return Object.fromEntries(Object.entries(cats).map(([k, v]) => [k, Math.round((v.score ?? 0) * 100)]));
}

export async function siteChecks(env: SiteEnv, lighthousePort: number | null) {
  const { browser, admin, origin, postPath, step, problems } = env;
  const visit = (url: string) => fresh(browser, origin, url, problems);

  step('public: the published post is live, with zero JavaScript');
  const { page, res, close } = await visit(postPath);
  if (res?.status() !== 200) throw new Error(`post returned ${res?.status()}`);
  await page.getByRole('heading', { level: 1, name: 'Hello from Playwright' }).waitFor();
  const scripts = await page.evaluate(() =>
    [...document.scripts]
      .map((s) => ({ type: s.type, src: s.src }))
      // Inert data blocks are not JavaScript: speculation rules and the JSON-LD graph.
      .filter((s) => s.type !== 'speculationrules' && s.type !== 'application/ld+json'),
  );
  if (scripts.length) throw new Error(`public page has scripts: ${JSON.stringify(scripts)}`);
  const csp = res.headers()['content-security-policy'] ?? '';
  if (!/script-src 'sha256-[^']+'|script-src 'none'/.test(csp) || /unsafe-inline/.test(csp))
    throw new Error(`weak public CSP: ${csp}`);
  for (const p of ['/', '/category/uncategorized', '/search?q=robot', '/nope-404']) await page.goto(p);

  step('public: axe-core finds no WCAG 2.1 A/AA violations');
  const a11y = await browser.newContext({ baseURL: origin });
  const violations: string[] = [];
  for (const [p, w] of [
    ['/', 1280],
    [postPath, 1280],
    ['/category/uncategorized', 1280],
    ['/search?q=robot', 1280],
    ['/nope-404', 1280],
    ['/', 390],
    [postPath, 390],
  ] as const)
    for (const v of await axe(a11y, p, w)) violations.push(`${p} @${w}px: ${v}`);
  await a11y.close();
  if (violations.length) throw new Error(`Accessibility violations:\n${violations.join('\n')}`);

  step('public: keyboard — skip link first, then the menu');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/');
  await page.keyboard.press('Tab');
  const first = await page.evaluate(() => document.activeElement?.textContent?.trim());
  if (!/skip/i.test(first ?? '')) throw new Error(`first Tab stop is "${first}", expected the skip link`);
  await page.keyboard.press('Enter');
  const target = await page.evaluate(() => location.hash);
  if (target !== '#main') throw new Error(`skip link went to ${target}`);

  step('public: mobile drawer opens by keyboard and works with JavaScript disabled');
  for (const js of [true, false]) {
    const ctx = await browser.newContext({
      baseURL: origin,
      javaScriptEnabled: js,
      viewport: { width: 390, height: 800 },
    });
    const m = await ctx.newPage();
    await m.goto('/');
    const toggle = m.locator('button[popovertarget="mp-drawer"]').first();
    await toggle.focus();
    await m.keyboard.press('Enter');
    await m.locator('#mp-drawer:popover-open').waitFor({ timeout: 5000 });
    await m.locator('#mp-drawer a').first().waitFor();
    await m.keyboard.press('Escape');
    await m.locator('#mp-drawer:popover-open').waitFor({ state: 'detached', timeout: 5000 });
    await ctx.close();
  }

  step('admin: customizer change previews live, then reaches the site on Save');
  await admin.goto('/admin/customize');
  const open = async (name: string) => {
    const back = admin.getByRole('button', { name: 'All settings' });
    if (await back.isVisible()) await back.click();
    await admin.getByRole('button', { name: new RegExp(`^${name}`) }).click();
  };
  const preview = admin.frameLocator('iframe[title="Site preview"]');
  await preview.locator('.site-header').first().waitFor({ timeout: 30_000 });
  await open('Colours');
  await admin.locator('label:has-text("Accent") input[type=color]').first().fill('#0b6e4f');
  await admin.waitForFunction(
    () => {
      const f = document.querySelector<HTMLIFrameElement>('iframe[title="Site preview"]');
      const sheets = f?.contentDocument?.adoptedStyleSheets ?? [];
      return sheets.some((s) => [...s.cssRules].some((r) => r.cssText.includes('#0b6e4f')));
    },
    undefined,
    { timeout: 15_000 },
  );
  const shot = async (name: string) =>
    process.env.E2E_SHOTS &&
    (await admin.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, fullPage: false }));
  await shot('appearance-customize');
  await open('Header');
  await admin.getByRole('button', { name: /^Logo/ }).first().click();
  await shot('appearance-header');
  await admin.getByRole('button', { name: 'Save', exact: true }).click();
  await admin.getByText(/^Saved\./).waitFor();
  const v1 = await visit('/');
  if (!(await v1.page.content()).includes('--p1:#0b6e4f')) throw new Error('customizer change not live');
  await v1.close();

  step('admin: a hook with editor content appears on posts');
  await open('Inserted content');
  await admin.getByRole('button', { name: 'Add hook' }).click();
  await admin.getByRole('textbox', { name: 'Content' }).click();
  await admin.keyboard.type('Thanks for reading our robot blog.');
  await shot('appearance-hook');
  await admin.getByRole('button', { name: 'Save', exact: true }).click();
  await admin.getByText(/^Saved\./).waitFor();
  const v2 = await visit(postPath);
  await v2.page.getByText('Thanks for reading our robot blog.').waitFor();
  await v2.close();

  step('admin: a custom menu link reaches the header');
  await admin.goto('/admin/menus');
  await admin.getByRole('button', { name: /^Primary/ }).click();
  await admin.getByLabel('Item source').selectOption('custom');
  await admin.getByLabel('Link text').fill('Robots');
  await admin.getByLabel('URL').fill(postPath);
  await admin.getByRole('button', { name: 'Add link' }).click();
  await admin.getByRole('button', { name: 'Robots' }).first().click();
  await shot('menus');
  await admin.getByRole('button', { name: 'Save menu' }).click();
  await admin.getByText('Menu saved.').waitFor();
  const v3 = await visit('/');
  await v3.page.locator(`header nav a[href="${postPath}"]`, { hasText: 'Robots' }).first().waitFor();
  await v3.close();

  const scores: Record<string, Record<string, number>> = {};
  if (lighthousePort) {
    step('lighthouse: blog preset');
    scores['blog /'] = await lighthouse(lighthousePort, `${origin}/`);
    scores[`blog ${postPath}`] = await lighthouse(lighthousePort, `${origin}${postPath}`);
  }

  step('admin: applying the business preset');
  admin.once('dialog', (d) => void d.accept());
  await admin.goto('/admin/customize');
  await open('Ready-made designs');
  await admin.getByRole('heading', { name: 'Business' }).waitFor();
  await admin
    .locator('section', { has: admin.getByRole('heading', { name: 'Business' }) })
    .last()
    .getByRole('button', { name: 'Use this design' })
    .click();
  await admin.getByText('Applied Business.').waitFor();
  const v4 = await visit('/');
  await v4.page.getByRole('link', { name: 'Get in touch' }).first().waitFor();
  await v4.close();
  const businessA11y = await browser.newContext({ baseURL: origin });
  const bv = [...(await axe(businessA11y, '/', 1280)), ...(await axe(businessA11y, '/', 390))];
  await businessA11y.close();
  if (bv.length) throw new Error(`Accessibility violations (business):\n${bv.join('\n')}`);
  if (lighthousePort) {
    step('lighthouse: business preset');
    scores['business /'] = await lighthouse(lighthousePort, `${origin}/`);
  }
  await close();
  return scores;
}
