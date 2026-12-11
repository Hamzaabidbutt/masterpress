/**
 * Usage: the account against the Workers Free plan (superadmins) and this site's own footprint
 * (site admins). Meters follow one rule: the fill turns amber at 70 % and red at 90 % of a limit, with a
 * text label so state never depends on colour alone; the track is a lighter step of the same hue.
 */
import type { ReactNode } from 'react';
import { Alert, Card, Empty, fmtBytes, PageHeader, Spinner } from '../components/ui';
import { errorMessage, get } from '../lib/api';
import { useLoad, useSession } from '../lib/session';

interface Limits {
  requestsPerDay: number;
  d1RowsReadPerDay: number;
  d1RowsWrittenPerDay: number;
  d1StorageBytes: number;
  d1DatabaseBytes: number;
  kvReadsPerDay: number;
  kvWritesPerDay: number;
  r2StorageBytes: number;
  r2ClassAPerMonth: number;
  r2ClassBPerMonth: number;
  cpuMsPerInvocation: number;
}
interface CfUsage {
  day: string;
  requests: number;
  errors: number;
  subrequests: number;
  cpuP50Ms: number | null;
  cpuP99Ms: number | null;
  d1: { rowsRead: number; rowsWritten: number; storageBytes: number };
  kv: { read: number; write: number; delete: number; list: number };
  r2: { classAMonth: number; classBMonth: number; storageBytes: number; objects: number };
}
interface NetworkUsage {
  limits: Limits;
  history: Array<{ day: string; metrics: Record<string, number> }>;
  databases: Array<{ binding: string; bytes: number | null }>;
  cloudflare:
    | { status: 'not-configured' }
    | { status: 'ok'; cached: boolean; usage: CfUsage }
    | { status: 'error'; message: string };
}
interface SiteUsage {
  posts: number;
  media: { count: number; bytes: number };
  backups: { count: number; bytes: number };
  links: { total: number; broken: number };
  notFound: number;
}

const num = (n: number) => n.toLocaleString();

function level(ratio: number) {
  if (ratio >= 0.9)
    return { fill: 'bg-red-600', track: 'bg-red-100', label: ratio >= 1 ? 'Over limit' : 'Near limit' };
  if (ratio >= 0.7) return { fill: 'bg-amber-500', track: 'bg-amber-100', label: 'High' };
  return { fill: 'bg-blue-600', track: 'bg-blue-100', label: null };
}

/** One row of a meter list: name, bar, figure. */
function Meter({
  name,
  used,
  limit,
  fmt = num,
  note,
}: {
  name: string;
  used: number;
  limit: number;
  fmt?: (n: number) => string;
  note?: ReactNode;
}) {
  const ratio = limit > 0 ? used / limit : 0;
  const l = level(ratio);
  const pct = Math.min(100, ratio * 100);
  return (
    <li
      className="grid grid-cols-1 items-center gap-x-4 gap-y-1 py-2 sm:grid-cols-[14rem_1fr_15rem]"
      data-testid="meter"
    >
      <span className="text-sm text-zinc-800">
        {name}
        {note && <span className="block text-xs text-zinc-500">{note}</span>}
      </span>
      <div className={`h-2 overflow-hidden rounded-full ${l.track}`} aria-hidden="true">
        <div
          className={`h-full rounded-full ${l.fill}`}
          style={{ width: `${pct > 0 ? Math.max(pct, 1) : 0}%` }}
        />
      </div>
      <span className="text-right text-sm tabular-nums text-zinc-700 sm:text-left">
        {fmt(used)} / {fmt(limit)}{' '}
        <span className="text-zinc-500">
          ({ratio < 0.001 && used > 0 ? '<0.1' : (ratio * 100).toFixed(ratio < 0.1 ? 1 : 0)}%)
        </span>
        {l.label && <span className="ml-2 font-medium text-zinc-900">· {l.label}</span>}
      </span>
    </li>
  );
}

function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="mb-8">
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h2 className="font-semibold">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function ConnectToken() {
  return (
    <Card>
      <div className="space-y-2 p-4 text-sm text-zinc-700">
        <p className="font-medium text-zinc-900">
          Connect a Cloudflare API token to see requests, CPU, D1 rows, KV and R2.
        </p>
        <p>
          Create a token with the <strong>Account Analytics: Read</strong> permission, then store it and your
          account ID as Worker secrets:
        </p>
        <pre className="overflow-x-auto rounded bg-zinc-900 p-3 text-xs text-zinc-100">
          {'npx wrangler secret put CF_API_TOKEN\nnpx wrangler secret put CF_ACCOUNT_ID'}
        </pre>
        <p className="text-zinc-500">
          The token is never shown in the admin or stored anywhere else. Figures refresh every 5 minutes.
        </p>
      </div>
    </Card>
  );
}

const DAY_COLS: Array<[string, string]> = [
  ['cron.ticks', 'Ticks'],
  ['cron.d1', 'D1 queries'],
  ['cron.fetch', 'Fetches'],
  ['cron.published', 'Published'],
  ['cron.rendered', 'Rendered'],
  ['queue.renders', 'Queue renders'],
  ['cron.indexnow', 'IndexNow URLs'],
  ['cron.links', 'Links checked'],
  ['cron.backup_steps', 'Backup steps'],
  ['cron.deferred', 'Deferred'],
  ['ai.requests', 'AI suggestions'],
];

