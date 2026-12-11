import { useState } from 'react';
import { useLocation } from 'wouter';
import { Alert, Button, Field, Input } from '../components/ui';
import { errorMessage } from '../lib/api';
import { acceptInvite } from '../lib/passkeys';
import { useSession } from '../lib/session';

/** Invite links carry the token in the URL fragment, so it never reaches server logs. */
export function Invite() {
  const token = window.location.hash.slice(1);
  const { reload } = useSession();
  const [, navigate] = useLocation();
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const valid = /^[A-Za-z0-9_-]{43}$/.test(token);
  const go = async () => {
    setBusy(true);
    setError('');
    try {
      await acceptInvite(token, name.trim());
      history.replaceState(null, '', window.location.pathname);
      await reload();
      navigate('/');
    } catch (e) {
      setError(
        e instanceof Error && e.name === 'NotAllowedError'
          ? 'Passkey creation was cancelled.'
          : errorMessage(e),
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid min-h-screen place-items-center p-4">
      <div className="w-full max-w-sm space-y-5 rounded-lg border border-zinc-200 bg-white p-6 shadow-sm">
        <div>
          <h1 className="text-xl font-semibold">Accept your invite</h1>
          <p className="mt-1 text-sm text-zinc-600">
            masterPress uses passkeys instead of passwords. Your device will ask you to create one.
          </p>
        </div>
        {!valid && <Alert>This invite link is incomplete. Copy the whole link from your invitation.</Alert>}
        {error && <Alert>{error}</Alert>}
        <Field label="Your name" id="name">
          <Input id="name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
        </Field>
        <Button className="w-full" disabled={!valid || busy} onClick={go}>
          {busy ? 'Waiting for passkey…' : 'Create passkey and continue'}
        </Button>
      </div>
    </div>
  );
}
