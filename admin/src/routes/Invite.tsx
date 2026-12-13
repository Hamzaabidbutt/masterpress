import { useState } from 'react';
import { useLocation } from 'wouter';
import { Alert, Button, Field, Input } from '../components/ui';
import { errorMessage } from '../lib/api';
import { acceptInvite } from '../lib/passkeys';
import { acceptInviteWithPassword, MIN_PASSWORD } from '../lib/password';
import { useSession } from '../lib/session';

/** Invite links carry the token in the URL fragment, so it never reaches server logs. */
export function Invite() {
  const token = window.location.hash.slice(1);
  const { reload } = useSession();
  const [, navigate] = useLocation();
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const valid = /^[A-Za-z0-9_-]{43}$/.test(token);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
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
  const mismatch = again !== '' && again !== password;
  const ready = valid && !busy && password.length >= MIN_PASSWORD && password === again;
  return (
    <div className="grid min-h-screen place-items-center p-4">
      <form
        className="w-full max-w-sm space-y-4 rounded-lg border border-zinc-200 bg-white p-6 shadow-sm"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) void run(() => acceptInviteWithPassword(token, name.trim(), password));
        }}
      >
        <div>
          <h1 className="text-xl font-semibold">Accept your invite</h1>
          <p className="mt-1 text-sm text-zinc-600">Choose a password for your account.</p>
        </div>
        {!valid && <Alert>This invite link is incomplete. Copy the whole link from your invitation.</Alert>}
        {error && <Alert>{error}</Alert>}
        <Field label="Your name" id="name">
          <Input id="name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
        </Field>
        <Field label={`Password (at least ${MIN_PASSWORD} characters)`} id="new-password">
          <Input
            id="new-password"
            type="password"
            autoComplete="new-password"
            minLength={MIN_PASSWORD}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <Field label="Repeat the password" id="repeat-password">
          <Input
            id="repeat-password"
            type="password"
            autoComplete="new-password"
            value={again}
            onChange={(e) => setAgain(e.target.value)}
          />
        </Field>
        {mismatch && <p className="text-sm text-red-700">The passwords do not match.</p>}
        <Button type="submit" className="w-full" disabled={!ready}>
          {busy ? 'Creating…' : 'Create account'}
        </Button>
        <Button
          type="button"
          variant="secondary"
          className="w-full"
          disabled={!valid || busy}
          onClick={() => void run(() => acceptInvite(token, name.trim()))}
        >
          Use a passkey instead
        </Button>
      </form>
    </div>
  );
}
