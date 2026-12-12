/**
 * CPU of a public page render (cache miss), per page type and theme preset.
 *
 * Covers the synchronous work after D1 has answered: layout resolution, the theme render (header,
 * footer, sidebar, cards, post body already stored as HTML at publish), inline CSS, speculation rules,
 * the JSON-LD serialisation and the three SHA-256 hashes (CSS and speculation for the CSP, the ETag).
 * D1 and R2 time is I/O, not CPU, and is not counted against the 10 ms CPU limit.
 *
 * Node, not workerd: workerd timers do not advance during pure CPU work. Same V8, same code.
 * Two JIT states: warm (default tiers after warm-up) and baseline (--max-opt=1, rarely-run code).
 *
 * Usage: node --import tsx tests/perf/render-cpu.bench.ts   (pnpm bench:render)
 * Gate: p99 ≤ 5 ms for every page type in both states (half the free plan's 10 ms CPU limit).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const GATE_P99_MS = 5;
const ITER = 300;
const WARMUP = 60;
const self = fileURLToPath(import.meta.url);

async function load() {
  const { themeFromPreset, card, single } = await import('../../themes/atlas/test/fixtures.ts');
  const { collectNeeds, inlineCss, renderPage, resolveLayout, speculationRules } = await import(
    '../../themes/atlas/src/render.ts'
  );
  const { walkContent } = await import('../../packages/shared/src/blocks/walker.ts');
  const { makeDoc } = await import('../../packages/shared/test/fixtures.ts');
  type Ctx = Parameters<typeof resolveLayout>[1];
  type Theme = ReturnType<typeof themeFromPreset>;

  const cards = (n: number) => Array.from({ length: n }, (_, i) => card(i + 1));
  const paging = (base: string) => ({ page: 1, totalPages: 8, base });
  const post = (words: number) => {
    const w = walkContent(makeDoc(words), { siteHosts: ['demo.example'] });
    return single({ html: w.html, headings: w.headings });
  };
  const posts2k = post(2000);
  const posts5k = post(5000);

  const pages: Record<string, { ctx: Ctx; path: string }> = {
    'single 2k words': {
      ctx: { kind: 'single', post: posts2k, isFront: false, prev: card(6), next: card(8) },
      path: '/post-7',
    },
    'single 5k words': {
      ctx: { kind: 'single', post: posts5k, isFront: false, prev: card(6), next: card(8) },
      path: '/post-7',
    },
    'home (10 cards)': {
      ctx: { kind: 'home', posts: cards(10), paging: paging('/'), isFront: true, title: 'Home' },
      path: '/',
    },
    'archive (10 cards)': {
      ctx: {
        kind: 'archive',
        archive: { by: 'term', title: 'News', description: 'All the news.', termId: 3 },
        posts: cards(10),
        paging: paging('/category/news'),
      },
      path: '/category/news',
    },
    'search (10 results)': {
      ctx: {
        kind: 'search',
        query: 'edge rendering',
        posts: cards(10),
        paging: { ...paging('/search'), query: 'q=edge+rendering' },
        total: 74,
        filters: [
          { label: 'All', url: '/search?q=edge+rendering', active: true },
          { label: 'Posts', url: '/search?q=edge+rendering&type=post', active: false },
        ] as never,
      },
      path: '/search',
    },
    '404': { ctx: { kind: '404' }, path: '/missing' },
  };

  const sha = (s: string) => createHash('sha256').update(s).digest('base64');
  function renderOnce(theme: Theme, ctx: Ctx, path: string) {
    // Contexts are mutated by the worker (prev/next): render from a shallow copy, as the worker does.
    const c = { ...ctx } as Ctx;
    const r = resolveLayout(theme, c);
    const needs = collectNeeds(theme, r, c);
    const data = {
      recent: Object.fromEntries(needs.recent.map((n) => [`${n.postType}:${n.count}`, cards(n.count)])),
      terms: Object.fromEntries(
        needs.terms.map((t) => [
          t,
          Array.from({ length: 12 }, (_, i) => ({
            id: i + 1,
            name: `Term ${i + 1}`,
            url: `/category/t${i + 1}`,
            count: i,
            children: [],
          })),
        ]),
      ),
      related: needs.related ? cards(needs.related) : [],
    };
    const css = inlineCss(theme, r);
    const spec = speculationRules(theme.customizer.prefetch);
    const jsonLd = JSON.stringify({
      '@context': 'https://schema.org',
      '@graph': [
        { '@type': 'WebSite', name: theme.site.name, url: theme.site.origin },
        { '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Home' }] },
        c.kind === 'single' ? { '@type': 'BlogPosting', headline: c.post.title } : { '@type': 'WebPage' },
      ],
    }).replace(/</g, '\\u003c');
    const html = renderPage(
      {
        theme,
        ctx: c,
        data: data as never,
        path,
        head: {
          title: 'Title',
          description: 'Description of the page for search results.',
          canonical: `https://demo.example${path}`,
          robots: null,
          jsonLd,
        } as never,
        inlineCss: css,
        speculation: spec,
      },
      r,
    );
    sha(css);
    if (spec) sha(spec);
    sha(html);
    return html.length;
  }
  return {
    themes: { blog: themeFromPreset('blog'), business: themeFromPreset('business') },
    pages,
    renderOnce,
  };
}

function stats(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
  return { p50: q(0.5), p99: q(0.99) };
}

type Row = { p50: number; p99: number; kb: number };

async function steady() {
  const { themes, pages, renderOnce } = await load();
  const out: Record<string, Row> = {};
  for (const [preset, theme] of Object.entries(themes)) {
    for (const [name, { ctx, path }] of Object.entries(pages)) {
      for (let i = 0; i < WARMUP; i++) renderOnce(theme, ctx, path);
      const samples: number[] = [];
      let bytes = 0;
      for (let i = 0; i < ITER; i++) {
        const t0 = performance.now();
        bytes = renderOnce(theme, ctx, path);
        samples.push(performance.now() - t0);
      }
      out[`${preset} · ${name}`] = { ...stats(samples), kb: Math.round(bytes / 1024) };
    }
  }
  return out;
}

/** A fresh process: module load, then the very first render of one page (lazy compilation included). */
async function coldOnce(page: string) {
  const t0 = performance.now();
  // What worker/src/index.ts does in global scope (Worker startup, not request CPU).
  new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' }).format(0);
  const tIcu = performance.now();
  const { themes, pages, renderOnce } = await load();
  const t1 = performance.now();
  renderOnce(themes.blog, pages[page]!.ctx, pages[page]!.path);
  return { icu: tIcu - t0, load: t1 - tIcu, first: performance.now() - t1 };
}