function Network() {
  const r = useLoad(() => get<NetworkUsage>('/network/usage'), []);
  if (r.error) return <Alert>{errorMessage(r.error)}</Alert>;
  if (!r.data) return <Spinner />;
  const { limits: L, cloudflare: cf, databases, history } = r.data;
  const dbTotal = databases.reduce((n, d) => n + (d.bytes ?? 0), 0);
  return (
    <>
      <Section
        title="Today on the Workers Free plan"
        action={
          cf.status === 'ok' && (
            <span className="text-xs text-zinc-500">
              UTC day {cf.usage.day} · sampled estimates, refreshed every 5 minutes
            </span>
          )
        }
      >
        {cf.status === 'not-configured' && <ConnectToken />}
        {cf.status === 'error' && <Alert>Cloudflare analytics: {cf.message}</Alert>}
        {cf.status === 'ok' && (
          <ul className="divide-y divide-zinc-100">
            <Meter
              name="Requests"
              used={cf.usage.requests}
              limit={L.requestsPerDay}
              note={`${num(cf.usage.errors)} errors`}
            />
            <Meter name="D1 rows read" used={cf.usage.d1.rowsRead} limit={L.d1RowsReadPerDay} />
            <Meter name="D1 rows written" used={cf.usage.d1.rowsWritten} limit={L.d1RowsWrittenPerDay} />
            <Meter name="KV reads" used={cf.usage.kv.read} limit={L.kvReadsPerDay} />
            <Meter
              name="KV writes"
              used={cf.usage.kv.write + cf.usage.kv.delete + cf.usage.kv.list}
              limit={L.kvWritesPerDay}
              note="writes, deletes and lists share this limit"
            />
            <Meter name="R2 Class A (this month)" used={cf.usage.r2.classAMonth} limit={L.r2ClassAPerMonth} />
            <Meter name="R2 Class B (this month)" used={cf.usage.r2.classBMonth} limit={L.r2ClassBPerMonth} />
            <Meter
              name="R2 storage"
              used={cf.usage.r2.storageBytes}
              limit={L.r2StorageBytes}
              fmt={fmtBytes}
              note={`${num(cf.usage.r2.objects)} objects`}
            />
            {cf.usage.cpuP99Ms !== null && (
              <Meter
                name="CPU per request (p99)"
                used={cf.usage.cpuP99Ms}
                limit={L.cpuMsPerInvocation}
                fmt={(n) => `${n.toFixed(1)} ms`}
                note={cf.usage.cpuP50Ms !== null ? `median ${cf.usage.cpuP50Ms.toFixed(1)} ms` : undefined}
              />
            )}
          </ul>
        )}
      </Section>

      <Section title="D1 storage">
        <ul className="divide-y divide-zinc-100">
          <Meter name="All databases" used={dbTotal} limit={L.d1StorageBytes} fmt={fmtBytes} />
          {databases.map((d) =>
            d.bytes === null ? (
              <li key={d.binding} className="py-2 text-sm text-zinc-500">
                {d.binding}: size unavailable
              </li>
            ) : (
              <Meter
                key={d.binding}
                name={d.binding}
                used={d.bytes}
                limit={L.d1DatabaseBytes}
                fmt={fmtBytes}
                note="per-database limit"
              />
            ),
          )}
        </ul>
      </Section>

      <Section title="Background work (last 14 days)">
        {history.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-right text-sm tabular-nums" data-testid="usage-history">
              <thead className="border-b border-zinc-200 text-xs uppercase text-zinc-500">
                <tr>
                  <th className="py-2 pr-3 text-left font-medium">Day (UTC)</th>
                  {DAY_COLS.map(([k, label]) => (
                    <th key={k} className="py-2 pl-3 font-medium">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {history.map((d) => (
                  <tr key={d.day} className="border-b border-zinc-100">
                    <td className="py-1.5 pr-3 text-left">{d.day}</td>
                    {DAY_COLS.map(([k]) => (
                      <td key={k} className="py-1.5 pl-3 text-zinc-700">
                        {num(d.metrics[k] ?? 0)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>
            No background work recorded yet. The first cron tick runs within 5 minutes of deploying.
          </Empty>
        )}
      </Section>
    </>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-md border border-zinc-200 p-3">
      <dt className="text-sm text-zinc-500">{label}</dt>
      <dd className="text-xl font-semibold tabular-nums">{value}</dd>
      {sub && <dd className="text-xs text-zinc-500">{sub}</dd>}
    </div>
  );
}

function ThisSite({ name }: { name: string }) {
  const r = useLoad(() => get<SiteUsage>('/site/usage'), [name]);
  return (
    <Section title={`This site: ${name}`}>
      {r.error ? (
        <Alert>{errorMessage(r.error)}</Alert>
      ) : !r.data ? (
        <Spinner />
      ) : (
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5" data-testid="site-usage">
          <Tile label="Published" value={num(r.data.posts)} />
          <Tile label="Media" value={fmtBytes(r.data.media.bytes)} sub={`${num(r.data.media.count)} files`} />
          <Tile
            label="Backups"
            value={fmtBytes(r.data.backups.bytes)}
            sub={`${num(r.data.backups.count)} kept`}
          />
          <Tile label="Links" value={num(r.data.links.total)} sub={`${num(r.data.links.broken)} broken`} />
          <Tile label="404 paths" value={num(r.data.notFound)} />
        </dl>
      )}
    </Section>
  );
}

export default function Usage() {
  const { me, site, can } = useSession();
  const superadmin = !!me?.user.isSuperadmin;
  const siteView = !!site && can('usage.view');
  return (
    <>
      <PageHeader title="Usage" />
      {!superadmin && !siteView && <Empty>You don’t have access to usage figures.</Empty>}
      {siteView && site && <ThisSite key={site.id} name={site.name} />}
      {superadmin && <Network />}
    </>
  );
}
