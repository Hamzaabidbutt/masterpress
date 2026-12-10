import { env } from 'cloudflare:workers';
import { openDb } from '../../worker/src/db/client';
import { forSite } from '../../worker/src/db/dal';

export const NOW = 1_765_000_000;

export async function createSite(handle: string, hosts: string[], opts: { status?: string } = {}) {
  const site = await env.DB.prepare(
    'INSERT INTO sites (handle, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
  )
    .bind(handle, `Site ${handle}`, opts.status ?? 'active', NOW, NOW)
    .first<{ id: number }>();
  if (!site) throw new Error('site insert failed');
  for (const [i, h] of hosts.entries()) {
    await env.DB.prepare(
      'INSERT INTO domains (site_id, hostname, is_primary, status, created_at) VALUES (?, ?, ?, ?, ?)',
    )
      .bind(site.id, h, i === 0 ? 1 : 0, 'active', NOW)
      .run();
  }
  return site.id;
}

export function dal(siteId: number) {
  return forSite(openDb(env.DB, 'first-primary').db, siteId);
}

export function postInput(title: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'post',
    status: 'published' as const,
    slug: title.toLowerCase().replace(/\s+/g, '-'),
    path: `/${title.toLowerCase().replace(/\s+/g, '-')}/`,
    title,
    content: '{"type":"doc","content":[]}',
    authorId: 1,
    publishedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  };
}

export async function count(sql: string, ...params: unknown[]) {
  const r = await env.DB.prepare(sql)
    .bind(...params)
    .first<{ n: number }>();
  return r?.n ?? 0;
}
