/** The admin frame: a grouped menu that folds to icons (remembered), and becomes a drawer on small screens. */
import {
  BarChart3,
  Building2,
  Database,
  ExternalLink,
  FileText,
  FolderTree,
  Gauge,
  Image,
  LayoutDashboard,
  Link2Off,
  LogOut,
  type LucideIcon,
  Menu as MenuIcon,
  MessageSquare,
  Paintbrush,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Route as RouteIcon,
  Search,
  Settings,
  Shapes,
  Tags,
  Upload,
  UserRound,
  Users,
} from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { Link, useLocation } from 'wouter';
import { get, post } from '../lib/api';
import { useLoad, useSession } from '../lib/session';
import type { PostType } from '../lib/types';
import { attempt } from './toast';
import { cx, Select } from './ui';

const KEY = 'mp.nav';

function Item({
  href,
  icon: Icon,
  label,
  small,
  badge,
  newTab,
}: {
  href: string;
  icon: LucideIcon;
  label: string;
  small: boolean;
  badge?: number;
  newTab?: boolean;
}) {
  const [loc] = useLocation();
  const active = !newTab && (loc === href || (href !== '/' && loc.startsWith(`${href}/`)));
  const cls = cx(
    'relative flex items-center gap-3 rounded-md text-sm focus-visible:outline-2 focus-visible:outline-blue-400',
    small ? 'justify-center p-2' : 'px-3 py-1.5',
    active ? 'bg-zinc-700 font-medium text-white' : 'text-zinc-300 hover:bg-zinc-800 hover:text-white',
  );
  const inner = (
    <>
      <Icon className="size-4 shrink-0" aria-hidden />
      <span className={small ? 'sr-only' : 'min-w-0 flex-1 truncate'}>{label}</span>
      {!!badge && (
        <span
          className={cx(
            'rounded-full bg-blue-600 px-1.5 text-xs text-white',
            small && 'absolute -top-0.5 right-0 px-1',
          )}
        >
          {badge}
          <span className="sr-only"> waiting</span>
        </span>
      )}
      {newTab && !small && <ExternalLink className="size-3 text-zinc-500" aria-hidden />}
    </>
  );
  // A real new tab: the page has its own full-screen frame.
  if (newTab)
    return (
      <a href={href} target="_blank" rel="noopener" className={cls} title={small ? label : undefined}>
        {inner}
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
    );
  return (
    <Link
      href={href}
      className={cls}
      title={small ? label : undefined}
      aria-current={active ? 'page' : undefined}
    >
      {inner}
    </Link>
  );
}

function Group({ title, small, children }: { title: string; small: boolean; children: ReactNode }) {
  return (
    <div className="space-y-0.5">
      {small ? (
        <div className="mx-2 my-2 border-t border-zinc-800" />
      ) : (
        <h2 className="mt-3 px-3 pb-1 text-xs font-medium text-zinc-500">{title}</h2>
      )}
      {children}
    </div>
  );
}

const TYPE_ICON: Record<string, LucideIcon> = { post: FileText, page: LayoutDashboard };

