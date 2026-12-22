import { useState } from 'react';
import { Alert, Button, Card, Field, fmtDate, Input, PageHeader, Select, Spinner } from '../components/ui';
import { del, errorMessage, get, post, put } from '../lib/api';
import { useLoad, useSession } from '../lib/session';

/** Mirrors ROLES in @masterpress/shared/schemas (imported there with zod, which the admin bundle avoids). */
export const ROLES = ['admin', 'editor', 'author', 'contributor'] as const;

interface Member {
  id: number;
  email: string;
  displayName: string;
  status: string;
  role: string;
  since: number;
}

/** A one-time link to copy, or word that it was emailed. */
export function InviteLink({ url, emailed, text }: { url: string; emailed: boolean; text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Alert tone="success">
      {emailed ? 'Sent by email. You can also copy the link:' : text}
      <span className="mt-2 flex gap-2">
        <Input readOnly value={url} onFocus={(e) => e.target.select()} aria-label="Invite link" />
        <Button
          size="sm"
          variant="secondary"
          className="h-9"
          onClick={() => void navigator.clipboard.writeText(url).then(() => setCopied(true))}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </span>
    </Alert>
  );
}

export function InviteBox({
  path,
  withRole = true,
  extra,
}: {
  path: string;
  withRole?: boolean;
  extra?: Record<string, unknown>;
}) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('author');
  const [link, setLink] = useState<{ url: string; emailed: boolean } | null>(null);
  const [error, setError] = useState('');
  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        setError('');
        setLink(null);
        try {
          setLink(
            await post<{ url: string; emailed: boolean }>(path, {
              email,
              ...(withRole ? { role } : {}),
              ...extra,
            }),
          );
          setEmail('');
        } catch (err) {
          setError(errorMessage(err));
        }
      }}
    >
      <Field label="Email" id="inv-email">
        <Input
          id="inv-email"
          type="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </Field>
      {withRole && (
        <Field label="Role" id="inv-role">
          <Select id="inv-role" value={role} onChange={(e) => setRole(e.target.value)}>
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </Select>
        </Field>
      )}
      <Button type="submit">Invite</Button>
      {error && <Alert>{error}</Alert>}
      {link && <InviteLink {...link} text="Send this one-time link (valid 7 days):" />}
    </form>
  );
}

export default function Members() {
  const { site, me } = useSession();
  const list = useLoad(() => get<{ members: Member[] }>('/site/members'), [site?.id]);
  const [error, setError] = useState('');
  const run = async (fn: () => Promise<unknown>) => {
    setError('');
    try {
      await fn();
      list.reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  return (
    <>
      <PageHeader title="Members" />
      {error && (
        <div className="mb-3">
          <Alert>{error}</Alert>
        </div>
      )}
      <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
        <div className="overflow-hidden rounded-lg border border-zinc-200 bg-white">
          {list.loading ? (
            <div className="p-4">
              <Spinner />
            </div>
          ) : (
            <table className="w-full text-sm">
              <thead className="bg-zinc-50 text-left text-zinc-500">
                <tr>
                  <th className="px-4 py-2 font-medium">Person</th>
                  <th className="px-4 py-2 font-medium">Role</th>
                  <th className="px-4 py-2 font-medium">Since</th>
                  <th />
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100">
                {(list.data?.members ?? []).map((m) => (
                  <tr key={m.id}>
                    <td className="px-4 py-2">
                      <div className="font-medium">{m.displayName}</div>
                      <div className="text-zinc-500">{m.email}</div>
                    </td>
                    <td className="px-4 py-2">
                      <Select
                        aria-label={`Role of ${m.email}`}
                        value={m.role}
                        disabled={m.id === me?.user.id}
                        onChange={(e) =>
                          void run(() => put(`/site/members/${m.id}`, { role: e.target.value }))
                        }
                        className="w-36"
                      >
                        {ROLES.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </Select>
                    </td>
                    <td className="px-4 py-2 text-zinc-500">{fmtDate(m.since)}</td>
                    <td className="px-4 py-2 text-right">
                      {m.id !== me?.user.id && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            confirm(`Remove ${m.email} from this site?`) &&
                            void run(() => del(`/site/members/${m.id}`))
                          }
                        >
                          Remove
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <Card title="Invite someone">
          <InviteBox path="/site/invites" />
        </Card>
      </div>
    </>
  );
}
