/**
 * Content analysis bridge. The walker (the same one the server publishes with) turns the editor
 * document into text, headings, links and images; the shared analyzer scores it. Both run in a Web
 * Worker so typing never waits on them; where workers are unavailable (tests) it runs inline.
 */
import { walkContent } from '@masterpress/shared/blocks';
import { type Analysis, analyzeContent } from '@masterpress/shared/seo/analysis';

export interface AnalyzeRequest {
  doc: unknown;
  keyword: string;
  title: string;
  description: string;
  slug: string;
  lang: string;
  siteHosts: string[];
}
export interface AnalyzeResult extends Analysis {
  text: string;
  wordCount: number;
}

export function analyzeDoc(req: AnalyzeRequest): AnalyzeResult {
  const w = walkContent(req.doc, { siteHosts: req.siteHosts });
  const a = analyzeContent({
    keyword: req.keyword,
    title: req.title,
    description: req.description,
    slug: req.slug,
    text: w.text,
    headings: w.headings,
    links: w.links,
    images: w.images,
    wordCount: w.wordCount,
    lang: req.lang,
  });
  return { ...a, text: w.text.slice(0, 600), wordCount: w.wordCount };
}

export type AnalyzeMessage = { id: number; result: AnalyzeResult } | { id: number; error: string };

export interface Analyzer {
  run(req: AnalyzeRequest): Promise<AnalyzeResult>;
  dispose(): void;
}

/** One worker per editor; a newer request supersedes any still in flight. */
export function createAnalyzer(): Analyzer {
  let worker: Worker | null = null;
  try {
    if (typeof Worker !== 'undefined')
      worker = new Worker(new URL('./analyze.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    worker = null;
  }
  if (!worker)
    return {
      run: async (req) => analyzeDoc(req),
      dispose: () => undefined,
    };
  const w = worker;
  let seq = 0;
  const pending = new Map<number, { resolve: (r: AnalyzeResult) => void; reject: (e: Error) => void }>();
  w.onmessage = (ev: MessageEvent<AnalyzeMessage>) => {
    const p = pending.get(ev.data.id);
    if (!p) return;
    pending.delete(ev.data.id);
    if ('error' in ev.data) p.reject(new Error(ev.data.error));
    else p.resolve(ev.data.result);
  };
  w.onerror = (e) => {
    for (const p of pending.values()) p.reject(new Error(e.message || 'Analysis failed'));
    pending.clear();
  };
  return {
    run(req) {
      const id = ++seq;
      // Drop older requests: only the latest result matters.
      for (const [k, p] of pending) {
        p.reject(new Error('superseded'));
        pending.delete(k);
      }
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        w.postMessage({ id, req });
      });
    },
    dispose: () => w.terminate(),
  };
}
