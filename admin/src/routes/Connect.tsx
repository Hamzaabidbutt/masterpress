/**
 * Consent page for AI apps connecting over MCP (/admin/connect?…, reached from /oauth/authorize).
 * Signing in here is the normal passkey sign-in; the app never sees it. Everything shown comes from the
 * server, which re-validates the app's request on every call.
 */
import { useEffect, useState } from 'react';
import { Alert, Button, Spinner } from '../components/ui';
import { errorMessage, get, post } from '../lib/api';
import { signIn } from '../lib/passkeys';
import { useSession } from '../lib/session';

interface ConnectRequest {
  client: { name: string; uri: string | null; verifiedHost: string | null };
  redirectTo: string;
  scopes: { id: string; description: string }[];
  canWrite: boolean;
}

/** Leaves the admin for the app (an https page or a native app's own scheme). */
const leave = (url: string) => window.location.assign(url);

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid min-h-screen place-items-center bg-zinc-50 p-4">
      <main className="w-full max-w-md space-y-5 rounded-lg border border-zinc-200 bg-white p-6 shadow-sm">
        {children}
      </main>
    </div>
  );
}

export function Connect() {
  const { me, loading, reload } = useSession();
  const params = window.location.search;
  const [req, setReq] = useState<ConnectRequest | null>(null);
  const [error, setError] = useState('');
  const [access, setAccess] = useState<'read' | 'write'>('read');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!me) return;
    let live = true;
    get<ConnectRequest | { redirect: string }>(`/oauth/request${params}`).then(
      (r) => {
        if (!live) return;
        if ('redirect' in r) leave(r.redirect);
        else setReq(r);
      },
      (e) => live && setError(errorMessage(e)),
    );
    return () => {
      live = false;
    };
  }, [me, params]);

  const decide = async (approve: boolean) => {
    setBusy(true);
    setError('');
    try {
      const r = await post<{ redirect: string }>(approve ? '/oauth/approve' : '/oauth/deny', {
        params,
        access,
      });
      leave(r.redirect);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  if (loading)
    return (
      <Frame>
        <Spinner />
      </Frame>
    );

  if (!me)
    return (
      <Frame>
        <div>
          <h1 className="text-xl font-semibold">Connect an AI app</h1>
          <p className="mt-1 text-sm text-zinc-600">Sign in with your passkey to continue.</p>
        </div>
        {error && <Alert>{error}</Alert>}
        <Button
          className="w-full"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError('');
            try {
              await signIn();
              await reload();
            } catch (e) {
              setError(
                e instanceof Error && e.name === 'NotAllowedError'
                  ? 'Sign-in was cancelled.'
                  : errorMessage(e),
              );
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? 'Waiting for passkey…' : 'Sign in with a passkey'}
        </Button>
      </Frame>
    );

  if (error && !req)
    return (
      <Frame>
        <h1 className="text-xl font-semibold">Cannot connect this app</h1>
        <Alert>{error}</Alert>
        <p className="text-sm text-zinc-600">Close this window and try connecting again from the app.</p>
      </Frame>
    );

  if (!req)
    return (
      <Frame>
        <Spinner />
      </Frame>
    );

  return (
    <Frame>
      <div>
        <h1 className="text-xl font-semibold">
          Allow <span className="break-words">{req.client.name}</span> to use masterPress?
        </h1>
        <p className="mt-2 text-sm text-zinc-600">
          Signed in as {me.user.displayName}. The app will act as you, with your role on each of your sites.
        </p>
      </div>

      <dl className="space-y-1 rounded-md bg-zinc-50 p-3 text-sm">
        <div className="flex gap-2">
          <dt className="w-28 shrink-0 text-zinc-500">App</dt>
          <dd className="min-w-0 break-words">
            {req.client.verifiedHost ? (
              <>Published by {req.client.verifiedHost}</>
            ) : (
              <span className="text-amber-800">Unverified: the name is what the app says it is</span>
            )}
          </dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-28 shrink-0 text-zinc-500">Returns you to</dt>
          <dd className="min-w-0 break-all font-mono text-xs leading-5">{req.redirectTo}</dd>
        </div>
      </dl>

      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-medium">Access</legend>
        <label className="flex cursor-pointer gap-3 rounded-md border border-zinc-200 p-3 has-[:checked]:border-zinc-900">
          <input
            type="radio"
            name="access"
            className="mt-1"
            checked={access === 'read'}
            onChange={() => setAccess('read')}
          />
          <span className="text-sm">
            <span className="font-medium">Read only</span>
            <span className="block text-zinc-600">
              {req.scopes.find((s) => s.id === 'content:read')?.description}
            </span>
          </span>
        </label>
        {req.canWrite && (
          <label className="flex cursor-pointer gap-3 rounded-md border border-zinc-200 p-3 has-[:checked]:border-zinc-900">
            <input
              type="radio"
              name="access"
              className="mt-1"
              checked={access === 'write'}
              onChange={() => setAccess('write')}
            />
            <span className="text-sm">
              <span className="font-medium">Read and write</span>
              <span className="block text-zinc-600">
                {req.scopes.find((s) => s.id === 'content:write')?.description}
              </span>
            </span>
          </label>
        )}
      </fieldset>

      {error && <Alert>{error}</Alert>}
      <div className="flex gap-2">
        <Button variant="secondary" className="flex-1" disabled={busy} onClick={() => decide(false)}>
          Deny
        </Button>
        <Button className="flex-1" disabled={busy} onClick={() => decide(true)}>
          Allow
        </Button>
      </div>
      <p className="text-xs text-zinc-500">
        You can disconnect it at any time under Your account → Connected AI apps.
      </p>
    </Frame>
  );
}
