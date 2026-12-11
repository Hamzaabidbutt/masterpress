/**
 * JSON-LD graph (one `@graph` per page, nodes linked by `@id`), in the shape Google's structured
 * data guidelines and schema.org expect: WebSite (+ SearchAction), Organization or Person
 * (publisher), WebPage-family node, BreadcrumbList, primary ImageObject, and per page kind an
 * Article-family node, FAQ questions, VideoObjects, a ProfilePage person or a CollectionPage list.
 *
 * Pure: no bindings, so the schema-shape tests can call it directly (tests/scripts/seo.test.ts).
 */

export interface LdImage {
  url: string;
  width: number | null;
  height: number | null;
  alt?: string;
}

export interface LdPerson {
  name: string;
  url: string | null;
  description?: string | null;
}

export interface GraphInput {
  origin: string;
  site: { name: string; description: string; lang: string };
  publisher: {
    kind: 'organization' | 'person';
    name: string;
    logo: LdImage | null;
    sameAs: string[];
  };
  page: {
    kind: 'single' | 'home' | 'archive' | 'author' | 'search';
    url: string;
    name: string;
    description: string;
    lang: string;
    /** WebPage subtype for single pages (AboutPage, ContactPage, FAQPage, ItemPage, WebPage). */
    pageType?: string;
    image: LdImage | null;
    breadcrumbs: Array<{ name: string; url: string }>;
    datePublished?: number | null;
    dateModified?: number | null;
  };
  article?: {
    type: string;
    headline: string;
    author: LdPerson | null;
    section: string | null;
    keywords: string[];
    wordCount: number;
  };
  /** Author archive: the person the ProfilePage is about. */
  person?: LdPerson;
  /** Listing pages: the items shown (ItemList). */
  items?: Array<{ url: string; name: string }>;
  faq?: Array<{ q: string; a: string }>;
  videos?: Array<{ provider: 'youtube' | 'vimeo'; id: string; title: string }>;
}

type Node = Record<string, unknown>;

