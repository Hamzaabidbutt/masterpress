import { useEffect, useState } from 'react';
import { useLocation } from 'wouter';
import { SignInForm } from '../components/SignInForm';
import { Alert, Button, Field, Input, Spinner } from '../components/ui';
import { errorMessage, post } from '../lib/api';
import { acceptInvite } from '../lib/passkeys';
import { acceptInviteWithPassword, MIN_PASSWORD } from '../lib/password';
import { useSession } from '../lib/session';

interface Info {
  email: string;
  siteName: string | null;
  role: string | null;
  /** join: the account exists and only gains a site; reset: it gets a new password; create: a new account. */
  mode: 'join' | 'reset' | 'create';
  signedInAs: string | null;
}

const Frame = ({ children }: { children: React.ReactNode }) => (
  <div className="grid min-h-screen place-items-center bg-zinc-50 p-4">
    <main className="w-full max-w-sm space-y-4 rounded-lg border border-zinc-200 bg-white p-6 shadow-sm">
      {children}
    </main>
  </div>
);

/** Invite links carry the token in the URL fragment, so it never reaches server logs. */
export function Invite() {
  const [token] = useState(() => window.location.hash.slice(1));
  const { me, loading, reload, signOut } = useSession();
  const [, navigate] = useLocation();
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const valid = /^[A-Za-z0-9_-]{43}$/.test(token);

  useEffect(() => {
    if (!valid) return;
    post<Info>('/auth/invite/info', { token }).then(setInfo, (e) => setError(errorMessage(e)));
  }, [token, valid]);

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

  if (!valid)
    return (
      <Frame>
        <h1 className="text-xl font-semibold">Accept your invite</h1>
        <Alert>This invite link is incomplete. Copy the whole link from your invitation.</Alert>
      </Frame>
    );
  if (!info || loading)
    return (
      <Frame>
        <h1 className="text-xl font-semibold">Accept your invite</h1>
        {error ? <Alert>{error}</Alert> : <Spinner />}
      </Frame>
    );

  if (info.mode === 'join') {
    const mine = me?.user.email.toLowerCase() === info.email.toLowerCase();
    return (
      <Frame>
        <div>
          <h1 className="text-xl font-semibold">Join {info.siteName ?? 'the site'}</h1>
          <p className="mt-1 text-sm text-zinc-600">
            {info.email} already has an account.{' '}
            {mine ? 'One click and the site is yours to work on.' : 'Sign in to it to accept this invite.'}
          </p>
        </div>
        {error && <Alert>{error}</Alert>}
        {mine ? (
          <Button
            className="w-full"
            disabled={busy}
            onClick={() => void run(() => post('/auth/invite/join', { token }))}
          >
            {busy ? 'Joining…' : `Join${info.role ? ` as ${info.role}` : ''}`}
          </Button>
        ) : me ? (
          <>
            <Alert tone="info">You are signed in as {me.user.email}.</Alert>
            <Button className="w-full" onClick={() => void signOut()}>
              Switch account
            </Button>
          </>
        ) : (
          <SignInForm email={info.email} />
        )}
      </Frame>
    );
  }
  return (
    <Frame>
      <Credentials info={info} token={token} busy={busy} error={error} run={run} />
    </Frame>
  );
}

function Credentials({
  info,
  token,
  busy,
  error,
  run,
}: {
  info: Info;
  token: string;
  busy: boolean;
  error: string;
  run: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  const reset = info.mode === 'reset';
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const mismatch = again !== '' && again !== password;
  const ready = !busy && password.length >= MIN_PASSWORD && password === again;
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) void run(() => acceptInviteWithPassword(token, name.trim(), password));
      }}
    >
      <div>
        <h1 className="text-xl font-semibold">
          {reset ? 'Set a new password' : info.siteName ? `Join ${info.siteName}` : 'Accept your invite'}
        </h1>
        <p className="mt-1 text-sm text-zinc-600">
          {reset ? 'For the account ' : 'Choose a password for '}
          <strong className="font-medium text-zinc-800">{info.email}</strong>.
        </p>
      </div>
      {error && <Alert>{error}</Alert>}
      {/* Lets password managers save the right account. */}
      <input type="hidden" name="username" autoComplete="username" value={info.email} readOnly />
      {!reset && (
        <Field label="Your name" id="name">
          <Input id="name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
        </Field>
      )}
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
        {reset ? 'Save and sign in' : busy ? 'Creating…' : 'Create account'}
      </Button>
      <Button
        type="button"
        variant="secondary"
        className="w-full"
        disabled={busy}
        onClick={() => void run(() => acceptInvite(token, name.trim()))}
      >
        Use a passkey instead
      </Button>
    </form>
  );
}
