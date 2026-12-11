/**
 * Appearance builder model: API types, element/widget factories and labels. Shapes come from the Atlas
 * schema (the same Zod contract the Worker validates saves with), so a default made here always parses.
 */
import {
  type Conditions,
  type Customizer,
  Element,
  type ElementType,
  FooterData,
  HeaderData,
  HookData,
  type HookName,
  type Identity,
  type PartKind,
  type Reading,
  SidebarData,
  Widget,
} from '@masterpress/theme-atlas/schema';

export type { Conditions, Customizer, Element, Identity, PartKind, Reading, Widget };
export type WidgetType = Widget['type'];

export interface Part {
  /** Saved id, or a negative id for a part not saved yet. */
  id: number;
  kind: PartKind;
  name: string;
  data: Record<string, unknown>;
  conditions: Conditions;
  hook: HookName | null;
  priority: number;
  active: boolean;
}

export interface MenuSummary {
  id: number;
  name: string;
  location: string | null;
  items: number;
}

export interface AppearanceData {
  customizer: Customizer;
  identity: Identity;
  reading: Reading;
  parts: Part[];
  menus: MenuSummary[];
  locations: Array<{ handle: string; label: string }>;
  hooks: HookName[];
  presets: Array<{ name: string; label: string; description: string }>;
  origin: string | null;
}

let seq = 0;
/** Short unique id for elements and widgets (the schema allows [a-z0-9-]{1,40}). */
export const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}${(seq++).toString(36)}`;

export const ELEMENTS: Record<ElementType, { label: string; help: string }> = {
  logo: { label: 'Logo / site title', help: 'Your logo, or the site title when there is none' },
  nav: { label: 'Menu', help: 'A navigation menu (drop-downs open on hover and keyboard focus)' },
  search: { label: 'Search', help: 'A search form, or an icon that opens one' },
  button: { label: 'Button', help: 'A call-to-action link styled as a button' },
  html: { label: 'Text / HTML', help: 'Rich text from the block editor' },
  social: { label: 'Social icons', help: 'Links from Site identity › Social profiles' },
  divider: { label: 'Divider', help: 'A thin separator' },
  contact: { label: 'Contact info', help: 'Phone, email and address from Site identity' },
  widgets: { label: 'Widget area', help: 'Shows the widgets of a sidebar' },
  lang: { label: 'Language', help: 'The site language (switcher arrives with multilingual sites)' },
  toggle: { label: 'Mobile menu toggle', help: 'Opens the off-canvas drawer' },
  copyright: { label: 'Copyright', help: 'Text with {year} and {site_title} placeholders' },
};

export const WIDGETS: Record<WidgetType, string> = {
  'recent-posts': 'Recent posts',
  terms: 'Categories / tags',
  search: 'Search',
  menu: 'Menu',
  social: 'Social icons',
  html: 'Text / HTML',
  author: 'About the author',
  toc: 'Table of contents',
  related: 'Related posts',
};

export function makeElement(type: ElementType, menu = 'primary'): Element {
  const id = newId(type);
  const extra: Record<string, unknown> =
    type === 'nav'
      ? { menu }
      : type === 'button'
        ? { label: 'Get started', url: '/' }
        : type === 'widgets'
          ? { sidebar: 'primary' }
          : {};
  return Element.parse({ id, type, ...extra });
}

export function makeWidget(type: WidgetType, menu = 'footer'): Widget {
  return Widget.parse({ id: newId('w'), type, ...(type === 'menu' ? { menu } : {}) });
}

const DATA = { header: HeaderData, footer: FooterData, sidebar: SidebarData, hook: HookData } as const;

export function makePart(kind: PartKind, id: number, handle?: string): Part {
  const data =
    kind === 'sidebar'
      ? DATA.sidebar.parse({ handle: handle ?? `sidebar-${-id}` })
      : DATA[kind].parse(kind === 'footer' ? { top: {}, main: {}, bottom: {} } : {});
  return {
    id,
    kind,
    name: kind === 'hook' ? 'New hook' : `New ${kind}`,
    data: data as Record<string, unknown>,
    conditions: { all: true },
    hook: kind === 'hook' ? 'before_content' : null,
    priority: 10,
    active: true,
  };
}

/** A fully-defaulted copy (fills fields older saves may lack). */
export function normalizeData(kind: PartKind, data: unknown): Record<string, unknown> {
  const r = DATA[kind].safeParse(data);
  return (r.success ? r.data : DATA[kind].parse(kind === 'sidebar' ? { handle: 'sidebar' } : {})) as Record<
    string,
    unknown
  >;
}

export const PART_LABEL: Record<PartKind, string> = {
  header: 'Header',
  footer: 'Footer',
  sidebar: 'Sidebar',
  hook: 'Hook',
};

export const HOOK_LABEL: Record<HookName, string> = {
  before_header: 'Before the header',
  after_header: 'After the header',
  before_title: 'Before the title',
  after_title: 'After the title',
  before_content: 'Before the content',
  after_content: 'After the content',
  before_footer: 'Before the footer',
};

/** Human description of a conditions object. */
export function describeConditions(c: Conditions): string {
  if ('all' in c) return 'Entire site';
  const inc = c.include.join(', ');
  return c.exclude.length ? `${inc} (except ${c.exclude.join(', ')})` : inc;
}

/** Immutable deep set: returns a copy of `obj` with `path` replaced. */
export function setIn<T>(obj: T, path: Array<string | number>, value: unknown): T {
  if (!path.length) return value as T;
  const [head, ...rest] = path as [string | number, ...Array<string | number>];
  const src = obj as Record<string | number, unknown>;
  const copy = (Array.isArray(obj) ? [...obj] : { ...src }) as Record<string | number, unknown>;
  copy[head] = setIn(src[head], rest, value);
  return copy as T;
}

export function getIn(obj: unknown, path: Array<string | number>): unknown {
  let v = obj;
  for (const k of path) v = (v as Record<string | number, unknown> | undefined)?.[k];
  return v;
}

/** Strip server-rendered html before sending (the server re-renders it from `doc`). */
export function forSave(p: Part) {
  return {
    kind: p.kind,
    name: p.name,
    data: p.data,
    conditions: p.conditions,
    hook: p.kind === 'hook' ? p.hook : null,
    priority: p.priority,
    active: p.active,
  };
}

export const samePart = (a: Part, b: Part) => JSON.stringify(forSave(a)) === JSON.stringify(forSave(b));
