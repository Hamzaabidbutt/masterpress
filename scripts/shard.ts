/**
 * Extra content databases ("shards"). One D1 database holds 500 MB on the free plan; when it fills up,
 * add another and put new sites on it (Network › Sites › Create, "Database"). Existing sites stay where
 * they are.
 *
 *   pnpm shard list                 bound databases and their sizes
 *   pnpm shard add [--local]        create masterpress-<n>, bind it as DB_<n>, apply migrations
 *
 * After `add`, deploy (`pnpm deploy`) so the Worker gets the new binding.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isMain, log, parseArgs, tryWrangler, WORKER, wrangler } from './lib/run';
import { addD1Binding, d1Bindings, nextShard } from './lib/wrangler-config';

const CONFIG = path.join(WORKER, 'wrangler.jsonc');

const json = <T>(out: string): T => JSON.parse(out.slice(out.search(/[[{]/))) as T;

export function shardDatabaseName(binding: string) {
  return `masterpress-${binding.slice(3)}`;
}

function list() {
  const cfg = readFileSync(CONFIG, 'utf8');
  for (const b of d1Bindings(cfg)) console.log(`  ${b}`);
  console.log('Sizes: /admin/usage (D1 storage).');
}

function add(local: boolean) {
  let cfg = readFileSync(CONFIG, 'utf8');
  const binding = nextShard(cfg);
  if (!binding) throw new Error('All ten databases of the free plan are in use (DB, DB_2…DB_10).');
  const name = shardDatabaseName(binding);
  log.step(`Adding ${binding} (${name})`);
  let id = '00000000-0000-0000-0000-000000000000';
  if (!local) {
    let dbs = json<Array<{ uuid: string; name: string }>>(
      wrangler(['d1', 'list', '--json'], { quiet: true }),
    );
    if (!dbs.some((d) => d.name === name)) {
      const r = tryWrangler(['d1', 'create', name]);
      if (!r.ok) throw new Error(`d1 create ${name}: ${r.out.trim().split('\n').slice(-3).join(' ')}`);
      log.ok(`D1 database ${name} created`);
      dbs = json(wrangler(['d1', 'list', '--json'], { quiet: true }));
    } else log.ok(`D1 database ${name} already exists`);
    id = dbs.find((d) => d.name === name)!.uuid;
  }
  cfg = addD1Binding(cfg, binding, name, id);
  writeFileSync(CONFIG, cfg);
  log.ok(`worker/wrangler.jsonc: ${binding} bound`);
  wrangler(['d1', 'migrations', 'apply', binding, local ? '--local' : '--remote'], { input: 'y\n' });
  log.ok('Migrations applied');
  console.log(
    local
      ? 'Restart `pnpm dev`; new sites can now be created on it.'
      : 'Next: `pnpm deploy`, then create new sites on it in Network › Sites.',
  );
}

if (isMain(import.meta.url)) {
  const { positional, flags } = parseArgs(process.argv.slice(2), ['local']);
  try {
    if (positional[0] === 'add') add(!!flags.local);
    else if (positional[0] === 'list') list();
    else {
      console.log('Usage: pnpm shard list | pnpm shard add [--local]');
      process.exit(1);
    }
  } catch (e) {
    log.fail((e as Error).message);
    process.exit(1);
  }
}
