import { useEffect, useState } from 'react';
import { errorMessage, get, post } from '../lib/api';
import { signIn } from '../lib/passkeys';
import { signInWithPassword } from '../lib/password';
import { useSession } from '../lib/session';
import { Alert, Button, Field, Input } from './ui';

/** Email + password sign-in, with a passkey as the optional second way in. Shared by /admin and the AI-app consent page. */
export function SignInForm({ email: preset = '' }: { email?: string }) {
  const { reload } = useSession();
  const [email, setEmail] = useState(preset);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [canReset, setCanReset] = useState(false);
  const [sent, setSent] = useState(false);
  useEffect(() => {
    get<{ passwordReset: boolean }>('/auth/options').then(
      (o) => setCanReset(o.passwordReset),
      () => undefined,
    );
  }, []);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
      await reload();
    } catch (e) {
      setError(
        e instanceof Error && e.name === 'NotAllowedError' ? 'Sign-in was cancelled.' : errorMessage(e),
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => signInWithPassword(email.trim(), password));
      }}
    >
      {error && <Alert>{error}</Alert>}
      {sent && (
        <Alert tone="success">
          If {email} has an account, a link to set a new password is on its way. It works for one hour.
        </Alert>
      )}
      <Field label="Email" id="email">
        <Input
          id="email"
          type="email"
          autoComplete="username"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </Field>
      <Field label="Password" id="password">
        <Input
          id="password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      <Button type="submit" className="w-full" disabled={busy || !email || !password}>
        {busy ? 'Signing in…' : 'Sign in'}
      </Button>
      <Button
        type="button"
        variant="secondary"
        className="w-full"
        disabled={busy}
        onClick={() => void run(signIn)}
      >
        Use a passkey instead
      </Button>
      {canReset && (
        <button
          type="button"
          className="w-full text-center text-sm text-blue-700 hover:underline"
          disabled={busy}
          onClick={() => {
            if (!email.trim()) return setError('Type your email address first.');
            setBusy(true);
            setError('');
            post('/auth/password/forgot', { email: email.trim() })
              .then(
                () => setSent(true),
                (e) => setError(errorMessage(e)),
              )
              .finally(() => setBusy(false));
          }}
        >
          Forgot your password?
        </button>
      )}
    </form>
  );
}
