import { useState } from 'react';
import { Alert, Button } from '../components/ui';
import { errorMessage } from '../lib/api';
import { signIn } from '../lib/passkeys';
import { useSession } from '../lib/session';

export function Login() {
  const { reload } = useSession();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    setError('');
    try {
      await signIn();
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
    <div className="grid min-h-screen place-items-center p-4">
      <div className="w-full max-w-sm space-y-5 rounded-lg border border-zinc-200 bg-white p-6 shadow-sm">
        <div>
          <h1 className="text-xl font-semibold">Sign in to masterPress</h1>
          <p className="mt-1 text-sm text-zinc-600">Use the passkey saved on this device or your phone.</p>
        </div>
        {error && <Alert>{error}</Alert>}
        <Button className="w-full" onClick={go} disabled={busy}>
          {busy ? 'Waiting for passkey…' : 'Sign in with a passkey'}
        </Button>
        <p className="text-xs text-zinc-500">No account? Ask an administrator for an invite link.</p>
      </div>
    </div>
  );
}
