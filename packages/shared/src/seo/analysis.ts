/**
 * Content analysis for the editor's SEO panel (ARCHITECTURE §6.3). Pure and synchronous: the admin
 * runs it in a Web Worker on the walker's output; the server only stores the resulting score.
 * Keyphrase checks work in any language; readability checks that depend on English grammar
 * (Flesch reading ease, passive voice) only run for English content.
 */

export type CheckStatus = 'good' | 'ok' | 'bad';
export interface Check {
  id: string;
  group: 'seo' | 'readability';
  status: CheckStatus;
  message: string;
}
export interface Analysis {
  /** 0–100, from the SEO checks. */
  score: number;
  /** 0–100, from the readability checks. */
  readability: number;
  flesch: number | null;
  checks: Check[];
}

export interface AnalysisInput {
  keyword: string;
  /** The final SEO title (template applied). */
  title: string;
  description: string;
  slug: string;
  text: string;
  headings: Array<{ level: number; text: string }>;
  links: Array<{ href: string; internal: boolean }>;
  images: Array<{ alt: string }>;
  wordCount: number;
  lang: string;
  /** Other posts' focus keyphrases on the site (duplicate check); optional. */
  usedKeywords?: string[];
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** Whole-phrase occurrences of `kw` in `text` (both normalized). */
export function countPhrase(text: string, kw: string): number {
  const t = ` ${norm(text)} `;
  const k = norm(kw);
  if (!k) return 0;
  let n = 0;
  let i = t.indexOf(` ${k} `);
  while (i !== -1) {
    n++;
    i = t.indexOf(` ${k} `, i + k.length + 1);
  }
  return n;
}
/** Every word of the keyphrase present (any order): how editors actually phrase titles. */
const hasAllWords = (text: string, kw: string) => {
  const words = new Set(norm(text).split(' '));
  return norm(kw)
    .split(' ')
    .filter(Boolean)
    .every((w) => words.has(w));
};

export function sentences(text: string): string[] {
  return text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?…]["”’)]?)\s+(?=[\p{Lu}\p{N}"“‘(])/u)
    .map((s) => s.trim())
    .filter((s) => /\p{L}/u.test(s));
}
const words = (s: string) => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));

/** English syllable estimate (vowel groups, silent e, -le), good enough for Flesch. */
export function syllables(word: string): number {
  let w = word.toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return 0;
  if (w.length <= 3) return 1;
  w = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '');
  const m = w.match(/[aeiouy]{1,2}/g);
  return Math.max(1, m?.length ?? 1);
}

export function fleschReadingEase(text: string): number | null {
  const ss = sentences(text);
  const ws = ss.flatMap(words);
  if (ss.length < 2 || ws.length < 50) return null;
  const syl = ws.reduce((n, w) => n + syllables(w), 0);
  const v = 206.835 - 1.015 * (ws.length / ss.length) - 84.6 * (syl / ws.length);
  return Math.round(Math.max(0, Math.min(100, v)) * 10) / 10;
}

const PASSIVE =
  /\b(am|is|are|was|were|be|been|being|get|gets|got|gotten)\s+(\w+\s+)?(\w+ed|built|done|made|known|given|taken|seen|shown|written|found|held|kept|left|lost|paid|put|said|sent|set|sold|told|thought|understood|won|chosen|driven|eaten|fallen|forgotten|hidden|broken|spoken|stolen|worn)\b/i;

