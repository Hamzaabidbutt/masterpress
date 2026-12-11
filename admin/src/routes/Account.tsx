import { useState } from 'react';
import { Alert, Button, Card, Field, fmtDate, Input, PageHeader, Spinner } from '../components/ui';
import { del, errorMessage, get } from '../lib/api';
import { addPasskey } from '../lib/passkeys';
import { useLoad, useSession } from '../lib/session';

interface Passkey {
  id: string;
  nickname: string | null;
  backedUp: number;
  createdAt: number;
  lastUsedAt: number | null;
}

export default function Account() {
  const { me } = useSession();
  const list = useLoad(() => get<{ passkeys: Passkey[] }>('/auth/passkeys'), []);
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
        <Card title="Passkeys">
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
      </div>
    </>
  );
}
