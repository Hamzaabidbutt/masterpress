/**
 * `pnpm seed`: writes seed/blog.xml and seed/business.xml from seed/content.ts.
 * Load them in the admin under Tools › Import (any site). `pnpm seed --check` fails if they are stale.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SITES } from '../seed/content';
import { isMain, log, ROOT } from './lib/run';
import { buildWxr } from './lib/seed-wxr';

export const seedFile = (file: string) => path.join(ROOT, 'seed', file);

if (isMain(import.meta.url)) {
  const check = process.argv.includes('--check');
  let stale = 0;
  for (const site of SITES) {
    const xml = buildWxr(site);
    const file = seedFile(site.file);
    let current = '';
    try {
      current = readFileSync(file, 'utf8');
    } catch {}
    if (current === xml) log.ok(`seed/${site.file} is up to date`);
    else if (check) {
      log.fail(`seed/${site.file} is stale: run pnpm seed`);
      stale++;
    } else {
      writeFileSync(file, xml);
      log.ok(`seed/${site.file} written (${site.posts.length} posts and pages)`);
    }
  }
  if (stale) process.exit(1);
}
