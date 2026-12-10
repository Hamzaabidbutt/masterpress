/** Pure text patches for worker/wrangler.jsonc (keeps comments and formatting intact). */
const PLACEHOLDER_D1 = '00000000-0000-0000-0000-000000000000';
const PLACEHOLDER_KV = '00000000000000000000000000000000';

export function setD1Id(src: string, id: string): string {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error(`Bad D1 id ${id}`);
  return src.replace(/("binding":\s*"DB",[\s\S]*?"database_id":\s*")[^"]*(")/, `$1${id}$2`);
}

export function setKvId(src: string, id: string): string {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error(`Bad KV id ${id}`);
  return src.replace(/(\{\s*"binding":\s*"CONFIG",\s*"id":\s*")[^"]*(")/, `$1${id}$2`);
}

export function setVar(src: string, name: string, value: string): string {
  if (!/^[A-Z_]+$/.test(name) || /["\\\n]/.test(value)) throw new Error('Bad var');
  const re = new RegExp(`("${name}":\\s*")[^"]*(")`);
  if (!re.test(src)) throw new Error(`Var ${name} not found in wrangler.jsonc`);
  return src.replace(re, `$1${value}$2`);
}

/** Admin host as a Workers Custom Domain (skipped for *.workers.dev). Idempotent. */
export function setAdminRoute(src: string, host: string): string {
  const without = src.replace(/\n {2}"routes": \[[^\]]*\],\n\n?/, '\n');
  if (host.endsWith('.workers.dev') || host === 'localhost') return without;
  return without.replace(
    /\n {2}"vars": \{/,
    `\n  "routes": [{ "pattern": "${host}", "custom_domain": true }],\n\n  "vars": {`,
  );
}

export function hasPlaceholders(src: string): boolean {
  return src.includes(PLACEHOLDER_D1) || src.includes(PLACEHOLDER_KV);
}

/** Reads a `"NAME": "value"` var out of wrangler.jsonc. */
export function readVar(src: string, name: string): string | null {
  return new RegExp(`"${name}":\\s*"([^"]*)"`).exec(src)?.[1] ?? null;
}
