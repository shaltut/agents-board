import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#7273: direct and loop file substitutions use the same guard reader', () => {
  const files = ['first.txt', 'second.txt'];
  const command = 'cb run test --sha 6d451a83 --files ';
  function inspect(text: string) {
    const reads = new Set<string>();
    const readScript = (path: string) => { reads.add(path); return 'test/example.test.ts'; };
    const verdict = evaluate({ tool: 'shell', shell: 'bash', role: 'builder', readScript, command: text });
    return { reads: [...reads].sort(), verdict };
  }
  const direct = inspect(command + '$(cat first.txt second.txt)');
  const loop = inspect('for file in first.txt second.txt; do ' + command + '$(cat "$file"); done');
  console.log({ direct, loop });
  assert.deepEqual(direct.reads, files);
  assert.deepEqual(loop.reads, files);
});
