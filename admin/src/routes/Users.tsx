/** Everyone in the network (superadmin): who they are, how they sign in, and which sites they work on. */
import { useState } from 'react';
import { attempt } from '../components/toast';
import {
  Alert,
  Badge,
  Button,
  Card,
  Dialog,
  Empty,
  Field,
  fmtDate,
  Input,
  PageHeader,
  Select,
  Spinner,
} from '../components/ui';
import { get, patch, post, put } from '../lib/api';
import { useLoad, useSession } from '../lib/session';
import { InviteBox, InviteLink, ROLES } from './Members';

interface UserRow {
  id: number;
  email: string;
  displayName: string;
  isSuperadmin: number;
  status: string;
  lastLoginAt: number | null;
}
interface UserFull extends UserRow {
  hasPassword: number;
  passkeys: number;
}

export default function Users() {
  const { me } = useSession();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const list = useLoad(() => get<{ users: UserRow[] }>(`/network/users?q=${encodeURIComponent(q)}`), [q]);
  if (!me?.user.isSuperadmin) return <Alert>Superadmins only.</Alert>;
  const users = list.data?.users ?? [];
  return (
    <>
      <PageHeader title="Users" />
      <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
        <div>
          <Input
            type="search"
            className="mb-3 max-w-xs"
            placeholder="Email starts with…"
            aria-label="Search by email"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <div className="overflow-x-auto rounded-lg border border-zinc-200 bg-white">
            {list.loading && !users.length ? (
              <div className="p-4">
                <Spinner />
              </div>
            ) : !users.length ? (
              <Empty>Nobody found.</Empty>
            ) : (
              <table className="w-full text-sm">
                <thead className="bg-zinc-50 text-left text-zinc-500">
                  <tr>
                    <th className="px-4 py-2 font-medium">Person</th>
                    <th className="px-4 py-2 font-medium">Status</th>
                    <th className="px-4 py-2 font-medium">Last sign-in</th>
                    <th />
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100">
                  {users.map((u) => (
                    <tr key={u.id}>
                      <td className="px-4 py-2">
                        <div className="font-medium">{u.displayName}</div>
                        <div className="text-zinc-500">{u.email}</div>
                      </td>
                      <td className="px-4 py-2">
                        <span className="flex gap-1">
                          {!!u.isSuperadmin && <Badge tone="scheduled">superadmin</Badge>}
                          <Badge tone={u.status === 'active' ? 'published' : 'trash'}>{u.status}</Badge>
                        </span>
                      </td>
                      <td className="px-4 py-2 text-zinc-500">{fmtDate(u.lastLoginAt)}</td>
                      <td className="px-4 py-2 text-right">
                        <Button
                          size="sm"
                          variant="secondary"
                          aria-label={`Manage ${u.email}`}
                          onClick={() => setOpen(u.id)}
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
        </div>
        <Card title="Invite a superadmin">
          <InviteBox path="/network/invites" withRole={false} extra={{ isSuperadmin: true }} />
        </Card>
      </div>
      {open && (
        <UserDialog
          id={open}
          onClose={() => {
            setOpen(null);
            list.reload();
          }}
        />
      )}
    </>
  );
}

function UserDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const { me } = useSession();
  const d = useLoad(
    () =>
      get<{ user: UserFull; sites: Array<{ id: number; name: string; role: string }> }>(
        `/network/users/${id}`,
      ),
    [id],
  );
  const [site, setSite] = useState('');
  const [link, setLink] = useState<{ url: string; emailed: boolean } | null>(null);
  const run = async (fn: () => Promise<unknown>, done: string) => {
    if (await attempt(fn, done)) d.reload();
  };
  const u = d.data?.user;
  const mine = me?.user.id === id;
  const free = (me?.sites ?? []).filter((s) => !d.data?.sites.some((x) => x.id === s.id));
  return (
    <Dialog open size="sm" title={u?.displayName ?? 'User'} onClose={onClose}>
      {!u ? (
        <Spinner />
      ) : (
        <div className="space-y-5">
          <p className="text-sm text-zinc-600">
            {u.email}
            <br />
            Signs in with{' '}
            {[
              u.hasPassword && 'a password',
              u.passkeys && `${u.passkeys} passkey${u.passkeys > 1 ? 's' : ''}`,
            ]
              .filter(Boolean)
              .join(' and ') || 'nothing yet'}
          </p>
          <section className="space-y-2">
            <h3 className="text-sm font-medium">Sites</h3>
            {!d.data!.sites.length && (
              <p className="text-sm text-zinc-500">
                {u.isSuperadmin ? 'Superadmins can open every site.' : 'Not on any site.'}
              </p>
            )}
            {d.data!.sites.map((s) => (
              <div key={s.id} className="flex items-center gap-2 text-sm">
                <span className="min-w-0 flex-1 truncate">{s.name}</span>
                <Select
                  aria-label={`Role on ${s.name}`}
                  value={s.role}
                  className="w-36"
                  onChange={(e) =>
                    void run(
                      () => put(`/network/users/${id}/sites/${s.id}`, { role: e.target.value }),
                      'Role changed',
                    )
                  }
                >
                  {ROLES.map((r) => (
                    <option key={r}>{r}</option>
                  ))}
                </Select>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    void run(
                      () => put(`/network/users/${id}/sites/${s.id}`, { role: null }),
                      'Removed from the site',
                    )
                  }
                >
                  Remove
                </Button>
              </div>
            ))}
            {free.length > 0 && (
              <Field label="Add to a site" id="user-site">
                <Select
                  id="user-site"
                  value={site}
                  onChange={(e) => {
                    setSite('');
                    void run(
                      () => put(`/network/users/${id}/sites/${e.target.value}`, { role: 'author' }),
                      'Added as author',
                    );
                  }}
                >
                  <option value="">Choose a site</option>
                  {free.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
          </section>
          {!mine && (
            <section className="space-y-2 border-t border-zinc-200 pt-4">
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() =>
                    void run(
                      () => patch(`/network/users/${id}`, { isSuperadmin: !u.isSuperadmin }),
                      u.isSuperadmin ? 'No longer a superadmin' : 'Now a superadmin',
                    )
                  }
                >
                  {u.isSuperadmin ? 'Remove superadmin' : 'Make superadmin'}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() =>
                    void attempt(async () => {
                      setLink(
                        await post<{ url: string; emailed: boolean }>('/network/invites', { email: u.email }),
                      );
                    })
                  }
                >
                  New sign-in link
                </Button>
                <Button
                  size="sm"
                  variant={u.status === 'active' ? 'danger' : 'secondary'}
                  onClick={() =>
                    (u.status !== 'active' || confirm(`Block ${u.email}? They are signed out everywhere.`)) &&
                    void run(
                      () =>
                        patch(`/network/users/${id}`, {
                          status: u.status === 'active' ? 'disabled' : 'active',
                        }),
                      u.status === 'active' ? 'Blocked' : 'Allowed again',
                    )
                  }
                >
                  {u.status === 'active' ? 'Block' : 'Allow again'}
                </Button>
              </div>
              {link && <InviteLink {...link} text="Opens a page to set a new password:" />}
            </section>
          )}
        </div>
      )}
    </Dialog>
  );
}