export function analyzeContent(i: AnalysisInput): Analysis {
  const checks: Check[] = [];
  const add = (id: string, group: Check['group'], status: CheckStatus, message: string) =>
    checks.push({ id, group, status, message });
  const kw = i.keyword.trim();
  const english = /^en\b/i.test(i.lang);

  // ── keyphrase ──
  if (!kw) {
    add('keyphrase', 'seo', 'bad', 'Set a focus keyphrase to get keyphrase checks.');
  } else {
    const t = norm(i.title);
    const k = norm(kw);
    if (t.startsWith(k)) add('kw-title', 'seo', 'good', 'The keyphrase starts the SEO title.');
    else if (countPhrase(i.title, kw) || hasAllWords(i.title, kw))
      add('kw-title', 'seo', 'ok', 'The keyphrase is in the SEO title; moving it to the start helps.');
    else add('kw-title', 'seo', 'bad', 'Add the keyphrase to the SEO title.');

    add(
      'kw-description',
      'seo',
      countPhrase(i.description, kw) || hasAllWords(i.description, kw) ? 'good' : 'bad',
      countPhrase(i.description, kw) || hasAllWords(i.description, kw)
        ? 'The meta description contains the keyphrase.'
        : 'Use the keyphrase in the meta description.',
    );

    const slugWords = new Set(i.slug.toLowerCase().split(/[-_/]+/));
    const kwWords = norm(kw)
      .split(' ')
      .filter((w) => w.length > 2);
    const inSlug = kwWords.filter((w) => slugWords.has(w)).length;
    add(
      'kw-slug',
      'seo',
      inSlug === kwWords.length ? 'good' : inSlug ? 'ok' : 'bad',
      inSlug === kwWords.length
        ? 'The URL slug contains the keyphrase.'
        : inSlug
          ? 'The slug contains part of the keyphrase.'
          : 'Put the keyphrase in the URL slug.',
    );

    const firstPara = i.text.split('\n').find((p) => p.trim().length > 0) ?? '';
    add(
      'kw-intro',
      'seo',
      countPhrase(firstPara, kw) || hasAllWords(firstPara, kw) ? 'good' : 'bad',
      countPhrase(firstPara, kw) || hasAllWords(firstPara, kw)
        ? 'The keyphrase appears in the first paragraph.'
        : 'Use the keyphrase in the first paragraph.',
    );

    const n = countPhrase(i.text, kw);
    const density = i.wordCount ? (n * k.split(' ').length * 100) / i.wordCount : 0;
    const dRound = Math.round(density * 10) / 10;
    if (i.wordCount < 100)
      add('kw-density', 'seo', 'ok', `Keyphrase used ${n}×; write more to judge density.`);
    else if (density > 3)
      add('kw-density', 'seo', 'bad', `Keyphrase density is ${dRound}% — that reads as stuffing.`);
    else if (density >= 0.5) add('kw-density', 'seo', 'good', `Keyphrase density is ${dRound}% (${n}×).`);
    else
      add(
        'kw-density',
        'seo',
        n ? 'ok' : 'bad',
        `Keyphrase density is ${dRound}% (${n}×); use it a bit more.`,
      );

    const subs = i.headings.filter((h) => h.level <= 3);
    if (subs.length) {
      const hits = subs.filter((h) => countPhrase(h.text, kw) || hasAllWords(h.text, kw)).length;
      add(
        'kw-subheadings',
        'seo',
        hits ? 'good' : 'ok',
        hits
          ? `The keyphrase appears in ${hits} subheading${hits > 1 ? 's' : ''}.`
          : 'Use the keyphrase in a subheading.',
      );
    }
    if (i.images.length) {
      const alt = i.images.some((im) => countPhrase(im.alt, kw) || hasAllWords(im.alt, kw));
      add(
        'kw-alt',
        'seo',
        alt ? 'good' : 'ok',
        alt
          ? 'An image alt text has the keyphrase.'
          : 'Describe an image with the keyphrase in its alt text.',
      );
    }
    if (i.usedKeywords?.some((u) => norm(u) === k))
      add('kw-unique', 'seo', 'bad', 'Another post already targets this keyphrase.');
  }

  // ── snippet ──
  const tl = i.title.length;
  add(
    'title-length',
    'seo',
    tl >= 30 && tl <= 60 ? 'good' : tl >= 15 && tl <= 70 ? 'ok' : 'bad',
    tl > 70
      ? `The SEO title is ${tl} characters; search results cut it off around 60.`
      : tl < 30
        ? `The SEO title is short (${tl} characters).`
        : `The SEO title is ${tl} characters.`,
  );
  const dl = i.description.length;
  add(
    'description-length',
    'seo',
    dl >= 120 && dl <= 160 ? 'good' : dl >= 50 ? 'ok' : 'bad',
    !dl
      ? 'Write a meta description (search engines otherwise pick text from the page).'
      : dl > 160
        ? `The meta description is ${dl} characters; it may be cut off after ~160.`
        : `The meta description is ${dl} characters${dl < 120 ? '; 120–160 uses the space best' : ''}.`,
  );

  // ── content ──
  add(
    'length',
    'seo',
    i.wordCount >= 300 ? 'good' : i.wordCount >= 150 ? 'ok' : 'bad',
    `The text has ${i.wordCount} words${i.wordCount < 300 ? '; 300 or more ranks more reliably' : ''}.`,
  );
  const internal = i.links.filter((l) => l.internal).length;
  const outbound = i.links.length - internal;
  add(
    'internal-links',
    'seo',
    internal ? 'good' : 'bad',
    internal ? `${internal} internal link${internal > 1 ? 's' : ''}.` : 'Link to related pages on this site.',
  );
  add(
    'outbound-links',
    'seo',
    outbound ? 'good' : 'ok',
    outbound
      ? `${outbound} outbound link${outbound > 1 ? 's' : ''}.`
      : 'Consider linking to a good outside source.',
  );
  const noAlt = i.images.filter((im) => !im.alt.trim()).length;
  if (!i.images.length) add('images', 'seo', 'ok', 'Add an image to make the post more engaging.');
  else
    add(
      'images',
      'seo',
      noAlt ? 'bad' : 'good',
      noAlt ? `${noAlt} image${noAlt > 1 ? 's have' : ' has'} no alt text.` : 'Every image has alt text.',
    );

  // ── readability ──
  const ss = sentences(i.text);
  const flesch = english ? fleschReadingEase(i.text) : null;
  if (flesch !== null)
    add(
      'flesch',
      'readability',
      flesch >= 60 ? 'good' : flesch >= 50 ? 'ok' : 'bad',
      `Flesch reading ease ${flesch}${flesch >= 60 ? ' (easy to read)' : flesch >= 50 ? ' (fairly difficult)' : ' (difficult: shorter sentences and words help)'}.`,
    );
  if (ss.length >= 5) {
    const long = ss.filter((s) => words(s).length > 20).length;
    const pct = Math.round((long * 100) / ss.length);
    add(
      'sentence-length',
      'readability',
      pct <= 25 ? 'good' : pct <= 35 ? 'ok' : 'bad',
      `${pct}% of sentences have more than 20 words${pct > 25 ? ' (aim for 25% or less)' : ''}.`,
    );
    if (english) {
      const passive = ss.filter((s) => PASSIVE.test(s)).length;
      const pp = Math.round((passive * 100) / ss.length);
      add(
        'passive',
        'readability',
        pp <= 10 ? 'good' : pp <= 15 ? 'ok' : 'bad',
        `${pp}% of sentences use the passive voice${pp > 10 ? ' (aim for 10% or less)' : ''}.`,
      );
    }
    let run = 1;
    let worst = 1;
    for (let k = 1; k < ss.length; k++) {
      const a = words(ss[k - 1]!)[0]?.toLowerCase();
      const b = words(ss[k]!)[0]?.toLowerCase();
      run = a && a === b ? run + 1 : 1;
      worst = Math.max(worst, run);
    }
    add(
      'sentence-starts',
      'readability',
      worst >= 3 ? 'bad' : 'good',
      worst >= 3 ? `${worst} sentences in a row start with the same word.` : 'Sentence openings vary.',
    );
  }
  const paras = i.text.split('\n').filter((p) => p.trim());
  const longParas = paras.filter((p) => words(p).length > 150).length;
  if (paras.length)
    add(
      'paragraphs',
      'readability',
      longParas ? 'ok' : 'good',
      longParas
        ? `${longParas} paragraph${longParas > 1 ? 's are' : ' is'} over 150 words.`
        : 'Paragraphs are a comfortable length.',
    );
  if (i.wordCount > 300) {
    const subs = i.headings.filter((h) => h.level <= 4).length;
    const per = i.wordCount / (subs + 1);
    add(
      'subheadings',
      'readability',
      per <= 300 ? 'good' : per <= 450 ? 'ok' : 'bad',
      subs ? `One subheading per ${Math.round(per)} words.` : 'Break the text up with subheadings.',
    );
  }

  const scoreOf = (g: Check['group']) => {
    const cs = checks.filter((c) => c.group === g);
    if (!cs.length) return 0;
    return Math.round(
      (cs.reduce((n, c) => n + (c.status === 'good' ? 1 : c.status === 'ok' ? 0.5 : 0), 0) * 100) / cs.length,
    );
  };
  return { score: scoreOf('seo'), readability: scoreOf('readability'), flesch, checks };
}
