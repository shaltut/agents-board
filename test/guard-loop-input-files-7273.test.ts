import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#7273: literal loop inputs used in a command substitution reach the file reader', () => {
  const files = ['first.txt', 'second.txt'];
  const reads = new Set<string>();
  const readScript = (path: string) => { reads.add(path); return 'test/example.test.ts'; };
  evaluate({ tool: 'shell', shell: 'bash', role: 'builder', readScript,
    command: 'for file in first.txt second.txt; do echo "$(cat "$file")"; done' });
  assert.deepEqual([...reads].sort(), files);
});
