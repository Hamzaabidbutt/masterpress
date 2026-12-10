/**
 * Phase 1 CPU gate for the synchronous publish path (docs/ARCHITECTURE.md §1.4).
 *
 * Measures, per post size: JSON.parse(request body) → Zod envelope → single-pass walk (validate + HTML + text +
 * headings + links + FAQ) → JSON.stringify(content) → page wrap (head tags, JSON-LD, pre-rendered header/footer)
 * → SHA-256 ETag.
 *
 * Why Node and not workerd: inside workerd, timers do not advance during pure CPU work (Spectre mitigation),
 * so in-Worker timing reads 0. Same V8, same code. Production CPU is then verified on a deployed preview
 * Worker with Workers Observability `cpuTime` (see docs/OPERATIONS.md).
 *
 * Three JIT states, because publish requests are rare and often land on an isolate that has not optimized this code:
 *   warm      default V8 tiers, after warm-up           (steady state)
 *   baseline  --max-opt=1 (Ignition + Sparkplug only)    (rarely-run code)
 *   cold      first call in a fresh process              (includes parse/compile of the modules)
 *
 * Usage: pnpm bench            → table + verdict, exit 1 if the gate fails
 *        BENCH_JSON=1 pnpm bench → machine-readable
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const SIZES = [500, 2000, 5000, 15000];
const GATE_WORDS = 5000;
const GATE_P99_MS = 5;
const ITER = 300;
const WARMUP = 60;
const COLD_RUNS = 5;

const self = fileURLToPath(import.meta.url);

async function load() {
  const { prepareSave } = await import('../../packages/shared/src/publish/prepare.ts');
  const { makeDoc } = await import('../../packages/shared/test/fixtures.ts');
  const { escapeHtml } = await import('../../packages/shared/src/util/html.ts');
  const header = `<header class="site-header"><div class="row row--main">${'<a href="/x/">Menu item</a>'.repeat(40)}</div></header>`;
  const footer = `<footer class="site-footer">${'<section class="widget"><h3>Widget</h3><p>Footer text block content.</p></section>'.repeat(30)}</footer>`;
  const sidebar = `<aside class="sidebar">${'<li><a href="/blog/recent/">Recent post title</a></li>'.repeat(10)}</aside>`;

  function body(words: number) {
    return JSON.stringify({
      type: 'post',
      title: 'Benchmark post title about edge rendering',
      status: 'published',
      content: makeDoc(words),
      termIds: [1, 2, 3],
      seo: {
        title: 'SEO title',
        description: 'Meta description for the benchmark post',
        focusKeywords: ['edge'],
      },
    });
  }

  function publish(bodyText: string) {
    const prep = prepareSave(bodyText, { siteHosts: ['example.com'], eagerImages: 1 });
    const { input, walk } = prep;
    const jsonld = JSON.stringify({
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'BlogPosting',
          headline: input.title,
          wordCount: walk.wordCount,
          image: walk.images.map((i) => i.src),
        },
        {
          '@type': 'BreadcrumbList',
          itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Home', item: '/' }],
        },
        walk.faq.length
          ? {
              '@type': 'FAQPage',
              mainEntity: walk.faq.map((f) => ({
                '@type': 'Question',
                name: f.question,
                acceptedAnswer: { '@type': 'Answer', text: f.answer },
              })),
            }
          : null,
      ].filter(Boolean),
    }).replace(/</g, '\\u003c');
    const t = escapeHtml(input.seo?.title ?? input.title);
    const head = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${t}</title><meta name="description" content="${escapeHtml(prep.excerpt)}"><link rel="canonical" href="https://example.com/blog/${prep.slug}/"><meta property="og:title" content="${t}"><script type="application/ld+json">${jsonld}</script><style>${':root{--c:#000}'.repeat(60)}</style></head>`;
    const page = `${head}<body>${header}<main><article><h1>${escapeHtml(input.title)}</h1>${walk.html}</article>${sidebar}</main>${footer}</body></html>`;
    const etag = createHash('sha256').update(page).digest('base64url').slice(0, 22);
    return { bytes: page.length, etag, words: walk.wordCount };
  }
  return { body, publish };
}

function stats(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
  return { p50: q(0.5), p95: q(0.95), p99: q(0.99), max: s[s.length - 1]! };
}

async function steady() {
  const { body, publish } = await load();
  const out: Record<number, ReturnType<typeof stats> & { htmlKB: number; words: number }> = {};
  for (const words of SIZES) {
    const b = body(words);
    for (let i = 0; i < WARMUP; i++) publish(b);
    const samples: number[] = [];
    let last = { bytes: 0, words: 0 };
    for (let i = 0; i < ITER; i++) {
      const t0 = performance.now();
      last = publish(b);
      samples.push(performance.now() - t0);
    }
    out[words] = { ...stats(samples), htmlKB: Math.round(last.bytes / 1024), words: last.words };
  }
  return out;
}

async function coldOnce(words: number, primed: boolean) {
  const t0 = performance.now();
  const { body, publish } = await load(); // module parse + compile counted, like a fresh isolate
  // "primed": what worker/src/publish/warm.ts does once per isolate, in waitUntil after the first admin response.
  if (primed) for (let i = 0; i < 3; i++) publish(body(300));
  const b = body(words); // body construction is the client's work: excluded below
  const t1 = performance.now();
  publish(b);
  const t2 = performance.now();
  return { load: t1 - t0, first: t2 - t1, bodyKB: Math.round(b.length / 1024) };
}

const mode = process.argv[2];
if (mode === '--child-steady') {
  process.stdout.write(JSON.stringify(await steady()));
} else if (mode === '--child-cold') {
  process.stdout.write(JSON.stringify(await coldOnce(Number(process.argv[3]), process.argv[4] === 'primed')));
} else {
  const run = (flags: string[], args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, [...flags, '--import', 'tsx', self, ...args], { encoding: 'utf8' }),
    );
  const warm = run([], ['--child-steady']);
  const baseline = run(['--max-opt=1'], ['--child-steady']);
  type Cold = { first: number; load: number; bodyKB: number };
  const avgCold = (w: number, primed: boolean): Cold => {
    const runs: Cold[] = Array.from({ length: COLD_RUNS }, () =>
      run([], ['--child-cold', String(w), primed ? 'primed' : 'unprimed']),
    );
    const worst = Math.max(...runs.map((r) => r.first));
    return { first: worst, load: runs[0]!.load, bodyKB: runs[0]!.bodyKB };
  };
  const cold: Record<number, Cold> = {};
  const coldPrimed: Record<number, Cold> = {};
  for (const w of SIZES) {
    cold[w] = avgCold(w, false);
    coldPrimed[w] = avgCold(w, true);
  }
  const f = (n: number) => n.toFixed(2).padStart(6);
  if (process.env.BENCH_JSON) {
    console.log(JSON.stringify({ warm, baseline, cold, coldPrimed }, null, 2));
  } else {
    console.log(`node ${process.version}  ${ITER} iterations, ms per publish (synchronous CPU path)\n`);
    console.log(
      'words  body KB  html KB | warm p50   p99 | baseline p50   p99 | cold 1st (worst of 5): unprimed  primed',
    );
    for (const w of SIZES) {
      console.log(
        `${String(warm[w].words).padStart(5)}  ${String(cold[w].bodyKB).padStart(7)}  ${String(warm[w].htmlKB).padStart(7)} | ${f(warm[w].p50)} ${f(warm[w].p99)} |      ${f(baseline[w].p50)} ${f(baseline[w].p99)} |                       ${f(cold[w].first)}  ${f(coldPrimed[w].first)}`,
      );
    }
  }
  const gate = Math.max(warm[GATE_WORDS].p99, baseline[GATE_WORDS].p99, coldPrimed[GATE_WORDS].first);
  const pass = gate <= GATE_P99_MS;
  console.log(
    `\nGATE @${GATE_WORDS} words: max(warm p99, baseline p99, primed-cold worst) = ${gate.toFixed(2)} ms (budget ${GATE_P99_MS} ms) → ${pass ? 'PASS' : 'FAIL'}`,
  );
  // Threshold above which the publish path renders in the queue consumer instead (§1.4 fallback).
  const threshold =
    SIZES.filter((w) => Math.max(warm[w].p99, baseline[w].p99, coldPrimed[w].first) <= GATE_P99_MS).pop() ??
    0;
  console.log(
    `Synchronous render threshold (largest size within budget): ${threshold} words ≈ ${cold[threshold]?.bodyKB ?? 0} KB request body`,
  );
  process.exit(pass ? 0 : 1);
}
