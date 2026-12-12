/**
 * Free-plan CPU guard. A dynamic `import()` in the Worker evaluates its module graph inside the request,
 * where it counts against the 10 ms CPU limit (a cold admin load measured ~100 ms; "CPU limit exceeded").
 * Static imports evaluate in global scope, during startup, which has its own 1 s limit.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.join(import.meta.dirname, '../../worker/src');

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (p.endsWith('.ts')) yield p;
  }
}

describe('worker source', () => {
  it('has no dynamic import() calls', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      const code = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1');
      if (/\bimport\s*\(/.test(code)) offenders.push(path.relative(SRC, file));
    }
    expect(offenders).toEqual([]);
  });
});
