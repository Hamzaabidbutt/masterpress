/**
 * Demo content (seed/): the committed exports match seed/content.ts, and each one imports completely:
 * nothing skipped, every post converts without warnings, menus resolve, internal links point at
 * pages that exist. (tests/worker/seed.test.ts imports them into a real site.)
 */
import { readFileSync } from 'node:fs';
import { walkContent } from '@masterpress/shared/blocks';
import { htmlToDoc, parseWxr, planImport } from '@masterpress/shared/import';
import { describe, expect, it } from 'vitest';
import { buildWxr } from '../../scripts/lib/seed-wxr';
import { seedFile } from '../../scripts/seed';
import { SITES } from '../../seed/content';

describe.each(SITES)('seed/$file', (site) => {
  const xml = readFileSync(seedFile(site.file), 'utf8');

  it('is up to date with seed/content.ts (run pnpm seed)', () => {
    expect(xml).toBe(buildWxr(site));
  });

  it('imports everything: posts, pages, terms and the menu', () => {
    const data = parseWxr(xml);
    expect(data.title).toBe(site.title);
    const plan = planImport(data, {
      postTypes: ['post', 'page'],
      taxonomies: ['category', 'post_tag'],
      includeDrafts: false,
    });
    expect(plan.skipped).toEqual({});
    expect(plan.posts).toHaveLength(site.posts.length);
    expect(plan.terms).toHaveLength(site.categories.length + site.tags.length);
    expect(plan.menus).toHaveLength(site.menus.length);
    const flat = (items: (typeof site.menus)[0]['items']): number =>
      items.reduce((n, i) => n + 1 + flat(i.children ?? []), 0);
    expect(plan.menus[0]!.items).toHaveLength(flat(site.menus[0]!.items));
    for (const it of plan.menus[0]!.items) expect(it.label, JSON.stringify(it)).not.toBe('');
  });

  it('converts every post cleanly, and its internal links resolve', () => {
    const plan = planImport(parseWxr(xml), {
      postTypes: ['post', 'page'],
      taxonomies: ['category', 'post_tag'],
      includeDrafts: false,
    });
    const paths = new Set<string>(['/']);
    const bySlug = new Map(site.posts.map((p) => [p.slug, p]));
    const pathOf = (slug: string): string => {
      const p = bySlug.get(slug)!;
      return `${p.parent ? pathOf(p.parent) : ''}/${slug}`;
    };
    for (const p of site.posts) paths.add(pathOf(p.slug));
    for (const c of site.categories) paths.add(`/category/${c.slug}`);
    for (const p of plan.posts) {
      const { doc, warnings } = htmlToDoc(p.content);
      expect(warnings, p.title).toEqual({});
      const w = walkContent(doc, { siteHosts: [new URL(site.base).host] });
      expect(w.wordCount, p.title).toBeGreaterThan(15);
      for (const l of w.links.filter((x) => x.internal))
        expect(paths, `${p.title} → ${l.href}`).toContain(l.href);
    }
    // Every post has an excerpt (cards and meta descriptions read well), every post a category.
    for (const p of site.posts.filter((x) => x.type === 'post')) {
      expect(p.excerpt, p.slug).toBeTruthy();
      expect(p.categories?.length, p.slug).toBeGreaterThan(0);
    }
  });
});
