/**
 * End-to-end editor flow against a real `wrangler dev` (local D1/R2/KV in a throwaway directory):
 * invite → password account → passkey added from Account (CDP virtual authenticator) → create site → write a post with the "/" menu,
 * blocks and an uploaded image (encoded to AVIF/WebP in the browser), HTML view, live preview tab → publish → reload → sign out → wrong then right password, passkey
 * sign-in; comments, settings, bulk actions (e2e/manage.ts); then the Phase 3 public-site and appearance checks in ./site.ts (zero JS, axe, keyboard and
 * no-JS menus, customizer/hooks/menus/presets reaching the site, Lighthouse), the SEO flows (e2e/seo.ts) and the
 * Phase 5 tools (e2e/tools.ts: WordPress import, search, feeds, backups, links, usage) and the Phase 6 demo
 * content (e2e/demo.ts: seed/*.xml imported into two new sites, Lighthouse on its pages), then an AI app connecting
 * over MCP (e2e/mcp.ts: OAuth consent with a passkey, tools, disconnect). Fails on any page error
 * or CSP violation. Lighthouse (mobile) must score 100 in every category. E2E_LIGHTHOUSE=0 skips it.
 *
 *   pnpm --filter @masterpress/tests e2e          (needs `pnpm build` first and a Playwright Chromium)
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { buildInvite } from '../../scripts/lib/invite-sql';
import { demoChecks } from './demo';
import { manageChecks } from './manage';
import { mcpChecks } from './mcp';
import { seoChecks } from './seo';
import { siteChecks } from './site';
import { toolsChecks } from './tools';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright') as typeof import('playwright');

const ROOT = path.resolve(import.meta.dirname, '../..');
const WORKER = path.join(ROOT, 'worker');
const PORT = Number(process.env.E2E_PORT ?? 8799);
const BASE = `http://localhost:${PORT}`;
const persist = mkdtempSync(path.join(tmpdir(), 'mp-e2e-'));
const wranglerBin = path.join(WORKER, 'node_modules/.bin/wrangler');

function wrangler(args: string[]) {
  execFileSync(wranglerBin, args, { cwd: WORKER, stdio: 'pipe', env: { ...process.env, CI: '1' } });
}

/** A small valid RGB PNG (gradient), so the browser has something real to decode and re-encode. */
function png(w: number, h: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = (x * 255) / w;
      raw[o + 1] = (y * 255) / h;
      raw[o + 2] = 160;
    }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function waitForHealth(child: ChildProcess) {
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw new Error('wrangler dev exited early');
    try {
      const r = await fetch(`${BASE}/api/v1/health`, { headers: { host: `localhost:${PORT}` } });
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('wrangler dev did not become ready');
}

function step(name: string) {
  console.log(`  • ${name}`);
}

const shot = async (p: import('playwright').Page, name: string) => {
  if (process.env.E2E_SHOTS) await p.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png` });
};

const E2E_EMAIL = 'e2e-admin@example.com';
const E2E_PASSWORD = 'e2e correct horse battery';

async function main() {
  step('migrating a fresh local database');
  wrangler(['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', persist]);
  const inv = buildInvite({ email: E2E_EMAIL, superadmin: true });
  wrangler(['d1', 'execute', 'DB', '--local', '--persist-to', persist, '--command', inv.sql]);

  step(`starting wrangler dev on :${PORT}`);
  const dev = spawn(
    wranglerBin,
    [
      'dev',
      '--port',
      String(PORT),
      '--persist-to',
      persist,
      '--var',
      'SESSION_SECRET:e2e-session-secret-0123456789abcdef',
      '--show-interactive-dev-session=false',
    ],
    { cwd: WORKER, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1' } },
  );
  process.on('exit', () => dev.kill('SIGTERM')); // also after an error outside the steps below
  let devLog = '';
  dev.stdout?.on('data', (d) => (devLog += d));
  dev.stderr?.on('data', (d) => (devLog += d));

  const browser = await chromium.launch();
  const problems: string[] = [];
  try {
    await waitForHealth(dev);
    const ctx = await browser.newContext({ baseURL: BASE });
    const page = await ctx.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error' && /Content Security Policy|Refused to/i.test(m.text()))
        problems.push(`csp: ${m.text()}`);
    });

    // Virtual platform authenticator with resident keys + user verification (a passkey).
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });

    step('accepting the invite with a password');
    await page.goto(`/admin/invite#${inv.token}`);
    await page.fill('#name', 'E2E Admin');
    await page.fill('#new-password', E2E_PASSWORD);
    await page.fill('#repeat-password', E2E_PASSWORD);
    await page.getByRole('button', { name: 'Create account' }).click();
    await page.getByText('You are not a member of any site yet.').waitFor();

    step('creating a site (its domain is added and explained)');
    await page.getByRole('link', { name: 'Sites & domains' }).click();
    await page.fill('#s-name', 'E2E Blog');
    await page.fill('#s-host', 'blog.localhost');
    await page.getByRole('button', { name: 'Create site' }).click();
    const siteDialog = page.getByRole('dialog', { name: 'E2E Blog' });
    await siteDialog.getByText('Custom domain.').waitFor();
    await shot(page, 'site-domains');
    await siteDialog.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('cell', { name: 'E2E Blog', exact: true }).waitFor();

    step('the menu folds to icons and stays folded');
    await page.getByRole('button', { name: 'Collapse the menu' }).click();
    await page.reload();
    await page.getByRole('button', { name: 'Open the menu' }).waitFor();
    await page.getByRole('link', { name: 'Dashboard' }).click();
    await page.getByRole('heading', { name: 'E2E Blog' }).waitFor();
    await shot(page, 'dashboard-folded');
    await page.getByRole('button', { name: 'Open the menu' }).click();
    await shot(page, 'dashboard');

    step('writing a post');
    await page.goto('/admin/new/post');
    await page.fill('#title', 'Hello from Playwright');
    const body = page.getByRole('textbox', { name: 'Content' });
    const slash = async (text: string, name: string) => {
      await page.keyboard.type(`/${text}`);
      await page
        .getByRole('listbox', { name: 'Add a block' })
        .getByRole('option', { name, exact: false })
        .first()
        .waitFor();
      if (text === 'head') await shot(page, 'editor-slash');
      await page.keyboard.press('Enter');
    };
    await body.click();
    await page.keyboard.type('An opening paragraph written by a robot.');
    await page.keyboard.press('Enter');
    await slash('head', 'Heading 2');
    await page.keyboard.type('A section');
    await page.keyboard.press('Enter');

    step('uploading an image (browser-side AVIF/WebP encode) and inserting it');
    await slash('image', 'Image');
    const dialog = page.getByRole('dialog', { name: 'Choose an image' });
    await dialog
      .locator('input[type=file]')
      .setInputFiles({ name: 'Gradient Test.png', mimeType: 'image/png', buffer: png(700, 400) });
    await dialog.getByRole('button', { name: 'Add image' }).click({ timeout: 60_000 });
    await body.locator('img').waitFor();

    step('adding blocks from the panel: FAQ, columns, a button');
    await body.getByText('An opening paragraph written by a robot.').click();
    await page.keyboard.press('End');
    await page.getByRole('button', { name: 'Add a block', exact: true }).click();
    const panel = page.getByRole('complementary', { name: 'Add and navigate' });
    await panel.getByRole('button', { name: /^FAQ/ }).click();
    await body.getByRole('textbox', { name: 'Question' }).first().fill('Can robots write?');
    await page.keyboard.press('Enter');
    await page.keyboard.type('This one can.');
    await body.getByText('An opening paragraph written by a robot.').click();
    await panel.getByRole('button', { name: /^2 columns/ }).click();
    await page.keyboard.type('Left side');
    await shot(page, 'editor-blocks');
    await panel.getByRole('tab', { name: 'Outline' }).click();
    await panel.getByRole('button', { name: /A section/ }).waitFor();
    await panel.getByRole('button', { name: 'Close panel' }).click();

    step('editing the same post as HTML and coming back');
    await page.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Edit as HTML' }).click();
    const code = page.getByRole('textbox', { name: 'HTML of this post' });
    const html = await code.inputValue();
    if (!html.includes('Can robots write?') || !html.includes('Left side'))
      problems.push('the HTML view lacks blocks of the post');
    await code.fill(`${html}\n<details><summary>More from the robot</summary><p>Folded words.</p></details>`);
    await page.getByRole('button', { name: 'Back to blocks' }).click();
    await body.getByText('Folded words.').waitFor();

    step('previewing the unpublished new post in its own tab (saves a draft first)');
    const [preview] = await Promise.all([
      ctx.waitForEvent('page'),
      page.getByRole('button', { name: 'Preview', exact: true }).click(),
    ]);
    await preview.getByText(/not visible to the public/).waitFor();
    const shown = preview.frameLocator('iframe[title="Post preview"]');
    await shown.getByRole('heading', { name: 'Hello from Playwright' }).first().waitFor();
    await shown.getByText('A section').waitFor();
    await shown.getByText('Can robots write?').waitFor();
    await shot(preview, 'preview-tab');
    await preview.getByRole('button', { name: 'Mobile' }).click();
    await page.waitForURL(/\/admin\/edit\/\d+$/);
    const draftId = Number(/\/admin\/edit\/(\d+)$/.exec(page.url())?.[1]);
    if (!draftId) problems.push('preview of a new post did not save a draft');
    const probe = await ctx.newPage();
    const live = await probe.goto(`http://blog.localhost:${PORT}/hello-from-playwright`);
    await probe.close();
    if (live?.status() === 200) problems.push('the draft was publicly reachable before publishing');

    step('the preview tab follows unsaved edits as they are typed');
    await preview.getByText(/follows the editor/).waitFor();
    await body.getByText('An opening paragraph written by a robot.').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' Unsaved extra words.');
    await shown.getByText('Unsaved extra words.').waitFor();
    await preview.close();

    step('an unfinished block is named instead of vanishing from the published post');
    await body.getByText('An opening paragraph written by a robot.').click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await slash('button', 'Button');
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByText(/Finish or remove these blocks/).waitFor();
    await body.getByRole('textbox', { name: 'Button text' }).fill('Read on');
    await page.getByRole('tab', { name: 'Block', exact: true }).click();
    await page.getByRole('button', { name: 'Delete block' }).click();
    await body.getByRole('textbox', { name: 'Button text' }).waitFor({ state: 'detached' });

    step('publishing');
    await page.getByRole('tab', { name: 'Post', exact: true }).click();
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByText(/^Published\./).waitFor();
    await shot(page, 'editor-published');
    await page.getByText('/hello-from-playwright').first().waitFor();
    await shot(page, 'editor-published');

    const postId = Number(/\/admin\/edit\/(\d+)$/.exec(page.url())?.[1]);

    step('reloading: content, image and status persisted');
    await page.reload();
    await page.getByRole('heading', { name: 'A section' }).waitFor();
    const src = await page.getByRole('textbox', { name: 'Content' }).locator('img').getAttribute('src');
    if (!src || !/\/s\/\d+\/\d{4}\/\d{2}\/[a-f0-9]{16}\/gradient-test-700\.webp$/.test(src))
      throw new Error(`unexpected image src ${src}`);
    if ((await page.locator('#title').inputValue()) !== 'Hello from Playwright')
      throw new Error('title lost');

    await manageChecks({ browser, admin: page, origin: `http://blog.localhost:${PORT}`, postId, step, shot });

    // Phase 3: the public site and the appearance admin (Lighthouse needs Chromium's debugging port).
    const lhPort = process.env.E2E_LIGHTHOUSE === '0' ? null : 9333;
    const lhBrowser = lhPort ? await chromium.launch({ args: [`--remote-debugging-port=${lhPort}`] }) : null;
    let scores: Record<string, Record<string, number>> = {};
    try {
      scores = await siteChecks(
        {
          browser,
          admin: page,
          origin: `http://blog.localhost:${PORT}`,
          postPath: '/hello-from-playwright',
          step,
          problems,
        },
        lhPort,
      );
    } finally {
      await lhBrowser?.close();
    }
    // Phase 4: SEO panel, live head/JSON-LD, sitemaps (XSD), crawler files, redirects, SEO settings.
    await seoChecks({
      browser,
      admin: page,
      origin: `http://blog.localhost:${PORT}`,
      postPath: '/hello-from-playwright',
      postId,
      step,
    });
    // Phase 5: WordPress import, search filters/paging, feeds, backups, broken links, usage.
    await toolsChecks({ browser, admin: page, origin: `http://blog.localhost:${PORT}`, step });
    // Phase 6: the demo content (seed/*.xml) imported into two new sites, Lighthouse on real pages.
    const lhBrowser2 = lhPort ? await chromium.launch({ args: [`--remote-debugging-port=${lhPort}`] }) : null;
    try {
      Object.assign(scores, await demoChecks({ browser, admin: page, port: PORT, step }, lhPort));
    } finally {
      await lhBrowser2?.close();
    }
    await page.goto('/admin/');
    await page.locator('#site-switch').selectOption({ label: 'E2E Blog' });
    for (const [name, s] of Object.entries(scores)) {
      console.log(`    lighthouse ${name}: ${JSON.stringify(s)}`);
      const low = Object.entries(s).filter(([, v]) => v < 100);
      if (low.length) problems.push(`lighthouse ${name} below target: ${JSON.stringify(low)}`);
    }

    step('signing out; a wrong password is refused, the right one signs in');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.fill('#email', E2E_EMAIL);
    await page.fill('#password', 'not the right password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByText('Email or password is incorrect').waitFor();
    await page.fill('#password', E2E_PASSWORD);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('link', { name: 'Hello from Playwright' }).waitFor();

    step('adding a passkey from the account page and signing in with it');
    await page.goto('/admin/account');
    await page.fill('#pk-nick', 'E2E key');
    await page.getByRole('button', { name: 'Add passkey' }).click();
    await page.getByText('Passkey added.').waitFor();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('button', { name: 'Use a passkey instead' }).click();
    await page.getByRole('link', { name: 'Hello from Playwright' }).waitFor();

    // MCP: an AI app connects while signed out (password sign-in on the consent page), writes, is disconnected.
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
    await mcpChecks({ admin: page, origin: BASE, step, email: E2E_EMAIL, password: E2E_PASSWORD });

    if (problems.length) throw new Error(`Browser problems:\n${problems.join('\n')}`);
    console.log('e2e: editor and site flows passed');
  } catch (e) {
    const open = browser.contexts().flatMap((c) => c.pages());
    for (const [i, p] of open.entries()) await shot(p, `failed-${i}`).catch(() => undefined);
    console.error(devLog.split('\n').slice(-40).join('\n'));
    if (problems.length) console.error(problems.join('\n'));
    throw e;
  } finally {
    await browser.close();
    dev.kill('SIGTERM');
    rmSync(persist, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