export function Layout({ children }: { children: ReactNode }) {
  const { me, site, setSite, signOut, can } = useSession();
  const [loc] = useLocation();
  const [folded, setFolded] = useState(() => localStorage.getItem(KEY) === 'small');
  const [drawer, setDrawer] = useState(false);
  const small = folded && !drawer;
  const types = useLoad(
    () => (site ? get<{ types: PostType[] }>('/site/types') : Promise.resolve({ types: [] })),
    [site?.id],
  );
  const waiting = useLoad(
    () =>
      site && can('comments.moderate')
        ? get<{ counts: { pending: number } }>('/site/comments?status=pending').then((r) => r.counts.pending)
        : Promise.resolve(0),
    [site?.id, loc === '/comments'],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: the drawer closes when the page changes
  useEffect(() => setDrawer(false), [loc]);
  const fold = () => {
    localStorage.setItem(KEY, folded ? 'wide' : 'small');
    setFolded(!folded);
  };
  const it = (
    href: string,
    icon: LucideIcon,
    label: string,
    extra: { badge?: number; newTab?: boolean } = {},
  ) => <Item key={href} href={href} icon={icon} label={label} small={small} {...extra} />;
  return (
    <div className="flex min-h-dvh">
      {drawer && (
        <button
          type="button"
          aria-label="Close menu"
          className="fixed inset-0 z-30 bg-black/40 lg:hidden"
          onClick={() => setDrawer(false)}
        />
      )}
      <aside
        id="main-menu"
        className={cx(
          'fixed inset-y-0 left-0 z-40 flex shrink-0 flex-col gap-2 bg-zinc-900 text-zinc-100 lg:sticky lg:top-0 lg:h-dvh',
          small ? 'w-14 p-1.5' : 'w-60 p-3',
          drawer ? 'w-64' : 'max-lg:hidden',
        )}
      >
        <div className={cx('flex items-center', small ? 'justify-center' : 'justify-between pl-2')}>
          {!small && <span className="text-lg font-semibold tracking-tight">masterPress</span>}
          <button
            type="button"
            onClick={drawer ? () => setDrawer(false) : fold}
            aria-expanded={!small}
            aria-controls="main-menu"
            aria-label={small ? 'Open the menu' : 'Collapse the menu'}
            title={small ? 'Open the menu' : 'Collapse the menu'}
            className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-white"
          >
            {small ? <PanelLeftOpen className="size-5" /> : <PanelLeftClose className="size-5" />}
          </button>
        </div>
        {me && me.sites.length > 0 && !small && (
          <div>
            <label htmlFor="site-switch" className="sr-only">
              Site
            </label>
            <Select
              id="site-switch"
              value={site?.id ?? ''}
              onChange={(e) => setSite(Number(e.target.value))}
              className="border-zinc-700 bg-zinc-800 text-zinc-100"
            >
              {me.sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          </div>
        )}
        <nav className="relative -mr-1 min-h-0 flex-1 overflow-y-auto pr-1" aria-label="Main">
          {site && (
            <>
              <div className="space-y-0.5">
                {it('/', Gauge, 'Dashboard')}
                {(types.data?.types ?? [])
                  .filter((t) => t.name !== 'page' || can('pages.edit'))
                  .map((t) => it(`/posts/${t.name}`, TYPE_ICON[t.name] ?? Shapes, t.labelPlural))}
                {it('/media', Image, 'Media')}
                {can('comments.moderate') &&
                  it('/comments', MessageSquare, 'Comments', { badge: waiting.data ?? 0 })}
                {it('/terms/category', FolderTree, 'Categories')}
                {it('/terms/post_tag', Tags, 'Tags')}
              </div>
              {can('theme.manage') && (
                <Group title="Design" small={small}>
                  {it(`/admin/customize?site=${site.id}`, Paintbrush, 'Appearance', { newTab: true })}
                  {it('/menus', MenuIcon, 'Menus')}
                </Group>
              )}
              {can('seo.manage') && (
                <Group title="Search engines" small={small}>
                  {it('/seo', Search, 'SEO')}
                  {it('/redirects', RouteIcon, 'Redirects')}
                  {it('/links', Link2Off, 'Broken links')}
                </Group>
              )}
              <Group title="Site" small={small}>
                {can('settings.manage') && it('/settings', Settings, 'Settings')}
                {can('settings.manage') && it('/content-types', Shapes, 'Content types')}
                {can('users.manage') && it('/members', Users, 'Members')}
                {can('backups.manage') && it('/backups', Database, 'Backups')}
                {can('import.run') && it('/import', Upload, 'Import')}
                {can('usage.view') && !me?.user.isSuperadmin && it('/usage', BarChart3, 'Usage')}
                {can('seo.manage') && (
                  <button
                    type="button"
                    title={small ? 'Clear cache' : undefined}
                    onClick={() =>
                      void attempt(
                        () => post('/site/cache/clear'),
                        'Cache cleared. Every page is rebuilt on its next visit.',
                      )
                    }
                    className={cx(
                      'flex w-full items-center gap-3 rounded-md text-left text-sm text-zinc-300 hover:bg-zinc-800 hover:text-white',
                      small ? 'justify-center p-2' : 'px-3 py-1.5',
                    )}
                  >
                    <RefreshCw className="size-4 shrink-0" aria-hidden />
                    <span className={small ? 'sr-only' : ''}>Clear cache</span>
                  </button>
                )}
              </Group>
            </>
          )}
          {me?.user.isSuperadmin && (
            <Group title="Network" small={small}>
              {it('/network', Building2, 'Sites & domains')}
              {it('/users', Users, 'Users')}
              {it('/usage', BarChart3, 'Usage')}
            </Group>
          )}
        </nav>
        <div className="space-y-0.5 border-t border-zinc-800 pt-2">
          {site?.origin && it(site.origin, ExternalLink, 'View site', { newTab: true })}
          {it('/account', UserRound, me?.user.displayName || me?.user.email || 'Account')}
          <button
            type="button"
            title={small ? 'Sign out' : undefined}
            onClick={() => void signOut()}
            className={cx(
              'flex w-full items-center gap-3 rounded-md text-left text-sm text-zinc-400 hover:bg-zinc-800 hover:text-white',
              small ? 'justify-center p-2' : 'px-3 py-1.5',
            )}
          >
            <LogOut className="size-4 shrink-0" aria-hidden />
            <span className={small ? 'sr-only' : ''}>Sign out</span>
          </button>
        </div>
      </aside>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-3 border-b border-zinc-200 bg-white px-4 py-2 lg:hidden">
          <button
            type="button"
            aria-label="Open the menu"
            onClick={() => setDrawer(true)}
            className="rounded-md p-1.5 hover:bg-zinc-100"
          >
            <MenuIcon className="size-5" />
          </button>
          <span className="truncate font-semibold">{site?.name ?? 'masterPress'}</span>
        </div>
        <main className="p-4 sm:p-6 lg:p-8">{children}</main>
      </div>
    </div>
  );
}
