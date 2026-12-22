/**
 * Builds the Atlas stylesheet into worker/dist-assets/_mp/t/atlas.<hash>.css (a free, immutable static
 * asset) and writes the hashed path (and the render build id) to themes/atlas/src/css-manifest.ts. Run by `pnpm build` / `pnpm dev`.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cssAsset, manifestSource, renderBuild } from './lib/theme-css';

const root = path.resolve(import.meta.dirname, '..');
const source = readFileSync(path.join(root, 'themes/atlas/styles/base.css'), 'utf8');
const { css, href } = cssAsset(source);
const outDir = path.join(root, 'worker/dist-assets/_mp/t');
mkdirSync(outDir, { recursive: true });
for (const f of readdirSync(outDir)) if (/^atlas\.[0-9a-f]+\.css$/.test(f)) rmSync(path.join(outDir, f));
writeFileSync(path.join(root, 'worker/dist-assets', href), css);
// Long-lived caching for hashed assets (Workers Static Assets reads _headers).
writeFileSync(
  path.join(root, 'worker/dist-assets/_headers'),
  '/_mp/t/*\n  Cache-Control: public, max-age=31536000, immutable\n  X-Content-Type-Options: nosniff\n/admin/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n  X-Content-Type-Options: nosniff\n',
);
const manifest = path.join(root, 'themes/atlas/src/css-manifest.ts');
const next = manifestSource(href, renderBuild(root, href));
if (readFileSync(manifest, 'utf8') !== next) writeFileSync(manifest, next);
console.log(`atlas css → ${href} (${css.length} bytes)`);
