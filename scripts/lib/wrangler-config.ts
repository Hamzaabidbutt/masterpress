/** Pure text patches for worker/wrangler.jsonc (keeps comments and formatting intact). */
const PLACEHOLDER_D1 = '00000000-0000-0000-0000-000000000000';
const PLACEHOLDER_KV = '00000000000000000000000000000000';

export function setD1Id(src: string, id: string, binding = 'DB'): string {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error(`Bad D1 id ${id}`);
  if (!/^DB(_\d+)?$/.test(binding)) throw new Error(`Bad binding ${binding}`);
  return src.replace(
    new RegExp(`("binding":\\s*"${binding}",[\\s\\S]*?"database_id":\\s*")[^"]*(")`),
    `$1${id}$2`,
  );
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

export interface D1Entry {
  binding: string;
  name: string;
  id: string;
}

/** The d1_databases entries of wrangler.jsonc, in file order (DB first). */
export function d1Entries(src: string): D1Entry[] {
  const block = /"d1_databases":\s*\[([\s\S]*?)\n {2}\]/.exec(src)?.[1] ?? '';
  return [
    ...block.matchAll(
      /"binding":\s*"([A-Z0-9_]+)",\s*"database_name":\s*"([^"]+)",\s*"database_id":\s*"([^"]*)"/g,
    ),
  ].map((m) => ({ binding: m[1]!, name: m[2]!, id: m[3]! }));
}

/** D1 binding names in wrangler.jsonc, in file order (DB first). */
export function d1Bindings(src: string): string[] {
  return d1Entries(src).map((e) => e.binding);
}

/** The next free content shard binding (DB_2…DB_10: the free plan allows 10 databases per account). */
export function nextShard(src: string): string | null {
  const used = new Set(d1Bindings(src));
  for (let n = 2; n <= 10; n++) if (!used.has(`DB_${n}`)) return `DB_${n}`;
  return null;
}

/** Appends a content shard binding to d1_databases (same migrations as DB). Idempotent per binding. */
export function addD1Binding(src: string, binding: string, name: string, id: string): string {
  if (!/^DB_([2-9]|10)$/.test(binding)) throw new Error(`Bad shard binding ${binding}`);
  if (!/^[a-z0-9-]{1,63}$/.test(name)) throw new Error(`Bad database name ${name}`);
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error(`Bad D1 id ${id}`);
  if (d1Bindings(src).includes(binding)) return src;
  const re = /("d1_databases":\s*\[[\s\S]*?)(\n {2}\])/;
  if (!re.test(src)) throw new Error('d1_databases not found in wrangler.jsonc');
  const entry =
    `,\n    {\n      "binding": "${binding}",\n      "database_name": "${name}",\n` +
    `      "database_id": "${id}",\n      "migrations_dir": "../migrations"\n    }`;
  return src.replace(re, (_m, body: string, end: string) => `${body.replace(/\s*$/, '')}${entry}${end}`);
}
