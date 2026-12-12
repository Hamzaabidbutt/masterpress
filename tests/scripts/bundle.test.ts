/**
 * Admin bundle budget (after `pnpm build`): the first load of /admin is the entry script and the
 * stylesheet only; every route, the Tiptap editor, Zod schemas and the image encoders load on demand.
 * Skipped when the admin has not been built.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

const DIST = path.join(import.meta.dirname, '../../worker/dist-assets/admin');
const built = existsSync(path.join(DIST, 'index.html'));

const KB = 1024;
const BUDGET = { entryJs: 100 * KB, css: 16 * KB, routeChunk: 40 * KB };
const gz = (file: string) => gzipSync(readFileSync(path.join(DIST, file))).byteLength;

describe.skipIf(!built)('admin bundle budget (gzip)', () => {
  const html = built ? readFileSync(path.join(DIST, 'index.html'), 'utf8') : '';
  const scripts = [...html.matchAll(/<script[^>]+src="\/admin\/([^"]+)"/g)].map((m) => m[1]!);
  const styles = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="\/admin\/([^"]+)"/g)].map(
    (m) => m[1]!,
  );

  it('loads one entry script and one stylesheet, with no preloads', () => {
    expect(scripts).toHaveLength(1);
    expect(styles).toHaveLength(1);
    expect(html).not.toContain('modulepreload');
  });

  it('keeps the entry and stylesheet within budget', () => {
    expect(gz(scripts[0]!)).toBeLessThanOrEqual(BUDGET.entryJs);
    expect(gz(styles[0]!)).toBeLessThanOrEqual(BUDGET.css);
  });

  it('imports nothing statically from the entry (routes, editor and schemas are lazy)', () => {
    const entry = readFileSync(path.join(DIST, scripts[0]!), 'utf8');
    expect(entry).not.toMatch(/^import\b|[;}\n]import\s*[{*\w]|from\s*"\.\/[^"]+\.js"/);
  });

  it('keeps every route chunk within budget (vendor chunks excepted)', () => {
    const assets = readdirSync(path.join(DIST, 'assets'));
    const routes = assets.filter((f) => /^[A-Z][A-Za-z]+-[\w-]+\.js$/.test(f));
    expect(routes.length).toBeGreaterThan(10);
    for (const f of routes) expect(gz(`assets/${f}`), f).toBeLessThanOrEqual(BUDGET.routeChunk);
  });
});
