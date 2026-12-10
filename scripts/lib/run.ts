import { type ExecFileSyncOptions, execFileSync } from 'node:child_process';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '../..');
export const WORKER = path.join(ROOT, 'worker');

/** Runs wrangler from the worker package (its pinned version), without telemetry. */
export function wrangler(args: string[], opts: { input?: string; quiet?: boolean } = {}): string {
  const o: ExecFileSyncOptions = {
    cwd: WORKER,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    encoding: 'utf8',
    input: opts.input,
    stdio: [opts.input === undefined ? 'inherit' : 'pipe', 'pipe', opts.quiet ? 'pipe' : 'inherit'],
  };
  return execFileSync('pnpm', ['exec', 'wrangler', ...args], o) as string;
}

export function tryWrangler(args: string[], opts: { input?: string } = {}): { ok: boolean; out: string } {
  try {
    return { ok: true, out: wrangler(args, { ...opts, quiet: true }) };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    return { ok: false, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

/** `booleans` never consume the next argument (so `--superadmin you@x.com` works). */
export function parseArgs(argv: string[], booleans: string[] = []) {
  const flags: Record<string, string | true> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2) as [string, string | undefined];
      if (v !== undefined) flags[k] = v;
      else if (booleans.includes(k)) flags[k] = true;
      else if (argv[i + 1] && !argv[i + 1]!.startsWith('--')) flags[k] = argv[++i]!;
      else flags[k] = true;
    } else positional.push(a);
  }
  return { flags, positional };
}

export const log = {
  step: (s: string) => console.log(`\n\u001b[1m▸ ${s}\u001b[0m`),
  ok: (s: string) => console.log(`  \u001b[32m✓\u001b[0m ${s}`),
  warn: (s: string) => console.log(`  \u001b[33m!\u001b[0m ${s}`),
  fail: (s: string) => console.error(`  \u001b[31m✗\u001b[0m ${s}`),
};

/** `import.meta.main` needs Node 24; this works on 22 too. */
export function isMain(metaUrl: string): boolean {
  const entry = process.argv[1];
  return !!entry && path.resolve(entry) === path.resolve(new URL(metaUrl).pathname);
}