if (process.argv[2] === '--child') {
  process.stdout.write(JSON.stringify(await steady()));
} else if (process.argv[2] === '--cold') {
  process.stdout.write(JSON.stringify(await coldOnce(process.argv[3]!)));
} else {
  const run = <T>(flags: string[], args: string[] = ['--child']): T =>
    JSON.parse(
      execFileSync(process.execPath, [...flags, '--import', 'tsx', self, ...args], { encoding: 'utf8' }),
    );
  const warm = run<Record<string, Row>>([]);
  const baseline = run<Record<string, Row>>(['--max-opt=1']);
  // First render in a new isolate, worst of 5 fresh processes, for the heaviest page.
  const colds = Array.from({ length: 5 }, () =>
    run<{ icu: number; load: number; first: number }>([], ['--cold', 'single 5k words']),
  );
  const cold = Math.max(...colds.map((c) => c.first));
  const f = (n: number) => n.toFixed(2).padStart(6);
  if (process.env.BENCH_JSON) console.log(JSON.stringify({ warm, baseline }, null, 2));
  else {
    console.log(`node ${process.version}  ${ITER} renders each, ms of CPU per cache-miss render\n`);
    console.log(`${'page'.padEnd(36)} html KB | warm p50   p99 | baseline p50   p99`);
    for (const k of Object.keys(warm)) {
      console.log(
        `${k.padEnd(36)} ${String(warm[k]!.kb).padStart(7)} | ${f(warm[k]!.p50)} ${f(warm[k]!.p99)} |      ${f(baseline[k]!.p50)} ${f(baseline[k]!.p99)}`,
      );
    }
  }
  console.log(
    `\nCold isolate, first render of "blog · single 5k words" (worst of 5): ${cold.toFixed(2)} ms` +
      ` (ICU warmed in global scope at Worker startup: ${colds[0]!.icu.toFixed(1)} ms, outside request CPU)`,
  );
  const worst = Math.max(cold, ...Object.keys(warm).map((k) => Math.max(warm[k]!.p99, baseline[k]!.p99)));
  const pass = worst <= GATE_P99_MS;
  console.log(
    `GATE: worst of every p99 and the cold first render = ${worst.toFixed(2)} ms (budget ${GATE_P99_MS} ms) → ${pass ? 'PASS' : 'FAIL'}`,
  );
  process.exit(pass ? 0 : 1);
}
