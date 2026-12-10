import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

test('#7376: public code and tests use neutral example names', () => {
  const root = resolve(import.meta.dirname, '..');
  const files = execFileSync('git', ['ls-files', '-z', '--', 'test', 'bin', 'Dockerfile', '*.ts', '*.tsx', '*.js',
    '*.mjs', '*.cjs', '*.sql', '*.sh', '*.ps1', '*.cmd', '*.css', '*.html'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  const refused = new Set(['2b54971bb79ed11e8aa567875e1d0ddb4f312ea61170f4e2a1bb992e65ffa52a']);
  const safe = new Set<string>();
  const hits: string[] = [];
  for (const file of files) {
    const source = readFileSync(resolve(root, file), 'utf8');
    for (const [word] of source.toLowerCase().matchAll(/\p{L}+/gu)) {
      if (safe.has(word)) continue;
      if (refused.has(createHash('sha256').update(word).digest('hex'))) {
        hits.push(file);
        break;
      }
      safe.add(word);
    }
  }
  assert.deepEqual(hits, [], 'Replace private names in ' + hits.join(', '));
});
