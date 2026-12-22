import { useState } from 'react';
import { Alert, Button, Card, Field, fmtDate, Input, PageHeader, Spinner } from '../components/ui';
import { del, errorMessage, get } from '../lib/api';
import { addPasskey } from '../lib/passkeys';
import { changePassword, MIN_PASSWORD } from '../lib/password';
import { useLoad, useSession } from '../lib/session';

interface Grant {
  id: number;
  name: string;
  uri: string | null;
  verifiedHost: string | null;
  access: 'read' | 'write' | 'manage';
  createdAt: number;
  lastUsedAt: number | null;
}

/** Apps connected over MCP (docs/MCP.md), and the address to give a new one. */
function ConnectedApps() {
  const list = useLoad(() => get<{ grants: Grant[] }>('/oauth/grants'), []);
  const [error, setError] = useState('');
  const url = `${window.location.origin}/mcp`;
  return (
    <Card title="Connected AI apps">
      <p className="mb-3 text-sm text-zinc-600">
        AI apps such as Claude, ChatGPT or Cursor can read and edit your sites over MCP. Add this server
        address in the app; it will open a page here for you to approve.
      </p>
      <div className="mb-4 flex items-center gap-2">
        <Input readOnly value={url} aria-label="MCP server address" className="font-mono" />
        <Button variant="secondary" onClick={() => navigator.clipboard?.writeText(url)}>
          Copy
        </Button>
      </div>
      {error && (
        <div className="mb-3">
          <Alert>{error}</Alert>
        </div>
      )}
      {list.loading ? (
        <Spinner />
      ) : !list.data?.grants.length ? (
        <p className="text-sm text-zinc-500">No apps connected.</p>
      ) : (
        <ul className="divide-y divide-zinc-100 text-sm">
          {list.data.grants.map((g) => (
            <li key={g.id} className="flex items-center justify-between gap-3 py-2">
              <span className="min-w-0">
                <span className="font-medium break-words">{g.name}</span>
                <span className="ml-2 text-zinc-500">
                  {g.access === 'manage'
                    ? 'whole website'
                    : g.access === 'write'
                      ? 'content only'
                      : 'read only'}
                  {g.verifiedHost ? ` · ${g.verifiedHost}` : ' · unverified'} · connected{' '}
                  {fmtDate(g.createdAt)} · last used {fmtDate(g.lastUsedAt)}
                </span>
              </span>
              <Button
                size="sm"
                variant="ghost"
                onClick={async () => {
                  if (!confirm(`Disconnect ${g.name}? It loses access at once.`)) return;
                  try {
                    await del(`/oauth/grants/${g.id}`);
                    list.reload();
                  } catch (e) {
                    setError(errorMessage(e));
                  }
                }}
              >
                Disconnect
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

interface Passkey {
  id: string;
  nickname: string | null;
  backedUp: number;
  createdAt: number;
  lastUsedAt: number | null;
}

interface Security {
  passkeys: Passkey[];
  password: { set: boolean; changedAt: number | null };
}

function PasswordCard({
  hasPassword,
  changedAt,
  onDone,
}: {
  hasPassword: boolean;
  changedAt: number | null;
  onDone: () => void;
}) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [msg, setMsg] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const ready = next.length >= MIN_PASSWORD && next === again && (!hasPassword || current !== '');
  return (
    <Card title="Password">
      <form
        className="space-y-3"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!ready) return;
          setBusy(true);
          setMsg(null);
          try {
            await changePassword(hasPassword ? current : undefined, next);
            setCurrent('');
            setNext('');
            setAgain('');
            setMsg({
              tone: 'success',
              text: hasPassword ? 'Password changed. Your other sessions were signed out.' : 'Password set.',
            });
            onDone();
          } catch (err) {
            setMsg({ tone: 'error', text: errorMessage(err) });
          } finally {
            setBusy(false);
          }
        }}
      >
        <p className="text-sm text-zinc-600">
          {hasPassword
            ? `Last changed ${fmtDate(changedAt)}.`
            : 'You sign in with a passkey only. Set a password to also sign in with your email.'}
        </p>
        {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
        {hasPassword && (
          <Field label="Current password" id="pw-current">
            <Input
              id="pw-current"
              type="password"
              autoComplete="current-password"
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
            />
          </Field>
        )}
        <Field label={`New password (at least ${MIN_PASSWORD} characters)`} id="pw-new">
          <Input
            id="pw-new"
            type="password"
            autoComplete="new-password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
          />
        </Field>
        <Field label="Repeat the new password" id="pw-again">
          <Input
            id="pw-again"
            type="password"
            autoComplete="new-password"
            value={again}
            onChange={(e) => setAgain(e.target.value)}
          />
        </Field>
        <Button type="submit" disabled={!ready || busy}>
          {hasPassword ? 'Change password' : 'Set password'}
        </Button>
      </form>
    </Card>
  );
}

export default function Account() {
  const { me } = useSession();
  const list = useLoad(() => get<Security>('/auth/passkeys'), []);
  const [nick, setNick] = useState('');
  const [msg, setMsg] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);
  return (
    <>
      <PageHeader title="Your account" />
      <div className="max-w-2xl space-y-4">
        <Card title="Profile">
          <p className="text-sm">
            {me?.user.displayName} · {me?.user.email}
          </p>
        </Card>
        {!list.loading && (
          <PasswordCard
            hasPassword={!!list.data?.password.set}
            changedAt={list.data?.password.changedAt ?? null}
            onDone={list.reload}
          />
        )}
        <Card title="Passkeys (optional)">
          {msg && (
            <div className="mb-3">
              <Alert tone={msg.tone}>{msg.text}</Alert>
            </div>
          )}
          {list.loading ? (
            <Spinner />
          ) : (
            <ul className="mb-4 divide-y divide-zinc-100 text-sm">
              {(list.data?.passkeys ?? []).map((p) => (
                <li key={p.id} className="flex items-center justify-between py-2">
                  <span>
                    <span className="font-medium">{p.nickname || 'Passkey'}</span>
                    <span className="ml-2 text-zinc-500">
                      added {fmtDate(p.createdAt)} · last used {fmtDate(p.lastUsedAt)}
                      {p.backedUp ? ' · synced' : ''}
                    </span>
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={async () => {
                      if (!confirm('Remove this passkey?')) return;
                      try {
                        await del(`/auth/passkeys/${encodeURIComponent(p.id)}`);
                        list.reload();
                      } catch (e) {
                        setMsg({ tone: 'error', text: errorMessage(e) });
                      }
                    }}
                  >
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex items-end gap-2">
            <Field label="Name for a new passkey" id="pk-nick">
              <Input
                id="pk-nick"
                placeholder="e.g. Work laptop"
                value={nick}
                onChange={(e) => setNick(e.target.value)}
              />
            </Field>
            <Button
              onClick={async () => {
                try {
                  await addPasskey(nick);
                  setNick('');
                  setMsg({ tone: 'success', text: 'Passkey added.' });
                  list.reload();
                } catch (e) {
                  setMsg({ tone: 'error', text: errorMessage(e) });
                }
              }}
            >
              Add passkey
            </Button>
          </div>
        </Card>
        <ConnectedApps />
      </div>
    </>
  );
}
