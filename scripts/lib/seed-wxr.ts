/** Builds a WordPress export (WXR 1.2) from seed/content.ts, so demo content goes through the real importer. */
import type { SeedMenuItem, SeedPost, SeedSite } from '../../seed/content';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const cdata = (s: string) => `<![CDATA[${s.replaceAll(']]>', ']]]]><![CDATA[>')}]]>`;
const wpDate = (iso: string) => iso.replace('T', ' ').replace(/(\.\d+)?Z$/, '');
const rfc822 = (iso: string) => new Date(iso).toUTCString().replace('GMT', '+0000');

export function buildWxr(site: SeedSite): string {
  let nextId = 1;
  const termIds = new Map<string, number>();
  const postIds = new Map<string, number>();
  for (const t of site.categories) termIds.set(`category:${t.slug}`, nextId++);
  for (const t of site.tags) termIds.set(`post_tag:${t.slug}`, nextId++);
  for (const m of site.menus) termIds.set(`nav_menu:${m.slug}`, nextId++);
  for (const p of site.posts) postIds.set(p.slug, nextId++);
  const bySlug = new Map(site.posts.map((p) => [p.slug, p]));

  const pathOf = (p: SeedPost): string => {
    const parent = p.parent ? bySlug.get(p.parent) : undefined;
    if (p.parent && !parent) throw new Error(`${site.file}: unknown parent ${p.parent} of ${p.slug}`);
    return `${parent ? pathOf(parent) : ''}/${p.slug}`;
  };
  const link = (p: SeedPost) => `${site.base}${pathOf(p)}/`;

  const terms = [
    ...site.categories.map(
      (t) =>
        `<wp:category><wp:term_id>${termIds.get(`category:${t.slug}`)}</wp:term_id><wp:category_nicename>${t.slug}</wp:category_nicename><wp:category_parent>${t.parent ?? ''}</wp:category_parent><wp:cat_name>${cdata(t.name)}</wp:cat_name><wp:category_description>${cdata(t.description ?? '')}</wp:category_description></wp:category>`,
    ),
    ...site.tags.map(
      (t) =>
        `<wp:tag><wp:term_id>${termIds.get(`post_tag:${t.slug}`)}</wp:term_id><wp:tag_slug>${t.slug}</wp:tag_slug><wp:tag_name>${cdata(t.name)}</wp:tag_name></wp:tag>`,
    ),
    ...site.menus.map(
      (m) =>
        `<wp:term><wp:term_id>${termIds.get(`nav_menu:${m.slug}`)}</wp:term_id><wp:term_taxonomy>nav_menu</wp:term_taxonomy><wp:term_slug>${m.slug}</wp:term_slug><wp:term_name>${cdata(m.name)}</wp:term_name></wp:term>`,
    ),
  ];

  const item = (o: {
    id: number;
    title: string;
    link: string;
    date: string;
    slug: string;
    type: string;
    html?: string;
    excerpt?: string;
    parent?: number;
    order?: number;
    sticky?: boolean;
    cats?: string[];
    meta?: Record<string, string | number>;
  }) =>
    [
      '<item>',
      `<title>${cdata(o.title)}</title>`,
      `<link>${esc(o.link)}</link>`,
      `<pubDate>${rfc822(o.date)}</pubDate>`,
      `<dc:creator>${cdata(site.author.login)}</dc:creator>`,
      `<guid isPermaLink="false">${esc(`${site.base}/?p=${o.id}`)}</guid>`,
      '<description></description>',
      `<content:encoded>${cdata(o.html ?? '')}</content:encoded>`,
      `<excerpt:encoded>${cdata(o.excerpt ?? '')}</excerpt:encoded>`,
      `<wp:post_id>${o.id}</wp:post_id>`,
      `<wp:post_date>${cdata(wpDate(o.date))}</wp:post_date>`,
      `<wp:post_date_gmt>${cdata(wpDate(o.date))}</wp:post_date_gmt>`,
      `<wp:post_modified_gmt>${cdata(wpDate(o.date))}</wp:post_modified_gmt>`,
      '<wp:comment_status>closed</wp:comment_status>',
      `<wp:post_name>${cdata(o.slug)}</wp:post_name>`,
      '<wp:status>publish</wp:status>',
      `<wp:post_parent>${o.parent ?? 0}</wp:post_parent>`,
      `<wp:menu_order>${o.order ?? 0}</wp:menu_order>`,
      `<wp:post_type>${o.type}</wp:post_type>`,
      '<wp:post_password></wp:post_password>',
      `<wp:is_sticky>${o.sticky ? 1 : 0}</wp:is_sticky>`,
      ...(o.cats ?? []),
      ...Object.entries(o.meta ?? {}).map(
        ([k, v]) =>
          `<wp:postmeta><wp:meta_key>${k}</wp:meta_key><wp:meta_value>${cdata(String(v))}</wp:meta_value></wp:postmeta>`,
      ),
      '</item>',
    ].join('\n');

  const posts = site.posts.map((p) => {
    const cats = [
      ...(p.categories ?? []).map((slug) => {
        const t = site.categories.find((c) => c.slug === slug);
        if (!t) throw new Error(`${site.file}: unknown category ${slug}`);
        return `<category domain="category" nicename="${slug}">${cdata(t.name)}</category>`;
      }),
      ...(p.tags ?? []).map((slug) => {
        const t = site.tags.find((c) => c.slug === slug);
        if (!t) throw new Error(`${site.file}: unknown tag ${slug}`);
        return `<category domain="post_tag" nicename="${slug}">${cdata(t.name)}</category>`;
      }),
    ];
    return item({
      id: postIds.get(p.slug)!,
      title: p.title,
      link: link(p),
      date: p.date,
      slug: p.slug,
      type: p.type,
      html: p.html,
      excerpt: p.excerpt,
      parent: p.parent ? postIds.get(p.parent) : 0,
      order: p.order,
      sticky: p.sticky,
      cats,
    });
  });

  const menuItems: string[] = [];
  for (const m of site.menus) {
    let order = 1;
    const add = (it: SeedMenuItem, parent: number) => {
      const id = nextId++;
      let meta: Record<string, string | number>;
      let label = it.label;
      if (it.to.startsWith('/')) {
        meta = {
          _menu_item_type: 'custom',
          _menu_item_object: 'custom',
          _menu_item_object_id: id,
          _menu_item_url: it.to,
        };
        if (!label) throw new Error(`${site.file}: custom menu item ${it.to} needs a label`);
      } else if (it.to.startsWith('category:')) {
        const slug = it.to.slice(9);
        const t = site.categories.find((c) => c.slug === slug);
        if (!t) throw new Error(`${site.file}: unknown menu category ${slug}`);
        meta = {
          _menu_item_type: 'taxonomy',
          _menu_item_object: 'category',
          _menu_item_object_id: termIds.get(`category:${slug}`)!,
        };
        label ??= t.name;
      } else {
        const target = bySlug.get(it.to);
        if (!target) throw new Error(`${site.file}: unknown menu target ${it.to}`);
        meta = {
          _menu_item_type: 'post_type',
          _menu_item_object: target.type,
          _menu_item_object_id: postIds.get(it.to)!,
        };
        label ??= target.title;
      }
      menuItems.push(
        item({
          id,
          title: label,
          link: `${site.base}/?p=${id}`,
          date: '2026-01-15T09:00:00Z',
          slug: `menu-item-${id}`,
          type: 'nav_menu_item',
          order: order++,
          cats: [`<category domain="nav_menu" nicename="${m.slug}">${cdata(m.name)}</category>`],
          meta: { ...meta, _menu_item_menu_item_parent: parent, _menu_item_target: '' },
        }),
      );
      for (const c of it.children ?? []) add(c, id);
    };
    for (const it of m.items) add(it, 0);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- masterPress demo content (${site.file}), generated by \`pnpm seed\` from seed/content.ts. Load it in Tools › Import. -->
<rss version="2.0" xmlns:excerpt="http://wordpress.org/export/1.2/excerpt/" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:wfw="http://wellformedweb.org/CommentAPI/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:wp="http://wordpress.org/export/1.2/">
<channel>
<title>${esc(site.title)}</title>
<link>${esc(site.base)}</link>
<description>${esc(site.description)}</description>
<language>en</language>
<wp:wxr_version>1.2</wp:wxr_version>
<wp:base_site_url>${esc(site.base)}</wp:base_site_url>
<wp:base_blog_url>${esc(site.base)}</wp:base_blog_url>
<wp:author><wp:author_id>1</wp:author_id><wp:author_login>${cdata(site.author.login)}</wp:author_login><wp:author_email>${cdata(`${site.author.login}@example.com`)}</wp:author_email><wp:author_display_name>${cdata(site.author.name)}</wp:author_display_name></wp:author>
${terms.join('\n')}
${posts.join('\n')}
${menuItems.join('\n')}
</channel>
</rss>
`;
}
