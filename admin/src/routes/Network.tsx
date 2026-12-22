/** Sites of the network and their domains (superadmin). */
import { useEffect, useState } from 'react';
import { attempt, toast } from '../components/toast';
import {
  Alert,
  Badge,
  Button,
  Card,
  Dialog,
  Empty,
  Field,
  Input,
  PageHeader,
  Select,
  Spinner,
} from '../components/ui';
import { del, errorMessage, get, patch, post } from '../lib/api';
import { useLoad, useSession } from '../lib/session';

interface SiteRow {
  id: number;
  name: string;
  handle: string;
  status: string;
  primaryHost: string | null;
  shard: string;
}
interface Shard {
  name: string;
  bytes: number | null;
  sites: number;
}
interface Domain {
  id: number;
  hostname: string;
  isPrimary: number;
  kind: string;
  status: string;
}
type Connect = { state: 'connected' } | { state: 'manual' } | { state: 'failed'; reason: string };

const mb = (b: number) => `${(b / 1024 ** 2).toFixed(1)} MB`;

export default function Network() {
  const { me, reload } = useSession();
  const sites = useLoad(() => get<{ sites: SiteRow[] }>('/network/sites'), []);
  const [name, setName] = useState('');
  const [handle, setHandle] = useState('');
  const [host, setHost] = useState('');
  const shards = useLoad(() => get<{ shards: Shard[]; limitBytes: number }>('/network/shards'), []);
  const [shard, setShard] = useState('');
  const [error, setError] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  if (!me?.user.isSuperadmin) return <Alert>Superadmins only.</Alert>;
  const list = sites.data?.sites ?? [];
  return (
    <>
      <PageHeader title="Sites & domains" />
      <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
        <div className="self-start overflow-x-auto rounded-lg border border-zinc-200 bg-white">
          {sites.loading && !list.length ? (
            <div className="p-4">
              <Spinner />
            </div>
          ) : !list.length ? (
            <Empty>No sites yet. Create the first one on the right.</Empty>
          ) : (
            <table className="w-full text-sm">
              <thead className="bg-zinc-50 text-left text-zinc-500">
                <tr>
                  <th className="px-4 py-2 font-medium">Site</th>
                  <th className="px-4 py-2 font-medium">Domain</th>
                  <th className="px-4 py-2 font-medium">Status</th>
                  <th className="px-4 py-2 font-medium">Database</th>
                  <th />
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100">
                {list.map((s) => (
                  <tr key={s.id}>
                    <td className="px-4 py-2 font-medium">{s.name}</td>
                    <td className="px-4 py-2 text-zinc-500">{s.primaryHost ?? 'None yet'}</td>
                    <td className="px-4 py-2">
                      <Badge tone={s.status === 'active' ? 'published' : 'draft'}>{s.status}</Badge>
                    </td>
                    <td className="px-4 py-2 text-zinc-500">{s.shard}</td>
                    <td className="px-4 py-2 text-right">
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-label={`Manage ${s.name}`}
                        onClick={() => setOpen(s.id)}
                      >
                        Manage
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <Card title="Create a site" className="self-start">
          <form
            className="space-y-3"
            onSubmit={async (e) => {
              e.preventDefault();
              setError('');
              try {
                const r = await post<{ site: { id: number } }>('/network/sites', {
                  name,
                  handle,
                  shard: shard || undefined,
                });
                // Added after the site exists, so the domain is connected (or explained) straight away.
                const wanted = host.trim();
                setName('');
                setHandle('');
                setHost('');
                sites.reload();
                shards.reload();
                await reload();
                if (wanted) {
                  await attempt(() => post(`/network/sites/${r.site.id}/domains`, { hostname: wanted }));
                  sites.reload();
                  setOpen(r.site.id);
                }
              } catch (err) {
                setError(errorMessage(err));
              }
            }}
          >
            <Field label="Name" id="s-name">
              <Input
                id="s-name"
                required
                value={name}
                onChange={(e) => {
                  // The handle follows the name until it is typed by hand.
                  if (handle === toHandle(name)) setHandle(toHandle(e.target.value));
                  setName(e.target.value);
                }}
              />
            </Field>
            <Field label="Handle" id="s-handle" hint="(short name: a-z, 0-9, -)">
              <Input
                id="s-handle"
                required
                pattern="[a-z][a-z0-9-]{1,30}"
                value={handle}
                onChange={(e) => setHandle(e.target.value)}
              />
            </Field>
            <Field label="Domain" id="s-host" hint="(optional)">
              <Input
                id="s-host"
                placeholder="blog.example.com"
                value={host}
                onChange={(e) => setHost(e.target.value)}
              />
            </Field>
            {(shards.data?.shards.length ?? 0) > 1 && (
              <Field label="Database" id="s-shard" hint="(where its content is stored)">
                <Select id="s-shard" value={shard} onChange={(e) => setShard(e.target.value)}>
                  <option value="">DB (default)</option>
                  {shards
                    .data!.shards.filter((d) => d.name !== 'DB')
                    .map((d) => (
                      <option key={d.name} value={d.name}>
                        {d.name}
                        {d.bytes !== null &&
                          ` — ${mb(d.bytes)} of ${mb(shards.data!.limitBytes)}, ${d.sites} site${d.sites === 1 ? '' : 's'}`}
                      </option>
                    ))}
                </Select>
              </Field>
            )}
            <Button type="submit">Create site</Button>
            {error && <Alert>{error}</Alert>}
          </form>
        </Card>
      </div>
      {open && (
        <SiteDialog
          id={open}
          onClose={() => {
            setOpen(null);
            sites.reload();
            void reload();
          }}
        />
      )}
    </>
  );
}

const toHandle = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+|-+$/g, '')
    .slice(0, 31);

function SiteDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const d = useLoad(() => get<{ site: SiteRow; domains: Domain[] }>(`/network/sites/${id}`), [id]);
  const features = useLoad(() => get<{ domains: boolean; worker: string }>('/network/features'), []);
  const [host, setHost] = useState('');
  const [problem, setProblem] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  // Back from the Cloudflare dashboard, or from opening the domain: see whether it answers now.
  const { reload } = d;
  useEffect(() => {
    const look = () => reload();
    addEventListener('focus', look);
    return () => removeEventListener('focus', look);
  }, [reload]);
  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    if (await attempt(fn, done)) d.reload();
    setBusy(false);
  };
  const told = (hostname: string, c: Connect) => {
    setProblem((p) => ({ ...p, [hostname]: c.state === 'failed' ? c.reason : '' }));
    if (c.state === 'connected') toast(`${hostname} is connected. It can take a minute to answer.`);
  };
  const site = d.data?.site;
  return (
    <Dialog open size="sm" title={site?.name ?? 'Site'} onClose={onClose}>
      {!site ? (
        <Spinner />
      ) : (
        <div className="space-y-6">
          <section className="space-y-3">
            <h3 className="text-sm font-medium">Domains</h3>
            {!d.data!.domains.length && (
              <p className="text-sm text-zinc-500">No domain yet, so visitors can’t reach this site.</p>
            )}
            {d.data!.domains.map((x) => (
              <div key={x.id} className="space-y-1.5 rounded-md border border-zinc-200 p-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <a
                    href={`https://${x.hostname}`}
                    target="_blank"
                    rel="noreferrer"
                    className="font-medium text-blue-700 hover:underline"
                  >
                    {x.hostname}
                  </a>
                  {!!x.isPrimary && <Badge>main</Badge>}
                  <Badge tone={x.status === 'active' ? 'published' : 'pending'}>
                    {x.status === 'active' ? 'connected' : 'not connected yet'}
                  </Badge>
                </div>
                {problem[x.hostname] && <Alert>{problem[x.hostname]}</Alert>}
                {x.status !== 'active' && features.data && !features.data.domains && (
                  <ol className="list-decimal space-y-0.5 pl-5 text-zinc-600">
                    <li>Open the Cloudflare dashboard → Workers &amp; Pages → {features.data.worker}.</li>
                    <li>Settings → Domains &amp; Routes → Add → Custom domain.</li>
                    <li>
                      Type {x.hostname} and save. After a few minutes open the address above: once your site
                      shows there, it counts as connected.
                    </li>
                  </ol>
                )}
                <div className="-ml-2.5 flex flex-wrap">
                  {features.data?.domains && x.status !== 'active' && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          const r = await post<{ connect: Connect }>(
                            `/network/sites/${id}/domains/${x.id}/connect`,
                          );
                          told(x.hostname, r.connect);
                        })
                      }
                    >
                      Connect
                    </Button>
                  )}
                  {!x.isPrimary && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        void run(
                          () => post(`/network/sites/${id}/domains/${x.id}/primary`),
                          'Main domain changed',
                        )
                      }
                    >
                      Make it the main one
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      confirm(`Remove ${x.hostname} from this site? Its pages stop answering there.`) &&
                      void run(() => del(`/network/sites/${id}/domains/${x.id}`), 'Domain removed')
                    }
                  >
                    Remove
                  </Button>
                </div>
              </div>
            ))}
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  const r = await post<{ hostname: string; connect: Connect }>(
                    `/network/sites/${id}/domains`,
                    { hostname: host.trim() },
                  );
                  told(r.hostname, r.connect);
                  setHost('');
                });
              }}
            >
              <Input
                required
                aria-label="New domain"
                placeholder="www.example.com"
                value={host}
                onChange={(e) => setHost(e.target.value)}
              />
              <Button type="submit" disabled={busy || !host.trim()}>
                Add
              </Button>
            </form>
          </section>
          <section className="space-y-3 border-t border-zinc-200 pt-4">
            <h3 className="text-sm font-medium">Site</h3>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  const name = prompt('Name of the site', site.name)?.trim();
                  if (name && name !== site.name)
                    void run(() => patch(`/network/sites/${id}`, { name }), 'Renamed');
                }}
              >
                Rename
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={busy}
                onClick={() => {
                  const typed = prompt(
                    `This takes ${site.name} offline and deletes it. Type its handle (${site.handle}) to go on:`,
                  );
                  if (typed?.trim() !== site.handle) return;
                  void attempt(
                    () => del(`/network/sites/${id}?confirm=${encodeURIComponent(site.handle)}`),
                    'Site deleted',
                  ).then((ok) => ok && onClose());
                }}
              >
                Delete site
              </Button>
            </div>
          </section>
        </div>
      )}
    </Dialog>
  );
}
