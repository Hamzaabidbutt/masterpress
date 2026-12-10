/**
 * Version bumps for admin changes. When content and control share a database (v1), callers pass their
 * content statements and everything runs as ONE atomic D1 batch; otherwise content first, bump second.
 */
import { versionStore } from './version-store';
import { bumpStatement, parseVersionsRow, type SiteVersions } from './versions';

export interface BumpOpts {
  scopes?: string[];
  generation?: boolean;
  config?: boolean;
}

export async function batchWithBump(
  control: D1Database | D1DatabaseSession,
  content: D1Database | D1DatabaseSession,
  siteId: number,
  statements: D1PreparedStatement[],
  bump: BumpOpts | null,
  now: number,
  shared: boolean,
): Promise<{ results: D1Result[]; versions: SiteVersions | null }> {
  if (!bump) return { results: statements.length ? await content.batch(statements) : [], versions: null };
  const b = bumpStatement(siteId, bump, now);
  const bumpStmt = control.prepare(b.sql).bind(...b.params);
  let results: D1Result[];
  let row: unknown;
  if (shared) {
    results = await content.batch([...statements, bumpStmt]);
    row = results.at(-1)?.results[0];
    results = results.slice(0, -1);
  } else {
    results = statements.length ? await content.batch(statements) : [];
    row = await bumpStmt.first();
  }
  const versions = row
    ? versionStore.observe(
        siteId,
        parseVersionsRow(row as { cv: number; lv: string; gen: number; cfg: number }),
      )
    : null;
  return { results, versions };
}
