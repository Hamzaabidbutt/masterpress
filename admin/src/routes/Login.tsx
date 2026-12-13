import { SignInForm } from '../components/SignInForm';

export function Login() {
  return (
    <div className="grid min-h-screen place-items-center p-4">
      <div className="w-full max-w-sm space-y-4 rounded-lg border border-zinc-200 bg-white p-6 shadow-sm">
        <div>
          <h1 className="text-xl font-semibold">Sign in to masterPress</h1>
          <p className="mt-1 text-sm text-zinc-600">Use your email and password.</p>
        </div>
        <SignInForm />
        <p className="text-xs text-zinc-500">
          No account, or forgot your password? Ask an administrator for an invite link.
        </p>
      </div>
    </div>
  );
}