const iso = (s: number) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const ref = (id: string) => ({ '@id': id });
const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`);

function imageNode(id: string, img: LdImage, inLanguage?: string): Node {
  const n: Node = { '@type': 'ImageObject', '@id': id, url: img.url, contentUrl: img.url };
  if (img.width) n.width = img.width;
  if (img.height) n.height = img.height;
  if (img.alt) n.caption = img.alt;
  if (inLanguage) n.inLanguage = inLanguage;
  return n;
}

function personNode(id: string, p: LdPerson): Node {
  const n: Node = { '@type': 'Person', '@id': id, name: p.name };
  if (p.url) n.url = p.url;
  if (p.description) n.description = clip(p.description, 300);
  return n;
}

export function buildGraph(g: GraphInput): Node {
  const o = g.origin;
  const websiteId = `${o}/#website`;
  const publisherId = g.publisher.kind === 'person' ? `${o}/#person` : `${o}/#organization`;
  const pageId = `${g.page.url}#webpage`;
  const graph: Node[] = [];

  // ── site + publisher ──
  graph.push({
    '@type': 'WebSite',
    '@id': websiteId,
    url: `${o}/`,
    name: g.site.name,
    ...(g.site.description ? { description: g.site.description } : {}),
    publisher: ref(publisherId),
    inLanguage: g.site.lang,
    potentialAction: {
      '@type': 'SearchAction',
      target: { '@type': 'EntryPoint', urlTemplate: `${o}/search?q={search_term_string}` },
      'query-input': 'required name=search_term_string',
    },
  });
  const pub: Node = {
    '@type': g.publisher.kind === 'person' ? 'Person' : 'Organization',
    '@id': publisherId,
    name: g.publisher.name,
    url: `${o}/`,
  };
  if (g.publisher.logo) {
    const logo = imageNode(`${o}/#logo`, g.publisher.logo);
    if (g.publisher.kind === 'person') pub.image = logo;
    else pub.logo = logo;
  }
  if (g.publisher.sameAs.length) pub.sameAs = g.publisher.sameAs;
  graph.push(pub);

  // ── the page ──
  const p = g.page;
  const kindType =
    p.kind === 'single'
      ? p.pageType || 'WebPage'
      : p.kind === 'search'
        ? 'SearchResultsPage'
        : p.kind === 'author'
          ? 'ProfilePage'
          : 'CollectionPage';
  const faq = g.faq?.filter((f) => f.q && f.a) ?? [];
  const types = faq.length && kindType !== 'FAQPage' ? [kindType, 'FAQPage'] : kindType;
  const page: Node = {
    '@type': types,
    '@id': pageId,
    url: p.url,
    name: p.name,
    isPartOf: ref(websiteId),
    inLanguage: p.lang,
  };
  if (p.description) page.description = p.description;
  if (p.datePublished) page.datePublished = iso(p.datePublished);
  if (p.dateModified) page.dateModified = iso(p.dateModified);
  if (p.kind === 'home' && p.url === `${o}/`) page.about = ref(publisherId);
  if (p.image) {
    graph.push(imageNode(`${p.url}#primaryimage`, p.image, p.lang));
    page.primaryImageOfPage = ref(`${p.url}#primaryimage`);
    page.image = ref(`${p.url}#primaryimage`);
  }
  if (p.breadcrumbs.length > 1) {
    page.breadcrumb = ref(`${p.url}#breadcrumb`);
    graph.push({
      '@type': 'BreadcrumbList',
      '@id': `${p.url}#breadcrumb`,
      itemListElement: p.breadcrumbs.map((b, i) => ({
        '@type': 'ListItem',
        position: i + 1,
        name: b.name,
        item: b.url,
      })),
    });
  }
  if (faq.length) {
    page.mainEntity = faq.map((f) => ({
      '@type': 'Question',
      name: f.q,
      acceptedAnswer: { '@type': 'Answer', text: f.a },
    }));
  }
  if (g.person && p.kind === 'author') {
    const personId = `${p.url}#person`;
    graph.push(personNode(personId, { ...g.person, url: g.person.url ?? p.url }));
    page.mainEntity = ref(personId);
  }
  if (g.items?.length) {
    page.mainEntity = {
      '@type': 'ItemList',
      itemListElement: g.items.map((it, i) => ({
        '@type': 'ListItem',
        position: i + 1,
        url: it.url,
        name: it.name,
      })),
    };
  }
  graph.push(page);

  // ── article ──
  if (g.article) {
    const a = g.article;
    const art: Node = {
      '@type': a.type,
      '@id': `${p.url}#article`,
      headline: clip(a.headline, 110),
      ...(p.description ? { description: p.description } : {}),
      mainEntityOfPage: ref(pageId),
      isPartOf: ref(pageId),
      publisher: ref(publisherId),
      inLanguage: p.lang,
      wordCount: a.wordCount,
    };
    if (p.datePublished) art.datePublished = iso(p.datePublished);
    if (p.dateModified) art.dateModified = iso(p.dateModified);
    if (p.image) art.image = ref(`${p.url}#primaryimage`);
    if (a.section) art.articleSection = a.section;
    if (a.keywords.length) art.keywords = a.keywords;
    if (a.author) {
      const authorId = a.author.url ? `${a.author.url}#person` : `${p.url}#author`;
      graph.push(personNode(authorId, a.author));
      art.author = ref(authorId);
    } else {
      art.author = ref(publisherId);
    }
    graph.push(art);
  }

  // ── videos (YouTube only: Vimeo thumbnails need an API call) ──
  let v = 0;
  for (const vid of g.videos ?? []) {
    if (vid.provider !== 'youtube') continue;
    graph.push({
      '@type': 'VideoObject',
      '@id': `${p.url}#video-${++v}`,
      name: vid.title,
      description: p.description || vid.title,
      thumbnailUrl: [`https://i.ytimg.com/vi/${vid.id}/hqdefault.jpg`],
      uploadDate: iso(p.datePublished ?? p.dateModified ?? 0),
      embedUrl: `https://www.youtube-nocookie.com/embed/${vid.id}`,
      url: `https://www.youtube.com/watch?v=${vid.id}`,
      isPartOf: ref(pageId),
    });
  }

  return { '@context': 'https://schema.org', '@graph': graph };
}

/** JSON for a `<script type="application/ld+json">`: `<` escaped so content can't close the element. */
export function serializeGraph(graph: Node): string {
  return JSON.stringify(graph)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
