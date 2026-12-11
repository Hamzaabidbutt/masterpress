import { PRESETS } from '../src/presets';
import { collectNeeds, inlineCss, renderPage, resolveLayout, speculationRules } from '../src/render';
import { Identity, PartData, type PartKind, parseCustomizer } from '../src/schema';
import type { NeedsData, PageContext, Part, PostCard, SinglePost, ThemeData } from '../src/types';

export function themeFromPreset(name: 'blog' | 'business', extra: Partial<ThemeData> = {}): ThemeData {
  const preset = PRESETS[name]!;
  const parts = preset.parts.map((p, i) => ({
    id: i + 1,
    name: p.name,
    conditions: p.conditions,
    priority: p.priority,
    hook: (p.hook ?? null) as Part<unknown>['hook'],
    kind: p.kind,
    data: PartData[p.kind as PartKind].parse(p.data),
  }));
  const of = <K extends PartKind>(k: K) => parts.filter((p) => p.kind === k) as never[];
  return {
    site: {
      name: 'Demo <Site>',
      lang: 'en',
      timezone: 'UTC',
      origin: 'https://demo.example',
      identity: Identity.parse({
        tagline: 'Just a demo',
        social: [{ network: 'github', url: 'https://github.com/example' }],
        contact: { phone: '+1 555 0100', email: 'hi@demo.example', address: '1 Main St' },
      }),
      logo: null,
      icon: null,
      cssHref: '/_mp/t/atlas.test.css',
    },
    customizer: parseCustomizer(preset.customizer),
    headers: of('header'),
    footers: of('footer'),
    sidebars: of('sidebar'),
    hooks: of('hook'),
    menus: {
      primary: [
        { label: 'Home', url: '/', children: [] },
        {
          label: 'Guides',
          url: '/guides',
          children: [{ label: 'Setup & <install>', url: '/guides/setup', children: [] }],
        },
      ],
      footer: [{ label: 'About', url: '/about', children: [] }],
    },
    ...extra,
  };
}

export const card = (id: number, over: Partial<PostCard> = {}): PostCard => ({
  id,
  type: 'post',
  title: `Post ${id}`,
  url: `/post-${id}`,
  excerpt: 'An excerpt with several words in it for the card.',
  publishedAt: 1_765_000_000 + id,
  updatedAt: 1_765_000_000 + id,
  author: { name: 'Ada', url: '/author/ada' },
  image: {
    src: `https://media.example/s/1/p${id}.jpg`,
    width: 1200,
    height: 800,
    alt: '',
    webp: `https://media.example/s/1/p${id}-640.webp 640w`,
  },
  terms: [{ id: 3, name: 'News', url: '/category/news' }],
  readingMinutes: 3,
  ...over,
});

export const single = (over: Partial<SinglePost> = {}): SinglePost => ({
  ...card(7),
  html: '<h2 id="intro">Intro</h2><p>Hello</p><h2 id="more">More</h2><p>World</p>',
  headings: [
    { level: 2, id: 'intro', text: 'Intro' },
    { level: 2, id: 'more', text: 'More' },
  ],
  primaryTerm: { id: 3, name: 'News', url: '/category/news' },
  ancestors: [],
  overrides: {},
  ...over,
});

export const emptyData = (): NeedsData => ({ recent: {}, terms: {}, related: [] });

export function render(theme: ThemeData, ctx: PageContext, path: string, data = emptyData()) {
  const r = resolveLayout(theme, ctx);
  const needs = collectNeeds(theme, r, ctx);
  const out = renderPage(
    {
      theme,
      ctx,
      data,
      path,
      head: {
        title: 'T',
        description: 'D',
        canonical: `https://demo.example${path}`,
        robots: null,
        ogImage: null,
      },
      inlineCss: inlineCss(theme, r),
      speculation: speculationRules(theme.customizer.prefetch),
    },
    r,
  );
  return { html: out, r, needs };
}
