/**
 * Everyday site management, run by editor.e2e.ts: settings, comments from form to answer, duplicate and bulk
 * actions, users, and the clear-cache button.
 */
import type { Browser, Page } from 'playwright';

export interface ManageEnv {
  browser: Browser;
  admin: Page;
  origin: string;
  postId: number;
  step: (s: string) => void;
  shot: (p: Page, name: string) => Promise<void>;
}

export async function manageChecks({ browser, admin, origin, postId, step, shot }: ManageEnv) {
  step('settings: analytics, ads.txt and comments are switched on');
  await admin.goto('/admin/settings/general');
  await admin.getByLabel('Site name').waitFor();
  await shot(admin, 'settings-general');
  await admin.getByRole('link', { name: 'Comments' }).last().click();
  await admin.getByRole('checkbox', { name: /Let visitors comment/ }).check();
  await admin.getByLabel('Posts you already have').selectOption('open');
  await admin.getByRole('button', { name: 'Save' }).click();
  await admin.getByText('Saved', { exact: true }).first().waitFor();
  await admin.getByRole('link', { name: 'Code & ads' }).click();
  await admin.getByLabel('Google AdSense').fill('ca-pub-1234567890123456');
  await shot(admin, 'settings-code');
  await admin.getByRole('button', { name: 'Save' }).click();
  await admin.getByText('Saved', { exact: true }).nth(1).waitFor();
  const visitor = await browser.newContext({ baseURL: origin });
  const page = await visitor.newPage();
  const ads = await page.goto('/ads.txt');
  if (!(await ads?.text())?.includes('pub-1234567890123456'))
    throw new Error('ads.txt lacks the AdSense line');
  // Off again: the later checks measure the site without other companies' scripts.
  await admin.getByLabel('Google AdSense').fill('');
  await admin.getByRole('button', { name: 'Save' }).click();
  await admin.getByText('Saved', { exact: true }).nth(2).waitFor();

  step('comments: a visitor writes, the owner answers, both are on the page');
  await page.goto('/hello-from-playwright');
  await page.getByLabel('Name').fill('A Visitor');
  await page.getByLabel('Email').fill('visitor@example.com');
  await page.locator('textarea').fill('Nice robot!');
  // The form refuses answers faster than a person can type.
  await page.waitForTimeout(3500);
  await page.locator('form:has(textarea) button[type=submit]').click();
  await page.waitForLoadState();
  await admin.goto('/admin/comments');
  await admin.getByText('Nice robot!').waitFor();
  await admin.getByRole('button', { name: 'Reply' }).click();
  await admin.getByRole('textbox', { name: 'Your reply' }).fill('Beep. Thank you.');
  await shot(admin, 'comments');
  await admin.getByRole('button', { name: 'Publish reply' }).click();
  await admin.getByText('Nothing is waiting for you.').waitFor();
  await page.goto('/hello-from-playwright');
  await page.getByText('Beep. Thank you.').waitFor();
  await page.getByText('Nice robot!').waitFor();
  await shot(page, 'public-post');
  await visitor.close();

  step('posts: duplicate, then a bulk action on the copy');
  await admin.goto('/admin/posts/post');
  await admin.getByRole('button', { name: 'Duplicate Hello from Playwright' }).click();
  await admin.waitForURL((u) => /\/admin\/edit\/\d+$/.test(u.pathname) && !u.pathname.endsWith(`/${postId}`));
  await admin.getByRole('link', { name: /^Back to/ }).click();
  const trashDrafts = async () => {
    await admin.goto('/admin/posts/post');
    await admin.getByRole('tab', { name: 'Drafts' }).click();
    await admin.getByRole('checkbox', { name: 'Choose all' }).check();
    await shot(admin, 'posts-bulk');
    await admin
      .getByRole('region', { name: 'Actions for the chosen ones' })
      .getByRole('button', { name: 'Trash' })
      .click();
    await admin.getByText('Nothing here.').waitFor();
  };
  await trashDrafts();

  step('translations: a Spanish copy is made and linked, and both know each other');
  await admin.goto(`/admin/edit/${postId}`);
  await admin.getByLabel(/^Translate into/).selectOption('es');
  await admin.waitForURL((u) => /\/admin\/edit\/\d+$/.test(u.pathname) && !u.pathname.endsWith(`/${postId}`));
  const versions = admin.getByRole('list', { name: 'Translations' });
  await versions.getByRole('link', { name: /Hello from Playwright/ }).waitFor();
  await versions.scrollIntoViewIfNeeded();
  await shot(admin, 'translations');
  if ((await admin.getByLabel('Written in').inputValue()) !== 'es')
    throw new Error('the copy is not marked as Spanish');
  await versions.getByRole('link').click();
  await admin.waitForURL(`**/admin/edit/${postId}`);
  await versions.getByRole('link').waitFor();
  await admin.getByRole('button', { name: 'Disconnect this one' }).click();
  await versions.waitFor({ state: 'detached' });
  await trashDrafts();

  step('on a phone: the menu is a drawer, the editor and appearance fit');
  await admin.setViewportSize({ width: 390, height: 800 });
  const fits = async (name: string) => {
    await shot(admin, name);
    const over = await admin.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    if (over > 1) throw new Error(`${name} is ${over}px wider than the screen`);
  };
  await admin.goto('/admin/');
  await admin.getByRole('button', { name: 'Open the menu' }).click();
  await fits('phone-menu');
  await admin.getByRole('link', { name: 'Posts', exact: true }).click();
  await admin.getByRole('checkbox', { name: 'Choose all' }).waitFor();
  await fits('phone-posts');
  await admin.goto(`/admin/edit/${postId}`);
  await admin.getByRole('heading', { name: 'A section' }).waitFor();
  await fits('phone-editor');
  await admin.goto('/admin/customize');
  await admin.getByRole('button', { name: /^Colours/ }).waitFor();
  await fits('phone-appearance');
  await admin.setViewportSize({ width: 1280, height: 720 });
  await admin.frameLocator('iframe[title="Site preview"]').locator('.site-header').first().waitFor();
  await shot(admin, 'appearance-home');

  step('users and the clear-cache button');
  await admin.goto('/admin/users');
  await admin.getByRole('button', { name: /^Manage/ }).click();
  await admin
    .getByRole('dialog')
    .getByText(/Signs in with/)
    .waitFor();
  await shot(admin, 'users');
  await admin.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  await admin.getByRole('button', { name: 'Clear cache' }).click();
  await admin.getByText(/^Cache cleared/).waitFor();
}
