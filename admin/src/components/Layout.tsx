import type { ReactNode } from 'react';
import { Link, useLocation } from 'wouter';
import { get } from '../lib/api';
import { useLoad, useSession } from '../lib/session';
import type { PostType } from '../lib/types';
import { cx, Select } from './ui';

function NavLink({ href, children }: { href: string; children: ReactNode }) {
  const [loc] = useLocation();
  const active = loc === href || (href !== '/' && loc.startsWith(`${href}/`)) || loc === href.split('?')[0];
  return (
    <Link
      href={href}
      className={cx(
        'block rounded-md px-3 py-1.5 text-sm',
        active ? 'bg-zinc-800 font-medium text-white' : 'text-zinc-300 hover:bg-zinc-800 hover:text-white',
      )}
    >
      {children}
    </Link>
  );
}

export function Layout({ children }: { children: ReactNode }) {
  const { me, site, setSite, signOut, can } = useSession();
  const types = useLoad(
    () => (site ? get<{ types: PostType[] }>('/site/types') : Promise.resolve({ types: [] })),
    [site?.id],
  );
  return (
    <div className="flex min-h-screen">
      <aside className="flex w-60 shrink-0 flex-col gap-4 bg-zinc-900 p-3 text-zinc-100">
        <div className="px-2 pt-1 text-lg font-semibold tracking-tight">masterPress</div>
        {me && me.sites.length > 0 && (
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
        <nav className="flex flex-1 flex-col gap-0.5" aria-label="Main">
          {site && (
            <>
              <NavLink href="/">Dashboard</NavLink>
              {(types.data?.types ?? [])
                .filter((t) => t.name !== 'page' || can('pages.edit'))
                .map((t) => (
                  <NavLink key={t.name} href={`/posts/${t.name}`}>
                    {t.labelPlural}
                  </NavLink>
                ))}
              <NavLink href="/media">Media</NavLink>
              <NavLink href="/terms/category">Categories</NavLink>
              <NavLink href="/terms/post_tag">Tags</NavLink>
              {can('theme.manage') && (
                <>
                  <NavLink href="/appearance">Appearance</NavLink>
                  <NavLink href="/menus">Menus</NavLink>
                </>
              )}
              {can('settings.manage') && <NavLink href="/content-types">Content types</NavLink>}
              {can('settings.manage') && <NavLink href="/settings/reading">Reading</NavLink>}
              {can('seo.manage') && (
                <>
                  <NavLink href="/seo">SEO</NavLink>
                  <NavLink href="/redirects">Redirects</NavLink>
                  <NavLink href="/links">Broken links</NavLink>
                </>
              )}
              {can('users.manage') && <NavLink href="/members">Members</NavLink>}
              {can('backups.manage') && <NavLink href="/backups">Backups</NavLink>}
              {can('import.run') && <NavLink href="/import">Import</NavLink>}
              {can('usage.view') && !me?.user.isSuperadmin && <NavLink href="/usage">Usage</NavLink>}
            </>
          )}
          {me?.user.isSuperadmin && (
            <>
              <div className="mt-3 px-3 text-xs font-semibold uppercase tracking-wide text-zinc-500">
                Network
              </div>
              <NavLink href="/network">Sites &amp; invites</NavLink>
              <NavLink href="/usage">Usage</NavLink>
            </>
          )}
        </nav>
        <div className="border-t border-zinc-800 pt-3 text-sm">
          <Link href="/account" className="block truncate px-2 text-zinc-300 hover:text-white">
            {me?.user.displayName || me?.user.email}
          </Link>
          <button
            type="button"
            onClick={() => void signOut()}
            className="px-2 text-zinc-400 hover:text-white"
          >
            Sign out
          </button>
        </div>
      </aside>
      <main className="min-w-0 flex-1 p-6 lg:p-8">{children}</main>
    </div>
  );
}
