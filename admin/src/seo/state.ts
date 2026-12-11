import type { SeoInput } from '@masterpress/shared/schemas';
import { renderTitle, type SchemaType } from '@masterpress/shared/seo';
import type { AnalyzeResult } from './analyze';

/** What GET /site/seo/snippet returns: enough to preview the final title without SEO settings access. */
export interface Snippet {
  siteName: string;
  locale: string;
  tagline: string;
  host: string | null;
  separator: string;
  titles: { home: string; single: string; archive: string; search: string; notFound: string };
  types: Record<string, { title: string | null; noindex: boolean }>;
}

/** The editor's SEO form: plain strings and flags, converted to SeoInput on save. */
export interface SeoState {
  title: string;
  description: string;
  keyword: string;
  canonical: string;
  index: boolean;
  follow: boolean;
  schemaType: SchemaType | '';
  primaryTermId: number | null;
  breadcrumbTitle: string;
  cornerstone: boolean;
  ogTitle: string;
  ogDescription: string;
  ogImageId: number | null;
  twitterTitle: string;
  twitterDescription: string;
}

export type LoadedSeo = Partial<SeoInput> | null | undefined;

export function seoFromLoaded(s: LoadedSeo): SeoState {
  return {
    title: s?.title ?? '',
    description: s?.description ?? '',
    keyword: s?.focusKeywords?.[0] ?? '',
    canonical: s?.canonical ?? '',
    index: s?.robots?.index !== false,
    follow: s?.robots?.follow !== false,
    schemaType: s?.schemaType ?? '',
    primaryTermId: s?.primaryTermId ?? null,
    breadcrumbTitle: s?.breadcrumbTitle ?? '',
    cornerstone: !!s?.cornerstone,
    ogTitle: s?.og?.title ?? '',
    ogDescription: s?.og?.description ?? '',
    ogImageId: s?.og?.imageId ?? null,
    twitterTitle: s?.twitter?.title ?? '',
    twitterDescription: s?.twitter?.description ?? '',
  };
}

const opt = (v: string) => v.trim() || undefined;

/** Save payload. Empty strings are omitted so the server's fallbacks apply. */
export function seoToInput(s: SeoState, analysis: AnalyzeResult | null): SeoInput {
  const og = { title: opt(s.ogTitle), description: opt(s.ogDescription), imageId: s.ogImageId ?? undefined };
  const tw = { title: opt(s.twitterTitle), description: opt(s.twitterDescription) };
  return {
    title: opt(s.title),
    description: opt(s.description),
    focusKeywords: opt(s.keyword) ? [s.keyword.trim()] : undefined,
    canonical: opt(s.canonical),
    robots: { index: s.index, follow: s.follow },
    schemaType: s.schemaType || undefined,
    primaryTermId: s.primaryTermId ?? undefined,
    breadcrumbTitle: opt(s.breadcrumbTitle),
    cornerstone: s.cornerstone || undefined,
    og: og.title || og.description || og.imageId ? og : undefined,
    twitter: tw.title || tw.description ? tw : undefined,
    analysis: analysis
      ? { score: analysis.score, readability: analysis.readability, keyword: s.keyword.trim() || null }
      : undefined,
  };
}

/** The <title> the public page will carry (same template rules as the server's head builder). */
export function finalTitle(snippet: Snippet | null, postType: string, postTitle: string, seoTitle: string) {
  if (!snippet) return seoTitle || postTitle;
  const tpl = seoTitle || snippet.types[postType]?.title || snippet.titles.single;
  return renderTitle(tpl, {
    title: postTitle,
    sitename: snippet.siteName,
    tagline: snippet.tagline,
    sep: snippet.separator,
    page: 1,
    query: '',
  });
}

/** Problems the server would reject, caught before saving. */
export function seoProblems(s: SeoState): string[] {
  const out: string[] = [];
  if (s.canonical.trim() && !/^https?:\/\/[^\s/]+\.[^\s]+$/i.test(s.canonical.trim()))
    out.push('The canonical URL must be a full http(s) address.');
  if (s.title.length > 300) out.push('The SEO title is too long.');
  if (s.description.length > 500) out.push('The meta description is too long.');
  return out;
}
