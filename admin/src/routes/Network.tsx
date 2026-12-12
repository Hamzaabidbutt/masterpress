import { useState } from 'react';
import { Alert, Button, Card, Field, Input, PageHeader, Select, Spinner } from '../components/ui';
import { errorMessage, get, post } from '../lib/api';
import { useLoad, useSession } from '../lib/session';
import { InviteBox } from './Members';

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
  if (!me?.user.isSuperadmin) return <Alert>Superadmins only.</Alert>;
  return (
    <>
      <PageHeader title="Network" />
      <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
        <div className="overflow-hidden rounded-lg border border-zinc-200 bg-white">
          {sites.loading ? (
            <div className="p-4">
              <Spinner />
            </div>
          ) : (
            <table className="w-full text-sm">
              <thead className="bg-zinc-50 text-left text-zinc-500">
                <tr>
                  <th className="px-4 py-2 font-medium">Site</th>
                  <th className="px-4 py-2 font-medium">Handle</th>
                  <th className="px-4 py-2 font-medium">Domain</th>
                  <th className="px-4 py-2 font-medium">Status</th>
                  <th className="px-4 py-2 font-medium">Database</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100">
                {(sites.data?.sites ?? []).map((s) => (
                  <tr key={s.id}>
                    <td className="px-4 py-2 font-medium">{s.name}</td>
                    <td className="px-4 py-2">{s.handle}</td>
                    <td className="px-4 py-2 text-zinc-500">{s.primaryHost ?? '—'}</td>
                    <td className="px-4 py-2">{s.status}</td>
                    <td className="px-4 py-2 text-zinc-500">{s.shard}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="space-y-4">
          <Card title="Create a site">
            <form
              className="space-y-3"
              onSubmit={async (e) => {
                e.preventDefault();
                setError('');
                try {
                  await post('/network/sites', {
                    name,
                    handle,
                    primaryHostname: host || undefined,
                    shard: shard || undefined,
                  });
                  setName('');
                  setHandle('');
                  setHost('');
                  sites.reload();
                  shards.reload();
                  await reload();
                } catch (err) {
                  setError(errorMessage(err));
                }
              }}
            >
              <Field label="Name" id="s-name">
                <Input id="s-name" required value={name} onChange={(e) => setName(e.target.value)} />
              </Field>
              <Field label="Handle" id="s-handle" hint="(a-z, 0-9, -)">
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
          <Card title="Invite a superadmin">
            <InviteBox path="/network/invites" withRole={false} extra={{ isSuperadmin: true }} />
          </Card>
        </div>
      </div>
    </>
  );
}
