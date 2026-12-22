/**
 * Render-time data contract between the Worker (or the admin preview) and the theme.
 * Everything here is plain data, already loaded; the theme never does I/O.
 */
import type {
  Conditions,
  Customizer,
  FooterData,
  HeaderData,
  HookData,
  HookName,
  Identity,
  SidebarData,
} from './schema';

/** A responsive image. `avif`/`webp` are srcset strings of the browser-made variants. */
export interface Img {
  src: string;
  width: number | null;
  height: number | null;
  alt: string;
  avif?: string;
  webp?: string;
  /** Dominant colour placeholder (#rrggbb). */
  lqip?: string | null;
}

export interface MenuNode {
  label: string;
  url: string;
  target?: '_blank' | null;
  rel?: string | null;
  cls?: string | null;
  children: MenuNode[];
}

export interface TermLink {
  id: number;
  name: string;
  url: string;
  count?: number;
  depth?: number;
}

export interface AuthorInfo {
  name: string;
  url: string | null;
  bio?: string | null;
  avatar?: Img | null;
}

export interface PostCard {
  id: number;
  type: string;
  title: string;
  url: string;
  excerpt: string;
  /** Unix seconds. */
  publishedAt: number;
  updatedAt: number;
  author: AuthorInfo | null;
  image: Img | null;
  terms: TermLink[];
  readingMinutes: number;
}

export interface SinglePost extends PostCard {
  html: string;
  /** Headings with ids, for the TOC widget. */
  headings: Array<{ level: number; id: string; text: string }>;
  primaryTerm: TermLink | null;
  ancestors: Array<{ title: string; url: string }>;
  /** Per-post layout overrides (post meta `_mp_layout`). */
  overrides: PostOverrides;
  /** Present when the site shows comments and this post has some, or accepts new ones. */
  comments?: { open: boolean; total: number; list: CommentView[] };
}

export interface PostOverrides {
  hideHeader?: boolean;
  hideFooter?: boolean;
  hideTitle?: boolean;
  sidebar?: 'default' | 'none' | 'left' | 'right';
  sidebarName?: string;
  width?: 'default' | 'normal' | 'narrow' | 'full';
  transparentHeader?: boolean;
}

export interface Paging {
  page: number;
  totalPages: number;
  /** URL of page 1 (page N is `${base}/page/N`). */
  base: string;
  /** Query-string paging instead (search): page N is `${base}?${query}&page=N`. */
  query?: string;
}

export interface CommentView {
  id: number;
  author: string;
  url: string | null;
  /** Written by someone who works on the site. */
  staff: boolean;
  text: string;
  createdAt: number;
  replies: CommentView[];
}

export interface SearchFilter {
  label: string;
  url: string;
  current: boolean;
}

export type PageContext =
  | { kind: 'single'; post: SinglePost; isFront: boolean; prev: PostCard | null; next: PostCard | null }
  | { kind: 'home'; posts: PostCard[]; paging: Paging; isFront: boolean; title: string }
  | {
      kind: 'archive';
      archive: {
        by: 'term' | 'type' | 'author';
        title: string;
        description: string;
        termId?: number;
        type?: string;
      };
      posts: PostCard[];
      paging: Paging;
    }
  | {
      kind: 'search';
      query: string;
      posts: PostCard[];
      paging: Paging;
      /** Active content-type filter (kept by the search form). */
      type?: string | null;
      /** "All / Posts / Pages" links; shown when the site has more than one searchable type. */
      filters?: SearchFilter[];
      /** Matching items (capped; see `totalCapped`). */
      total?: number;
      totalCapped?: boolean;
    }
  | { kind: '404' };

export interface SiteInfo {
  name: string;
  lang: string;
  /** IANA zone for displayed dates. */
  timezone: string;
  /** https://host — for canonical/og URLs. */
  origin: string;
  identity: Identity;
  logo: Img | null;
  /** Site icon URL (favicon), if set. */
  icon: string | null;
  /** Hashed stylesheet path served as a free static asset. */
  cssHref: string;
}

export interface Part<T> {
  id: number;
  name: string;
  conditions: Conditions;
  priority: number;
  data: T;
  hook?: HookName | null;
}

/** Everything that only changes when `render_generation` changes (cached per isolate per gen). */
export interface ThemeData {
  site: SiteInfo;
  customizer: Customizer;
  headers: Part<HeaderData>[];
  footers: Part<FooterData>[];
  sidebars: Part<SidebarData>[];
  hooks: Part<HookData>[];
  /** Menus by location handle and by `menu-<id>`. */
  menus: Record<string, MenuNode[]>;
}

/** Listing data requested by the chosen layout (recent posts widgets, term lists, related posts). */
export interface Needs {
  recent: Array<{ postType: string; count: number }>;
  terms: string[];
  related: number;
}

export interface NeedsData {
  /** Keyed `${postType}:${count}`. */
  recent: Record<string, PostCard[]>;
  terms: Record<string, TermLink[]>;
  related: PostCard[];
}

export interface RenderInput {
  theme: ThemeData;
  ctx: PageContext;
  data: NeedsData;
  /** Request path (canonical, no trailing slash except "/"), for aria-current and canonical. */
  path: string;
  /** SEO head fields (Phase 4 extends this). */
  head: HeadInfo;
  /** Inline <style> body for customizer variables (the caller hashes it for CSP). */
  inlineCss: string;
  /** Inline speculation-rules JSON or null. */
  speculation: string | null;
  /** The site's own code (analytics, ads), printed as is. */
  code?: { head: string; body: string } | null;
}

export interface HeadInfo {
  title: string;
  description: string;
  canonical: string | null;
  robots: string | null;
  /** Open Graph (Facebook, LinkedIn, Slack…). */
  og?: OpenGraph | null;
  /** X card; X falls back to og:* for anything not set here. */
  twitter?: TwitterCard | null;
  /** hreflang alternates, x-default included when there is one. */
  alternates?: Array<{ hreflang: string; href: string }>;
  /** Feed discovery links (RSS). */
  feeds?: Array<{ title: string; href: string }>;
  /** Search console verification tags (name → content). */
  verification?: Array<{ name: string; content: string }>;
  /** Serialized JSON-LD graph, already safe inside a script element. */
  jsonLd?: string | null;
  /** Language of this page when it differs from the site's (translations). */
  lang?: string | null;
  /** Right-to-left script. */
  rtl?: boolean;
  /** This page in other languages, itself included, for the header's language switcher. */
  languages?: Array<{ lang: string; label: string; href: string; current: boolean }>;
}

export interface OpenGraph {
  type: 'website' | 'article' | 'profile';
  title: string;
  description: string;
  url: string | null;
  locale: string;
  image: { url: string; width: number | null; height: number | null; alt: string } | null;
  article?: {
    publishedTime: string;
    modifiedTime: string;
    section: string | null;
    tags: string[];
  };
}

export interface TwitterCard {
  card: 'summary' | 'summary_large_image';
  site: string | null;
  title: string | null;
  description: string | null;
  image: string | null;
  imageAlt: string | null;
}
